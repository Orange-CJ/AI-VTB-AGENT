import type { FaultCode } from './faults'
import type { OperatorDiagnostics, OperatorStatus, QueueAction, ReplyItem } from './diagnostics'
import type { budgetMs, initial } from './timing'

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }
export const emotionTags = ['neutral', 'happy', 'surprised', 'pout', 'sad', 'angry'] as const
export type EmotionTag = typeof emotionTags[number]
export type GazeTarget = 'camera' | 'danmaku_box' | 'secondary_monitor' | 'idle'
export type VisemeId = 'closed' | 'a' | 'i' | 'u' | 'mbp'
export type Thinking = 'disabled' | 'low' | 'high' | 'max'
export interface Mood {
  valence: number
  arousal: number
} // [-1,1]、[0,1]
export interface Message {
  role: 'system' | 'user' | 'assistant'
  content: string
}
export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  reasoning_tokens?: number
}
export type StreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'done'; finishReason: string; usage?: Usage }
  | { type: 'error'; status: number | null; code: string; message: string; retriable: boolean; retryAfterMs?: number }

// 外部 JSON 边界。role、空增量、usage-only、传输终止符均非正文。
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function parseErrorStatus(value: unknown): number | null {
  if (typeof value === 'string' && /^[45]\d\d$/.test(value)) return Number(value)
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600 ? value : null
}

const tokenCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

// Both Astra and Chat Completions include cached tokens in the input total.
export function promptCacheCounts(total: number | undefined, hit: unknown): Usage {
  if (total === undefined || !tokenCount(hit) || hit > total) return {}
  return { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: total - hit }
}

export function promptCacheRate(usage: Usage | null): number | null {
  const hit = usage?.prompt_cache_hit_tokens
  if (hit === undefined) return null
  const miss = usage?.prompt_cache_miss_tokens
  const total = miss === undefined ? usage?.prompt_tokens : hit + miss
  if (!total || hit > total || (usage?.prompt_tokens !== undefined && usage.prompt_tokens !== total)) return null
  return hit / total
}

function parseUsage(value: unknown, observe?: (usage: object) => void): Usage | undefined {
  if (!record(value)) return undefined
  const usage: Usage = {}
  for (const key of [
    'prompt_tokens',
    'completion_tokens',
    'prompt_cache_hit_tokens',
    'prompt_cache_miss_tokens',
  ] as const) {
    if (tokenCount(value[key])) usage[key] = value[key]
  }
  const prompt = value.prompt_tokens_details
  if (usage.prompt_cache_miss_tokens === undefined) {
    const hit = usage.prompt_cache_hit_tokens ?? (record(prompt) ? prompt.cached_tokens : undefined)
    Object.assign(usage, promptCacheCounts(usage.prompt_tokens, hit))
  } else if (usage.prompt_tokens === undefined && usage.prompt_cache_hit_tokens !== undefined) {
    // Tool continuations can mix providers' detailed and totals-only usage shapes.
    const total = usage.prompt_cache_hit_tokens + usage.prompt_cache_miss_tokens
    if (tokenCount(total)) usage.prompt_tokens = total
  }
  const details = value.completion_tokens_details
  if (record(details) && tokenCount(details.reasoning_tokens))
    usage.reasoning_tokens = details.reasoning_tokens
  if (!Object.keys(usage).length) return undefined
  observe?.(value)
  return usage
}
function extractContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map(item => {
        if (typeof item === 'string') return item
        if (record(item) && item.type === 'text' && typeof item.text === 'string') return item.text
        return ''
      })
      .join('')
  }
  if (!record(value)) return ''
  if ('content' in value) return extractContent(value.content)
  return ''
}
/** 输入是已解帧的单个 JSON 或原始正文。HTTP/IO 错误由读取边界送入 {error,status}。 */
export function normalizeChunk(raw: unknown, onProviderUsage?: (usage: object) => void): (StreamEvent | { type: 'usage'; usage: Usage })[] {
  if (raw === '[DONE]') return []
  if (!record(raw)) {
    const delta = extractContent(raw)
    return delta ? [{ type: 'text', delta }] : []
  }
  if (raw.error != null && raw.error !== false && raw.error !== '') {
    const err = record(raw.error) ? raw.error : {}
    const code = typeof err.code === 'string' || typeof err.code === 'number' ? String(err.code) : ''
    const status = parseErrorStatus(raw.status) ?? parseErrorStatus(err.status) ?? parseErrorStatus(code)
    return [
      {
        type: 'error',
        status,
        code: code || String(status ?? 'stream'),
        message: String(err.message ?? raw.error),
        retriable: status === 408 || status === 429 || (status !== null && status >= 500),
      },
    ]
  }
  const choices = raw.choices
  const usage = parseUsage(raw.usage, onProviderUsage)
  if (Array.isArray(choices) && !choices.length) return usage ? [{ type: 'usage', usage }] : []
  const choice: unknown = Array.isArray(choices) ? choices[0] : raw
  const delta = record(choice) ? (choice.delta ?? choice.message ?? choice) : choice
  const events: ReturnType<typeof normalizeChunk> = []
  if (record(delta) && typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
    events.push({ type: 'reasoning', delta: delta.reasoning_content })
  }
  const content = extractContent(delta)
  if (content) events.push({ type: 'text', delta: content })
  if (record(choice) && typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0)
    events.push({ type: 'done', finishReason: choice.finish_reason, ...(usage === undefined ? {} : { usage }) })
  else if (usage) events.push({ type: 'usage', usage })
  return events
}

