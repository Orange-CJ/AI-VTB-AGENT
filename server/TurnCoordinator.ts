import { randomUUID } from 'node:crypto'
import { emotionTags, initial, budgetMs, timing } from '../contracts/index'
import type {
  ClientFrame,
  DemoReply,
  DemoRequest,
  EmotionTag,
  LiveDanmakuSource,
  Mood,
  OperatorDiagnostics,
  OperatorStatus,
  PaidOutcome,
  QueueAction,
  Payload,
  ServerPayloads,
  Settings,
  StageSync,
  TurnMetrics,
} from '../contracts/index'
import { saveSettings, saveStageState, type Config } from './config'
import { validateModelAssets, type ModelAssetValidation } from './modelAssets'
import type { Metrics } from './Metrics'
import type { ContextManager, PromptSources } from './ContextManager'
import { LLMStreamWorker, type LlmEndpoint } from './LLMStreamWorker'
import { ContentSafetyFilter } from './ContentSafety'
import { SentenceStream } from './SentenceStream'
import { TTSPipeline } from './TTSPipeline'
import { PlaybackSession, type PlaybackDevice } from './PlaybackSession'
import { priority, type Decision, type Window } from './Window'
import { ReplyQueue } from './ReplyQueue'
import type { StandaloneWSServer } from './StandaloneWSServer'
import type { PluginHost } from './PluginHost'
import type { SentenceEngine } from './types'
import { normalizeEventId, viewerKind } from './types'

export { parseRetryAfterMs } from './retryAfter'

type TtsWorker = SentenceEngine & { ready: boolean; voice: string }
const emotionPattern = new RegExp(`\\[emotion:(${emotionTags.join('|')})\\]`, 'gu')
const ROOM_PREEMPT_COOLDOWN_MS = 8_000
const VIEWER_PREEMPT_COOLDOWN_MS = 30_000
function elapsed(start: number | null | undefined, end: number | null | undefined): number | null {
  return start != null && end != null && end >= start ? Math.round(end - start) : null
}

interface ActiveTurn {
  decision: Decision
  abort: AbortController
  tailAbort?: AbortController
  started: number
  playback: PlaybackSession
  filteredWithoutReply?: boolean
  revoked?: boolean
  promptSources?: PromptSources
  retryUnplayedPaid?: boolean
}

interface LocalPlayback {
  id: string
  abort: AbortController
  playback: PlaybackSession
  readonly demoText: string | null
  captionSent: boolean
  emotion: EmotionTag
}

interface PendingEmotionMarker {
  atUnit: number
  tag: EmotionTag
}

interface TurnText {
  emotion: EmotionTag
  hasQueuedNonWhitespace: boolean
  tagBuffer: string
  safetyBuffer: string
  queuedUnits: number
  releasedUnits: number
  emotionQueue: PendingEmotionMarker[]
  blocked: boolean
  midTurnBlocked: boolean
  caption: string
  captionChars: number
  clamped: boolean
}

interface TurnOutput {
  text: TurnText
  sentences: SentenceStream
  signal: AbortSignal
  modelAbort: AbortController
  emitText: (text: string) => void
  onBlock: () => void
}

interface StreamProgress {
  // Turn-wide telemetry only counts output exposed by the worker.
  firstToken: number | null
  firstText: number | null
  firstRequestFlushedAt: number | null
  // Each completion (including the tool continuation) has its own silence clocks.
  requestStartedAt: number
  requestFlushedAt: number | null
  responsePhase: 'waiting' | 'reasoning' | 'streaming' | 'tool_tail'
  lastContent: number
  blockedMs: number
  sentenceBackpressureBaseline: number | null
}

export interface CoordinatorDeps {
  config: Config
  runtimeDirectory: string
  metrics: Metrics
  context: ContextManager
  plugins?: Pick<PluginHost, 'references' | 'modelTools'> | null
  flushMemory?: () => Promise<boolean>
  tts: TtsWorker
  device: PlaybackDevice
  voices: string[]
  initialSettings: Settings
  initialStageState: StageSync
  shutdownSignal: AbortSignal
  observe: (source: string, raw: Record<string, unknown>) => void
  auditDirectory: string | null
  onProviderUsage?: LlmEndpoint['onProviderUsage']
  requestBudget?: LlmEndpoint['budget']
  validateModelUrl?: (modelUrl: string) => Promise<ModelAssetValidation>
  switchDanmakuSource?: (source: LiveDanmakuSource) => Promise<void>
  controlBlivechatHost?: (action: 'start' | 'stop') => Promise<string>
  idleIntervalOverrideMs?: number
}

/** Coordinates turn scheduling, mood decay, LLM->TTS->Device streaming, operator commands, and demo mode. */
export class TurnCoordinator {
  private settings: Settings
  private stageState: StageSync
  private hub!: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>
  private window!: Window
  private readonly queue: ReplyQueue
  private lastPriorityInterrupt = -Infinity
  private viewerPriorityInterrupts = new Map<string, number>()
  private active: ActiveTurn | null = null
  private activeRun: Promise<void> | null = null
  private activeLocalRun: Promise<void> | null = null
  private preview = false
  private localPlayback: LocalPlayback | null = null
  private mutedUntil = 0
  private llmAuthBlocked = false
  private llmFailure: 'timeout' | 'error' | null = null
  private lastReplyAt: number | null = null
  private replyFailures = 0
  private requestPhase: 'idle' | 'requesting' | 'receiving' = 'idle'
  private lastFillerId: string | null = null
  private pendingCutoff: Promise<void> | null = null
  private pendingTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private discussionStartedAt = 0
  private closed = false
  private lastActivityAt = performance.now()
  private idleTopicIndex = 0
  private mood: Mood
  private moodAt = performance.now()
  private readonly llmEndpoint: LlmEndpoint
  private readonly safety: ContentSafetyFilter

  constructor(private readonly deps: CoordinatorDeps) {
    this.queue = new ReplyQueue(deps.metrics)
    this.settings = deps.initialSettings
    this.stageState = deps.initialStageState
    this.mood = { ...deps.initialSettings.mood_baseline }
    this.llmEndpoint = {
      url: deps.config.llmUrl,
      model: deps.config.llmModel,
      dialect: deps.config.llmDialect,
      onProviderUsage: deps.onProviderUsage,
      budget: deps.requestBudget,
    }
    this.safety = new ContentSafetyFilter(deps.config?.blockedWords ?? [])
  }

  private get pending(): Decision | null { return this.queue.head }

  attach(hub: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>, window: Window): void {
    this.hub = hub
    this.window = window
    this.window.onActivity?.(this.noteViewerActivity, () => this.resetIdleTimer(), (event, reason) => {
      if (reason === 'cancelled') this.deps.metrics.count('drop.window_cancelled')
      this.queue.settle(event, reason)
      if (reason === 'filtered' && priority(event) >= 3) this.publishOperatorStatus()
    })
  }

  // Only the SSE tail remains after device acknowledgement or filtering without a fallback.
  // Keep automatic preemption separate from explicit cancellation and SC revocation.
  private get preemptibleTurn(): ActiveTurn | null {
    const turn = this.active
    return turn && !turn.abort.signal.aborted && !turn.playback.ended && !turn.filteredWithoutReply ? turn : null
  }

  noteViewerActivity = (): boolean => {
    this.lastActivityAt = performance.now()
    this.clearIdleTimer()
    if (!this.queue.paused && this.lastActivityAt >= this.mutedUntil && this.preemptibleTurn?.decision.proactive) {
      this.deps.metrics.count('idle.preempted')
      this.interrupt('priority')
    }
    return !this.active && !this.preview && !this.pending && !this.pendingCutoff &&
      !this.queue.paused && !this.llmAuthBlocked && this.lastActivityAt >= this.mutedUntil
  }

