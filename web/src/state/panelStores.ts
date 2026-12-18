import type { AstraCommand, AstraStatus, DanmakuSource, LiveDanmakuSource, Thinking as ThinkingMode, ViewportState } from '../../../contracts/index'
import type { StageModel } from '../bus'
import { loadStoredViewport, type Calibration } from '../calibration'
import { SettingsDraft, settingsWrite, trackRequest, type ModelSwitchResult, type PanelContext } from '../panels/shared'
import type { AckState } from '../ui/primitives'

export const VIEWPORT_PRESETS: readonly { id: string; label: string; value: ViewportState }[] = [
  { id: 'full', label: '全身', value: { panX: 0, panY: 0, zoom: 1 } },
  { id: 'half', label: '半身', value: { panX: 0, panY: 340, zoom: 1.85 } },
  { id: 'closeup', label: '特写', value: { panX: 0, panY: 620, zoom: 2.6 } },
  { id: 'reset', label: '回中', value: { panX: 0, panY: 0, zoom: 1 } },
]

export const PAN_LIMIT = 2000
export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 5
export const STAGE_REF_HEIGHT = 1080
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

export interface ViewportSnapshot {
  readonly viewport: ViewportState
  readonly readout: string
}

export class ViewportStore {
  private snapshot: ViewportSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>

  constructor(private readonly ctx: PanelContext) {
    let initial: ViewportState = { panX: 0, panY: 0, zoom: 1 }
    if (ctx.stageState.viewport !== undefined) {
      initial = { ...ctx.stageState.viewport }
    } else {
      const stored = loadStoredViewport(ctx.cfg.modelId)
      if (stored !== null) initial = stored
    }
    this.snapshot = this.makeSnapshot(initial)

    this.unsubs = [
      ctx.bus.on('viewport', vp => {
        if (vp.modelId !== undefined && ctx.cfg.modelId !== 'default' && vp.modelId !== ctx.cfg.modelId) return
        const cur = this.snapshot.viewport
        if (vp.panX === cur.panX && vp.panY === cur.panY && vp.zoom === cur.zoom) return
        this.setViewport({ panX: vp.panX, panY: vp.panY, zoom: vp.zoom })
      }),
      ctx.bus.on('load_model', ({ url }) => {
        const next = ctx.stageState.viewport
          ? { ...ctx.stageState.viewport }
          : (loadStoredViewport(url) ?? { panX: 0, panY: 0, zoom: 1 })
        this.setViewport(next)
      }),
    ]
  }

  getSnapshot = (): ViewportSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  commit = (next: ViewportState): void => {
    const clean: ViewportState = {
      panX: Math.round(clamp(next.panX, -PAN_LIMIT, PAN_LIMIT)),
      panY: Math.round(clamp(next.panY, -PAN_LIMIT, PAN_LIMIT)),
      zoom: Math.round(clamp(next.zoom, MIN_ZOOM, MAX_ZOOM) * 100) / 100,
    }
    this.setViewport(clean)
    this.ctx.bus.emit('viewport', { ...clean, modelId: this.ctx.cfg.modelId })
  }

  dispose(): void {
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private makeSnapshot(viewport: ViewportState): ViewportSnapshot {
    return {
      viewport,
      readout: `X ${Math.round(viewport.panX)} · Y ${Math.round(viewport.panY)} · ${Math.round(viewport.zoom * 100)}%`,
    }
  }

  private setViewport(viewport: ViewportState): void {
    this.snapshot = this.makeSnapshot(viewport)
    for (const listener of this.listeners) listener()
  }
}

export interface ModelSnapshot {
  readonly modelUrl: string
  readonly kernelModelUrl: string
  readonly stageModel: StageModel | null
  readonly loadingModel: boolean
  readonly modelAck: AckState | null
  readonly persona: string
  readonly personaChars: number
  readonly valence: number
  readonly arousal: number
  readonly savePersonaDisabled: boolean
  readonly saveMoodDisabled: boolean
  readonly panelAck: AckState | null
}

export class ModelStore {
  private snapshot: ModelSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>
  private readonly moodDraft = new SettingsDraft<'valence' | 'arousal'>()
  private readonly panelRequests = new Set<string>()
  private personaRequest: { id: string; editSeq: number } | null = null
  private personaDirty = false
  private personaEditSeq = 0
  private modelUrlDirty = false
  private lastRequestedUrl = ''
  private loadFailed = false

