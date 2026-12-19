import { serveStatic } from './static'
import { Live2DComponents } from './live2dComponents'
import { validSummary } from '../contracts/summary'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import { astraModelPattern, emotionTags, initial, isViewportRequestId, MAX_DEMO_BODY_BYTES, MAX_DEMO_SAMPLES, modelId } from '../contracts/index'
import type {
  BliveChatHostStatus,
  ClientFrame,
  DemoHandler,
  EmotionTag,
  OperatorDiagnostics,
  Payload,
  ServerPayloads,
  Settings,
  StageCalibration,
  StageSync,
  ViewportState,
} from '../contracts/index'
import type { Metrics } from './Metrics'
import { pluginActions, pluginIdentifierPattern, pluginIdPattern } from '../contracts/plugin'
import type { PluginHost } from './PluginHost'
import type { ExternalEvents } from './ExternalEvents'
import { tuning } from './config'
import { isRecognizedViewer } from './ContextManager'
import { decodeModelPath } from '../contracts/modelAssets.mjs'
import { shutdownMs } from '../contracts/shutdown.mjs'
const WS_OPERATOR_SUBPROTOCOL = 'vtuber.v1'
const WS_SESSION_PROTOCOL_PREFIX = 'vtuber-session.'
const SERVICE = 'local-live2d-vtuber'
const productionCsp = (port: number) =>
  `default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; frame-ancestors 'none'; object-src 'none'; base-uri 'self'`
const equal = (a: string, b: string): boolean =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const mood = (v: unknown): v is Settings['mood_baseline'] =>
  object(v) && finite(v.valence, -1, 1) && finite(v.arousal, 0, 1)
function parseViewport(v: unknown): ViewportState {
  if (!object(v) || !finite(v.panX, -2000, 2000) || !finite(v.panY, -2000, 2000) || !finite(v.zoom, 0.1, 5))
    throw new Error('invalid viewport')
  return { panX: v.panX, panY: v.panY, zoom: v.zoom }
}
function parseModelUrl(v: unknown): string {
  if (typeof v !== 'string' || (v !== '' && decodeModelPath(v) === null)) throw new Error('invalid modelUrl')
  return v
}
function parseSpring(v: unknown): { k: number; d: number; m: number } {
  if (!object(v) || !finite(v.k, 1, 2000) || !finite(v.d, 0.1, 500) || !finite(v.m, 0.1, 100))
    throw new Error('invalid spring')
  return { k: v.k, d: v.d, m: v.m }
}
function parseCalibration(v: unknown): StageCalibration {
  if (!object(v) || v.schemaVersion !== 1 || typeof v.modelId !== 'string' || v.modelId.length > 512)
    throw new Error('invalid calibration')
  if (
    !finite(v.noiseFloor, 0, 1) ||
    !finite(v.attackSec, 0.001, 1) ||
    !finite(v.releaseSec, 0.001, 2) ||
    !finite(v.breathPeriodSec, 0.5, 30)
  )
    throw new Error('invalid calibration audio/breath')
  if (
    !finite(v.vorGain, 0, 1) ||
    !finite(v.vorMax, 0, 2) ||
    !finite(v.beatSlope, 0, 100) ||
    !finite(v.beatImpulse, 0, 100) ||
    !finite(v.beatRearmSec, 0.01, 10) ||
    !finite(v.emotionWeight, 0, 2)
  )
    throw new Error('invalid calibration physics')
  const idleEnergy = v.idleEnergy === undefined ? 1 : v.idleEnergy
  if (!finite(idleEnergy, 0, 1.5)) throw new Error('invalid calibration idleEnergy')
  if (!object(v.gaze)) throw new Error('invalid calibration gaze')
  const gaze = {} as StageCalibration['gaze']
  for (const key of ['camera', 'danmaku_box', 'secondary_monitor', 'idle'] as const) {
    const pair = v.gaze[key]
    if (!Array.isArray(pair) || pair.length !== 2 || !finite(pair[0], -1, 1) || !finite(pair[1], -1, 1))
      throw new Error(`invalid gaze.${key}`)
    gaze[key] = [pair[0], pair[1]]
  }
  return {
    schemaVersion: 1,
    modelId: v.modelId,
    head: parseSpring(v.head),
    lid: parseSpring(v.lid),
    noiseFloor: v.noiseFloor,
    attackSec: v.attackSec,
    releaseSec: v.releaseSec,
    breathPeriodSec: v.breathPeriodSec,
    vorGain: v.vorGain,
    vorMax: v.vorMax,
    beatSlope: v.beatSlope,
    beatImpulse: v.beatImpulse,
    beatRearmSec: v.beatRearmSec,
    emotionWeight: v.emotionWeight,
    idleEnergy,
    gaze,
  }
}
/** Restore per-model fields without turning a default selection into a pinned model. */
export function decodeStageState(disk: unknown, defaultModelUrl: string): StageSync {
  if (!object(disk)) throw new Error('invalid stage state')
  const frame = decodeControl({ ...disk, type: 'STAGE_SYNC', requestId: 'disk' })
  if (frame.type !== 'STAGE_SYNC') throw new Error('invalid stage state')
  const { type, requestId, viewportModelId, ...state } = frame
  const target = state.modelUrl || defaultModelUrl || 'default'
  const owner = viewportModelId ?? (state.modelUrl || state.calibration?.modelId || 'default')
  if (owner !== target) delete state.viewport
  if (state.calibration && state.calibration.modelId !== target) delete state.calibration
  return state
}

