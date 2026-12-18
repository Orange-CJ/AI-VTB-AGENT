import { emotionTags, initial, timing } from '../../contracts/index'
import { decodeModelPath } from '../../contracts/modelAssets.mjs'
import type { ClientFrame, ServerFrame, ServerPayloads, VisemeId } from '../../contracts/index'
import type { Bus } from './bus'
import { isInputState, isOperatorStatus } from './state/diagnostics'
import { parseCalibrationData, parseViewportData } from './calibration'
const OPERATOR_SESSION_KEY = 'vtuber_operator_session'
const SESSION_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/
const visemeIds = new Set<string>(['closed', 'a', 'i', 'u', 'mbp'] satisfies VisemeId[])
const names = new Set([
  'speak_request',
  'speak_start',
  'synthesis_start',
  'speech_start',
  'segment_start',
  'playback_start',
  'envelope',
  'visemes',
  'sentence_end',
  'segment_end',
  'speak_done',
  'speech_end',
  'state',
  'tick',
  'health',
  'operator_status',
  'emotion',
  'look',
  'visibility',
  'model_changed',
  'emotion_clear',
  'clear_emotion',
  'log',
  'sample_params',
  'control',
  'FILLER_TRIGGER',
  'BARGE_IN',
  'STATE_THINKING',
  'THINKING_END',
  'settings',
  'stage_sync',
  'baseline',
  'ack',
  'metrics',
  'memory_dirty',
  'memory_snapshot',
])
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
type Envelope = Record<string, unknown> & { type: string; seq: number; sentAt: number; t_server: number }
function decodeEnvelope(value: unknown): Envelope {
  if (
    !record(value) || typeof value.type !== 'string' ||
    !Number.isSafeInteger(value.seq) ||
    Number(value.seq) < 1 ||
    !Number.isFinite(value.sentAt) ||
    !Number.isFinite(value.t_server)
  )
    throw new Error('invalid wire clock')
  return value as Envelope
}
const validMood = (value: unknown) =>
  record(value) &&
  typeof value.valence === 'number' && value.valence >= -1 && value.valence <= 1 &&
  typeof value.arousal === 'number' && value.arousal >= 0 && value.arousal <= 1

