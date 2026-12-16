import type { EmotionTag, QueueAction, ServerPayloads } from '../../../contracts/index'
import type { Bus } from '../bus'
import type { BypassClient } from '../BypassClient'
import { trackRequest } from '../panels/shared'
import { inputStateLabel } from './diagnostics'
import type { TallyTone } from '../ui/primitives'

export const EMOTION_LABELS: Record<EmotionTag, string> = {
  neutral: '平静',
  happy: '开心',
  angry: '生气',
  sad: '难过',
  surprised: '惊讶',
  pout: '鼓嘴',
}

const SOURCE_LABELS = {
  web: 'Web',
  blivechat: '身份码',
  replay: '回放',
} as const

export interface BadgeState {
  readonly label: string
  readonly tone: TallyTone
}

export interface TelemetrySnapshot {
  readonly ws: BadgeState
  readonly tts: BadgeState
  readonly device: BadgeState
  readonly danmaku: BadgeState
  readonly operator: ServerPayloads['operator_status'] | null
  readonly queueError: string | null
  readonly emotionTag: EmotionTag
  readonly emotionLabel: string
  readonly rmsPct: number
  readonly error: string | null
  readonly canControl: boolean
}

export class TelemetryStore {
  private snapshot: TelemetrySnapshot
  private meterDecay: ReturnType<typeof setTimeout> | undefined
  private meterEnd: ReturnType<typeof setTimeout> | undefined
  private meterId: ServerPayloads['envelope']['id'] = ''
  private wsConnecting: boolean
  private readonly queueRequests = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>

  constructor(
    bus: Bus,
    initialEmotion: EmotionTag,
    private readonly client?: BypassClient
  ) {
    const initialConnected = Boolean(client?.connected)
    this.wsConnecting = !initialConnected
    this.snapshot = {
      ws: { label: initialConnected ? 'WS 已连接' : 'WS 连接中', tone: initialConnected ? 'ok' : 'warn' },
      tts: { label: 'TTS 待命', tone: 'warn' },
      device: { label: '声卡 待命', tone: 'warn' },
      danmaku: { label: '弹幕 未接入', tone: 'warn' },
      operator: null,
      queueError: null,
      emotionTag: initialEmotion,
      emotionLabel: EMOTION_LABELS[initialEmotion],
      rmsPct: 0,
      error: null,
      canControl: Boolean(client && client.operator),
    }

    const setRms = (rms: number) => {
      const pct = Math.min(100, Math.round(Math.min(1, rms * 6) * 100))
      globalThis.clearTimeout(this.meterDecay)
      this.meterDecay = undefined
      if (pct > 0) {
        globalThis.clearTimeout(this.meterEnd)
        this.meterEnd = undefined
        this.meterDecay = globalThis.setTimeout(() => {
          this.meterDecay = undefined
          this.patch({ rmsPct: 0 })
        }, 260)
      }
      this.patch({ rmsPct: pct })
    }

    this.unsubs = [
      bus.on('connection', e => {
        this.wsConnecting = false
        if (e.connected) {
          this.patch({ ws: { label: 'WS 已连接', tone: 'ok' }, error: null })
        } else {
          this.meterId = ''
          globalThis.clearTimeout(this.meterEnd)
          this.meterEnd = undefined
          globalThis.clearTimeout(this.meterDecay)
          this.meterDecay = undefined
          this.queueRequests.clear()
          this.patch({ ws: { label: 'WS 重连中', tone: 'err' }, rmsPct: 0, operator: null, queueError: null })
        }
      }),
      bus.on('operator_status', e => this.patch({ operator: e })),
      bus.on('ack', e => {
        if (!this.queueRequests.delete(e.requestId)) return
        if (!e.ok) this.patch({ queueError: e.message })
      }),
      bus.on('health', e => {
        const faults = new Set(e.faults)
        const sourceLabel = e.danmakuSource ? `(${SOURCE_LABELS[e.danmakuSource]})` : ''
        const state = e.danmakuState
        const offline = state === 'offline' || faults.has('bili_down')
        const label = state === undefined ? (offline ? '待机' : '在线') : inputStateLabel(state, e.danmakuSource)
        const nextWs = this.wsConnecting
          ? ((this.wsConnecting = false), { label: 'WS 已连接', tone: 'ok' as const })
          : this.snapshot.ws
        this.patch({
          ws: nextWs,
          tts: {
            label: faults.has('tts_exit') ? 'TTS 预热/离线' : 'TTS 就绪',
            tone: faults.has('tts_exit') ? 'warn' : 'ok',
          },
          device: {
            label: faults.has('device_down') ? '声卡 异常' : '声卡 就绪',
            tone: faults.has('device_down') ? 'err' : 'ok',
          },
          danmaku: {
            label: `弹幕${sourceLabel} ${label}`,
            tone: state === 'disabled' || state === 'ended' ? 'muted' : offline ? 'warn' : 'ok',
          },
        })
      }),
      bus.on('expression_changed', e => {
        this.patch({ emotionTag: e.tag, emotionLabel: EMOTION_LABELS[e.tag] })
      }),
      bus.on('envelope', e => {
        if (e.id !== this.meterId) {
          globalThis.clearTimeout(this.meterEnd)
          this.meterEnd = undefined
        }
        this.meterId = e.id
        const peak = e.frames.reduce((acc, v) => Math.max(acc, v), 0)
        setRms(peak)
      }),
      bus.on('speech_end', e => {
        if (e.id !== this.meterId) return
        globalThis.clearTimeout(this.meterEnd)
        this.meterEnd = undefined
        globalThis.clearTimeout(this.meterDecay)
        this.meterDecay = undefined
        const delay = e.at - performance.now()
        if (delay <= 0) setRms(0)
        else {
          this.meterEnd = globalThis.setTimeout(() => {
            this.meterEnd = undefined
            setRms(0)
          }, delay)
        }
      }),
      bus.on('BARGE_IN', e => {
        if (e.id !== this.meterId) return
        this.meterId = ''
        globalThis.clearTimeout(this.meterEnd)
        this.meterEnd = undefined
        setRms(0)
      }),
      bus.on('resource_error', e => {
        this.patch({ error: `${e.code}: ${e.message}` })
      }),
    ]
  }

  getSnapshot = (): TelemetrySnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  controlQueue = (action: QueueAction): void => {
    if (!this.client?.operator || !this.client.connected || !this.snapshot.operator) return
    const requestId = crypto.randomUUID()
    trackRequest(this.queueRequests, requestId)
    this.clearQueueError()
    this.client.send({ type: 'QUEUE_CONTROL', requestId, ...action })
  }

  bargeIn = (scope: 'current' | 'all'): void => {
    if (!this.client?.operator || !this.client.connected) return
    if (scope === 'all') {
      this.queueRequests.clear()
      this.clearQueueError()
    }
    this.client.send({ type: 'BARGE_IN', requestId: crypto.randomUUID(), scope })
  }

  clearQueueError = (): void => {
    if (this.snapshot.queueError) this.patch({ queueError: null })
  }

  reconnect = (): void => {
    this.client?.reconnect()
  }

  dispose(): void {
    this.queueRequests.clear()
    globalThis.clearTimeout(this.meterDecay)
    globalThis.clearTimeout(this.meterEnd)
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private patch(partial: Partial<TelemetrySnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial }
    for (const listener of this.listeners) listener()
  }
}
