import { timing } from '../contracts/index'
import type { RequestTrace } from './LLMStreamWorker'
import type { Metrics } from './Metrics'

type TimeoutReason = 'turn_deadline' | 'request_not_sent' | 'first_token' | 'first_text' | 'stream_idle'

interface WatchdogOptions {
  started: number
  modelAbort: AbortController
  metrics: Metrics
  backpressureMs: (now: number) => number
  onSlow?: () => void
  onTimeout: (reason: TimeoutReason, elapsedMs: number) => void
}

/** One deadline spans retries and tool continuations. Each completion has its own silence clocks. */
export class TurnWatchdog {
  firstToken: number | null = null
  firstText: number | null = null
  firstRequestFlushedAt: number | null = null
  private requestStartedAt: number
  private requestFlushedAt: number | null = null
  private phase: 'waiting' | 'reasoning' | 'streaming' | 'tool_tail' = 'waiting'
  private lastContent: number
  private blockedMs = 0
  private backpressureBaseline: number | null = null
  private slowTriggered = false
  private readonly timer: ReturnType<typeof setInterval>

  constructor(private readonly options: WatchdogOptions) {
    this.requestStartedAt = this.lastContent = options.started
    this.timer = setInterval(() => this.check(), 100)
  }

  stop(): void {
    clearInterval(this.timer)
  }

  trace(event: RequestTrace, now: number): void {
    if (event.type === 'request' || event.type === 'transport_error') {
      // ECONNRESET retries share the send budget of the current completion.
      if (event.type === 'request' && event.attempt === 1) this.requestStartedAt = now
      this.requestFlushedAt = null
      this.phase = 'waiting'
    } else if (event.type === 'request_flushed') {
      this.requestFlushedAt = now
      this.firstRequestFlushedAt ??= now
    } else if (event.type === 'response_progress' && this.phase !== 'tool_tail') {
      // Tool arguments and provisional prose count as activity without starting TTFT.
      this.phase = 'streaming'
      this.lastContent = now
    } else if (event.type === 'tool_tail') {
      this.phase = 'tool_tail'
    }
  }

  token(type: 'reasoning' | 'text'): void {
    if (this.firstToken === null) {
      this.firstToken = performance.now()
      this.options.metrics.faults.delete('llm_slow')
      this.options.metrics.sample('decisionToFirstToken', this.firstToken - this.options.started)
    }
    this.lastContent = performance.now()
    if (type === 'text') {
      this.phase = 'streaming'
      this.firstText ??= performance.now()
    } else if (this.phase === 'waiting') {
      this.phase = 'reasoning'
    }
  }

  beginAppend(): void {
    this.backpressureBaseline = this.options.backpressureMs(performance.now())
  }

  endAppend(): void {
    const now = performance.now()
    const blocked = this.options.backpressureMs(now) - this.backpressureBaseline!
    this.backpressureBaseline = null
    this.blockedMs += blocked
    if (blocked > 0) this.lastContent = now
  }

  private check(): void {
    const { modelAbort, started, metrics, onSlow, onTimeout } = this.options
    if (modelAbort.signal.aborted) return
    const now = performance.now()
    const elapsed = now - started
    const blocked = this.backpressureBaseline === null ? 0 : this.options.backpressureMs(now) - this.backpressureBaseline
    if (!this.slowTriggered && onSlow && this.firstToken === null && elapsed >= timing.llmFillerMs) {
      this.slowTriggered = true
      metrics.faults.add('llm_slow')
      onSlow()
    }
    let reason: TimeoutReason | undefined
    if (elapsed - this.blockedMs - blocked >= timing.llmTurnDeadlineMs) reason = 'turn_deadline'
    else if (this.phase === 'tool_tail') return // bounded by the SSE tail and plugin RPC timers
    else if (this.phase === 'waiting' && this.requestFlushedAt === null && now - this.requestStartedAt >= timing.llmAbortMs)
      reason = 'request_not_sent'
    else if (this.phase !== 'streaming' && this.requestFlushedAt !== null && now - this.requestFlushedAt >= timing.llmFirstTokenMs)
      reason = this.phase === 'waiting' ? 'first_token' : 'first_text'
    else if (this.phase !== 'waiting' && now - this.lastContent - blocked >= timing.llmAbortMs)
      reason = 'stream_idle'
    if (reason) {
      onTimeout(reason, Math.round(elapsed))
      metrics.faults.add('llm_cut')
      modelAbort.abort()
    }
  }
}
