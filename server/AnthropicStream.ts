import type { Settings, StreamEvent } from '../contracts/index'
import type { LlmEndpoint } from './LlmEndpoint'
import { toolSchema, type CompletionMessage } from './PluginTools'
import { check, count, nativeJson, nativeUsage, providerError, record, splitMessages, type NativeContext } from './NativeStream'

export function anthropicRequest(endpoint: LlmEndpoint, settings: Readonly<Settings>,
  messages: readonly CompletionMessage[], { round, history, tools: available }: NativeContext) {
  const { prompt, results } = splitMessages(messages)
  const system = prompt.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
  const tools = (round || results.length) && available.map(tool => {
    const { name, description, parameters } = toolSchema(tool).function
    return { name, description, input_schema: parameters }
  })
  const effort = settings.thinking === 'disabled' ? 'low' : settings.thinking
  return JSON.stringify({
    model: endpoint.model, stream: true, max_tokens: endpoint.budget?.maxTokens ?? 4096,
    ...(system && { system }),
    messages: [
      ...prompt.filter(m => m.role !== 'system'),
      ...(results.length ? [
        { role: 'assistant', content: history },
        { role: 'user', content: results.map(r => ({
          type: 'tool_result', tool_use_id: r.tool_call_id, content: r.content,
          ...(JSON.parse(r.content).error && { is_error: true }),
        })) },
      ] : []),
    ],
    output_config: { effort },
    ...(settings.thinking !== 'disabled' && { thinking: { type: 'adaptive' } }),
    ...(tools && { tools }),
    ...(results.length && { tool_choice: { type: 'none' } }),
  })
}

type Block = Record<string, unknown>
export class AnthropicStream {
  private started = false
  private next = 0
  private block?: Block
  private args = ''
  private calls = 0
  private stop?: string
  private historyLength = 0
  private readonly usage: Record<string, unknown> = {}
  constructor(private readonly ctx: NativeContext) {}

  read(frame: Block): StreamEvent[] {
    const { round, history, progress } = this.ctx
    if (frame.type === 'error') return [providerError(frame.error)]
    if (frame.type === 'ping') return []
    if (frame.type === 'message_start') {
      check(!this.started && record(frame.message))
      this.started = true
      if (record(frame.message.usage)) this.mergeUsage(frame.message.usage)
      return []
    }
    check(this.started)
    if (frame.type === 'message_delta') {
      check(!this.block && record(frame.delta))
      if (frame.delta.stop_reason != null) {
        check(!this.stop && typeof frame.delta.stop_reason === 'string')
        this.stop = frame.delta.stop_reason
      }
      // Output token counts are cumulative, not increments.
      if (record(frame.usage)) this.mergeUsage(frame.usage)
      return []
    }
    if (frame.type === 'message_stop') {
      check(!this.block && this.stop)
      const finishReason = this.stop === 'end_turn' || this.stop === 'stop_sequence' ? 'stop' :
        this.stop === 'tool_use' ? 'tool_calls' : this.stop === 'max_tokens' ? 'length' :
        this.stop === 'refusal' ? 'content_filter' : 'incomplete'
      check(finishReason !== 'tool_calls' || this.calls > 0)
      if (finishReason === 'tool_calls')
        check(history.every(b => b.type !== 'thinking' || (typeof b.signature === 'string' && b.signature.trim())))
      check(finishReason !== 'stop' || !this.calls)
      const usage = nativeUsage(this.usage, true)
      if (usage) this.ctx.onUsage?.(this.usage)
      return [{ type: 'done', finishReason, usage }]
    }
    if (typeof frame.type !== 'string' || !frame.type.startsWith('content_block_')) return []
    check(!this.stop && count(frame.index) && frame.index === this.next)
    if (frame.type === 'content_block_start') {
      const block = frame.content_block
      check(!this.block && record(block))
      this.block = block
      if (block.type === 'tool_use') {
        check(round && this.calls < 4 && record(block.input))
        this.args = ''
      } else if (block.type === 'text' || block.type === 'thinking') {
        if (block.type === 'thinking') check(block.signature === undefined || typeof block.signature === 'string')
        const delta = block[block.type]
        check(typeof delta === 'string')
        if (delta) return [{ type: block.type === 'text' ? 'text' : 'reasoning', delta }]
      } else check(block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.trim())
      return []
    }
    const block = this.block
    check(block)
    if (frame.type === 'content_block_stop') {
      if (block.type === 'tool_use') {
        check(round)
        if (this.args) {
          check(record(block.input) && !Object.keys(block.input).length)
          block.input = nativeJson(this.args)
        }
        check(record(block.input))
        round.addNativeCall(block.id, block.name, JSON.stringify(block.input))
        this.calls++
      }
      if (round) {
        this.historyLength += JSON.stringify(block).length
        check(this.historyLength <= 1048576)
        history.push(block)
      }
      this.block = undefined
      this.next++
      return []
    }
    check(frame.type === 'content_block_delta' && record(frame.delta))
    const delta = frame.delta
    if (delta.type === 'input_json_delta') {
      check(block.type === 'tool_use' && typeof delta.partial_json === 'string')
      this.args += delta.partial_json
      check(this.args.length <= 4096)
      if (delta.partial_json) progress()
      return []
    }
    if (delta.type === 'signature_delta') {
      check(block.type === 'thinking' && typeof delta.signature === 'string')
      const signature = String(block.signature ?? '') + delta.signature
      check(signature.length <= 1048576)
      block.signature = signature
      return []
    }
    const key = delta.type === 'text_delta' ? 'text' : 'thinking'
    check((delta.type === 'text_delta' || delta.type === 'thinking_delta') && block.type === key)
    const value = delta[key]
    check(typeof value === 'string')
    if (round) {
      const accumulated = String(block[key]) + value
      check(accumulated.length <= 1048576)
      block[key] = accumulated
    }
    return value ? [{ type: key === 'text' ? 'text' : 'reasoning', delta: value }] : []
  }

  private mergeUsage(update: Block) {
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      if (count(update[key])) this.usage[key] = update[key]
    }
  }
}