  get currentSettings(): Settings {
    return this.settings
  }

  get currentStageState(): StageSync {
    return this.stageState
  }

  get pendingCount(): number {
    return this.queue.count
  }

  get llmState(): OperatorDiagnostics['llm'] {
    if (!process.env.DEEPSEEK_API_KEY) return 'no_key'
    if (this.llmAuthBlocked) return 'auth_failed'
    if (performance.now() < this.mutedUntil) return 'cooldown'
    return this.requestPhase === 'idle' ? this.llmFailure ?? 'idle' : this.requestPhase
  }

  get operatorStatus(): OperatorStatus {
    // A stopped turn is no longer current, but a manual reply must wait for cutoff to finish.
    const current = this.active && !this.active.revoked && !this.active.abort.signal.aborted ? this.active.decision : null
    return {
      llm: this.llmState,
      cooldownMs: Math.max(0, Math.ceil(this.mutedUntil - performance.now())),
      lastReplyAt: this.lastReplyAt,
      failures: this.replyFailures,
      ...this.queue.snapshot(current, !!this.active || this.preview),
    }
  }

  private publishOperatorStatus(): void {
    this.hub?.publish({ type: 'operator_status', ...this.operatorStatus }, 'operator')
  }

  private emitSpeakDone(result: ServerPayloads['speak_done']): void {
    if (result.ok) this.deps.metrics.faults.delete('tts_sentence')
    this.emit({ type: 'speak_done', ...result })
  }

  notePlayback(id: string, ts: number, index?: number): void {
    if (this.active?.decision.id === id && !this.active.abort.signal.aborted)
      this.active.playback.played(ts, index)
  }

  emit = (event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void => {
    if (event.type === 'playback_start') this.notePlayback(event.id, event.ts, event.index)
    this.hub.publish(event, audience)
    this.deps.observe('hub', { ...event })
    if (
      event.type === 'playback_start' &&
      this.localPlayback !== null &&
      this.localPlayback.id === event.id &&
      !this.localPlayback.abort.signal.aborted &&
      this.localPlayback.demoText !== null &&
      !this.localPlayback.captionSent
    ) {
      const { id, demoText, emotion } = this.localPlayback
      this.localPlayback.captionSent = true
      this.emit({
        type: 'control',
        id,
        ...this.getMood(),
        mood_baseline: this.settings.mood_baseline,
        emotion_tag: emotion,
        gaze_target: 'camera',
        half_life_ms: initial.halfLifeMs,
        text_chunk: demoText,
      })
    }
  }

  canTriggerFiller = (id: string): boolean => {
    const triggered =
      Boolean(process.env.DEEPSEEK_API_KEY) &&
      !this.queue.paused &&
      !this.llmAuthBlocked &&
      !this.preview &&
      this.pendingCutoff === null &&
      (this.active === null || this.active.decision.id === id) &&
      this.pending === null &&
      performance.now() >= this.mutedUntil &&
      this.deps.device.filler(id)
    if (triggered) this.lastFillerId = id
    return triggered
  }

  private getMood(): Mood {
    const now = performance.now()
    const q = Math.exp((-Math.LN2 * (now - this.moodAt)) / initial.halfLifeMs)
    const base = this.settings.mood_baseline
    this.mood = {
      valence: base.valence + (this.mood.valence - base.valence) * q,
      arousal: base.arousal + (this.mood.arousal - base.arousal) * q,
    }
    this.moodAt = now
    return this.mood
  }

  interrupt(reason: 'priority' | 'operator'): void {
    if (reason === 'operator' && this.active !== null) {
      this.active.retryUnplayedPaid = false
    }
    if (this.localPlayback !== null) {
      if (this.localPlayback.abort.signal.aborted) return
      this.localPlayback.abort.abort()
      void this.localPlayback.playback.cutoff()
      this.emit({ type: 'BARGE_IN', id: this.localPlayback.id, reason })
      return
    }
    if (this.active !== null) {
      if (this.active.abort.signal.aborted) {
        this.active.tailAbort?.abort()
        return
      }
      if (this.lastFillerId === this.active.decision.id) this.lastFillerId = null
      this.active.abort.abort()
      void this.active.playback.cutoff()
      this.emit({ type: 'BARGE_IN', id: this.active.decision.id, reason })
      return
    }
    if (reason === 'operator' && this.lastFillerId !== null) this.stopFiller(this.lastFillerId, reason)
  }

  private stopFiller(id: string, reason: 'priority' | 'operator'): boolean {
    if (this.lastFillerId !== id) return false
    this.lastFillerId = null
    this.window.detachFiller(id)
    const cutoff = Promise.resolve(this.deps.device.cutoff(id)).finally(() => {
      if (this.pendingCutoff === cutoff) this.pendingCutoff = null
    })
    this.pendingCutoff = cutoff
    this.emit({ type: 'BARGE_IN', id, reason })
    return true
  }

  private async operatorInterrupt(clear: boolean): Promise<void> {
    if (clear) {
      this.queue.clear('operator')
      this.window?.discard?.()
    }
    // A preempted, unwritten paid reply is already stopping. Only an explicit
    // queue clear may cancel its retry while the device cutoff is pending.
    if (clear || !this.active?.abort.signal.aborted || !this.active.retryUnplayedPaid) this.interrupt('operator')
    if (this.pendingCutoff !== null) await this.pendingCutoff
    this.scheduleNextPending()
  }

  private controlQueue(action: QueueAction): string | null {
    if (!('id' in action)) {
      this.queue.paused = action.op === 'pause'
      if (this.queue.paused) {
        this.clearIdleTimer()
        if (!this.active && !this.preview) this.interrupt('operator')
      }
      this.lastActivityAt = performance.now()
      this.scheduleNextPending()
      return null
    }
    this.queue.expire(performance.now())
    const item = this.queue.find(action.id)
    if (!item) return '该条已处理或已过期'
    if (action.op === 'reply') {
      if (this.active || this.preview) return '请等当前播报结束'
      if (this.llmAuthBlocked || !process.env.DEEPSEEK_API_KEY || performance.now() < this.mutedUntil)
        return '模型暂不可用'
      this.queue.take(item)
      this.startRun(item)
    } else if (action.op === 'skip') {
      this.queue.discard(item, 'operator')
    } else {
      this.queue.pin(item, action.op === 'pin')
    }
    this.scheduleNextPending()
    return null
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  resetIdleTimer(): void {
    this.clearIdleTimer()
    if (
      this.settings.idleTalkEnabled !== true ||
      this.queue.paused ||
      this.shuttingDown ||
      this.llmAuthBlocked ||
      this.active !== null ||
      this.preview ||
      this.pending !== null ||
      !this.hub ||
      !this.window ||
      this.window.hasCandidates === true
    ) {
      return
    }
    const intervalMs =
      this.deps.idleIntervalOverrideMs ??
      Math.max(30, Math.min(600, this.settings.idleTalkIntervalSec ?? 75)) * 1000
    const dueAt = Math.max(this.lastActivityAt + intervalMs, this.mutedUntil)
    const delay = Math.max(50, dueAt - performance.now())
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.triggerIdleTurn()
    }, delay)
    this.idleTimer.unref?.()
  }

