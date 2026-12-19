import { randomUUID } from 'node:crypto'
import { initial, budgetMs, promptCacheRate, timing } from '../contracts/index'
import type {
  ClientFrame,
  DemoReply,
  DemoRequest,
  EmotionTag,
  Mood,
  OperatorDiagnostics,
  OperatorStatus,
  PaidOutcome,
  QueueAction,
  Payload,
  ServerPayloads,
  Settings,
  StageSync,
  StreamEvent,
  TurnMetrics,
} from '../contracts/index'
import type { Config } from './config'
import { OperatorCommands, type OperatorDeps } from './OperatorCommands'
import type { Metrics } from './Metrics'
import type { ContextManager, PromptSources } from './ContextManager'
import { LLMStreamWorker, type LlmEndpoint, type RequestTrace } from './LLMStreamWorker'
import { makeLlmEndpoint, llmToolsEnabled, llmApiKey } from './LlmEndpoint'
import { ContentSafetyFilter } from './ContentSafety'
import { SentenceStream } from './SentenceStream'
import { TurnWatchdog } from './TurnWatchdog'
import { TurnTextStream } from './TurnTextStream'
import { TTSPipeline } from './TTSPipeline'
import { PlaybackSession, type PlaybackDevice } from './PlaybackSession'
import { priority, type Decision, type Window } from './Window'
import { ReplyQueue } from './ReplyQueue'
import type { StandaloneWSServer } from './StandaloneWSServer'
import type { PluginHost } from './PluginHost'
import type { Prompt, SentenceEngine, StreamEngine } from './types'
import { normalizeEventId, viewerKind } from './types'

export { parseRetryAfterMs } from './retryAfter'

type TtsWorker = SentenceEngine & { ready: boolean; voice: string }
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

// External reply providers get text-only fallback, without model tool grants.
interface ReplyProvider {
  readonly firstClauseChars: number
  readonly ready: boolean
  recover(persona: string): number
  invalidate(): void
  stream(prompt: Prompt, selectedText: string | undefined, signal: AbortSignal,
    trace: (event: RequestTrace) => void, fallback: StreamEngine, tail: (reason: string) => void): AsyncIterable<StreamEvent>
}

export interface CoordinatorDeps extends OperatorDeps {
  getAstraStatus?: () => OperatorStatus['astra']
  replyProvider?: ReplyProvider
  config: Config
  metrics: Metrics
  context: ContextManager
  plugins?: Pick<PluginHost, 'references' | 'modelTools'> | null
  tts: TtsWorker
  device: PlaybackDevice
  shutdownSignal: AbortSignal
  observe: (source: string, raw: Record<string, unknown>) => void
  auditDirectory: string | null
  getLlmKey?: () => string | undefined
  onProviderUsage?: LlmEndpoint['onProviderUsage']
  requestBudget?: LlmEndpoint['budget']
  idleIntervalOverrideMs?: number
}

/** Coordinates turn scheduling, mood decay, LLM->TTS->Device streaming, operator commands, and demo mode. */
export class TurnCoordinator {
  private readonly commands: OperatorCommands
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
  private httpAuthBlocked = false
  private llmFailure: 'timeout' | 'error' | null = null
  private lastReplyAt: number | null = null
  private replyFailures = 0
  private requestPhase: 'idle' | 'requesting' | 'receiving' = 'idle'
  private lastFillerId: string | null = null
  private pendingCutoff: Promise<void> | null = null
  private pendingTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private lastActivityAt = performance.now()
  private idleTopicIndex = 0
  private mood: Mood
  private moodAt = performance.now()
  private readonly llmEndpoint: LlmEndpoint
  private readonly getLlmKey: () => string | undefined
  private readonly safety: ContentSafetyFilter

