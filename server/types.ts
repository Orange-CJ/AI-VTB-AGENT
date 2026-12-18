import type { AudioChunk, EmotionTag, MemoryChatPair, Message, Payload, ReplyItem, Sentence, ServerPayloads, StreamEvent, WorldEvent } from '../contracts/index'
export type Submit = (event: Payload<ServerPayloads>, audience?: 'stage' | 'operator' | 'all') => void
export type Prompt = readonly Message[]
export class SummaryAuthError extends Error {}
export class SummaryUnavailable extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message)
  }
}
export const normalizeEventId = (id: string): string => Array.from(id).slice(0, 200).join('')
export function viewerKind(event: WorldEvent): ReplyItem['kind'] {
  return event.tags.includes('sc') ? 'sc' : event.tags.includes('guard') ? 'guard'
    : event.tags.includes('gift') || event.tags.includes('free_gift') ? 'gift' : 'chat'
}
export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (/^((deepseek|llm|gemini|openai|anthropic)_api_key|bili_cookie|vtuber_event_tokens|vtuber_plugin_data_dir|vtuber_astra_(home|enabled|model|keywords))$/i.test(key)) delete env[key]
  }
  return env
}
export type ChatPair = Omit<MemoryChatPair, 'bucket'>
export interface StreamEngine {
  stream(messages: Prompt, onTailWait?: (reason: string) => void): AsyncIterable<StreamEvent>
}
export type SentenceFailure = 'skipped' | 'failed' | 'partial'
export interface SentenceEngine {
  productionRtf: number
  firstGroupSec?: number
  firstGroupIntervalMs?: number
  readonly coldStart?: boolean
  firstGroupTiming?: { generationMs: number; projectedIntervalMs?: number }
  segmentText?: boolean
  firstBufferSec?: number
  initialFirstBufferSec?: number
  gainDb?(emotion: EmotionTag): number
  synthesize(
    sentence: Sentence,
    signal: AbortSignal,
    onFailure?: (result: SentenceFailure) => void,
    // Unlike a sentence failure, an engine exit invalidates queued audio even while next() is suspended.
    onFatal?: (error: Error) => void,
    // Check the exact text after engine-specific normalization, before starting the job.
    allowSpeech?: (spoken: string) => boolean
  ): AsyncIterable<AudioChunk>
}
/** 有界单生产者/单消费者队列。close 后未消费项仍可读；满时生产者等待。 */
export class Channel<T> implements AsyncIterable<T> {
  private values: T[] = []
  private readers: (() => void)[] = []
  private writers: (() => void)[] = []
  private closed = false
  constructor(private readonly capacity: number) {}
  get length(): number {
    return this.values.length
  }
  get maxCapacity(): number {
    return this.capacity
  }
  async push(value: T): Promise<void> {
    while (!this.closed && this.values.length >= this.capacity)
      await new Promise<void>(r => this.writers.push(r))
    if (this.closed) return
    this.values.push(value)
    this.readers.splice(0).forEach(r => r())
  }
  close(): void {
    this.closed = true
    this.readers.splice(0).forEach(r => r())
    this.writers.splice(0).forEach(r => r())
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      while (!this.closed && this.values.length === 0) await new Promise<void>(r => this.readers.push(r))
      if (this.values.length === 0) return
      const value = this.values.shift()!
      const writer = this.writers.shift()
      if (writer !== undefined) writer()
      yield value
    }
  }
}
export const blivechatSource = 'blivechat-open'
export const blivechatViewerPrefix = `${blivechatSource}:`
export const numericViewerIdPattern = /^[1-9]\d{0,127}$/u
export const openIdPattern = /^[A-Za-z0-9_.-]{1,128}$/u