export interface WorldEvent {
  source: string
  id: string
  ts: number
  intensity: number // Unix ms；[0,1]
  /** Only a verified paid gift gets 'gift'. Free or unpriced gifts use 'free_gift'. */
  tags: readonly ('chat' | 'mention' | 'keyword' | 'gift' | 'free_gift' | 'guard' | 'sc')[]
  uid: string | null
  nickname: string
  text: string
}
/** 外部观测 v1。只接收已注册的普通聊天数据。 */
export interface ExternalEvent<Type extends string = string, Data extends JsonObject = JsonObject> {
  source: string
  type: Type
  ts: number
  payload: Data
  schemaVersion: 1
}
export type ExternalChatEvent = ExternalEvent<'chat', {
  messageId: string; viewerId: string; nickname: string; text: string
}>
export const modelId = 'deepseek-flash'
export const llmUrl = 'https://api.deepseek.com/chat/completions'
export const audioFormat = { sampleRate: 48000, channels: 1, format: 0, headerBytes: 14 } as const
/** 未来二进制 WS 帧：小端，偏移 0/4/8/9/10。时长用头内 sampleRate，
 * AudioContext.sampleRate 取决于设备，用它除 sampleCount 会使排程漂移。 */
export interface AudioHeader {
  seq: number
  sampleRate: typeof audioFormat.sampleRate
  channels: typeof audioFormat.channels
  format: typeof audioFormat.format
  sampleCount: number
}
export interface AudioChunk {
  samples: Float32Array
  sampleRate: typeof audioFormat.sampleRate
}
export interface Sentence {
  id: string
  index: number
  text: string
  emotion: EmotionTag
}
export type LiveDanmakuSource = 'web' | 'blivechat'
export type DanmakuSource = LiveDanmakuSource | 'replay'
export type BliveChatHostState = 'stopped' | 'starting' | 'running' | 'external' | 'stopping' | 'error'
export interface BliveChatHostStatus {
  available: boolean
  state: BliveChatHostState
  url: string | null
  managed: boolean
  pid?: number | null
  error?: string
}
export interface Settings {
  revision: number
  mood_baseline: Mood
  persona: string
  thinking: Thinking
  longQuestionLow: boolean
  temperature: number
  top_p: number
  voice: string
  danmakuSource?: LiveDanmakuSource
  idleTalkEnabled?: boolean
  idleTalkIntervalSec?: number
  streamTopic?: string
  streamActivity?: string
  viewerProfilesEnabled?: boolean
}
export interface MemoryChatPair {
  id: string
  eventId?: string
  kind?: ReplyItem['kind'] | 'idle'
  nickname?: string
  ask: string
  said: string
  /** Older records have no device-confirmed delivery metadata. */
  delivery?: 'spoken' | 'partial' | 'caption_only' | 'unconfirmed'
  captionChars?: number
  ending: 'done' | 'truncated' | 'interrupted'
  bucket: 'history' | 'pending' | 'active_batch'
}
export interface MemoryViewerProfile {
  uid: string
  source: 'bili' | 'blivechat' | 'plugin' | 'external'
  traits: { text: string; eventId: string | null }[]
  hitCount: number
  lastSeen: number
  expiresAt: number
}
export interface MemoryCounts {
  historyCount: number
  historyLimit: number
  pendingCount: number
  activeBatchCount: number
  summaryBatchSize: number
  summaryChars: number
  summaryLimit: number
  summarizing: boolean
  summaryFailures: number
  droppedSummaryPairs: number
  profileCount: number
  profileLimit: number
  revokedCount: number
  revokedLimit: number
}
export interface MemoryDirtyPayload {
  version: number
  counts: MemoryCounts
  viewerProfilesEnabled: boolean
  viewerProfileTtlDays: number
}
export interface MemorySnapshotPayload extends MemoryDirtyPayload {
  requestId?: string
  summary: string
  summarizedEventCount: number
  hasUnattributedSummary: boolean
  pairs: MemoryChatPair[]
  profiles: MemoryViewerProfile[]
}
export type MemoryOp =
  | { op: 'set_summary'; baseSummary: string; summary: string }
  | { op: 'clear_summary' }
  | { op: 'flush_summary' }
  | { op: 'delete_pair'; id: string }
  | { op: 'clear_history' }
  | { op: 'add_trait'; uid: string; text: string }
  | { op: 'delete_trait'; uid: string; text: string; eventId: string | null }
  | { op: 'delete_profile'; uid: string }
  | { op: 'clear_profiles' }
  | { op: 'reset_all' }