  constructor(private readonly ctx: PanelContext) {
    const initialPersona = ctx.confirmed?.settings.persona ?? ''
    const initialBaseline =
      ctx.confirmed === null
        ? { valence: 0, arousal: 0.2 }
        : { ...ctx.confirmed.settings.mood_baseline }
    const waiting = !ctx.connected || ctx.confirmed === null
    this.snapshot = {
      modelUrl: ctx.stageState.modelUrl ?? '',
      kernelModelUrl: '',
      stageModel: ctx.stageModel ?? null,
      loadingModel: false,
      modelAck: null,
      persona: initialPersona,
      personaChars: Array.from(initialPersona).length,
      valence: initialBaseline.valence,
      arousal: initialBaseline.arousal,
      savePersonaDisabled: waiting,
      saveMoodDisabled: waiting,
      panelAck: null,
    }

    this.unsubs = [
      ctx.bus.on('connection', e => {
        if (!e.connected) {
          this.moodDraft.disconnect()
          this.personaRequest = null
        }
        this.syncButtons()
      }),
      ctx.bus.on('settings', () => {
        this.syncSettings(false)
        this.syncButtons()
      }),
      ctx.bus.on('ack', e => {
        if (this.panelRequests.has(e.requestId)) {
          this.patch({
            panelAck: {
              tone: e.ok ? 'ok' : 'err',
              text: `${e.ok ? '已确认' : '已拒绝'} · rev ${e.revision} · ${e.message}`,
            },
          })
        }
        if (this.personaRequest !== null && this.personaRequest.id === e.requestId) {
          const { editSeq } = this.personaRequest
          this.personaRequest = null
          this.syncButtons()
          if (e.ok && this.personaEditSeq === editSeq) {
            this.personaDirty = false
            this.syncPersona(true)
          }
          return
        }
        if (this.moodDraft.acknowledge(e.requestId, e.ok, e.revision)) {
          this.syncButtons()
          this.syncBaseline()
        }
      }),
      ctx.bus.on('load_model', ({ url }) => {
        // A rollback mounts the previous model before the pending command returns its error.
        if (!this.modelUrlDirty && !this.snapshot.loadingModel) this.followModel(url)
      }),
      ctx.bus.on('stage_sync', ({ modelUrl }) => {
        if (modelUrl === undefined) return
        if (modelUrl && modelUrl === this.lastRequestedUrl) this.modelUrlDirty = false
        if (!this.modelUrlDirty) this.followModel(modelUrl, true)
        else this.patch({ kernelModelUrl: modelUrl })
      }),
      ctx.bus.on('stage_model', stageModel => {
        // A fresh host result resolves a load error, never a rejected write.
        const recovered = this.loadFailed && !stageModel?.failedUrl && stageModel?.renderedUrl === this.lastRequestedUrl
        if (recovered) this.loadFailed = false
        this.patch({ stageModel, ...(recovered && { modelAck: null }) })
      }),
    ]
  }

  getSnapshot = (): ModelSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setModelUrl = (value: string): void => {
    this.modelUrlDirty = true
    // An edit invalidates the pending receipt even if the user later retypes the same URL.
    this.lastRequestedUrl = ''
    this.patch({ modelUrl: value, modelAck: null })
  }

  loadModel = (): void => {
    const url = this.snapshot.modelUrl.trim()
    if (!url || this.snapshot.loadingModel) return
    this.lastRequestedUrl = url
    this.loadFailed = false
    if (!this.ctx.switchModel) {
      this.modelUrlDirty = false
      this.ctx.bus.emit('load_model', { url })
      return
    }
    this.patch({
      loadingModel: true,
      modelAck: { tone: 'pending', text: '正在校验并加载模型…' },
    })
    const finish = ({ ok, message, loadFailed }: ModelSwitchResult) => {
      if (this.lastRequestedUrl !== url) return this.patch({ loadingModel: false })
      this.loadFailed = loadFailed === true
      if (ok) this.modelUrlDirty = false
      this.patch({ loadingModel: false, modelAck: { tone: ok ? 'ok' : 'err', text: message } })
    }
    void this.ctx.switchModel(url).then(finish, error =>
      finish({ ok: false, message: error instanceof Error ? error.message : String(error) })
    )
  }

  setPersona = (value: string): void => {
    this.personaDirty = true
    this.personaEditSeq++
    const chars = Array.from(value)
    const clipped = chars.length > 3000 ? chars.slice(0, 3000).join('') : value
    this.patch({ persona: clipped, personaChars: Math.min(chars.length, 3000) })
  }

  setValence = (value: number): void => {
    this.moodDraft.edit('valence')
    this.patch({ valence: value })
  }

  setArousal = (value: number): void => {
    this.moodDraft.edit('arousal')
    this.patch({ arousal: value })
  }