  constructor(private readonly deps: CoordinatorDeps) {
    this.queue = new ReplyQueue(deps.metrics)
    this.mood = { ...deps.initialSettings.mood_baseline }
    this.getLlmKey = deps.getLlmKey ?? (() => llmApiKey(deps.config))
    this.llmEndpoint = {
      ...makeLlmEndpoint(deps.config),
      onProviderUsage: deps.onProviderUsage,
      budget: deps.requestBudget,
    }
    this.safety = new ContentSafetyFilter(deps.config?.blockedWords ?? [])
    this.commands = new OperatorCommands(deps, {
      emit: (event, audience) => this.emit(event, audience),
      updateSettings: settings => this.hub.updateSettings(settings),
      updateStageState: (state, requestId) => this.hub.updateStageState(state, requestId),
      shuttingDown: () => this.shuttingDown,
      interrupt: clear => this.operatorInterrupt(clear),
      controlQueue: action => {
        const error = this.controlQueue(action)
        if (error !== null) this.publishOperatorStatus()
        return error
      },
      canPreview: voice => this.active === null && !this.preview &&
        deps.tts.ready && deps.device.ready && deps.voices.includes(voice),
      preview: voice => this.playLocal(randomUUID(), '你好，这是当前音色的试听。', voice, 'neutral'),
      memoryChanged: op => {
        this.deps.replyProvider?.invalidate()
        if (this.active?.promptSources?.invalidatedBy(op)) this.invalidatePrompt()
      },
      settingsChanged: () => {
        this.deps.replyProvider?.invalidate()
        this.lastActivityAt = performance.now()
        this.resetIdleTimer()
      },
    })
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
    if (!this.queue.paused && this.lastActivityAt >= this.resumeAt && this.preemptibleTurn?.decision.proactive) {
      this.deps.metrics.count('idle.preempted')
      this.interrupt('priority')
    }
    return !this.active && !this.preview && !this.pending && !this.pendingCutoff &&
      !this.queue.paused && !this.llmAuthBlocked && this.lastActivityAt >= this.resumeAt
  }

  get currentSettings(): Settings {
    return this.commands.settings
  }

  get currentStageState(): StageSync {
    return this.commands.stageState
  }

  get pendingCount(): number {
    return this.queue.count
  }

  // Only a single-provider setup can permanently reject every queued decision.
  private get llmAuthBlocked(): boolean {
    return this.httpAuthBlocked && !this.deps.replyProvider
  }

  private get resumeAt(): number {
    if (this.deps.replyProvider?.ready) return 0
    return this.httpAuthBlocked ? Infinity : this.mutedUntil
  }

  providerChanged(): void {
    if (this.httpAuthBlocked || this.mutedUntil > performance.now()) this.scheduleNextPending()
    else this.publishOperatorStatus()
  }

  get llmState(): OperatorDiagnostics['llm'] {
    if (!this.getLlmKey()) return 'no_key'
    if (this.resumeAt === Infinity) return 'auth_failed'
    if (performance.now() < this.resumeAt) return 'cooldown'
    return this.requestPhase === 'idle' ? this.llmFailure ?? 'idle' : this.requestPhase
  }

  get operatorStatus(): OperatorStatus {
    // A stopped turn is no longer current, but a manual reply must wait for cutoff to finish.
    const current = this.active && !this.active.revoked && !this.active.abort.signal.aborted ? this.active.decision : null
    return {
      llm: this.llmState,
      ...(this.deps.getAstraStatus && { astra: this.deps.getAstraStatus() }),
      cooldownMs: this.httpAuthBlocked ? 0 : Math.max(0, Math.ceil(this.resumeAt - performance.now())),
      lastReplyAt: this.lastReplyAt,
      failures: this.replyFailures,
      ...this.queue.snapshot(current, !!this.active || this.preview),
    }
  }