export interface Health {
  ok: boolean
  status: 'ready' | 'degraded'
  faults: FaultCode[]
  danmakuSource?: DanmakuSource
  danmakuState?: OperatorDiagnostics['input']['state']
}
export interface TurnMetrics {
  id: string
  firstTokenMs: number | null
  firstTextMs: number | null
  usage: Usage | null
  cacheHitRate: number | null
  p95Ms: Record<keyof typeof budgetMs, number | null>
}
export type KernelTuning = Record<
  Extract<
    keyof typeof initial,
    | 'halfLifeMs'
    | 'fillerFadeMs'
    | 'interruptFadeMs'
    | 'wsTickMs'
    | 'biliHeartbeatIntervalMs'
    | 'reconnectBaseMs'
    | 'reconnectCapMs'
    | 'slowClientBytes'
    | 'minSentenceChars'
    | 'maxSentenceChars'
    | 'maxSentenceWaitMs'
    | 'windowSize'
    | 'fillerCooldownMs'
    | 'contextTurns'
    | 'summaryBatch'
    | 'profileLimit'
    | 'dedupLimit'
    | 'viewerCooldownMs'
    | 'dedupMs'
  >,
  number
>
type RefId = string | number
type WithId = { id: RefId }
type Latency = { latencyMs: number }
// Device playback uses the same string turn ID as Control.
type PlaybackClock = { id: string; ts: number }
type Segment = WithId & { index: number; emotion: string }
type NamedFile = { name: string; file: string }
export interface RefModel {
  id: string
  name: string
  format: 'cubism4' | 'cubism2'
  modelFile: string
  baseUrl: string
  modelUrl: string
  expressions: NamedFile[]
  motions: (NamedFile & { group: string })[]
  hiddenParts: string[]
  profileUrl?: string
  scale: number
  opacity: number
  anchor: string
  offsetX: number
  offsetY: number
  fps: number
  idleFps: number
  mode: string
  maxWidth: number
  maxHeight: number
  windowWidth: number
  windowHeight: number
  devicePixelRatioCap: number
  idleMotion: boolean
  blink: boolean
  breathe: boolean
  gazeFollow: boolean
  gazeFollowDeprecated: boolean
  lipSync: boolean
  lipSyncGain: number
  lipSyncSmoothing: number
  idleMoods: Json[]
  expressionMap: JsonObject
}
export interface Look {
  angleX: number
  angleY: number
  bodyAngleX: number
  bodyAngleY: number
  eyeBallX: number
  eyeBallY: number
}
export interface ViewportState {
  panX: number
  panY: number
  zoom: number
}
export interface StageCalibration {
  schemaVersion: 1
  modelId: string
  head: { k: number; d: number; m: number }
  lid: { k: number; d: number; m: number }
  noiseFloor: number
  attackSec: number
  releaseSec: number
  breathPeriodSec: number
  vorGain: number
  vorMax: number
  beatSlope: number
  beatImpulse: number
  beatRearmSec: number
  emotionWeight: number
  idleEnergy: number
  gaze: Record<GazeTarget, [number, number]>
}
// Only this desktop gesture ID may be echoed to stage clients. Never persist it.
export const isViewportRequestId = (id: unknown): id is string =>
  typeof id === 'string' && /^viewport:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)