  savePersona = (): void => {
    if (this.personaRequest !== null) return
    const id = settingsWrite(this.ctx, { persona: this.snapshot.persona })
    if (id !== null) {
      this.personaRequest = { id, editSeq: this.personaEditSeq }
      trackRequest(this.panelRequests, id)
      this.syncButtons()
    }
  }

  saveMood = (): void => {
    if (this.ctx.connected && !this.moodDraft.pending && this.ctx.confirmed !== null) {
      const requestId = crypto.randomUUID()
      this.moodDraft.submit(requestId, this.ctx.confirmed.settings.revision)
      trackRequest(this.panelRequests, requestId)
      this.syncButtons()
      this.ctx.client.send({
        type: 'MOOD_SET',
        op: 'write',
        requestId,
        revision: this.ctx.confirmed.settings.revision,
        mood_baseline: { valence: this.snapshot.valence, arousal: this.snapshot.arousal },
      })
    }
  }

  dispose(): void {
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private syncButtons(): void {
    const waiting = !this.ctx.connected || this.ctx.confirmed === null
    this.patch({
      savePersonaDisabled: waiting || this.personaRequest !== null,
      saveMoodDisabled: waiting || this.moodDraft.pending,
    })
  }

  private syncPersona(force = false): void {
    if (this.ctx.confirmed === null) return
    if (force || !this.personaDirty) {
      const text = this.ctx.confirmed.settings.persona
      this.personaDirty = false
      this.patch({ persona: text, personaChars: Array.from(text).length })
    }
  }

  private followModel(modelUrl: string, fromKernel = false): void {
    const changed = modelUrl !== this.snapshot.modelUrl.trim()
    if (changed) this.lastRequestedUrl = ''
    this.patch({
      modelUrl,
      ...(fromKernel && { kernelModelUrl: modelUrl }),
      ...(changed && { modelAck: null }),
    })
  }

  private syncBaseline(): void {
    if (this.ctx.confirmed === null) return
    const next: { valence?: number; arousal?: number } = {}
    if (!this.moodDraft.dirty('valence')) next.valence = this.ctx.confirmed.settings.mood_baseline.valence
    if (!this.moodDraft.dirty('arousal')) next.arousal = this.ctx.confirmed.settings.mood_baseline.arousal
    if (Object.keys(next).length) this.patch(next)
  }

  private syncSettings(forcePersona = false): void {
    this.syncPersona(forcePersona)
    this.syncBaseline()
  }

  private patch(partial: Partial<ModelSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial }
    for (const listener of this.listeners) listener()
  }
}

export const SOURCE_NAMES: Record<DanmakuSource, string> = {
  web: 'Web 直连',
  blivechat: 'BliveChat 身份码',
  replay: '离线回放',
}

function isSafeLocalBliveUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const { protocol, hostname, pathname, search, hash, username, password } = new URL(url)
    return (
      (protocol === 'http:' || protocol === 'https:') &&
      (hostname === '127.0.0.1' || hostname === 'localhost') &&
      (pathname === '/' || pathname === '') &&
      search === '' &&
      hash === '' &&
      username === '' &&
      password === ''
    )
  } catch {
    return false
  }
}

export interface RoutingSnapshot {
  readonly astra?: AstraStatus
  readonly astraBusy?: boolean
  readonly astraAck?: AckState
  readonly activeSource: DanmakuSource
  readonly sourceStatus: string
  readonly webDisabled: boolean
  readonly bliveDisabled: boolean
  readonly sourceAck: AckState | null
  readonly hostState: 'stopped' | 'starting' | 'running' | 'stopping' | 'external' | 'error'
  readonly hostStatus: string
  readonly startBliveDisabled: boolean
  readonly stopBliveDisabled: boolean
  readonly openBliveDisabled: boolean
  readonly hostAck: AckState | null
  readonly engineInfo: string
  readonly voices: readonly string[]
  readonly voice: string
  readonly temperature: number
  readonly topP: number
  readonly saveSamplingDisabled: boolean
  readonly previewDisabled: boolean
  readonly samplingAck: AckState | null
  readonly idleEnabled: boolean
  readonly idleInterval: number
  readonly streamTopic: string
  readonly streamActivity: string
  readonly saveIdleDisabled: boolean
  readonly idleAck: AckState | null
}

// A dropped operator socket loses the ACK, not necessarily the room or host.
const interruptedAck: AckState = { tone: 'idle', text: '控制台连接中断，等待内核同步最新状态。' }