  publishOperatorStatus(): void {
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
        mood_baseline: this.currentSettings.mood_baseline,
        emotion_tag: emotion,
        gaze_target: 'camera',
        half_life_ms: initial.halfLifeMs,
        text_chunk: demoText,
      })
    }
  }

  canTriggerFiller = (id: string): boolean => {
    const triggered =
      Boolean(this.getLlmKey()) &&
      !this.queue.paused &&
      !this.llmAuthBlocked &&
      !this.preview &&
      this.pendingCutoff === null &&
      (this.active === null || this.active.decision.id === id) &&
      this.pending === null &&
      performance.now() >= this.resumeAt &&
      this.deps.device.filler(id)
    if (triggered) this.lastFillerId = id
    return triggered
  }

  private getMood(): Mood {
    const now = performance.now()
    const q = Math.exp((-Math.LN2 * (now - this.moodAt)) / initial.halfLifeMs)
    const base = this.currentSettings.mood_baseline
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
      if (this.llmAuthBlocked || !this.getLlmKey() || performance.now() < this.resumeAt)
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
      this.currentSettings.idleTalkEnabled !== true ||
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
      Math.max(30, Math.min(600, this.currentSettings.idleTalkIntervalSec ?? 75)) * 1000
    this.armIdleTimer(this.lastActivityAt + intervalMs)
  }

  private armIdleTimer(dueAt: number): void {
    if (dueAt === Infinity) return
    const delay = Math.min(2_147_483_647, Math.max(50, Math.ceil(dueAt - performance.now())))
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.triggerIdleTurn()
    }, delay)
    this.idleTimer.unref?.()
  }

  private triggerIdleTurn(): void {
    if (
      this.currentSettings.idleTalkEnabled !== true ||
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
    if (!this.deps.tts?.ready || !this.deps.device?.ready || !this.getLlmKey()) {
      this.lastActivityAt = performance.now()
      this.resetIdleTimer()
      return
    }
    // Only recover when a turn is due. Warmup notifies us, but quota expiry can be silent.
    if (performance.now() < this.resumeAt) {
      const retryAt = this.deps.replyProvider?.recover(this.currentSettings.persona) ?? Infinity
      this.armIdleTimer(Math.min(this.resumeAt, retryAt))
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
    if (this.active !== null || this.preview || this.queue.paused || now < this.resumeAt || this.pending !== null) {
      // The device and stage reject stopped playback IDs. Keep the original event for revocation.
      if (this.stopFiller(decision.id, 'priority')) decision = { ...decision, id: randomUUID() }
      const admitted = this.queue.enqueue(decision)
      enqueuePaidOthers()
      const head = this.pending
      const turn = this.preemptibleTurn
      if (!this.queue.paused && admitted && head !== null && now >= this.resumeAt && turn !== null) {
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
    this.deps.replyProvider?.invalidate()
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
      const resumeAt = this.resumeAt
      if (blocked || resumeAt > now) {
        const retryAt = blocked ? Infinity : this.deps.replyProvider?.recover(this.currentSettings.persona) ?? Infinity
        this.armPendingTimer(Math.min(blocked ? Infinity : resumeAt, retryAt, this.queue.nextExpiry))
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
      mood_baseline: this.currentSettings.mood_baseline,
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
    const emotion = decision.priority >= 3 ? 'happy' : 'neutral'
    const fastFirstClause = Boolean(this.deps.tts.segmentText) && this.deps.config.ttsPlaybackMode !== 'sentence'
    const shortOpening = fastFirstClause ? this.deps.replyProvider?.firstClauseChars : undefined
    const sentences = new SentenceStream(
      decision.id,
      emotion,
      shortOpening ?? initial.minSentenceChars,
      initial.maxSentenceChars,
      false,
      {
        firstClauseWeakCut: fastFirstClause,
        firstClauseWeakMinChars: shortOpening,
        firstSentenceGraceMs: fastFirstClause && this.deps.config.ttsPlaybackMode === 'adaptive'
          ? initial.firstSentenceGraceMs : undefined,
      }
    )
    const modelAbort = new AbortController()
    const text = new TurnTextStream(emotion, {
      sentences,
      signal: turn.abort.signal,
      modelAbort,
      safety: this.safety,
      blockedReply: this.deps.config.blockedReply,
      emitText: visible => this.emit({ type: 'control', ...control(), text_chunk: visible }),
      onBlocked: () => {
        this.deps.metrics.count('safety.blocked')
        this.deps.observe('safety', { type: 'blocked', id: decision.id })
        if (!turn.tailAbort) modelAbort.abort()
      },
      onCutoff: () => {
        turn.abort.abort()
        void turn.playback.cutoff()
        // Clear captions and reconnect snapshots before waiting for the provider tail.
        this.emit({ type: 'BARGE_IN', id: decision.id, reason: 'safety' })
      },
    })
    const cancelModel = () => {
      // A safety cutoff after finish_reason still owes the provider's error/usage tail.
      if (!text.midTurnBlocked || !turn.tailAbort) modelAbort.abort()
      sentences.cancel()
    }
    turn.abort.signal.addEventListener('abort', cancelModel, { once: true })

    const snapshot: Settings = structuredClone(this.currentSettings)
    // A queue pause or plugin filter can span a topic change. Still answer the
    // selected message, but don't seed the new discussion with the old window.
    const currentWindow = decision.arrived >= this.commands.discussionStartedAt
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

    // Local previews and demos keep their own playback path without the live word list.
    this.deps.tts.voice = snapshot.voice
    const pipeline = new TTSPipeline(
      this.deps.tts,
      turn.abort.signal,
      this.emit,
      this.deps.config,
      event => this.deps.observe('pipeline', event),
      undefined,
      this.safety.active ? { filter: this.safety, onBlock: text.block } : undefined
    )

    let thinkingEnded = false
    let ending: 'done' | 'truncated' | 'interrupted' = 'truncated'
    let paidOutcome: PaidOutcome = 'failed'
    const retryPaid = () => turn.retryUnplayedPaid && !this.shuttingDown && !this.llmAuthBlocked &&
      !turn.revoked && !text.blocked && decision.priority >= 3 && playback.firstAccepted === null
    let usedFallback = false
    let retryIfUndelivered = false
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
    const watchdog = new TurnWatchdog({
      started: turn.started,
      modelAbort,
      metrics: this.deps.metrics,
      backpressureMs: now => sentences.backpressureMs(now),
      onSlow: decision.proactive ? undefined : () => this.window.tryFiller(decision.id),
      onTimeout: (reason, elapsedMs) => {
        this.llmFailure = 'timeout'
        this.deps.observe('llm', { type: 'watchdog_abort', id: decision.id, reason, elapsedMs })
      },
    })
    const audio = playback.pump(pipeline, sentences, () => this.pendingCutoff, at => {
      if (watchdog.firstToken !== null) this.deps.metrics.sample('firstTokenToPcm', at - watchdog.firstToken)
    }).then(submitted => {
      if (!submitted) failAudio(new Error('device lost during audio submission'))
    }).catch(failAudio)

    let audioFinished: Promise<boolean> | undefined
    const finishAudio = async (complete: boolean) => {
      endThinking()
      if (!turn.abort.signal.aborted) {
        await text.finish(complete)
        // No caption after the final safety check means no fallback was queued for synthesis.
        turn.filteredWithoutReply = text.blocked && !text.caption
      }
      if (playback.stopped || audioError !== null) sentences.cancel()
      else await sentences.end()
      await audio
      return playback.finish(pipeline)
    }

    try {
      const { replyProvider } = this.deps
      const httpBlocked = this.httpAuthBlocked || performance.now() < this.mutedUntil
      const key = httpBlocked ? undefined : this.getLlmKey()
      if (!key && !httpBlocked) this.deps.metrics.faults.add('llm_http')
      if (!key && !replyProvider) return
      const plugins = decision.proactive ? null : this.deps.plugins
      const references = plugins ? await plugins.references(decision.selected, modelAbort.signal) : undefined
      if (modelAbort.signal.aborted) return
      const tools = !replyProvider && plugins && llmToolsEnabled(this.llmEndpoint, snapshot.thinking) ? plugins.modelTools() : []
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
      const trace = (event: RequestTrace) => {
        const now = performance.now()
        watchdog.trace(event, now)
        if (event.type === 'response_progress') return
        if (event.type === 'tool_tail') {
          continuing = true
        } else if (event.type === 'response_headers' && (!tools.length || continuing)) {
          // Only tool selection can still issue a new request after receiving headers.
          turn.promptSources = undefined
        } else if (event.type === 'content_finished') {
          turn.tailAbort = modelAbort
          turn.promptSources = undefined
          watchdog.stop()
        }
        this.deps.observe('llm', { ...event, id: decision.id, elapsedMs: Math.round(now - turn.started) })
      }
      const worker = key ? new LLMStreamWorker(key, snapshot, modelAbort.signal, this.llmEndpoint, trace, tools) : null
      this.requestPhase = 'requesting'
      // Drain audio while the provider sends usage or an error. Only the terminal
      // stream result can commit history, award reply credit or publish speak_done.
      const tail = (reason: string) => {
        audioFinished = finishAudio(reason === 'stop').catch(error => {
          failAudio(error)
          return false
        })
      }
      const selectedText = replyProvider && !decision.proactive && ['chat', 'sc'].includes(viewerKind(decision.selected))
        ? decision.selected.text : undefined
      const stream = replyProvider ? replyProvider.stream(prompt, selectedText, modelAbort.signal, trace, {
        async *stream(messages, onTail) {
          usedFallback = true
          if (worker) yield* worker.stream(messages, onTail)
          else retryIfUndelivered = true
        },
      }, tail) : worker!.stream(prompt, tail)
      for await (const event of stream) {
        if (modelAbort.signal.aborted) break
        if (event.type === 'text' || event.type === 'reasoning') {
          if (watchdog.firstToken === null) this.requestPhase = 'receiving'
          // Visible text belongs to the final answer. No prompt can be resent.
          if (event.type === 'text' && watchdog.firstText === null) turn.promptSources = undefined
          watchdog.token(event.type)
          if (event.type === 'reasoning') {
            this.emit({ type: 'control', ...control(), reasoning_chunk: event.delta }, 'operator')
          } else {
            endThinking()
            watchdog.beginAppend()
            try {
              await text.append(event.delta)
            } finally {
              watchdog.endAppend()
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
          const http = !replyProvider || usedFallback
          const auth = http && (event.status === 401 || event.status === 403)
          const limited = http && (event.status === 429 || (event.retriable && event.retryAfterMs !== undefined))
          // Only a fallback auth error has another route. Never replay a completed stream or spin on a zero delay.
          retryIfUndelivered = !turn.tailAbort && (auth ? usedFallback : limited && event.retryAfterMs !== 0)
          if (auth) {
            this.httpAuthBlocked = true
            if (this.llmAuthBlocked) {
              this.queue.clear('llm_auth')
              if (this.pendingTimer !== null) {
                clearTimeout(this.pendingTimer)
                this.pendingTimer = null
              }
            }
            if (this.lastFillerId === decision.id) {
              this.lastFillerId = null
              await turn.playback.cutoff()
            }
          } else if (limited) {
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
        watchdog.stop()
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
        // A backup failure has no Astra conversation to discard. Invalidating it
        // would also retire an unrelated warmup before it can take the queue.
        if (!usedFallback && (!ok || text.blocked || turn.revoked || text.clamped)) this.deps.replyProvider?.invalidate()
        if (!ok && ending === 'done') ending = 'truncated'
        // finishAudio may have published a final caption held by the safety filter.
        if (retryIfUndelivered && !turn.abort.signal.aborted && !text.caption) turn.retryUnplayedPaid = true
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
        const { firstToken, firstText } = watchdog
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
              request: elapsed(turn.started, watchdog.firstRequestFlushedAt),
              token: elapsed(watchdog.firstRequestFlushedAt, firstToken),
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
        this.emit(
          {
            type: 'metrics',
            id: decision.id,
            firstTokenMs: firstToken === null ? null : firstToken - turn.started,
            firstTextMs: firstText === null ? null : firstText - turn.started,
            usage,
            cacheHitRate: promptCacheRate(usage),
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

  handleCommand = async (frame: ClientFrame, admittedByHub = false) => {
    const result = await this.commands.handle(frame, admittedByHub)
    if (frame.type === 'ASTRA_SET' && frame.action !== 'reload') this.publishOperatorStatus()
    return result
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
      this.currentSettings.voice,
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