export interface StageSync {
  viewport?: ViewportState
  calibration?: StageCalibration
  modelUrl?: string
}
export interface Control extends Mood {
  id: string
  emotion_tag: EmotionTag
  mood_baseline: Mood
  gaze_target: GazeTarget
  text_chunk?: string
  reasoning_chunk?: string
  half_life_ms: number
}
// 可由模块声明合并；外部未知名由 WS 解码边界单独记录并忽略。
export interface ServerPayloads {
  speak_request: WithId & Latency & { segments: { content: string; emotion: string }[]; ts: number }
  speak_start: WithId & Latency
  synthesis_start: WithId & {
    ts: number
    units: number | null
    modelLoadMs: number | null
    streaming: boolean
  }
  speech_start: WithId & Latency & { index: number; emotion: string; text: string; intensity: number }
  segment_start: Segment &
    Latency & { requestedEmotion: string; content: string; text: string; fallback: boolean }
  playback_start: PlaybackClock & Latency & { index?: number; emotion?: EmotionTag }
  // Filler-only blocks can share the following speech's turn ID. Mixed blocks count as speech.
  envelope: WithId & Latency & { frames: number[]; high?: number[]; hopMs: number; ts: number; frameTimes?: number[]; filler?: boolean }
  // Reserved adapter input: the current native device publishes RMS envelopes, not phoneme alignment.
  visemes: WithId & { frames: [number, VisemeId][] }
  sentence_end: Segment & {
    sentenceIndex: number
    language: string
    text: string
    chars: number
    audioSec: number
    genMs: number | null
  }
  segment_end: Segment & { seconds: number; pauseAfterMs: number }
  speak_done: WithId & {
    ok: boolean
    cancelled: boolean
    firstAudioMs: number | null
    captionOnly?: boolean
  }
  speech_end: PlaybackClock
  state: Latency & {
    visible: boolean
    overlayVisible: boolean
    mode: string
    windowOpen: boolean
    windowPid: number | null
    speaking: boolean
    emotion: string
    emotionIntensity: number
    look: Look
    content: string
    lastEnvelopeAt: number | null
    model: RefModel | null
  }
  tick: { at: number }
  health: Health
  operator_status: OperatorStatus
  emotion: { name: string; intensity: number }
  look: Look
  visibility: { visible: boolean }
  model_changed: { model: RefModel }
  emotion_clear: Record<never, never>
  clear_emotion: Record<never, never>
  log: { text: string }
  test: { emotion: string; frames: number[] }
  sample_params: { reqId: string; keys: string[] }
  control: Control
  FILLER_TRIGGER: { id: string; clip: string }
  BARGE_IN: { id: string; reason: 'priority' | 'operator' | 'safety' }
  STATE_THINKING: { id: string }
  THINKING_END: { id: string }
  settings: {
    settings: Settings
    tuning: KernelTuning
    models: string[]
    voices: string[]
    ttsLabel?: string
    danmakuSource?: DanmakuSource
    blivechatAvailable?: boolean
    blivechatHost?: BliveChatHostStatus
  }
  stage_sync: StageSync & { viewportRequestId?: string }
  baseline: { revision: number; mood_baseline: Mood }
  ack: { requestId: string; ok: boolean; revision: number; message: string }
  metrics: TurnMetrics
  memory_dirty: MemoryDirtyPayload
  memory_snapshot: MemorySnapshotPayload
}
export type Payload<M, K extends keyof M = keyof M> = { [P in K]: { type: P } & M[P] }[K]
/** seq 按连接递增，从 1 开始；sentAt 沿用 REF，t_server 与它同一 Unix ms。 */
export type ServerFrame = Payload<ServerPayloads> & { seq: number; sentAt: number; t_server: number }
type Write = { requestId: string; revision: number }
export const astraModelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
export type AstraCommand = { action: 'save'; enabled: boolean; model: string } | { action: 'reload' } | { action: 'login' }
export interface ClientPayloads {
  ASTRA_SET: Write & AstraCommand
  MOOD_SET: { op: 'read'; requestId: string } | (Write & { op: 'write'; mood_baseline: Mood })
  SETTINGS_SET: Write & { patch: Partial<Omit<Settings, 'revision' | 'mood_baseline'>> }
  DANMAKU_SOURCE_SET: { requestId: string; source: LiveDanmakuSource }
  BLIVECHAT_HOST_SET: { requestId: string; action: 'start' | 'stop' }
  STAGE_SYNC: { requestId: string; viewportModelId?: string } & StageSync
  PREVIEW: { requestId: string; voice: string }
  BARGE_IN: { requestId: string; scope?: 'current' | 'all' }
  QUEUE_CONTROL: { requestId: string } & QueueAction
  MEMORY_READ: { requestId: string }
  MEMORY_OP: { requestId: string } & MemoryOp
  PONG: { seq: number }
}
export type ClientFrame = Payload<ClientPayloads>