export class RoutingStore {
  private snapshot!: RoutingSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>
  private pendingSwitchId: string | null = null
  private pendingHostReqId: string | null = null
  private pendingAstraId: string | null = null
  private latestHealthSource: DanmakuSource | undefined
  private readonly samplingDraft = new SettingsDraft<'voice' | 'temperature' | 'top_p'>()
  private readonly idleDraft = new SettingsDraft<'enabled' | 'interval' | 'streamTopic' | 'streamActivity'>()
  private readonly samplingAckRequests = new Set<string>()
  private readonly idleAckRequests = new Set<string>()

  constructor(private readonly ctx: PanelContext) {
    this.snapshot = {
      activeSource: 'web',
      sourceStatus: '正在等待内核推送输入源状态…',
      webDisabled: true,
      bliveDisabled: true,
      sourceAck: null,
      hostState: 'stopped',
      hostStatus: 'BliveChat 服务：等待内核推送状态…',
      startBliveDisabled: true,
      stopBliveDisabled: true,
      openBliveDisabled: true,
      hostAck: null,
      engineInfo: '正在等待内核推送配置…',
      voices: [],
      voice: '',
      temperature: 0.7,
      topP: 0.95,
      saveSamplingDisabled: true,
      previewDisabled: true,
      samplingAck: null,
      idleEnabled: false,
      idleInterval: 75,
      streamTopic: '',
      streamActivity: '',
      saveIdleDisabled: true,
      idleAck: null,
    }
    this.sync(false)

    this.unsubs = [
      ctx.bus.on('operator_status', ({ astra, busy }) => {
        if (!astra && !this.snapshot.astra) return
        const previous = this.snapshot.astra
        if (previous && astra && previous.revision === astra.revision && previous.state === astra.state &&
            previous.issue === astra.issue && previous.runningModel === astra.runningModel && previous.login === astra.login &&
            previous.enabled === astra.enabled && previous.model === astra.model &&
            this.snapshot.astraBusy === busy) return
        this.snapshot = { ...this.snapshot, astra, astraBusy: busy }
        this.emit()
      }),
      ctx.bus.on('settings', e => {
        this.latestHealthSource = e.danmakuSource ?? this.latestHealthSource
        const { sourceAck, hostAck } = this.snapshot
        if (sourceAck === interruptedAck || hostAck === interruptedAck) {
          this.snapshot = {
            ...this.snapshot,
            sourceAck: sourceAck === interruptedAck ? null : sourceAck,
            hostAck: hostAck === interruptedAck ? null : hostAck,
          }
        }
        this.sync()
      }),
      ctx.bus.on('health', e => {
        if (e.danmakuSource !== undefined) {
          this.latestHealthSource = e.danmakuSource
          this.sync()
        }
      }),
      ctx.bus.on('connection', e => {
        if (!e.connected) {
          this.latestHealthSource = undefined
          const extra: { sourceAck?: AckState; hostAck?: AckState } = {}
          if (this.pendingSwitchId !== null) {
            extra.sourceAck = interruptedAck
          }
          if (this.pendingHostReqId !== null) {
            extra.hostAck = interruptedAck
          }
          this.pendingSwitchId = null
          this.pendingHostReqId = null
          this.pendingAstraId = null
          this.snapshot = { ...this.snapshot, astra: undefined, astraAck: undefined }
          this.samplingDraft.disconnect()
          this.idleDraft.disconnect()
          if (Object.keys(extra).length) this.snapshot = { ...this.snapshot, ...extra }
        }
        this.sync()
      }),
      ctx.bus.on('ack', e => {
        if (e.requestId === this.pendingAstraId) {
          this.pendingAstraId = null
          this.snapshot = { ...this.snapshot, astraAck: { tone: e.ok ? 'ok' : 'err', text: e.message } }
          this.emit()
          return
        }
        if (this.samplingAckRequests.has(e.requestId)) {
          this.snapshot = {
            ...this.snapshot,
            samplingAck: {
              tone: e.ok ? 'ok' : 'err',
              text: `${e.ok ? '已确认' : '已拒绝'} · rev ${e.revision} · ${e.message}`,
            },
          }
        }
        if (this.idleAckRequests.has(e.requestId)) {
          this.snapshot = {
            ...this.snapshot,
            idleAck: {
              tone: e.ok ? 'ok' : 'err',
              text: `${e.ok ? '已确认' : '已拒绝'} · rev ${e.revision} · ${e.message}`,
            },
          }
        }
        if (this.pendingSwitchId !== null && e.requestId === this.pendingSwitchId) {
          this.pendingSwitchId = null
          this.snapshot = {
            ...this.snapshot,
            sourceAck: { tone: e.ok ? 'ok' : 'err', text: `${e.ok ? '已确认' : '已拒绝'} · ${e.message}` },
          }
          this.sync()
        } else if (this.pendingHostReqId !== null && e.requestId === this.pendingHostReqId) {
          this.pendingHostReqId = null
          this.snapshot = {
            ...this.snapshot,
            hostAck: { tone: e.ok ? 'ok' : 'err', text: `${e.ok ? '已确认' : '已拒绝'} · ${e.message}` },
          }
          this.sync()
        } else if (
          this.samplingDraft.acknowledge(e.requestId, e.ok, e.revision) ||
          this.idleDraft.acknowledge(e.requestId, e.ok, e.revision)
        ) {
          this.sync()
        } else if (this.samplingAckRequests.has(e.requestId) || this.idleAckRequests.has(e.requestId)) {
          this.emit()
        }
      }),
    ]
  }