  private triggerIdleTurn(): void {
    if (
      this.settings.idleTalkEnabled !== true ||
      this.queue.paused ||
      this.shuttingDown ||
      this.llmAuthBlocked ||
      this.active !== null ||
      this.preview ||
      this.pending !== null ||
      !this.hub ||
      !this.window ||
      this.window.hasCandidates === true
    ) {
      return
    }
    if (!this.deps.tts?.ready || !this.deps.device?.ready || !process.env.DEEPSEEK_API_KEY) {
      this.lastActivityAt = performance.now()
      this.resetIdleTimer()
      return
    }
    const topics = this.deps.config.idleTopics?.length
      ? this.deps.config.idleTopics
      : ['聊聊最近有趣的小日常']
    const topic = topics[this.idleTopicIndex++ % topics.length]
    const id = randomUUID()
    const now = performance.now()
    const idleDecision: Decision = {
      id,
      arrived: now,
      priority: -1,
      rank: -1,
      proactive: true,
      idleTopic: topic,
      others: [],
      selected: {
        source: 'system:idle',
        id: `idle:${id}`,
        ts: Date.now(),
        intensity: 0.15,
        tags: ['chat'],
        uid: null,
        nickname: '',
        text: topic,
      },
    }
    this.deps.metrics.count('idle.triggered')
    this.startRun(idleDecision)
    this.publishOperatorStatus()
  }

  private allowPriorityInterrupt(uid: string | null, now: number): boolean {
    if (now - this.lastPriorityInterrupt < ROOM_PREEMPT_COOLDOWN_MS) return false
    for (const [viewer, last] of this.viewerPriorityInterrupts) {
      if (now - last >= VIEWER_PREEMPT_COOLDOWN_MS) this.viewerPriorityInterrupts.delete(viewer)
    }
    if (uid !== null && this.viewerPriorityInterrupts.has(uid)) return false
    this.lastPriorityInterrupt = now
    if (uid !== null) this.viewerPriorityInterrupts.set(uid, now)
    return true
  }

  schedule = (decision: Decision): void => {
    if (this.shuttingDown) {
      this.stopFiller(decision.id, 'operator')
      return
    }
    if (!decision.proactive) {
      this.lastActivityAt = performance.now()
      this.clearIdleTimer()
    }
    if (this.llmAuthBlocked) {
      this.stopFiller(decision.id, 'operator')
      this.deps.metrics.count('drop.llm_auth')
      for (const event of [decision.selected, ...decision.others]) this.queue.settle(event, 'failed')
      if (decision.priority >= 3) this.publishOperatorStatus()
      return
    }
    const paidOthers = decision.others.filter(event => priority(event) >= 3)
    if (paidOthers.length > 0) {
      decision = { ...decision, others: decision.others.filter(event => priority(event) < 3) }
    }
    const enqueuePaidOthers = () => {
      for (const paidEvent of paidOthers) {
        const prio = priority(paidEvent)
        this.queue.enqueue({
          id: randomUUID(),
          selected: paidEvent,
          others: [],
          arrived: decision.arrived,
          decidedAt: decision.decidedAt,
          priority: prio,
          rank: prio,
        })
      }
    }
    const now = performance.now()
    this.queue.expire(now)
    if (this.active !== null || this.preview || this.queue.paused || now < this.mutedUntil || this.pending !== null) {
      // The device and stage reject stopped playback IDs. Keep the original event for revocation.
      if (this.stopFiller(decision.id, 'priority')) decision = { ...decision, id: randomUUID() }
      const admitted = this.queue.enqueue(decision)
      enqueuePaidOthers()
      const head = this.pending
      const turn = this.preemptibleTurn
      if (!this.queue.paused && admitted && head !== null && now >= this.mutedUntil && turn !== null) {
        if (turn.decision.proactive && head.priority >= 0) {
          this.deps.metrics.count('idle.preempted')
          this.interrupt('priority')
        } else if (
          head.priority > turn.decision.priority &&
          now - turn.started < 4000 &&
          !(turn.decision.priority >= 3 && turn.playback.firstAccepted !== null)
        ) {
          if (this.allowPriorityInterrupt(head.selected.uid, now)) {
            turn.retryUnplayedPaid = true
            this.interrupt('priority')
          } else {
            this.deps.metrics.count('priority.interrupt_rate_limited')
          }
        }
      }
      this.scheduleNextPending()
      return
    }
    if (decision.priority >= 3) this.queue.rememberPaidOrder(decision.selected)
    enqueuePaidOthers()
    this.startRun(decision)
    this.publishOperatorStatus()
  }

  private startRun(decision: Decision): void {
    const run = this.run(decision).catch(error => {
      this.deps.metrics.count('turn.error')
      console.error(JSON.stringify({ type: 'turn.error', id: decision.id, message: String(error) }))
      this.deps.observe('turn', { type: 'error', id: decision.id, message: String(error) })
    }).finally(() => {
      // run() can start the next turn before this promise settles.
      if (this.activeRun === run) this.activeRun = null
    })
    this.activeRun = run
    if (this.queue.count) this.armPendingTimer(this.queue.nextExpiry)
  }

  private invalidatePrompt(): void {
    if (!this.active || this.active.abort.signal.aborted) return
    // The selected event is still eligible for a fresh prompt under the paid queue guards.
    this.active.retryUnplayedPaid = true
    this.interrupt('priority')
  }

  revokeEvents = (ids: readonly string[]): void => {
    const idSet = new Set(ids.filter(Boolean))
    if (idSet.size === 0) return
    const rawIds = [...idSet]
    for (const id of rawIds) idSet.add(normalizeEventId(id))
    const matches = (decision: Decision) => idSet.has(normalizeEventId(decision.selected.id))
    const windowRemoved = this.window?.revoke?.(rawIds, id => this.stopFiller(id, 'operator')) ?? 0
    const queueRemoved = this.queue.revoke(idSet)
    const historyRemoved = this.deps.context.revoke(idSet)
    let activeRemoved = 0
    const context = this.active?.promptSources
    const stale = context && (context.unattributedSummary || [...idSet].some(id => context.events.has(id)))
    if (this.active !== null && matches(this.active.decision)) {
      if (!this.active.revoked) this.queue.settle(this.active.decision.selected, 'revoked')
      this.active.revoked = true
      if (!this.active.abort.signal.aborted) activeRemoved = 1
      this.interrupt('operator')
    } else if (this.active !== null && stale && !this.active.abort.signal.aborted) {
      this.invalidatePrompt()
      activeRemoved = 1
    }
    const removed = windowRemoved + queueRemoved + activeRemoved
    const counted = removed > 0 ? removed : historyRemoved > 0 ? 1 : 0
    for (let i = 0; i < counted; i++) this.deps.metrics.count('sc.deleted')
    if (counted > 0) this.deps.observe('danmaku', { type: 'revoked', ids: rawIds, removed: counted })
    this.scheduleNextPending()
  }

