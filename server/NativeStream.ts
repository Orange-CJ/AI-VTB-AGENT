import type { StreamEvent, Usage } from '../contracts/index'
import type { CompletionMessage, ModelTool, ToolRound } from './PluginTools'

// Opaque provider items live for one tool round only, never in conversation memory.
export type NativeHistory = Record<string, unknown>[]
export interface NativeContext {
  round?: ToolRound
  history: NativeHistory
  tools: readonly ModelTool[]
  onUsage?: (usage: object) => void
  progress: () => void
}

export function splitMessages(messages: readonly CompletionMessage[]) {
  const prompt = messages.filter(m => m.role !== 'tool' && !('tool_calls' in m))
  const results = messages.filter(m => m.role === 'tool')
  return { prompt, results }
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('invalid native LLM stream')
}

// Native parse errors must not echo provider payloads (including signed thinking blocks).
export function nativeJson(value: string): unknown {
  try { return JSON.parse(value) } catch { throw new Error('invalid native LLM JSON') }
}

export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function nativeUsage(value: unknown, anthropic: boolean): Usage | undefined {
  if (!record(value)) return
  const usage: Usage = {}
  const input = value.input_tokens
  if (count(input)) {
    usage.prompt_tokens = input
    const hit = anthropic ? value.cache_read_input_tokens :
      record(value.input_tokens_details) ? value.input_tokens_details.cached_tokens : undefined
    if (anthropic && count(value.cache_creation_input_tokens))
      usage.prompt_tokens += value.cache_creation_input_tokens
    if (count(hit) && (anthropic || hit <= input)) {
      if (anthropic) usage.prompt_tokens += hit
      usage.prompt_cache_hit_tokens = hit
      usage.prompt_cache_miss_tokens = usage.prompt_tokens - hit
    }
  }
  if (count(value.output_tokens)) usage.completion_tokens = value.output_tokens
  if (record(value.output_tokens_details) && count(value.output_tokens_details.reasoning_tokens))
    usage.reasoning_tokens = value.output_tokens_details.reasoning_tokens
  return Object.keys(usage).length ? usage : undefined
}

export function providerError(error: unknown): StreamEvent {
  const code = record(error) ? error.code ?? error.type : null
  const name = typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'stream_error'
  const statuses = new Map([
    ['authentication_error', 401], ['invalid_api_key', 401], ['permission_error', 403],
    ['rate_limit_error', 429], ['rate_limit_exceeded', 429], ['insufficient_quota', 429],
    ['server_error', 500], ['api_error', 500], ['overloaded_error', 529],
  ])
  const status = statuses.get(name) ?? null
  return { type: 'error', status, code: name, message: 'LLM stream error: ' + name,
    retriable: status === 429 || (status !== null && status >= 500) }
}