/** Registered payloads are decoded after consuming the connection sequence. */
function decodePayload(value: Envelope): ServerFrame | null {
  if (!names.has(value.type)) {
    console.debug('wire.unknown')
    return null
  }
  if (value.type === 'operator_status' && !isOperatorStatus(value)) throw new Error('invalid operator status')
  if (value.type === 'health' && value.danmakuState !== undefined && !isInputState(value.danmakuState))
    throw new Error('invalid danmaku state')
  if (value.type === 'speak_done' && value.captionOnly !== undefined &&
    (typeof value.captionOnly !== 'boolean' ||
      (value.captionOnly && (value.ok !== false || value.cancelled !== false || value.firstAudioMs !== null))))
    throw new Error('invalid caption fallback')
  if (value.type === 'control') {
    if (
      typeof value.id !== 'string' ||
      !(emotionTags as readonly string[]).includes(String(value.emotion_tag)) ||
      !['camera', 'danmaku_box', 'secondary_monitor', 'idle'].includes(String(value.gaze_target)) ||
      !validMood(value) ||
      !validMood(value.mood_baseline) ||
      !Number.isFinite(value.half_life_ms) || Number(value.half_life_ms) <= 0
    )
      throw new Error('invalid control frame')
    for (const key of ['text_chunk', 'reasoning_chunk'])
      if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('invalid delta')
    if (value.text_chunk !== undefined && value.reasoning_chunk !== undefined)
      throw new Error('mixed private/public delta')
  }
  if (
    (value.type === 'playback_start' || value.type === 'speech_end') &&
    (typeof value.id !== 'string' || !Number.isFinite(value.ts))
  )
    throw new Error('invalid playback clock')
  if (
    value.type === 'playback_start' &&
    ((value.emotion !== undefined && !(emotionTags as readonly string[]).includes(String(value.emotion))) ||
      (value.index !== undefined && (!Number.isSafeInteger(value.index) || Number(value.index) < 0)))
  )
    throw new Error('invalid playback metadata')
  if (value.type === 'envelope') {
    if (
      (value.filler !== undefined && typeof value.filler !== 'boolean') ||
      !Array.isArray(value.frames) ||
      value.frames.length > 2048 ||
      value.frames.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) ||
      !Number.isFinite(value.ts) ||
      !Number.isFinite(value.hopMs) || Number(value.hopMs) <= 0
    )
      throw new Error('invalid envelope')
    if (
      value.high !== undefined &&
      (!Array.isArray(value.high) ||
        value.high.length !== value.frames.length ||
        value.high.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1))
    )
      throw new Error('invalid envelope high')
    if (
      value.frameTimes !== undefined &&
      (!Array.isArray(value.frameTimes) ||
        value.frameTimes.length !== value.frames.length ||
        value.frameTimes.some(x => !Number.isFinite(x)))
    )
      throw new Error('invalid frameTimes')
  }
  if (value.type === 'baseline' && !validMood(value.mood_baseline)) throw new Error('invalid baseline')
  if (
    value.type === 'settings' &&
    (!record(value.settings) ||
      !validMood(value.settings.mood_baseline) ||
      !record(value.tuning) ||
      !Array.isArray(value.models) ||
      !Array.isArray(value.voices))
  )
    throw new Error('invalid settings')
  if (value.type === 'stage_sync') {
    if (value.viewport !== undefined) {
      const viewport = parseViewportData(value.viewport)
      if (viewport === null) throw new Error('invalid stage viewport')
      value.viewport = viewport
    }
    if (value.calibration !== undefined) {
      const calibration = parseCalibrationData(value.calibration)
      if (calibration === null) throw new Error('invalid stage calibration')
      value.calibration = calibration
    }
    if (value.modelUrl !== undefined && value.modelUrl !== '' && (typeof value.modelUrl !== 'string' || decodeModelPath(value.modelUrl) === null))
      throw new Error('invalid stage modelUrl')
  }
  if (
    value.type === 'visemes' &&
    ((typeof value.id !== 'string' && typeof value.id !== 'number') ||
      !Array.isArray(value.frames) ||
      value.frames.length > 512 ||
      value.frames.some(frame =>
        !Array.isArray(frame) || frame.length !== 2 || !Number.isFinite(frame[0]) || !visemeIds.has(frame[1])
      ))
  )
    throw new Error('invalid visemes')
  return value as unknown as ServerFrame
}
export class BypassClient {
  private socket: WebSocket | null = null
  private retry = 0
  private timer = 0
  private last = 0
  private seq = 0
  private stopped = false
  private revoked = new Map<string, ServerPayloads['BARGE_IN']['reason']>()
  private watchdog = 0
  private pendingToken: string | null = null
  private sessionToken: string | null = null
  private starting = false
  constructor(
    private readonly bus: Bus,
    readonly operator: boolean,
    private readonly obsSource = false
  ) {
    if (this.operator) {
      this.sessionToken = this.readStoredSession()
    }
  }
  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }
  authHeaders(): Record<string, string> {
    if (this.operator && this.sessionToken !== null) return { Authorization: `Bearer ${this.sessionToken}` }
    return {}
  }
  async start(): Promise<void> {
    if (this.stopped || this.starting || this.socket !== null) return
    this.starting = true
    try {
      if (this.operator && this.sessionToken === null) {
        const stored = this.readStoredSession()
        if (stored !== null) this.sessionToken = stored
      }
      if (this.operator && location.hash.length > 1) {
        const fragment = location.hash.slice(1)
        history.replaceState(null, '', location.pathname + location.search)
        this.pendingToken = decodeURIComponent(fragment)
      }
      await this.exchangeSession()
    } catch (error) {
      if (!this.stopped) this.bus.emit('resource_error', { code: 'ws_down', message: String(error) })
      return
    } finally {
      this.starting = false
    }
    if (this.stopped) return
    this.connect()
    this.ensureWatchdog()
  }
  private readStoredSession(): string | null {
    try {
      const raw = localStorage.getItem(OPERATOR_SESSION_KEY)
      const value = raw?.trim() || null
      if (value === null) return null
      if (!SESSION_TOKEN_PATTERN.test(value)) {
        localStorage.removeItem(OPERATOR_SESSION_KEY)
        return null
      }
      return value
    } catch {
      return null
    }
  }
  private clearStoredSession(expectedToken: string | null): void {
    if (this.sessionToken === expectedToken) this.sessionToken = null
    if (expectedToken === null) return
    try {
      if (localStorage.getItem(OPERATOR_SESSION_KEY) === expectedToken) {
        localStorage.removeItem(OPERATOR_SESSION_KEY)
      }
    } catch {}
  }
  private async probeStoredSession(token: string | null = this.sessionToken): Promise<'valid' | 'invalid' | 'error'> {
    try {
      const response = await fetch('/metrics', {
        ...(token !== null ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        credentials: 'omit',
        redirect: 'error',
      })
      if (response.ok) return 'valid'
      if (response.status === 403) return 'invalid'
      return 'error'
    } catch {
      return 'error'
    }
  }
  private async exchangeSession(): Promise<void> {
    if (this.pendingToken === null) return
    const response = await fetch('/session', {
      method: 'POST', body: this.pendingToken, credentials: 'omit', redirect: 'error',
    })
    if (this.stopped) return
    if (response.ok || response.status === 403) this.pendingToken = null
    if (response.status === 403) {
      const latestStored = this.readStoredSession()
      if (latestStored !== null && latestStored !== this.sessionToken) this.sessionToken = latestStored
      const candidate = this.sessionToken
      if (candidate !== null) {
        const probe = await this.probeStoredSession(candidate)
        if (this.stopped) return
        if (probe === 'valid') return
        if (probe === 'invalid') {
          const currentStored = this.readStoredSession()
          if (currentStored !== null && currentStored !== candidate) {
            this.sessionToken = currentStored
            return
          }
          this.clearStoredSession(candidate)
          throw new Error('操作员会话已失效，请重新打开操作员入口。')
        }
        throw new Error('操作员会话校验失败，请点击重连。')
      }
    }
    if (!response.ok) {
      const action = response.status === 403 ? '请重新打开操作员入口' : '请点击重连'
      throw new Error(`操作员会话建立失败（HTTP ${response.status}），${action}。`)
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new Error('操作员会话响应无效，请重新打开操作员入口。')
    }
    const token = record(data) && typeof data.sessionToken === 'string' ? data.sessionToken.trim() : ''
    if (!SESSION_TOKEN_PATTERN.test(token))
      throw new Error('操作员会话响应无效，请重新打开操作员入口。')
    if (this.stopped) return
    this.sessionToken = token
    try {
      localStorage.setItem(OPERATOR_SESSION_KEY, this.sessionToken)
    } catch {}
  }
  private ensureWatchdog(): void {
    if (this.watchdog !== 0) return
    this.watchdog = window.setInterval(() => {
      if (
        this.socket !== null &&
        (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) &&
        performance.now() - this.last > timing.wsSilenceMs
      )
        this.socket.close()
    }, 500)
  }
  private connect(): void {
    const role = this.operator ? 'operator' : this.obsSource ? 'stage&source=obs' : 'stage'
    const url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?role=${role}`
    const socket = this.operator && this.sessionToken !== null
      ? new WebSocket(url, ['vtuber.v1', `vtuber-session.${this.sessionToken}`])
      : new WebSocket(url)
    this.socket = socket
    this.seq = 0
    this.last = performance.now()
    let opened = false
    socket.onopen = () => {
      if (socket !== this.socket) return
      opened = true
      this.retry = 0
      this.bus.emit('connection', { connected: true, operator: this.operator })
    }
    socket.onmessage = message => {
      if (socket !== this.socket) return
      try {
        const envelope = decodeEnvelope(JSON.parse(message.data))
        if (this.seq && envelope.seq !== this.seq + 1) {
          console.debug('wire.seq_gap', this.seq, envelope.seq)
          socket.close()
          return
        }
        this.seq = envelope.seq
        this.last = performance.now()
        const frame = decodePayload(envelope)
        if (frame === null) return
        if (
          'id' in frame &&
          this.revoked.has(String(frame.id)) &&
          frame.type !== 'BARGE_IN' &&
          frame.type !== 'speak_done' &&
          !(frame.type === 'metrics' && this.revoked.get(frame.id) === 'safety')
        )
          return
        if (frame.type === 'BARGE_IN') {
          this.revoked.set(frame.id, frame.reason)
          if (this.revoked.size > 128) this.revoked.delete(this.revoked.keys().next().value!)
        }
        if (frame.type === 'control') {
          if (frame.text_chunk !== undefined) this.bus.emit('text', { id: frame.id, delta: frame.text_chunk })
          if (this.operator && frame.reasoning_chunk !== undefined)
            this.bus.emit('reasoning', { id: frame.id, delta: frame.reasoning_chunk })
          this.bus.emit('gaze', { target: frame.gaze_target })
        }
        if (frame.type === 'playback_start' || frame.type === 'speech_end') {
          const at = performance.now() + frame.ts - frame.t_server + initial.envelopeBufferMs
          this.bus.emit(frame.type, { ...frame, at })
          return
        }
        if (!this.operator && (frame.type === 'memory_dirty' || frame.type === 'memory_snapshot' || frame.type === 'operator_status')) return
        this.bus.emit(frame.type, frame as ServerPayloads[typeof frame.type])
      } catch (error) {
        console.debug('wire.invalid', String(error))
      }
    }
    socket.onclose = () => {
      if (socket !== this.socket) return
      this.bus.emit('connection', { connected: false, operator: this.operator })
      if (this.stopped) return
      const scheduleReconnect = () => {
        if (this.stopped || socket !== this.socket) return
        this.timer = window.setTimeout(
          () => this.connect(),
          Math.min(initial.reconnectCapMs, initial.reconnectBaseMs * 2 ** this.retry++)
        )
      }
      if (this.operator && !opened) {
        const usedToken = this.sessionToken
        const latestStored = this.readStoredSession()
        if (latestStored !== null && latestStored !== usedToken) {
          this.sessionToken = latestStored
          scheduleReconnect()
          return
        }
        void this.probeStoredSession(usedToken).then(probe => {
          if (this.stopped || socket !== this.socket) return
          if (probe === 'invalid') {
            const currentStored = this.readStoredSession()
            if (currentStored !== null && currentStored !== usedToken) {
              this.sessionToken = currentStored
              scheduleReconnect()
              return
            }
            this.clearStoredSession(usedToken)
            this.bus.emit('resource_error', { code: 'ws_down', message: '操作员会话已失效，请重新打开操作员入口。' })
            return
          }
          scheduleReconnect()
        })
        return
      }
      scheduleReconnect()
    }
    socket.onerror = () => {
      if (socket === this.socket) socket.close()
    }
  }
  send(frame: ClientFrame): void {
    if (this.socket !== null && this.socket.readyState === WebSocket.OPEN && this.operator)
      this.socket.send(JSON.stringify(frame))
  }
  reconnect(): void {
    if (this.stopped) return
    clearTimeout(this.timer)
    this.retry = 0
    if (this.operator) {
      const stored = this.readStoredSession()
      if (stored !== null) this.sessionToken = stored
    }
    if (this.socket === null) {
      void this.start()
      return
    }
    this.ensureWatchdog()
    if (this.socket.readyState === WebSocket.CLOSING) {
      this.connect()
      this.bus.emit('connection', { connected: false, operator: this.operator })
    } else if (this.socket.readyState === WebSocket.CLOSED) this.connect()
    else this.socket.close()
  }
  close(): void {
    this.stopped = true
    clearTimeout(this.timer)
    clearInterval(this.watchdog)
    if (this.socket !== null) this.socket.close()
  }
}