  private armPendingTimer(at: number): void {
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer)
    this.pendingTimer = setTimeout(() => this.scheduleNextPending(), Math.ceil(at - performance.now()))
    this.pendingTimer.unref()
  }

  private scheduleNextPending(): void {
    if (this.pendingTimer !== null) { clearTimeout(this.pendingTimer); this.pendingTimer = null }
    if (this.shuttingDown) return
    const now = performance.now()
    this.queue.expire(now)
    if (this.llmAuthBlocked) this.queue.clear('llm_auth')
    while (this.pending !== null) {
      const blocked = this.active !== null || this.preview || this.queue.paused
      if (blocked || this.mutedUntil > now) {
        this.armPendingTimer(Math.min(blocked ? Infinity : this.mutedUntil, this.queue.nextExpiry))
        break
      }
      const next = this.pending
      if (next.priority === 0 && !this.queue.isPinned(next) && this.window.isCoolingDown(next.selected.uid, now)) {
        this.queue.discard(next, 'recent_viewer')
        continue
      }
      this.queue.take(next)
      this.lastActivityAt = now
      this.clearIdleTimer()
      this.startRun(next)
      break
    }
    this.resetIdleTimer()
    this.publishOperatorStatus()
  }

  private get shuttingDown(): boolean {
    return this.closed || this.deps.shutdownSignal.aborted
  }

  async playLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    if (this.shuttingDown) return false
    if (this.lastFillerId !== null) this.stopFiller(this.lastFillerId, 'operator')
    let settleLocalRun!: () => void
    const localRun = new Promise<void>(resolve => {
      settleLocalRun = resolve
    })
    this.activeLocalRun = localRun
    const turn: LocalPlayback = {
      id,
      abort: new AbortController(),
      playback: new PlaybackSession(id, this.deps.device),
      demoText: demo ? text : null,
      captionSent: false,
      emotion,
    }
    this.preview = true
    this.localPlayback = turn
    this.deps.tts.voice = voice
    this.publishOperatorStatus()

    const sentence = { id, index: 0, text, emotion }
    const input = async function* () {
      yield sentence
    }
    this.emit({
      type: 'control',
      id,
      ...this.getMood(),
      mood_baseline: this.settings.mood_baseline,
      emotion_tag: emotion,
      gaze_target: 'camera',
      half_life_ms: initial.halfLifeMs,
      ...(demo ? {} : { text_chunk: text }),
    })

    const chars = Array.from(text).length
    const bufferSec = demo
      ? Math.min(this.deps.config.cosyBufferSeconds, chars <= 32 ? 3 : chars <= 64 ? 3.5 : 4)
      : undefined
    const pipeline = new TTSPipeline(
      this.deps.tts,
      turn.abort.signal,
      this.emit,
      this.deps.config,
      event => this.deps.observe('pipeline', event),
      bufferSec
    )

    pipeline.failure.addEventListener('abort', () => { void turn.playback.cutoff() }, { once: true })
    let succeeded = false
    try {
      if (this.pendingCutoff !== null) await this.pendingCutoff
      const submitted = await turn.playback.pump(pipeline, input(), () => this.pendingCutoff)
      if (!submitted) void turn.playback.cutoff()
      const ended = await turn.playback.finish(pipeline)
      if (turn.playback.stopped) await turn.playback.cutoff()
      succeeded = ended && !turn.playback.stopped
      return succeeded
    } catch (error) {
      await turn.playback.cutoff()
      throw error
    } finally {
      this.emitSpeakDone({
        id,
        ok: succeeded,
        cancelled: turn.abort.signal.aborted,
        firstAudioMs: null,
      })
      this.preview = false
      this.localPlayback = null
      this.lastActivityAt = performance.now()
      this.scheduleNextPending()
      if (this.activeLocalRun === localRun) this.activeLocalRun = null
      settleLocalRun()
    }
  }

  private startWatchdog(
    turn: ActiveTurn,
    progress: StreamProgress,
    modelAbort: AbortController,
    sentences: SentenceStream
  ): ReturnType<typeof setInterval> {
    let slowTriggered = false
    // 建连、发送后的首 token、开始流式后的停顿各自计时。
    return setInterval(() => {
      if (modelAbort.signal.aborted) return
      const now = performance.now()
      const elapsed = now - turn.started
      const { firstToken, requestStartedAt, requestFlushedAt, responsePhase, lastContent,
        blockedMs, sentenceBackpressureBaseline } = progress
      const blockedCurrentMs = sentenceBackpressureBaseline === null
        ? 0
        : sentences.backpressureMs(now) - sentenceBackpressureBaseline
      if (!slowTriggered && !turn.decision.proactive && firstToken === null && elapsed >= timing.llmFillerMs) {
        slowTriggered = true
        this.deps.metrics.faults.add('llm_slow')
        this.window.tryFiller(turn.decision.id)
      }
      let reason: string | null = null
      if (elapsed - blockedMs - blockedCurrentMs >= timing.llmTurnDeadlineMs) reason = 'turn_deadline'
      else if (responsePhase === 'tool_tail') return // bounded by the SSE tail and plugin RPC timers
      else if (responsePhase === 'waiting' && requestFlushedAt === null && now - requestStartedAt >= timing.llmAbortMs)
        reason = 'request_not_sent'
      else if (responsePhase !== 'streaming' && requestFlushedAt !== null && now - requestFlushedAt >= timing.llmFirstTokenMs)
        reason = responsePhase === 'waiting' ? 'first_token' : 'first_text'
      else if (responsePhase !== 'waiting' && now - lastContent - blockedCurrentMs >= timing.llmAbortMs)
        reason = 'stream_idle'
      if (reason !== null) {
        this.llmFailure = 'timeout'
        this.deps.observe('llm', { type: 'watchdog_abort', id: turn.decision.id, reason, elapsedMs: Math.round(elapsed) })
        this.deps.metrics.faults.add('llm_cut')
        modelAbort.abort()
      }
    }, 100)
  }

  private async showText(delta: string, flush: boolean, output: TurnOutput): Promise<void> {
    const { text, sentences, signal, modelAbort, emitText, onBlock } = output
    if (text.blocked) return
    const raw = text.tagBuffer + delta
    let scannable = raw
    const begin = raw.lastIndexOf('[')
    const fragment = begin >= 0 ? raw.slice(begin) : ''
    const possibleTag =
      begin >= 0 &&
      ('[emotion:'.startsWith(fragment) ||
        (fragment.startsWith('[emotion:') && /^\[emotion:[a-z]{0,16}$/u.test(fragment)))
    if (!flush && possibleTag) {
      scannable = raw.slice(0, begin)
      text.tagBuffer = fragment
    } else {
      text.tagBuffer = ''
    }
    if (!flush && scannable.length > 0) {
      const lastCode = scannable.charCodeAt(scannable.length - 1)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        text.tagBuffer = scannable.slice(-1) + text.tagBuffer
        scannable = scannable.slice(0, -1)
      }
    }

    let visibleCandidate = ''
    let lastIndex = 0
    for (const match of scannable.matchAll(emotionPattern)) {
      const idx = match.index!
      const before = scannable.slice(lastIndex, idx)
      if (before) {
        visibleCandidate += before
        text.queuedUnits += before.length
        if (before.trim()) text.hasQueuedNonWhitespace = true
      }
      const tag = match[1] as EmotionTag
      const atUnit = text.hasQueuedNonWhitespace ? text.queuedUnits : 0
      if (!text.hasQueuedNonWhitespace && text.captionChars === 0) {
        text.emotion = tag
        sentences.setEmotion(tag)
      }
      const prev = text.emotionQueue[text.emotionQueue.length - 1]
      if (prev && prev.atUnit === atUnit) {
        prev.tag = tag
      } else {
        text.emotionQueue.push({ atUnit, tag })
      }
      lastIndex = idx + match[0].length
    }
    const tail = scannable.slice(lastIndex)
    if (tail) {
      visibleCandidate += tail
      text.queuedUnits += tail.length
      if (tail.trim()) text.hasQueuedNonWhitespace = true
    }

    let visible = visibleCandidate
    if (this.safety.active) {
      const candidate = text.safetyBuffer + visibleCandidate
      text.safetyBuffer = ''
      if (candidate || flush) {
        const checked = this.safety.splitSafePrefix(candidate, flush)
        if (checked.matched !== null) {
          onBlock()
          if (text.captionChars === 0 && !signal.aborted) {
            const fallback = (this.deps.config?.blockedReply ?? '').trim()
            if (fallback && this.safety.match(fallback) === null) {
              text.emotion = 'pout'
              sentences.setEmotion('pout')
              text.caption = fallback
              text.captionChars = Array.from(fallback).length
              emitText(fallback)
              if (!signal.aborted) await sentences.append(fallback)
            }
          }
          return
        }
        text.safetyBuffer = checked.hold
        visible = checked.safe
        if (Array.from(text.safetyBuffer).length + text.captionChars > initial.maxReplyChars + 512) {
          modelAbort.abort()
        }
      }
    }

    if (visible.length === 0) return
    const startUnit = text.releasedUnits
    text.releasedUnits += visible.length

    const visibleChars = Array.from(visible)
    const remaining = initial.maxReplyChars - text.captionChars
    let clampedVisible = visible
    if (visibleChars.length > remaining) {
      const clamped = Math.max(0, remaining)
      clampedVisible = visibleChars.slice(0, clamped).join('')
      text.captionChars += clamped
      text.clamped = true
      modelAbort.abort()
    } else {
      text.captionChars += visibleChars.length
    }
    if (clampedVisible.length === 0 || signal.aborted) return

    const endUnit = startUnit + clampedVisible.length
    let cursor = 0
    while (text.emotionQueue.length > 0 && text.emotionQueue[0]!.atUnit < endUnit) {
      const marker = text.emotionQueue.shift()!
      let localUnit = Math.max(cursor, marker.atUnit - startUnit)
      if (localUnit > cursor && localUnit < clampedVisible.length) {
        const prevCode = clampedVisible.charCodeAt(localUnit - 1)
        const nextCode = clampedVisible.charCodeAt(localUnit)
        if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          localUnit -= 1
        }
      }
      if (localUnit > cursor) {
        const slice = clampedVisible.slice(cursor, localUnit)
        text.caption += slice
        emitText(slice)
        if (!signal.aborted) await sentences.append(slice)
        cursor = localUnit
      }
      if (signal.aborted) return
      text.emotion = marker.tag
      await sentences.switchEmotion(marker.tag)
      if (signal.aborted) return
    }
    if (cursor < clampedVisible.length && !signal.aborted) {
      const rest = clampedVisible.slice(cursor)
      text.caption += rest
      emitText(rest)
      if (!signal.aborted) await sentences.append(rest)
    }
  }

  private async run(decision: Decision): Promise<void> {
    const abort = new AbortController()
    const playback = new PlaybackSession(decision.id, this.deps.device, () => {
      // Cutoff suppresses the device's speech_end. Keep captions alive until speak_done.
      if (!abort.signal.aborted) this.emit({ type: 'speech_end', id: decision.id, ts: Date.now() })
    })
    const turn: ActiveTurn = {
      decision, abort, playback,
      started: performance.now(),
      revoked: false,
      retryUnplayedPaid: false,
    }
    this.active = turn
    const text: TurnText = {
      emotion: decision.priority >= 3 ? 'happy' : 'neutral',
      hasQueuedNonWhitespace: false,
      tagBuffer: '',
      safetyBuffer: '',
      queuedUnits: 0,
      releasedUnits: 0,
      emotionQueue: [],
      blocked: false,
      midTurnBlocked: false,
      caption: '',
      captionChars: 0,
      clamped: false,
    }
    const fastFirstClause = Boolean(this.deps.tts.segmentText) && this.deps.config.ttsPlaybackMode !== 'sentence'
    const sentences = new SentenceStream(
      decision.id,
      text.emotion,
      initial.minSentenceChars,
      initial.maxSentenceChars,
      false,
      {
        firstClauseWeakCut: fastFirstClause,
        firstSentenceGraceMs: fastFirstClause && this.deps.config.ttsPlaybackMode === 'adaptive'
          ? initial.firstSentenceGraceMs : undefined,
      }
    )
    const modelAbort = new AbortController()
    const cancelModel = () => {
      // A safety cutoff after finish_reason still owes the provider's error/usage tail.
      if (!text.midTurnBlocked || !turn.tailAbort) modelAbort.abort()
      sentences.cancel()
    }
    turn.abort.signal.addEventListener('abort', cancelModel, { once: true })

    const snapshot: Settings = structuredClone(this.settings)
    // A queue pause or plugin filter can span a topic change. Still answer the
    // selected message, but don't seed the new discussion with the old window.
    const currentWindow = decision.arrived >= this.discussionStartedAt
    const others = currentWindow ? decision.others : []
    if (
      snapshot.longQuestionLow &&
      snapshot.thinking === 'disabled' &&
      Array.from(decision.selected.text).length >= 80 &&
      /为什么|推导|算一下/u.test(decision.selected.text)
    ) {
      snapshot.thinking = 'low'
    }

    const state = this.getMood()
    if (decision.priority > 0) {
      this.mood.arousal = Math.min(1, state.arousal + 0.12)
      this.mood.valence = Math.min(1, Math.max(-1, state.valence + (decision.priority >= 3 ? 0.08 : 0.05)))
    }

    const control = () => ({
      id: decision.id,
      ...this.getMood(),
      emotion_tag: text.emotion,
      mood_baseline: snapshot.mood_baseline,
      // Keep reading through reasoning, emotion tags and held text. Face the
      // audience as soon as the first visible reply reaches the stage.
      gaze_target: decision.proactive || /\S/u.test(text.caption) ? ('camera' as const) : ('danmaku_box' as const),
      half_life_ms: initial.halfLifeMs,
    })

    this.emit({ type: 'STATE_THINKING', id: decision.id })
    this.emit({ type: 'control', ...control() })

    const onBlock = () => {
      if (!text.blocked) {
        text.blocked = true
        this.deps.metrics.count('safety.blocked')
        this.deps.observe('safety', { type: 'blocked', id: decision.id })
        if (!turn.tailAbort) modelAbort.abort()
      }
      // The fallback itself can be blocked at synthesis, after its caption was published.
      if (text.captionChars > 0 && !turn.abort.signal.aborted) {
        text.midTurnBlocked = true
        turn.abort.abort()
        void turn.playback.cutoff()
        // Clear visible captions and reconnect snapshots before waiting for the provider tail.
        this.emit({ type: 'BARGE_IN', id: decision.id, reason: 'safety' })
      }
    }
    // Local previews and demos keep their own playback path without the live word list.
    this.deps.tts.voice = snapshot.voice
    const pipeline = new TTSPipeline(
      this.deps.tts,
      turn.abort.signal,
      this.emit,
      this.deps.config,
      event => this.deps.observe('pipeline', event),
      undefined,
      this.safety.active ? { filter: this.safety, onBlock } : undefined
    )

    const output: TurnOutput = {
      text,
      sentences,
      signal: turn.abort.signal,
      modelAbort,
      emitText: visible => this.emit({ type: 'control', ...control(), text_chunk: visible }),
      onBlock,
    }
    const progress: StreamProgress = {
      firstToken: null, firstText: null, firstRequestFlushedAt: null,
      requestStartedAt: turn.started, requestFlushedAt: null, responsePhase: 'waiting',
      lastContent: turn.started, blockedMs: 0, sentenceBackpressureBaseline: null,
    }
    let thinkingEnded = false
    let ending: 'done' | 'truncated' | 'interrupted' = 'truncated'
    let paidOutcome: PaidOutcome = 'failed'
    const retryPaid = () => turn.retryUnplayedPaid && !this.shuttingDown && !this.llmAuthBlocked &&
      !turn.revoked && !text.blocked && decision.priority >= 3 && playback.firstAccepted === null
    let usage: TurnMetrics['usage'] = null
    let audioError: unknown = null

    const endThinking = () => {
      if (!thinkingEnded) {
        thinkingEnded = true
        this.emit({ type: 'THINKING_END', id: decision.id })
      }
    }

    const failAudio = (error: unknown) => {
      if (audioError !== null) return
      audioError = error
      console.error('audio.pipeline', String(error))
      if (playback.firstPcm !== null || this.lastFillerId === decision.id) void turn.playback.cutoff()
      sentences.cancel()
    }
    pipeline.failure.addEventListener('abort', () => failAudio(pipeline.failure.reason), { once: true })
    const audio = playback.pump(pipeline, sentences, () => this.pendingCutoff, at => {
      if (progress.firstToken !== null) this.deps.metrics.sample('firstTokenToPcm', at - progress.firstToken)
    }).then(submitted => {
      if (!submitted) failAudio(new Error('device lost during audio submission'))
    }).catch(failAudio)

    const watchdog = this.startWatchdog(turn, progress, modelAbort, sentences)
    let audioFinished: Promise<boolean> | undefined
    const finishAudio = async (complete: boolean) => {
      endThinking()
      if (!turn.abort.signal.aborted) {
        // A cut stream can end inside an emotion marker or a UTF-16 pair.
        if (modelAbort.signal.aborted || !complete) text.tagBuffer = ''
        await this.showText('', true, output)
        // No caption after the final safety check means no fallback was queued for synthesis.
        turn.filteredWithoutReply = text.blocked && !text.caption
      }
      if (playback.stopped || audioError !== null) sentences.cancel()
      else await sentences.end()
      await audio
      return playback.finish(pipeline)
    }

    try {
      if (this.llmAuthBlocked || performance.now() < this.mutedUntil) return
      if (!process.env.DEEPSEEK_API_KEY) {
        this.deps.metrics.faults.add('llm_http')
        return
      }
      const plugins = decision.proactive ? null : this.deps.plugins
      const references = plugins ? await plugins.references(decision.selected, modelAbort.signal) : undefined
      if (modelAbort.signal.aborted) return
      const tools = plugins && snapshot.thinking === 'disabled' ? plugins.modelTools() : []
      const prompt = this.deps.context.assemble(
        decision.selected,
        others,
        snapshot,
        {
          proactiveTopic: decision.proactive ? decision.idleTopic ?? decision.selected.text : undefined,
          references, hasTools: tools.length > 0,
          trackSources: sources => { turn.promptSources = sources },
        }
      )
      let continuing = false
      const worker = new LLMStreamWorker(
        process.env.DEEPSEEK_API_KEY,
        snapshot,
        modelAbort.signal,
        this.llmEndpoint,
        event => {
          const now = performance.now()
          if (event.type === 'request' || event.type === 'transport_error') {
            // ECONNRESET retries share the send budget of the current completion.
            if (event.type === 'request' && event.attempt === 1) progress.requestStartedAt = now
            progress.requestFlushedAt = null
            progress.responsePhase = 'waiting'
          } else if (event.type === 'request_flushed') {
            progress.requestFlushedAt = now
            progress.firstRequestFlushedAt ??= now
          } else if (event.type === 'response_progress') {
            // Tool arguments and provisional prose are activity, not subtitle/TTFT events.
            if (progress.responsePhase === 'tool_tail') return
            progress.responsePhase = 'streaming'
            progress.lastContent = now
            return
          } else if (event.type === 'tool_tail') {
            continuing = true
            progress.responsePhase = 'tool_tail'
          } else if (event.type === 'response_headers' && (!tools.length || continuing)) {
            // Only tool selection can still issue a new request after receiving headers.
            turn.promptSources = undefined
          } else if (event.type === 'content_finished') {
            turn.tailAbort = modelAbort
            turn.promptSources = undefined
            clearInterval(watchdog)
          }
          this.deps.observe('llm', { ...event, id: decision.id, elapsedMs: Math.round(now - turn.started) })
        },
        tools
      )
      this.requestPhase = 'requesting'
      // Drain audio while the provider sends usage or an error. Only the terminal
      // stream result can commit history, award reply credit or publish speak_done.
      for await (const event of worker.stream(prompt, reason => {
        audioFinished = finishAudio(reason === 'stop').catch(error => {
          failAudio(error)
          return false
        })
      })) {
        if (modelAbort.signal.aborted) break
        if (event.type === 'text' || event.type === 'reasoning') {
          if (progress.firstToken === null) {
            this.requestPhase = 'receiving'
            progress.firstToken = performance.now()
            this.deps.metrics.faults.delete('llm_slow')
            this.deps.metrics.sample('decisionToFirstToken', progress.firstToken - turn.started)
          }
          progress.lastContent = performance.now()
          if (event.type === 'text') progress.responsePhase = 'streaming'
          else if (progress.responsePhase === 'waiting') progress.responsePhase = 'reasoning'
          if (event.type === 'reasoning') {
            this.emit({ type: 'control', ...control(), reasoning_chunk: event.delta }, 'operator')
          } else {
            if (progress.firstText === null) {
              // Visible text belongs to the final answer. No prompt can be resent.
              turn.promptSources = undefined
              progress.firstText = performance.now()
            }
            endThinking()
            const baseline = sentences.backpressureMs(performance.now())
            progress.sentenceBackpressureBaseline = baseline
            try {
              await this.showText(event.delta, false, output)
            } finally {
              const now = performance.now()
              const blocked = sentences.backpressureMs(now) - baseline
              progress.sentenceBackpressureBaseline = null
              progress.blockedMs += blocked
              if (blocked > 0) progress.lastContent = now
            }
          }
        } else if (event.type === 'done') {
          this.llmFailure = event.finishReason === 'stop' ? null : 'error'
          usage = event.usage ?? null
          this.deps.metrics.faults.delete('llm_http')
          if (event.finishReason === 'stop') {
            if (!text.clamped) ending = 'done'
            this.deps.metrics.faults.delete('llm_cut')
          } else {
            this.deps.metrics.faults.add('llm_cut')
            this.deps.metrics.count('llm.incomplete')
            this.deps.observe('llm', { type: 'incomplete', id: decision.id, finishReason: event.finishReason })
          }
        } else {
          this.deps.metrics.count(`llm.error.${event.code}`)
          this.llmFailure = event.status === 408 || event.status === 504 ? 'timeout' : 'error'
          this.deps.metrics.faults.add(event.code === 'llm_cut' ? 'llm_cut' : 'llm_http')
          if (event.status === 401 || event.status === 403) {
            this.llmAuthBlocked = true
            this.queue.clear('llm_auth')
            if (this.pendingTimer !== null) {
              clearTimeout(this.pendingTimer)
              this.pendingTimer = null
            }
            if (this.lastFillerId === decision.id) {
              this.lastFillerId = null
              await turn.playback.cutoff()
            }
          } else if (event.status === 429 || (event.retriable && event.retryAfterMs !== undefined)) {
            this.mutedUntil = performance.now() + (event.retryAfterMs ?? timing.llmRateLimitBackoffMs)
          }
          console.error(JSON.stringify({ type: 'llm.error', id: decision.id, code: event.code, status: event.status }))
          break
        }
      }
    } finally {
      try {
        this.requestPhase = 'idle'
        turn.promptSources = undefined
        clearInterval(watchdog)
        const deviceEndedOk = await (audioFinished ?? finishAudio(ending === 'done'))
        if (text.clamped) ending = 'truncated'
        if (playback.stopped) await playback.cutoff()
        if (turn.abort.signal.aborted) {
          ending = text.midTurnBlocked ? 'truncated' : 'interrupted'
        } else if (text.blocked && !text.midTurnBlocked && text.caption) {
          ending = 'done'
        }
        const completed = ending === 'done' || text.clamped
        const ok = completed && !playback.stopped && !text.midTurnBlocked && audioError === null && deviceEndedOk
        if (!ok && ending === 'done') ending = 'truncated'
        const requeuePaid = retryPaid()
        const said = playback.confirmedText(pipeline)
        const captionOnly = !ok && !turn.abort.signal.aborted && playback.firstAccepted === null &&
          !text.blocked && !!text.caption.trim()
        paidOutcome = text.blocked ? 'filtered' : ok ? 'replied' : ending === 'interrupted' ? 'interrupted' : 'failed'
        if (!text.blocked && !turn.revoked && !requeuePaid && text.caption.trim()) {
          this.deps.context.commit(
            {
              id: decision.id,
              eventId: decision.selected.id,
              kind: decision.proactive ? 'idle' : viewerKind(decision.selected),
              ask: decision.proactive ? '（直播间安静暖场）' : decision.selected.text,
              nickname: decision.proactive ? '暖场' : decision.selected.nickname,
              said,
              delivery: said ? (playback.ended && !pipeline.hasSentenceFailure ? 'spoken' : 'partial')
                : captionOnly ? 'caption_only' : 'unconfirmed',
              captionChars: Array.from(text.caption).length,
              ending,
            },
            !decision.proactive && ok && decision.selected.tags.includes('chat') ? decision.selected.uid : null,
            currentWindow ? { settings: snapshot, others } : undefined
          )
        }
        if (!decision.proactive && !turn.revoked && !requeuePaid && ((ok && said) || text.blocked)) {
          this.window.markReplied(decision.selected)
        }
        const { firstToken, firstText } = progress
        if (!decision.proactive) {
          if (ok && !turn.revoked) {
            this.lastReplyAt = Date.now()
            this.replyFailures = 0
          } else if (!turn.abort.signal.aborted && !turn.revoked && !text.blocked) {
            this.replyFailures++
          }
          this.deps.metrics.recordTurn({
            id: decision.id,
            outcome: ok ? 'ok' : ending === 'interrupted' ? 'interrupted' : 'incomplete',
            stages: {
              window: elapsed(decision.arrived, decision.decidedAt),
              queue: elapsed(decision.decidedAt, turn.started),
              request: elapsed(turn.started, progress.firstRequestFlushedAt),
              token: elapsed(progress.firstRequestFlushedAt, firstToken),
              reasoning: elapsed(firstToken, firstText),
              sentence: elapsed(firstText, pipeline.synthesisStartedAt),
              synthesis: elapsed(pipeline.synthesisStartedAt, pipeline.firstRawPcmAt),
              buffer: elapsed(pipeline.firstRawPcmAt, playback.firstPcm),
              submit: elapsed(playback.firstPcm, playback.firstAccepted),
              device: elapsed(playback.firstAccepted, playback.firstPlayout),
              total: elapsed(decision.arrived, playback.firstPlayout),
            },
          })
        }
        const hit = usage === null ? 0 : (usage.prompt_cache_hit_tokens ?? 0)
        const miss = usage === null ? 0 : (usage.prompt_cache_miss_tokens ?? 0)
        this.emit(
          {
            type: 'metrics',
            id: decision.id,
            firstTokenMs: firstToken === null ? null : firstToken - turn.started,
            firstTextMs: firstText === null ? null : firstText - turn.started,
            usage,
            cacheHitRate: (hit + miss) ? hit / (hit + miss) : null,
            p95Ms: Object.fromEntries(
              Object.keys(budgetMs).map(key => [key, this.deps.metrics.p95(key)])
            ) as TurnMetrics['p95Ms'],
          },
          'operator'
        )
        this.emitSpeakDone({
          id: decision.id,
          ok,
          cancelled: ending === 'interrupted',
          ...(captionOnly ? { captionOnly: true } : {}),
          firstAudioMs: playback.firstAccepted === null ? null : playback.firstAccepted - turn.started,
        })
      } catch (error) {
        await turn.playback.cutoff()
        this.emitSpeakDone({
          id: decision.id,
          ok: false,
          cancelled: turn.abort.signal.aborted && !text.midTurnBlocked,
          firstAudioMs: playback.firstAccepted === null ? null : playback.firstAccepted - turn.started,
        })
        throw error
      } finally {
        if (this.lastFillerId === decision.id) this.lastFillerId = null
        turn.abort.signal.removeEventListener('abort', cancelModel)
        this.active = null
        this.lastActivityAt = performance.now()
        if (retryPaid()) {
          this.queue.enqueue({
            ...decision, id: randomUUID(),
            others: decision.others.filter(event => !this.deps.context.isEventRevoked(event.id)),
          })
        } else if (!turn.revoked) this.queue.settle(decision.selected, paidOutcome)
        this.scheduleNextPending()
      }
    }
  }

  handleCommand = async (frame: ClientFrame, admittedByHub = false): Promise<void | { writeError: unknown }> => {
    if (frame.type === 'PONG') return
    if (frame.type === 'BARGE_IN') {
      await this.operatorInterrupt(frame.scope !== 'current')
      return
    }
    const ack = (ok: boolean, message: string) => {
      this.emit(
        { type: 'ack', requestId: frame.requestId, ok, revision: this.settings.revision, message },
        'operator'
      )
    }
    const canDrainDuringShutdown =
      admittedByHub &&
      (frame.type === 'STAGE_SYNC' ||
        frame.type === 'SETTINGS_SET' ||
        (frame.type === 'MEMORY_OP' && frame.op !== 'flush_summary') ||
        (frame.type === 'MOOD_SET' && frame.op === 'write'))
    if (this.shuttingDown && !canDrainDuringShutdown && !(frame.type === 'MOOD_SET' && frame.op === 'read')) {
      ack(false, '服务正在关闭')
      return
    }
    if (frame.type === 'QUEUE_CONTROL') {
      const error = this.controlQueue(frame)
      if (error !== null) this.publishOperatorStatus()
      ack(error === null, error ?? '队列已更新')
      return
    }
    if (frame.type === 'STAGE_SYNC') {
      const previousModel = this.stageState.modelUrl || this.deps.config.modelUrl || 'default'
      if (frame.modelUrl !== undefined) {
        if (frame.modelUrl === '') {
          ack(false, '模型路径不能为空')
          return
        }
        const validate = this.deps.validateModelUrl ?? (url => validateModelAssets(url))
        const validation = await validate(frame.modelUrl)
        if (!validation.ok) {
          ack(false, `模型不可用：${validation.reason}`)
          return
        }
      }
      const targetModel = frame.modelUrl ?? previousModel
      if (
        frame.viewport !== undefined &&
        frame.viewportModelId !== undefined &&
        frame.viewportModelId !== targetModel
      ) {
        ack(false, '模型已切换，已忽略过期视口更新')
        return
      }
      if (frame.calibration !== undefined && frame.calibration.modelId !== targetModel) {
        ack(false, '模型已切换，已忽略过期校准更新')
        return
      }
      const nextStage: StageSync = {
        ...this.stageState,
        ...(frame.viewport !== undefined ? { viewport: frame.viewport } : {}),
        ...(frame.calibration !== undefined ? { calibration: frame.calibration } : {}),
        ...(frame.modelUrl !== undefined ? { modelUrl: frame.modelUrl } : {}),
      }
      const nextModel = nextStage.modelUrl || this.deps.config.modelUrl || 'default'
      if (nextModel !== previousModel) {
        if (frame.calibration === undefined && nextStage.calibration?.modelId !== nextModel) delete nextStage.calibration
        if (frame.viewport === undefined) delete nextStage.viewport
      }
      try {
        const persisted = nextStage.viewport && !nextStage.modelUrl
          ? { ...nextStage, viewportModelId: nextModel }
          : nextStage
        await saveStageState(persisted, this.deps.runtimeDirectory)
        this.deps.metrics.clearFaultSource('config_io', 'stage_state_save')
        this.deps.metrics.clearFaultSource('config_io', 'stage_state_load')
      } catch (error) {
        this.deps.metrics.setFaultSource('config_io', 'stage_state_save')
        console.error('stage-state.save', String(error))
        this.emit({ type: 'health', ...this.deps.metrics.health() })
        ack(false, '舞台状态写入失败')
        return { writeError: error }
      }
      this.stageState = nextStage
      this.hub.updateStageState(this.stageState, frame.viewport ? frame.requestId : undefined)
      ack(true, '舞台状态已保存')
      return
    }
    if (frame.type === 'DANMAKU_SOURCE_SET') {
      if (!this.deps.switchDanmakuSource) {
        ack(false, '当前运行模式不支持热切换弹幕源')
        return
      }
      try {
        await this.deps.switchDanmakuSource(frame.source)
      } catch (error) {
        ack(false, `切换失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const next: Settings = { ...this.settings, danmakuSource: frame.source, revision: this.settings.revision + 1 }
      let failure: { writeError: unknown } | undefined
      try {
        await saveSettings(next, this.deps.runtimeDirectory)
        this.deps.metrics.clearFaultSource('config_io', 'settings_save')
        this.deps.metrics.clearFaultSource('config_io', 'settings_load')
      } catch (error) {
        failure = { writeError: error }
        this.deps.metrics.setFaultSource('config_io', 'settings_save')
        console.error('settings.save', String(error))
      }
      this.settings = next
      this.hub.updateSettings(this.settings)
      this.emit({ type: 'health', ...this.deps.metrics.health() })
      const label = frame.source === 'blivechat' ? 'BliveChat 身份码' : 'Web 直连'
      ack(true, failure === undefined ? `已切换至${label}并保存` : `已切换至${label}（配置写入失败，重启后可能恢复）`)
      return failure
    }
    if (frame.type === 'BLIVECHAT_HOST_SET') {
      if (!this.deps.controlBlivechatHost) {
        ack(false, '当前运行模式不支持托管 BliveChat 进程')
        return
      }
      try {
        const message = await this.deps.controlBlivechatHost(frame.action)
        ack(true, message)
      } catch (error) {
        ack(false, `${frame.action === 'start' ? '启动' : '停止'}失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (frame.type === 'MEMORY_READ') {
      this.emit({ type: 'memory_snapshot', requestId: frame.requestId, ...this.deps.context.getMemorySnapshot() }, 'operator')
      return
    }
    if (frame.type === 'MEMORY_OP') {
      const result = this.deps.context.applyMemoryOp(frame)
      if (!result.ok) {
        ack(false, result.message)
        return
      }
      // Cancel before the first await, including when persistence later fails.
      if (this.active?.promptSources?.invalidatedBy(frame)) this.invalidatePrompt()
      this.emit({ type: 'memory_snapshot', ...this.deps.context.getMemorySnapshot() }, 'operator')
      if (frame.op !== 'flush_summary' && this.deps.flushMemory) {
        const flushed = await this.deps.flushMemory()
        if (!flushed) {
          this.emit({ type: 'health', ...this.deps.metrics.health() })
          ack(false, '记忆已更新，但写入磁盘失败')
          return { writeError: new Error('memory flush failed') }
        }
      }
      ack(true, result.message)
      return
    }
    if (frame.type === 'MOOD_SET' && frame.op === 'read') {
      this.emit({
        type: 'baseline',
        revision: this.settings.revision,
        mood_baseline: this.settings.mood_baseline,
      })
      return
    }
    if (frame.type === 'PREVIEW') {
      if (
        this.active !== null ||
        this.preview ||
        !this.deps.tts.ready ||
        !this.deps.device.ready ||
        !this.deps.voices.includes(frame.voice)
      ) {
        ack(false, '直播忙或音色不可用')
        return
      }
      try {
        const ok = await this.playLocal(randomUUID(), '你好，这是当前音色的试听。', frame.voice, 'neutral')
        ack(ok, ok ? '试听结束' : '试听未完整播放')
      } catch (error) {
        ack(false, `试听失败：${String(error)}`)
      }
      return
    }
    if (frame.revision !== this.settings.revision) {
      this.hub.updateSettings(this.settings)
      ack(false, 'revision 冲突，已返回最新配置')
      return
    }
    const next: Settings =
      frame.type === 'SETTINGS_SET'
        ? { ...this.settings, ...frame.patch, revision: this.settings.revision + 1 }
        : { ...this.settings, mood_baseline: frame.mood_baseline, revision: this.settings.revision + 1 }
    if (frame.type === 'SETTINGS_SET' && frame.patch.voice !== undefined && !this.deps.voices.includes(next.voice)) {
      ack(false, '音色不可用')
      return
    }
    try {
      await saveSettings(next, this.deps.runtimeDirectory)
      this.deps.metrics.clearFaultSource('config_io', 'settings_save')
      this.deps.metrics.clearFaultSource('config_io', 'settings_load')
    } catch (error) {
      this.deps.metrics.setFaultSource('config_io', 'settings_save')
      console.error('settings.save', String(error))
      this.emit({ type: 'health', ...this.deps.metrics.health() })
      ack(false, '配置写入失败')
      return { writeError: error }
    }
    if ((next.streamTopic ?? '') !== (this.settings.streamTopic ?? '') ||
        (next.streamActivity ?? '') !== (this.settings.streamActivity ?? '')) {
      this.discussionStartedAt = performance.now()
      this.deps.context.resetDiscussion(next.revision)
    }
    this.settings = next
    if (frame.type === 'SETTINGS_SET' && frame.patch.viewerProfilesEnabled !== undefined) {
      this.deps.context.setViewerProfilesEnabled(frame.patch.viewerProfilesEnabled)
    }
    this.hub.updateSettings(this.settings)
    this.lastActivityAt = performance.now()
    this.resetIdleTimer()
    ack(true, '下一轮起生效')
  }

  handleDemo = async (request: DemoRequest): Promise<DemoReply> => {
    const reply = (
      ok: boolean,
      message: string,
      id: string | null = this.localPlayback === null ? null : this.localPlayback.id
    ): DemoReply => ({
      ok,
      message,
      id,
      devicePid: this.deps.device.pid,
      directory: this.deps.auditDirectory,
    })

    if (request.type === 'observe') {
      this.deps.observe('renderer', {
        type: 'samples',
        connected: request.connected,
        samples: request.samples,
      })
      return reply(true, 'observed')
    }
    if (request.type === 'stop_demo') {
      const local = this.localPlayback
      if (!local || local.demoText === null || local.id !== request.id)
        return reply(false, '该演示已结束', null)
      const target = this.activeLocalRun
      this.interrupt('operator')
      await target
      return reply(true, '已打断演示', request.id)
    }
    if (request.type === 'interrupt') {
      const target = this.activeLocalRun ?? this.activeRun
      await this.operatorInterrupt(true)
      await target
      return reply(true, '已打断')
    }
    if (this.shuttingDown) return reply(false, '内核正在关闭')
    if (request.type === 'status') {
      return reply(
        this.deps.tts.ready && this.deps.device.ready,
        this.preview || this.active !== null ? '播放中' : '就绪'
      )
    }
    if (!this.deps.tts.ready || !this.deps.device.ready || this.active !== null || this.preview) {
      return reply(false, '设备未就绪或正在播放')
    }
    const id = randomUUID()
    this.deps.observe('demo', { type: 'submitted', id, text: request.text, emotion: request.emotion })
    void this.playLocal(
      id,
      request.text.normalize('NFKC').trim(),
      this.settings.voice,
      request.emotion,
      true
    ).catch(error => {
      this.deps.metrics.faults.add('tts_sentence')
      this.deps.observe('demo', { type: 'error', id, message: String(error) })
    })
    return reply(true, '已提交', id)
  }

  close(): void {
    this.closed = true
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer)
    this.pendingTimer = null
    this.clearIdleTimer()
    this.queue.clear('operator')
    this.window?.discard?.()
    this.interrupt('operator')
  }

  async waitForActiveTurn(timeoutMs = 2000): Promise<void> {
    const runs = [this.activeRun, this.activeLocalRun].filter((run): run is Promise<void> => run !== null)
    if (runs.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([Promise.all(runs), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs) })])
    } finally {
      clearTimeout(timer)
    }
  }
}