/** 唯一网页控制边界。只把白名单字段投射为内部 ClientFrame。 */
export function decodeControl(raw: unknown): ClientFrame {
  if (!object(raw) || typeof raw.type !== 'string') throw new Error('invalid control')
  if (raw.type === 'PONG' && Number.isSafeInteger(raw.seq)) return { type: 'PONG', seq: Number(raw.seq) }
  if (typeof raw.requestId !== 'string' || raw.requestId.length === 0 || raw.requestId.length > 80)
    throw new Error('invalid requestId')
  if (raw.type === 'BARGE_IN') {
    if (raw.scope === undefined) return { type: raw.type, requestId: raw.requestId }
    if (raw.scope === 'current' || raw.scope === 'all')
      return { type: raw.type, requestId: raw.requestId, scope: raw.scope }
    throw new Error('invalid interrupt scope')
  }
  if (raw.type === 'QUEUE_CONTROL') {
    const { op, id } = raw
    if (op === 'pause' || op === 'resume') return { type: raw.type, requestId: raw.requestId, op }
    if ((op === 'pin' || op === 'unpin' || op === 'skip' || op === 'reply') &&
        typeof id === 'string' && id.length > 0 && id.length <= 80)
      return { type: raw.type, requestId: raw.requestId, op, id }
    throw new Error('invalid queue command')
  }
  if (raw.type === 'MEMORY_READ') return { type: raw.type, requestId: raw.requestId }
  if (raw.type === 'MEMORY_OP' && typeof raw.op === 'string') {
    const req = raw.requestId
    if (raw.op === 'set_summary' &&
        validSummary(raw.baseSummary) && validSummary(raw.summary))
      return { type: 'MEMORY_OP', requestId: req, op: 'set_summary', baseSummary: raw.baseSummary, summary: raw.summary }
    if (
      raw.op === 'clear_summary' ||
      raw.op === 'flush_summary' ||
      raw.op === 'clear_history' ||
      raw.op === 'clear_profiles' ||
      raw.op === 'reset_all'
    )
      return { type: 'MEMORY_OP', requestId: req, op: raw.op }
    if (raw.op === 'delete_pair' && typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 128)
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_pair', id: raw.id }
    if (typeof raw.uid !== 'string' || !isRecognizedViewer(raw.uid)) throw new Error('invalid memory op')
    if (raw.op === 'add_trait' && typeof raw.text === 'string') {
      const trimmed = raw.text.trim()
      if (trimmed.length > 0 && Array.from(trimmed).length <= 24)
        return { type: 'MEMORY_OP', requestId: req, op: 'add_trait', uid: raw.uid, text: trimmed }
    }
    if (
      raw.op === 'delete_trait' &&
      typeof raw.text === 'string' &&
      raw.text.length > 0 &&
      Array.from(raw.text).length <= 24 &&
      (raw.eventId === null || (typeof raw.eventId === 'string' && raw.eventId.length > 0 && Array.from(raw.eventId).length <= 200))
    )
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_trait', uid: raw.uid, text: raw.text, eventId: raw.eventId }
    if (raw.op === 'delete_profile')
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_profile', uid: raw.uid }
    throw new Error('invalid memory op')
  }
  if (raw.type === 'DANMAKU_SOURCE_SET' && (raw.source === 'web' || raw.source === 'blivechat'))
    return { type: raw.type, requestId: raw.requestId, source: raw.source }
  if (raw.type === 'BLIVECHAT_HOST_SET' && (raw.action === 'start' || raw.action === 'stop'))
    return { type: raw.type, requestId: raw.requestId, action: raw.action }
  if (raw.type === 'ASTRA_SET' && typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0) {
    const base = { type: raw.type, requestId: raw.requestId, revision: raw.revision } as const
    if (raw.action === 'reload' || raw.action === 'login') return { ...base, action: raw.action }
    if (raw.action === 'save' && typeof raw.enabled === 'boolean' && typeof raw.model === 'string' &&
        (astraModelPattern.test(raw.model) || (!raw.enabled && raw.model === '')))
      return { ...base, action: raw.action, enabled: raw.enabled, model: raw.model }
    throw new Error('请填写有效的 Astra 模型 ID')
  }
  if (raw.type === 'STAGE_SYNC') {
    const sync: { type: 'STAGE_SYNC'; requestId: string; viewportModelId?: string } & StageSync = {
      type: 'STAGE_SYNC',
      requestId: raw.requestId,
    }
    if (raw.viewport !== undefined) sync.viewport = parseViewport(raw.viewport)
    if (raw.viewportModelId !== undefined) {
      if (typeof raw.viewportModelId !== 'string' || raw.viewportModelId.length === 0 || raw.viewportModelId.length > 512)
        throw new Error('invalid viewportModelId')
      sync.viewportModelId = raw.viewportModelId
    }
    if (raw.calibration !== undefined) sync.calibration = parseCalibration(raw.calibration)
    if (raw.modelUrl !== undefined) sync.modelUrl = parseModelUrl(raw.modelUrl)
    if (sync.viewport === undefined && sync.calibration === undefined && sync.modelUrl === undefined)
      throw new Error('empty stage sync')
    return sync
  }
  if (raw.type === 'PREVIEW' && typeof raw.voice === 'string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(raw.voice))
    return { type: raw.type, requestId: raw.requestId, voice: raw.voice }
  if (raw.type === 'MOOD_SET' && raw.op === 'read')
    return { type: raw.type, op: 'read', requestId: raw.requestId }
  if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 0) throw new Error('invalid revision')
  if (raw.type === 'MOOD_SET' && raw.op === 'write' && mood(raw.mood_baseline))
    return {
      type: 'MOOD_SET',
      op: 'write',
      requestId: raw.requestId,
      revision: Number(raw.revision),
      mood_baseline: { valence: raw.mood_baseline.valence, arousal: raw.mood_baseline.arousal },
    }
  if (raw.type === 'SETTINGS_SET' && object(raw.patch)) {
    const patch: Partial<Omit<Settings, 'revision' | 'mood_baseline'>> = {}
    for (const [key, value] of Object.entries(raw.patch)) {
      if (key === 'persona' && typeof value === 'string' && Array.from(value).length <= 3000)
        patch.persona = value
      else if (key === 'thinking' && typeof value === 'string' && ['disabled', 'low', 'high', 'max'].includes(value))
        patch.thinking = value as Settings['thinking']
      else if (key === 'longQuestionLow' && typeof value === 'boolean') patch.longQuestionLow = value
      else if (key === 'temperature' && typeof value === 'number' && value >= 0 && value <= 2)
        patch.temperature = value
      else if (key === 'top_p' && typeof value === 'number' && value > 0 && value <= 1) patch.top_p = value
      else if (key === 'voice' && typeof value === 'string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(value))
        patch.voice = value
      else if (key === 'idleTalkEnabled' && typeof value === 'boolean') patch.idleTalkEnabled = value
      else if (key === 'idleTalkIntervalSec' && finite(value, 30, 600))
        patch.idleTalkIntervalSec = Math.round(value)
      else if ((key === 'streamTopic' || key === 'streamActivity') && typeof value === 'string' &&
               Array.from(value).length <= 100 && !/\p{Cc}/u.test(value)) patch[key] = value.trim()
      else if (key === 'viewerProfilesEnabled' && typeof value === 'boolean')
        patch.viewerProfilesEnabled = value
      else throw new Error(`invalid settings field: ${key}`)
    }
    return { type: 'SETTINGS_SET', requestId: raw.requestId, revision: Number(raw.revision), patch }
  }
  throw new Error('unknown or invalid control')
}
interface StandaloneWSOptions {
  settings: Settings
  token: string
  metrics: Metrics
  onCommand: (frame: ClientFrame, admitted?: true) => Promise<void | { writeError: unknown }>
  voices: string[]
  modelUrl: string
  demo?: DemoHandler | null
  stageState?: StageSync
  llmModel?: string
  onStageReady?: () => Promise<void> | void
  getMemoryDirty?: (() => import('../contracts/index').MemoryDirtyPayload) | null
  getOperatorStatus?: (() => ServerPayloads['operator_status']) | null
  getDiagnostics?: (() => Omit<OperatorDiagnostics, 'modelUrl' | 'obsConnections' | 'timing'>) | null
  pluginHost?: Pick<PluginHost, 'status' | 'control' | 'adminCall'> | null
  externalEvents?: ExternalEvents | null
  ttsLabel?: string
  desktopToken?: string
  dev?: boolean
  blivechatAvailable?: boolean
  blivechatHost?: BliveChatHostStatus
  onStageEvent?: (event: Payload<ServerPayloads>) => void
}

export class StandaloneWSServer {
  private http = createServer((req, res) => {
    void this.route(req, res).catch(error => {
      console.error('http.io', String(error))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  private ws = new WebSocketServer({
    noServer: true,
    maxPayload: 16384,
    handleProtocols: protocols => protocols.has(WS_OPERATOR_SUBPROTOCOL) ? WS_OPERATOR_SUBPROTOCOL : false,
  })
  private clients = new Map<WebSocket, { role: 'stage' | 'operator'; seq: number; obs: boolean }>()
  private settings: Settings
  private stageState: StageSync
  private blivechatHost?: BliveChatHostStatus
  private bootstrap: string
  private readonly options: Required<Omit<StandaloneWSOptions, 'settings' | 'token' | 'stageState' | 'blivechatHost'>>
  private session = randomBytes(32).toString('hex')
  private serialized: Promise<void> = Promise.resolve()
  private stageReadyWrites: Promise<void> = Promise.resolve()
  private hostOps = new Set<Promise<unknown>>()
  private shuttingDown = false
  private shutdownWriteErrors: unknown[] = []
  private starting: Promise<void> | null = null
  private draining: Promise<void> | null = null
  private transportClosing: Promise<void> | null = null
  private closing: Promise<void> | null = null
  private stageThinkingId: string | null = null
  private stageTurn: {
    control: Payload<ServerPayloads, 'control'>
    initialEmotion: EmotionTag
    hasText: boolean
    text: string
    playbacks: Payload<ServerPayloads, 'playback_start'>[]
  } | null = null

  private pruneStagePlaybacks(now = Date.now()): void {
    if (this.stageTurn === null) return
    const cutoffTs = now - initial.envelopeBufferMs
    while (this.stageTurn.playbacks.length > 1 && this.stageTurn.playbacks[1]!.ts <= cutoffTs) {
      this.stageTurn.playbacks.shift()
    }
  }
  private stageReadySeq = 0
  private stageReadyAt = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private port = 0
  private tokensReady = true
  constructor({
    settings,
    token,
    stageState = {},
    demo = null,
    llmModel = modelId,
    onStageReady = () => {},
    getMemoryDirty = null,
    getOperatorStatus = null,
    getDiagnostics = null,
    pluginHost = null,
    externalEvents = null,
    ttsLabel = 'TTS',
    desktopToken = '',
    dev = false,
    blivechatAvailable = false,
    blivechatHost,
    onStageEvent = () => {},
    ...required
  }: StandaloneWSOptions) {
    this.settings = settings
    this.stageState = stageState
    this.blivechatHost = blivechatHost
    this.bootstrap = token
    this.options = { ...required, demo, llmModel, onStageReady, getMemoryDirty, getOperatorStatus, getDiagnostics, pluginHost, externalEvents, ttsLabel, desktopToken, dev, blivechatAvailable, onStageEvent }
  }
  private authorized(req: IncomingMessage, allowWsProtocol = false): boolean {
    const { authorization, 'x-vtuber-session': session, 'sec-websocket-protocol': protocols } = req.headers
    if (authorization?.slice(0, 7).toLowerCase() === 'bearer ' && equal(authorization.slice(7).trim(), this.session))
      return true
    if (typeof session === 'string' && equal(session.trim(), this.session)) return true
    return allowWsProtocol && typeof protocols === 'string' && protocols.split(',').some(value => {
      const protocol = value.trim()
      return protocol.startsWith(WS_SESSION_PROTOCOL_PREFIX) &&
        equal(protocol.slice(WS_SESSION_PROTOCOL_PREFIX.length), this.session)
    })
  }
  private trusted(req: IncomingMessage): boolean {
    const host = req.headers.host ?? ''
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(host)) return false
    const origin = req.headers.origin
    return (
      origin === undefined ||
      [
        `http://127.0.0.1:${this.port}`,
        `http://localhost:${this.port}`,
        ...(this.options.dev ? ['http://127.0.0.1:5173', 'http://localhost:5173'] : []),
      ].includes(origin)
    )
  }
  private readonly live2d = new Live2DComponents()
  private async readBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
    return (await this.readBytes(req, maxBytes))?.toString('utf8') ?? null
  }
  private async readBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      total += buf.length
      if (total > maxBytes) {
        req.pause()
        return null
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks, total)
  }
  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    if (!this.options.dev) res.setHeader('Content-Security-Policy', productionCsp(this.port))
    if (!this.trusted(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    const url = URL.parse(req.url!, `http://127.0.0.1:${this.port}`)
    if (!url) {
      res.writeHead(400)
      res.end()
      return
    }
    if (!this.tokensReady) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ service: SERVICE, ok: false, status: 'starting', faults: [] }))
      return
    }
    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    if (pathname.includes('\0') || pathname.includes('\\')) {
      res.writeHead(400)
      res.end()
      return
    }
    if (url.pathname === '/v1/events') {
      const ingress = this.options.externalEvents
      if (!ingress) { res.writeHead(404).end(); return }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
      const source = ingress.authenticate(req.headers.authorization)
      if (source === null) { res.writeHead(403).end(); return }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        res.writeHead(415).end()
        return
      }
      const body = await this.readBody(req, 64 * 1024)
      if (body === null) {
        res.writeHead(413, { Connection: 'close' }).end(() => req.socket.destroy())
        return
      }
      res.writeHead(this.shuttingDown ? 503 : ingress.submit(source, body)).end()
      return
    }
    if (url.pathname.startsWith('/live2d/')) {
      await this.live2d.route(req, res, url.pathname, this.authorized(req), limit => this.readBytes(req, limit))
      return
    }
    const admin = url.pathname === '/plugins/admin'
    if (url.pathname === '/plugins' || admin) {
      if (!this.authorized(req)) {
        res.writeHead(403).end()
        return
      }
      const host = this.options.pluginHost
      if (req.method === 'POST') {
        const body = await this.readBody(req, admin ? 32768 : 512)
        if (body === null) {
          res.writeHead(413, { Connection: 'close' }).end(() => req.socket.destroy())
          return
        }
        let raw: unknown
        try {
          raw = JSON.parse(body)
        } catch {
          res.writeHead(400).end()
          return
        }
        if (!object(raw) || typeof raw.id !== 'string' || !pluginIdPattern.test(raw.id)) {
          res.writeHead(400).end()
          return
        }
        if (admin) {
          if (Object.keys(raw).some(key => !['id', 'action', 'payload'].includes(key)) ||
              typeof raw.action !== 'string' || !pluginIdentifierPattern.test(raw.action)) {
            res.writeHead(400).end()
            return
          }
          if (this.shuttingDown || !host) {
            res.writeHead(this.shuttingDown ? 503 : 404).end()
            return
          }
          if (res.destroyed) return
          const controller = new AbortController()
          const disconnect = () => controller.abort()
          res.once('close', disconnect)
          const operation = host.adminCall(raw.id, raw.action, raw.payload, controller.signal)
          this.hostOps.add(operation)
          try {
            const result = await operation
            if (controller.signal.aborted) return
            if (result.status === 'ok') {
              res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.reply))
            } else {
              const codes = { closed: 503, unknown: 404, forbidden: 403, not_ready: 409, busy: 429, timeout: 504 }
              res.writeHead(codes[result.status]).end()
            }
          } finally {
            this.hostOps.delete(operation)
            res.off('close', disconnect)
          }
          return
        }
        const action = pluginActions.find(value => value === raw.action)
        if (Object.keys(raw).length !== 2 || !action) {
          res.writeHead(400).end()
          return
        }
        const result = this.shuttingDown ? 'closed' : host ? await host.control(raw.id, action) : 'unknown'
        if (result !== 'ok') {
          res.writeHead(result === 'unknown' ? 404 : result === 'forbidden' ? 403 : result === 'closed' ? 503 : 409).end()
          return
        }
      } else if (admin || req.method !== 'GET') {
        res.writeHead(405, { Allow: admin ? 'POST' : 'GET, POST' }).end()
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(host?.status() ?? { config: null, errors: [], plugins: [], busy: null }))
      return
    }
    if (url.pathname === '/demo' && req.method === 'POST') {
      const { demo } = this.options
      if (demo === null) {
        res.writeHead(404)
        res.end()
        return
      }
      if (!this.authorized(req)) {
        res.writeHead(403)
        res.end()
        return
      }
      const body = await this.readBody(req, MAX_DEMO_BODY_BYTES)
      if (body === null) {
        res.writeHead(413, { Connection: 'close' })
        res.end(() => req.socket.destroy())
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(body)
      } catch {
        res.writeHead(400)
        res.end()
        return
      }
      if (!object(raw) || typeof raw.type !== 'string' || !['speak', 'stop_demo', 'interrupt', 'status', 'observe'].includes(raw.type) ||
          (raw.type === 'stop_demo' && (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 80))) {
        res.writeHead(400)
        res.end()
        return
      }
      if (
        raw.type === 'speak' &&
        (typeof raw.text !== 'string' ||
          !raw.text.trim() ||
          Array.from(raw.text).length > 256 ||
          typeof raw.emotion !== 'string' || !(emotionTags as readonly string[]).includes(raw.emotion))
      ) {
        res.writeHead(400)
        res.end()
        return
      }
      if (
        raw.type === 'observe' &&
        (typeof raw.connected !== 'boolean' ||
          !Array.isArray(raw.samples) ||
          raw.samples.length > MAX_DEMO_SAMPLES ||
          raw.samples.some(
            (sample: unknown) =>
              !object(sample) ||
              ['at', 'frame', 'rms', 'mouthOpen', 'mouthForm', 'canvasWidth', 'canvasHeight'].some(
                key => !Number.isFinite(sample[key])
              ) ||
              typeof sample.speech !== 'boolean' ||
              typeof sample.model !== 'string' ||
              sample.model.length > 512
          ))
      ) {
        res.writeHead(400)
        res.end()
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(await demo(raw as import('../contracts/index').DemoRequest)))
      return
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      const nonce = url.searchParams.get('nonce')
      if (nonce !== null && !/^[0-9a-f]{16,128}$/i.test(nonce)) {
        res.writeHead(400)
        res.end()
        return
      }
      const proofs: { desktop?: string; operator?: string } = {}
      if (nonce !== null) {
        const { desktopToken } = this.options
        const proofInput = `v1:127.0.0.1:${this.port}:${nonce}`
        if (desktopToken) proofs.desktop = createHmac('sha256', desktopToken).update(proofInput).digest('hex')
        if (this.bootstrap) proofs.operator = createHmac('sha256', this.bootstrap).update(proofInput).digest('hex')
      }
      const proof = proofs.desktop ?? proofs.operator
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        service: SERVICE,
        ...this.options.metrics.health(),
        ...(proof === undefined ? {} : { proof, proofs }),
      }))
      return
    }
    if (url.pathname === '/session' && req.method === 'POST') {
      const body = await this.readBody(req, 256)
      if (body === null) {
        res.writeHead(413, { Connection: 'close' })
        res.end(() => req.socket.destroy())
        return
      }
      const matchedBootstrap = Boolean(this.bootstrap) && equal(body, this.bootstrap)
      const { desktopToken } = this.options
      const matchedDesktop = Boolean(desktopToken) && equal(body, desktopToken)
      if (!matchedBootstrap && !matchedDesktop) {
        res.writeHead(403)
        res.end()
        return
      }
      if (matchedBootstrap) this.bootstrap = ''
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ sessionToken: this.session }))
      return
    }
    if (url.pathname === '/metrics' && req.method === 'GET') {
      if (!this.authorized(req)) {
        res.writeHead(403)
        res.end()
        return
      }
      res.setHeader('Content-Type', 'application/json')
      if (url.searchParams.get('diagnostics') === '1' && this.options.getDiagnostics) {
        const diagnostics: OperatorDiagnostics = {
          ...this.options.getDiagnostics(),
          modelUrl: this.stageSnapshot().modelUrl ?? '',
          obsConnections: [...this.clients].filter(([ws, state]) => state.obs && ws.readyState === WebSocket.OPEN).length,
          timing: this.options.metrics.timings(),
        }
        res.end(JSON.stringify(diagnostics))
      } else res.end(JSON.stringify(this.options.metrics.snapshot()))
      return
    }
    if (url.pathname === '/stage-config' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(this.stageSnapshot()))
      return
    }
    // Intentionally unauthenticated (Host/Origin protected): pure ?mode=obs browser sources hold no operator session.
    if (url.pathname === '/stage-ready' && req.method === 'POST') {
      req.resume()
      if (this.shuttingDown) {
        res.writeHead(503)
        res.end()
        return
      }
      const write = this.stageReadyWrites.then(async () => {
        await this.options.onStageReady()
        this.stageReadySeq++
        this.stageReadyAt = Date.now()
      })
      this.stageReadyWrites = write.catch(error => {
        if (this.shuttingDown) this.recordShutdownWriteError(error)
        else console.error('stage-ready.write', String(error))
      })
      res.writeHead(await write.then(() => 204, () => 500))
      res.end()
      return
    }
    if (url.pathname === '/stage-ready' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ seq: this.stageReadySeq, at: this.stageReadyAt }))
      return
    }
    const staticPath = posix.normalize(pathname)
    if (
      req.method !== 'GET' ||
      /^\/external(?:\/|$)/i.test(staticPath) ||
      (process.platform === 'win32' && /^\/external[. ]+(?:\/|$)/i.test(staticPath))
    ) {
      res.writeHead(404)
      res.end()
      return
    }
    await serveStatic(req, res, pathname, this.options.dev)
  }
  get boundPort(): number {
    return this.port
  }
  async listen(port: number): Promise<void> {
    if (this.starting !== null || this.http.listening || this.closing !== null)
      throw new Error('HTTP server cannot listen in its current state')
    this.port = port
    const onUpgrade = (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      const rejectUpgrade = (statusLine: string) => {
        socket.once?.('error', () => socket.destroy?.())
        socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`)
      }
      if (!this.tokensReady) return rejectUpgrade('503 Service Unavailable')
      let url: URL
      try {
        url = new URL(req.url!, `http://127.0.0.1:${this.port}`)
      } catch {
        rejectUpgrade('400 Bad Request')
        return
      }
      const operator = url.searchParams.get('role') === 'operator'
      if (!this.trusted(req) || url.pathname !== '/ws' || (operator && !this.authorized(req, true))) {
        rejectUpgrade('403 Forbidden')
        return
      }
      this.ws.handleUpgrade(req, socket, head, client => {
        this.clients.set(client, {
          role: operator ? 'operator' : 'stage', seq: 0,
          obs: !operator && url.searchParams.get('source') === 'obs',
        })
        this.send(client, { type: 'health', ...this.options.metrics.health() })
        this.send(client, {
          type: 'baseline',
          revision: this.settings.revision,
          mood_baseline: this.settings.mood_baseline,
        })
        if (
          this.stageState.viewport !== undefined ||
          this.stageState.calibration !== undefined ||
          this.stageState.modelUrl !== undefined ||
          this.options.modelUrl !== ''
        ) {
          this.send(client, { type: 'stage_sync', ...this.stageSnapshot() })
        }
        if (operator) {
          this.send(client, this.settingsEvent())
          if (this.options.getOperatorStatus)
            this.send(client, { type: 'operator_status', ...this.options.getOperatorStatus() })
          if (this.options.getMemoryDirty) {
            this.send(client, { type: 'memory_dirty', ...this.options.getMemoryDirty() })
          }
        }
        // Only restore the live pose. The operator uses STATE_THINKING to reset its transcript.
        if (!operator && this.stageThinkingId === this.stageTurn?.control.id)
          this.send(client, { type: 'STATE_THINKING', id: this.stageThinkingId })
        for (const event of this.stagePlaybackSnapshot()) this.send(client, event)
        client.on('close', () => this.clients.delete(client))
        client.on('error', error => console.error('ws.io', String(error)))
        client.on('message', data => {
          if (!operator) return
          let raw: unknown
          try {
            raw = JSON.parse(data.toString())
          } catch {
            this.options.metrics.count('control.invalid')
            return
          }
          let frame: ClientFrame
          try {
            frame = decodeControl(raw)
          } catch (error) {
            this.options.metrics.count('control.invalid')
            if (object(raw) && typeof raw.requestId === 'string' && raw.requestId.length <= 80) {
              this.send(client, {
                type: 'ack',
                requestId: raw.requestId,
                ok: false,
                revision: this.settings.revision,
                message: `参数校验失败：${error instanceof Error ? error.message : String(error)}`,
              })
            }
            return
          }
          if (frame.type === 'BARGE_IN') {
            void this.options.onCommand(frame).catch(error => console.error('control.interrupt', String(error)))
            return
          }
          if (frame.type === 'PONG') {
            if (!this.shuttingDown) {
              void this.options.onCommand(frame, true).catch(error => console.error('control.pong', String(error)))
            }
            return
          }
          if (this.shuttingDown) {
            if (frame.type === 'MOOD_SET' && frame.op === 'read') {
              this.send(client, {
                type: 'baseline',
                revision: this.settings.revision,
                mood_baseline: this.settings.mood_baseline,
              })
              return
            }
            this.send(client, {
              type: 'ack',
              requestId: frame.requestId,
              ok: false,
              revision: this.settings.revision,
              message: '服务正在关闭',
            })
            return
          }
          if (frame.type === 'QUEUE_CONTROL') {
            void this.options.onCommand(frame).catch(error => {
              console.error('control.queue', String(error))
              this.send(client, { type: 'ack', requestId: frame.requestId, ok: false,
                revision: this.settings.revision, message: '队列操作失败' })
            })
            return
          }
          if (frame.type === 'PREVIEW') {
            void this.options.onCommand(frame).catch(error => {
              console.error('control.preview', String(error))
              this.send(client, {
                type: 'ack',
                requestId: frame.requestId,
                ok: false,
                revision: this.settings.revision,
                message: '试听失败',
              })
            })
            return
          }
          if (frame.type === 'BLIVECHAT_HOST_SET') {
            const operation = this.options.onCommand(frame).then(result => {
              if (result !== undefined) this.recordShutdownWriteError(result.writeError)
            }).catch(error => {
              console.error('control.blivechat_host', String(error))
              this.recordShutdownWriteError(error)
              this.send(client, {
                type: 'ack',
                requestId: frame.requestId,
                ok: false,
                revision: this.settings.revision,
                message: 'BliveChat 操作失败',
              })
            }).finally(() => { this.hostOps.delete(operation) })
            this.hostOps.add(operation)
            return
          }
          this.serialized = this.serialized
            .then(async () => {
              const result = await this.options.onCommand(frame, true)
              if (result !== undefined) this.recordShutdownWriteError(result.writeError)
            })
            .catch(error => {
              console.error('control.io', String(error))
              this.recordShutdownWriteError(error)
              this.send(client, {
                type: 'ack',
                requestId: 'requestId' in frame ? frame.requestId : '',
                ok: false,
                revision: this.settings.revision,
                message: '配置写入失败',
              })
            })
        })
      })
    }
    this.http.on('upgrade', onUpgrade)
    this.starting = new Promise<void>((done, reject) => {
      const onListening = () => {
        this.http.off('error', onError)
        this.http.on('error', error => console.error('http.server', String(error)))
        const addr = this.http.address()
        if (addr && typeof addr === 'object') this.port = addr.port
        done()
      }
      const onError = (error: Error) => {
        this.http.off('listening', onListening)
        this.http.off('upgrade', onUpgrade)
        reject(error)
      }
      this.http.once('error', onError)
      this.http.listen(port, '127.0.0.1', onListening)
    })
    try {
      await this.starting
    } finally {
      this.starting = null
    }
    if (this.shuttingDown || this.transportClosing !== null || this.closing !== null) return
    this.timer = setInterval(() => {
      this.publish({ type: 'tick', at: Date.now() })
      this.publish({ type: 'health', ...this.options.metrics.health() })
      if (this.options.getOperatorStatus && [...this.clients.values()].some(client => client.role === 'operator'))
        this.publish({ type: 'operator_status', ...this.options.getOperatorStatus() }, 'operator')
    }, initial.wsTickMs)
  }
  setTokensReady(ready: boolean): void {
    this.tokensReady = ready
  }
  private settingsEvent(): Payload<ServerPayloads, 'settings'> {
    return {
      type: 'settings',
      settings: this.settings,
      tuning,
      models: [this.options.llmModel],
      voices: this.options.voices,
      ttsLabel: this.options.ttsLabel,
      ...(this.options.metrics.danmakuSource !== undefined
        ? { danmakuSource: this.options.metrics.danmakuSource }
        : {}),
      blivechatAvailable: this.options.blivechatAvailable,
      ...(this.blivechatHost !== undefined ? { blivechatHost: this.blivechatHost } : {}),
    }
  }
  updateSettings(settings: Settings): void {
    this.settings = settings
    this.publish(this.settingsEvent(), 'operator')
    this.publish({ type: 'baseline', revision: settings.revision, mood_baseline: settings.mood_baseline })
  }
  updateBlivechatHost(status: BliveChatHostStatus): void {
    this.blivechatHost = status
    this.publish(this.settingsEvent(), 'operator')
  }
  updateStageState(state: StageSync, requestId?: string): void {
    this.stageState = { ...state }
    this.publish({
      type: 'stage_sync',
      ...this.stageSnapshot(),
      ...(isViewportRequestId(requestId) ? { viewportRequestId: requestId } : {}),
    })
  }
  private stageSnapshot(): StageSync {
    return { ...this.stageState, modelUrl: this.stageState.modelUrl || this.options.modelUrl }
  }
  stagePlaybackSnapshot(): Payload<ServerPayloads, 'control' | 'playback_start'>[] {
    const turn = this.stageTurn
    if (turn === null) return []
    this.pruneStagePlaybacks(Date.now())
    return [
      {
        ...turn.control,
        emotion_tag: turn.playbacks[0]?.emotion ?? turn.initialEmotion,
        ...(turn.text ? { text_chunk: turn.text } : {}),
      },
      ...turn.playbacks,
    ]
  }
  private send(client: WebSocket, event: Payload<ServerPayloads>): void {
    const state = this.clients.get(client)
    if (state === undefined) return
    if (client.readyState !== WebSocket.OPEN) return
    if (client.bufferedAmount > initial.slowClientBytes) {
      this.options.metrics.count('ws.slow_client')
      client.terminate()
      return
    }
    const now = Date.now()
    client.send(JSON.stringify({ ...event, seq: ++state.seq, sentAt: now, t_server: now }))
  }
  publish(event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void {
    if (
      (event.type === 'control' && event.reasoning_chunk !== undefined) ||
      event.type === 'settings' ||
      event.type === 'operator_status' ||
      event.type === 'metrics' ||
      event.type === 'ack'
    )
      audience = 'operator'
    if (audience !== 'operator') {
      let forwardStageEvent = true
      if (event.type === 'STATE_THINKING') this.stageThinkingId = event.id
      else if (
        (event.type === 'THINKING_END' || event.type === 'speech_start' || event.type === 'playback_start' ||
          event.type === 'BARGE_IN' || event.type === 'speak_done') && event.id === this.stageThinkingId
      ) this.stageThinkingId = null
      if (event.type === 'control') {
        const { text_chunk, ...controlWithoutText } = event
        if (this.stageTurn === null || this.stageTurn.control.id !== event.id) {
          this.stageTurn = {
            control: controlWithoutText,
            initialEmotion: controlWithoutText.emotion_tag,
            hasText: Boolean(text_chunk?.trim()),
            text: '',
            playbacks: [],
          }
        } else {
          if (!this.stageTurn.hasText) {
            this.stageTurn.initialEmotion = controlWithoutText.emotion_tag
            if (text_chunk?.trim()) this.stageTurn.hasText = true
          }
          this.pruneStagePlaybacks()
          const activeEmotion = this.stageTurn.playbacks[0]?.emotion ?? this.stageTurn.initialEmotion
          this.stageTurn.control = { ...controlWithoutText, emotion_tag: activeEmotion }
        }
        if (text_chunk !== undefined) {
          const combined = this.stageTurn.text + text_chunk
          this.stageTurn.text = combined.length <= initial.maxReplyChars
            ? combined
            : Array.from(combined).slice(-initial.maxReplyChars).join('')
        }
      } else if (
        event.type === 'playback_start' ||
        event.type === 'speech_end' ||
        event.type === 'speak_done' ||
        event.type === 'BARGE_IN'
      ) {
        const turn = this.stageTurn
        if (turn === null || turn.control.id !== event.id) {
          forwardStageEvent = false
        } else if (event.type === 'playback_start') {
          turn.playbacks.push(event)
          if (
            turn.playbacks.length > 1 &&
            turn.playbacks[turn.playbacks.length - 2]!.ts > event.ts
          ) {
            turn.playbacks.sort((a, b) => a.ts - b.ts)
          }
          this.pruneStagePlaybacks()
          const activeEmotion = turn.playbacks[0]?.emotion ?? turn.initialEmotion
          turn.control = { ...turn.control, emotion_tag: activeEmotion }
        } else if (event.type === 'speech_end') {
          turn.playbacks = []
        } else {
          this.stageTurn = null
        }
      }
      if (forwardStageEvent) {
        try {
          this.options.onStageEvent(event)
        } catch (error) {
          console.error('ws.stage_event', String(error))
        }
      }
    }
    for (const [client, state] of this.clients)
      if (audience === 'all' || audience === state.role) this.send(client, event)
  }
  private recordShutdownWriteError(error: unknown): void {
    if (!this.shuttingDown) return
    console.error('hub.shutdown_write', String(error))
    this.shutdownWriteErrors.push(error)
  }
  beginShutdown(): void {
    this.shuttingDown = true
  }
  drainControlWrites(drainTimeoutMs: number = shutdownMs.controlDrain): Promise<void> {
    this.beginShutdown()
    return this.draining ??= (async () => {
      if (this.starting !== null) await this.starting.catch(() => {})
      const writes = Promise.allSettled([this.serialized, this.stageReadyWrites, ...this.hostOps]).then(results => {
        for (const result of results) {
          if (result.status === 'rejected') this.recordShutdownWriteError(result.reason)
        }
        return true
      })
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      const drained = await Promise.race([
        writes,
        new Promise<boolean>(resolve => {
          drainTimer = setTimeout(() => resolve(false), drainTimeoutMs).unref()
        }),
      ]).finally(() => clearTimeout(drainTimer))
      if (!drained) {
        const timeout = new Error(`控制面写入排空超时（${drainTimeoutMs} ms）`)
        console.error('hub.shutdown_timeout', timeout.message)
        throw timeout
      }
      if (this.shutdownWriteErrors.length > 0) {
        throw new AggregateError(this.shutdownWriteErrors, '关闭期间控制面写入失败')
      }
    })()
  }
  closeTransport(): Promise<void> {
    this.beginShutdown()
    return this.transportClosing ??= (async () => {
      if (this.starting !== null) await this.starting.catch(() => {})
      if (this.timer !== null) {
        clearInterval(this.timer)
        this.timer = null
      }
      for (const client of this.clients.keys()) client.terminate()
      const wsClosed = new Promise<void>(done => this.ws.close(() => done()))
      if (this.http.listening) {
        await new Promise<void>((done, reject) => {
          this.http.close(error => error ? reject(error) : done())
          this.http.closeAllConnections?.()
        })
      }
      await wsClosed
    })()
  }
  close(drainTimeoutMs: number = shutdownMs.controlDrain): Promise<void> {
    this.beginShutdown()
    return this.closing ??= (async () => {
      let drainError: unknown = null
      try {
        await this.drainControlWrites(drainTimeoutMs)
      } catch (error) {
        drainError = error
      }
      await this.closeTransport()
      if (drainError !== null) throw drainError
    })()
  }
}