  getSnapshot = (): RoutingSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  switchSource = (source: LiveDanmakuSource): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.pendingSwitchId !== null) return
    const requestId = crypto.randomUUID()
    this.pendingSwitchId = requestId
    this.snapshot = {
      ...this.snapshot,
      sourceAck: { tone: 'pending', text: `正在切换至${SOURCE_NAMES[source]}…` },
    }
    this.sync()
    this.ctx.client.send({ type: 'DANMAKU_SOURCE_SET', requestId, source })
  }

  controlAstra = (command: AstraCommand): void => {
    const status = this.snapshot.astra
    if (!status || !this.ctx.connected || this.pendingAstraId) return
    const requestId = this.pendingAstraId = crypto.randomUUID()
    this.snapshot = { ...this.snapshot, astraAck: { tone: 'pending', text: '正在提交…' } }
    this.emit()
    this.ctx.client.send({ type: 'ASTRA_SET', requestId, revision: status.revision, ...command })
  }

  controlHost = (action: 'start' | 'stop'): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.pendingHostReqId !== null) return
    const requestId = crypto.randomUUID()
    this.pendingHostReqId = requestId
    this.snapshot = {
      ...this.snapshot,
      hostAck: { tone: 'pending', text: action === 'start' ? '正在启动 BliveChat…' : '正在停止 BliveChat…' },
    }
    this.sync()
    this.ctx.client.send({ type: 'BLIVECHAT_HOST_SET', requestId, action })
  }

  openBlivePage = (): void => {
    const url = this.ctx.confirmed?.blivechatHost?.url
    if (!url || !isSafeLocalBliveUrl(url) || typeof window === 'undefined' || typeof window.open !== 'function') return
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  setVoice = (value: string): void => {
    this.samplingDraft.edit('voice')
    this.snapshot = {
      ...this.snapshot,
      voice: value,
      previewDisabled:
        !this.ctx.connected || this.ctx.confirmed === null || !this.ctx.confirmed.voices.includes(value),
    }
    this.emit()
  }

  setTemperature = (value: number): void => {
    this.samplingDraft.edit('temperature')
    this.snapshot = { ...this.snapshot, temperature: value }
    this.emit()
  }

  setTopP = (value: number): void => {
    this.samplingDraft.edit('top_p')
    this.snapshot = { ...this.snapshot, topP: value }
    this.emit()
  }

  saveSampling = (): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.samplingDraft.pending) return
    const patch = {
      ...(this.samplingDraft.dirty('temperature') && { temperature: this.snapshot.temperature }),
      ...(this.samplingDraft.dirty('top_p') && { top_p: this.snapshot.topP }),
      ...(this.samplingDraft.dirty('voice') && { voice: this.snapshot.voice }),
    }
    if (!Object.keys(patch).length) return
    const id = settingsWrite(this.ctx, patch)
    trackRequest(this.samplingAckRequests, id)
    this.samplingDraft.submit(id, this.ctx.confirmed.settings.revision)
    this.sync()
  }

  previewVoice = (): void => {
    if (!this.ctx.connected || !this.ctx.confirmed?.voices.includes(this.snapshot.voice)) return
    const requestId = crypto.randomUUID()
    trackRequest(this.samplingAckRequests, requestId)
    this.ctx.client.send({ type: 'PREVIEW', requestId, voice: this.snapshot.voice })
  }

  setIdleEnabled = (checked: boolean): void => {
    this.idleDraft.edit('enabled')
    this.snapshot = { ...this.snapshot, idleEnabled: checked }
    this.emit()
  }

  setIdleInterval = (value: number): void => {
    this.idleDraft.edit('interval')
    this.snapshot = { ...this.snapshot, idleInterval: value }
    this.emit()
  }

  setStreamInfo = (key: 'streamTopic' | 'streamActivity', value: string): void => {
    this.idleDraft.edit(key)
    this.snapshot = { ...this.snapshot, [key]: value.replace(/\p{Cc}+/gu, ' ') }
    this.emit()
  }

  saveIdle = (): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.idleDraft.pending) return
    const patch = {
      ...(this.idleDraft.dirty('enabled') && { idleTalkEnabled: this.snapshot.idleEnabled }),
      ...(this.idleDraft.dirty('interval') && { idleTalkIntervalSec: this.snapshot.idleInterval }),
      ...(this.idleDraft.dirty('streamTopic') && { streamTopic: this.snapshot.streamTopic }),
      ...(this.idleDraft.dirty('streamActivity') && { streamActivity: this.snapshot.streamActivity }),
    }
    if (!Object.keys(patch).length) return
    const id = settingsWrite(this.ctx, patch)
    trackRequest(this.idleAckRequests, id)
    this.idleDraft.submit(id, this.ctx.confirmed.settings.revision)
    this.sync()
  }

  dispose(): void {
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private sync(notify = true): void {
    const confirmed = this.ctx.confirmed
    const waiting = !this.ctx.connected || confirmed === null
    let next: RoutingSnapshot = {
      ...this.snapshot,
      saveSamplingDisabled: waiting || this.samplingDraft.pending,
      saveIdleDisabled: waiting || this.idleDraft.pending,
    }

    if (confirmed === null) {
      next = {
        ...next,
        sourceStatus: '正在等待内核推送输入源状态…',
        webDisabled: true,
        bliveDisabled: true,
        hostStatus: 'BliveChat 服务：等待内核推送状态…',
        startBliveDisabled: true,
        stopBliveDisabled: true,
        openBliveDisabled: true,
        previewDisabled: true,
        engineInfo: '正在等待内核推送配置…',
      }
    } else {
      const active: DanmakuSource =
        this.latestHealthSource ?? confirmed.danmakuSource ?? confirmed.settings.danmakuSource ?? 'web'
      const available = Boolean(confirmed.blivechatAvailable)
      const busySource = !this.ctx.connected || this.pendingSwitchId !== null
      const replay = active === 'replay'
      const sourceStatus = replay
        ? '当前：离线回放（回放模式下不可热切换实时弹幕源）'
        : available
          ? `当前：${SOURCE_NAMES[active]}`
          : `当前：${SOURCE_NAMES[active]} · 未在配置中设置 blivechatConfig，身份码热切不可用`

      const host = confirmed.blivechatHost
      const state = host?.state ?? 'stopped'
      const busyHost =
        !this.ctx.connected || this.pendingHostReqId !== null || state === 'starting' || state === 'stopping'
      const errSuffix = host?.error ? `（${host.error}）` : ''
      let hostStatus: string
      if (replay) {
        hostStatus = 'BliveChat 服务：回放模式下不可启停'
      } else if (!host || (!host.available && state !== 'external')) {
        hostStatus = `BliveChat 服务：未配置或未找到本地 blivechat.exe${errSuffix}`
      } else if (state === 'starting') {
        hostStatus = 'BliveChat 服务：启动中…'
      } else if (state === 'stopping') {
        hostStatus = 'BliveChat 服务：停止中…'
      } else if (state === 'error') {
        hostStatus = `BliveChat 服务：无法确认受管进程已退出，请重试停止${errSuffix}`
      } else if (state === 'running') {
        const pidSuffix = host.pid ? ` · PID ${host.pid}` : ''
        hostStatus = `BliveChat 服务：运行中（受管，内核退出时自动关闭${pidSuffix}）`
      } else if (state === 'external') {
        hostStatus = `BliveChat 服务：检测到外部手动启动的实例（${host.url ?? ''}，退出不会强关）`
      } else {
        hostStatus = `BliveChat 服务：未运行${errSuffix}`
      }

      const selectedVoice = this.snapshot.voice
      if (!confirmed.voices.includes(selectedVoice)) this.samplingDraft.discard('voice')
      const resolvedVoice = this.samplingDraft.dirty('voice') ? selectedVoice : confirmed.settings.voice
      const tts = confirmed.ttsLabel ?? '本地 TTS'

      next = {
        ...next,
        activeSource: active,
        sourceStatus,
        webDisabled: busySource || replay || active === 'web',
        bliveDisabled: busySource || replay || !available || active === 'blivechat',
        hostState: state,
        hostStatus,
        startBliveDisabled: replay || busyHost || !host?.available || state !== 'stopped',
        stopBliveDisabled: replay || busyHost || !host?.managed || (state !== 'running' && state !== 'error'),
        openBliveDisabled: !isSafeLocalBliveUrl(host?.url) || (state !== 'running' && state !== 'external'),
        engineInfo: `LLM：${confirmed.models.join('、')}（只读） · TTS：${tts}`,
        voices: confirmed.voices,
        voice: resolvedVoice,
        previewDisabled: !this.ctx.connected || !confirmed.voices.includes(resolvedVoice),
        temperature: this.samplingDraft.dirty('temperature')
          ? this.snapshot.temperature
          : confirmed.settings.temperature,
        topP: this.samplingDraft.dirty('top_p') ? this.snapshot.topP : confirmed.settings.top_p,
        idleEnabled: this.idleDraft.dirty('enabled')
          ? this.snapshot.idleEnabled
          : Boolean(confirmed.settings.idleTalkEnabled),
        idleInterval: this.idleDraft.dirty('interval')
          ? this.snapshot.idleInterval
          : (confirmed.settings.idleTalkIntervalSec ?? 75),
        streamTopic: this.idleDraft.dirty('streamTopic') ? this.snapshot.streamTopic : (confirmed.settings.streamTopic ?? ''),
        streamActivity: this.idleDraft.dirty('streamActivity') ? this.snapshot.streamActivity : (confirmed.settings.streamActivity ?? ''),
      }
    }

    this.snapshot = next
    if (notify) this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export const IDLE_REASONING_PLACEHOLDER = '等待模型输出思考过程...'
export const NO_REASONING_PLACEHOLDER = '本轮未输出思考过程'

export interface ThinkingSnapshot {
  readonly thinking: ThinkingMode
  readonly longQuestionLow: boolean
  readonly saveDisabled: boolean
  readonly ack: AckState | null
  readonly reasoningText: string
  readonly hasReasoning: boolean
  readonly firstTokenMs: string
  readonly firstTextMs: string
  readonly reasoningTokens: string
  readonly cacheHitRate: string
}

export class ThinkingStore {
  private snapshot: ThinkingSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>
  private readonly draft = new SettingsDraft<'thinking' | 'longQuestionLow'>()
  private readonly requests = new Set<string>()
  private activeId = ''
  private hasReasoning = false

  constructor(private readonly ctx: PanelContext) {
    this.snapshot = {
      thinking: ctx.confirmed?.settings.thinking ?? 'disabled',
      longQuestionLow: ctx.confirmed?.settings.longQuestionLow ?? false,
      saveDisabled: true,
      ack: null,
      reasoningText: IDLE_REASONING_PLACEHOLDER,
      hasReasoning: false,
      firstTokenMs: '—',
      firstTextMs: '—',
      reasoningTokens: '—',
      cacheHitRate: '—',
    }
    this.restore(false)

    this.unsubs = [
      ctx.bus.on('STATE_THINKING', e => {
        if (this.activeId !== e.id) this.resetStream(e.id, IDLE_REASONING_PLACEHOLDER)
      }),
      ctx.bus.on('reasoning', e => {
        const fresh = this.activeId !== e.id || !this.hasReasoning
        if (fresh) {
          this.activeId = e.id
          this.hasReasoning = true
        }
        const base = fresh ? '' : this.snapshot.reasoningText
        this.patch({
          reasoningText: (base + e.delta).slice(-16384),
          hasReasoning: true,
        })
      }),
      ctx.bus.on('text', e => {
        if (this.activeId !== e.id || !this.hasReasoning) this.resetStream(e.id, NO_REASONING_PLACEHOLDER)
      }),
      ctx.bus.on('connection', e => {
        if (!e.connected) this.draft.disconnect()
        this.restore(false)
        this.resetStream('', IDLE_REASONING_PLACEHOLDER)
      }),
      ctx.bus.on('settings', () => this.restore()),
      ctx.bus.on('ack', e => {
        if (this.requests.has(e.requestId)) {
          this.snapshot = {
            ...this.snapshot,
            ack: {
              tone: e.ok ? 'ok' : 'err',
              text: `${e.ok ? '已确认' : '已拒绝'} · rev ${e.revision} · ${e.message}`,
            },
          }
        }
        if (this.draft.acknowledge(e.requestId, e.ok, e.revision)) {
          this.restore()
        } else if (this.requests.has(e.requestId)) {
          this.emit()
        }
      }),
      ctx.bus.on('metrics', e => {
        if (this.activeId !== e.id || !this.hasReasoning) {
          this.activeId = e.id
          this.hasReasoning = false
          this.snapshot = {
            ...this.snapshot,
            reasoningText: NO_REASONING_PLACEHOLDER,
            hasReasoning: false,
          }
        }
        this.patch({
          firstTokenMs: e.firstTokenMs === null ? '—' : `${Math.round(e.firstTokenMs)} ms`,
          firstTextMs: e.firstTextMs === null ? '—' : `${Math.round(e.firstTextMs)} ms`,
          reasoningTokens:
            e.usage === null || e.usage.reasoning_tokens === undefined
              ? '—'
              : String(e.usage.reasoning_tokens),
          cacheHitRate: e.cacheHitRate === null ? '—' : `${(e.cacheHitRate * 100).toFixed(1)}%`,
        })
      }),
    ]
  }

  getSnapshot = (): ThinkingSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setThinking = (value: ThinkingMode): void => {
    this.snapshot = { ...this.snapshot, thinking: value }
    this.edit('thinking')
  }

  setLongQuestionLow = (checked: boolean): void => {
    this.snapshot = { ...this.snapshot, longQuestionLow: checked }
    this.edit('longQuestionLow')
  }

  save = (): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.draft.pending) return
    const patch = this.changes()
    if (!Object.keys(patch).length) return
    const id = settingsWrite(this.ctx, patch)
    this.draft.submit(id, this.ctx.confirmed.settings.revision)
    trackRequest(this.requests, id)
    this.syncSave()
  }

  dispose(): void {
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private changes(): Partial<{ thinking: ThinkingMode; longQuestionLow: boolean }> {
    return {
      ...(this.draft.dirty('thinking') && this.snapshot.thinking !== this.ctx.confirmed?.settings.thinking
        ? { thinking: this.snapshot.thinking }
        : {}),
      ...(this.draft.dirty('longQuestionLow') &&
      this.snapshot.longQuestionLow !== this.ctx.confirmed?.settings.longQuestionLow
        ? { longQuestionLow: this.snapshot.longQuestionLow }
        : {}),
    }
  }

  private edit(field: 'thinking' | 'longQuestionLow'): void {
    this.draft.edit(field)
    if (!this.draft.pending && !(field in this.changes())) this.draft.discard(field)
    this.syncSave()
  }

  private syncSave(notify = true): void {
    const saveDisabled =
      !this.ctx.connected ||
      this.ctx.confirmed === null ||
      this.draft.pending ||
      !Object.keys(this.changes()).length
    this.snapshot = { ...this.snapshot, saveDisabled }
    if (notify) this.emit()
  }

  private restore(notify = true): void {
    if (this.ctx.confirmed !== null) {
      if (!this.draft.pending && this.snapshot.thinking === this.ctx.confirmed.settings.thinking) {
        this.draft.discard('thinking')
      }
      if (!this.draft.pending && this.snapshot.longQuestionLow === this.ctx.confirmed.settings.longQuestionLow) {
        this.draft.discard('longQuestionLow')
      }
      const nextThinking = this.draft.dirty('thinking')
        ? this.snapshot.thinking
        : this.ctx.confirmed.settings.thinking
      const nextAuto = this.draft.dirty('longQuestionLow')
        ? this.snapshot.longQuestionLow
        : this.ctx.confirmed.settings.longQuestionLow
      this.snapshot = { ...this.snapshot, thinking: nextThinking, longQuestionLow: nextAuto }
    }
    this.syncSave(notify)
  }

  private resetStream(nextId: string, placeholder: string): void {
    this.activeId = nextId
    this.hasReasoning = false
    this.patch({ reasoningText: placeholder, hasReasoning: false })
  }

  private patch(partial: Partial<ThinkingSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial }
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export class CalibrationStore {
  private snapshot: Calibration
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>

  constructor(private readonly ctx: PanelContext) {
    this.snapshot = structuredClone(ctx.cfg)
    this.unsubs = [
      ctx.bus.on('calibration', () => this.refresh()),
      ctx.bus.on('load_model', () => this.refresh()),
    ]
  }

  getSnapshot = (): Calibration => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  mutate = (apply: (cfg: Calibration) => void): void => {
    apply(this.ctx.cfg)
    this.ctx.bus.emit('calibration', this.ctx.cfg)
  }

  exportConfig = (): void => {
    const cfg = this.ctx.cfg
    const payload = {
      schemaVersion: 1,
      modelId: cfg.modelId,
      calibration: cfg,
      backend:
        this.ctx.connected && this.ctx.confirmed !== null
          ? { available: true, settings: this.ctx.confirmed.settings, tuning: this.ctx.confirmed.tuning }
          : { available: false },
    }
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = 'vtuber-config.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  dispose(): void {
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private refresh(): void {
    this.snapshot = structuredClone(this.ctx.cfg)
    for (const listener of this.listeners) listener()
  }
}
