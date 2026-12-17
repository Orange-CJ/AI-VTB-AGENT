import type { Settings, StreamEvent } from '../contracts/index'
import type { LlmEndpoint } from './LlmEndpoint'
import { toolSchema, type CompletionMessage } from './PluginTools'
import { check, count, nativeUsage, providerError, record, splitMessages, type NativeContext } from './NativeStream'

export function responsesRequest(endpoint: LlmEndpoint, settings: Readonly<Settings>,
  messages: readonly CompletionMessage[], { round, history }: NativeContext) {
  const { prompt, results } = splitMessages(messages)
  const effort = settings.thinking !== 'disabled' ? settings.thinking :
    ['gpt-6-luna', 'gpt-6.1-terra'].includes(endpoint.model) ? 'none' :
    ['gpt-6.2-sol', 'gpt-6.3-astra'].includes(endpoint.model) ? 'low' : undefined
  const tools = round?.tools.map(tool => ({ type: 'function', ...toolSchema(tool).function, strict: true }))
  return JSON.stringify({
    model: endpoint.model, stream: true, store: false,
    input: [...prompt, ...history, ...results.map(r => ({
      type: 'function_call_output', call_id: r.tool_call_id, output: r.content,
    }))],
    ...(effort && { reasoning: { effort } }),
    ...(endpoint.budget && { max_output_tokens: endpoint.budget.maxTokens }),
    ...(tools && { tools, include: ['reasoning.encrypted_content'] }),
  })
}

interface PendingCall {
  id?: string
  callId?: string
  name?: string
  args: string
  complete: boolean
}

export class ResponsesStream {
  private readonly pending = new Map<number, PendingCall>()
  private refused = false
  constructor(private readonly ctx: NativeContext) {}

  read(frame: Record<string, unknown>): StreamEvent[] {
    const { round, history, progress } = this.ctx
    switch (frame.type) {
      case 'error': return [providerError(frame.error ?? frame)]
      case 'response.failed': return [providerError(record(frame.response) && frame.response.error)]
      case 'response.refusal.delta':
      case 'response.refusal.done':
        this.refused = true
        return []
      case 'response.output_text.delta':
      case 'response.reasoning_summary_text.delta':
        check(typeof frame.delta === 'string')
        return frame.delta ? [{ type: frame.type === 'response.output_text.delta' ? 'text' : 'reasoning', delta: frame.delta }] : []
      case 'response.output_item.added':
      case 'response.output_item.done':
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        const isItem = frame.type.startsWith('response.output_item.')
        const item = isItem ? frame.item : undefined
        if (isItem) {
          check(record(item))
          if (item.type !== 'function_call') return []
        }
        const index = frame.output_index
        check(round && count(index) && (this.pending.has(index) || this.pending.size < 4))
        const call: PendingCall = this.pending.get(index) ?? { args: '', complete: false }
        const id = record(item) ? item.id : frame.item_id
        if (id !== undefined) {
          check(typeof id === 'string' && id.length <= 256 && (!call.id || call.id === id))
          call.id = id
        }
        if (record(item)) {
          check(typeof item.call_id === 'string' && typeof item.name === 'string' &&
            item.call_id.length <= 128 && item.name.length <= 64 &&
            (!call.callId || call.callId === item.call_id) && (!call.name || call.name === item.name))
          call.callId = item.call_id
          call.name = item.name
        }
        const delta = frame.type.endsWith('.delta')
        const args = delta ? frame.delta : record(item) ? item.arguments : frame.arguments
        check(typeof args === 'string')
        const value = delta ? call.args + args : args
        check(value.length <= 4096 && (call.complete ? value === call.args : value.startsWith(call.args)))
        if (value.length > call.args.length) progress()
        call.args = value
        if (frame.type.endsWith('.done')) call.complete = true
        this.pending.set(index, call)
        return []
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = frame.response
        check(record(response))
        const usage = nativeUsage(response.usage, false)
        if (usage && record(response.usage)) this.ctx.onUsage?.(response.usage)
        if (frame.type === 'response.incomplete') {
          const reason = record(response.incomplete_details) && response.incomplete_details.reason
          return [{ type: 'done', finishReason: reason === 'max_output_tokens' ? 'length' :
            reason === 'content_filter' ? 'content_filter' : 'incomplete', usage }]
        }
        check(response.status === 'completed' && !response.error && !response.incomplete_details && Array.isArray(response.output))
        let calls = 0
        // Only the terminal output authorizes tools. Interleaved argument fragments are not executable.
        for (const [index, item] of response.output.entries()) {
          check(record(item))
          if (item.type === 'function_call') {
            check(round && (item.status === undefined || item.status === 'completed'))
            const call = this.pending.get(index)
            if (call) {
              check((!call.id || call.id === item.id) && (!call.callId || call.callId === item.call_id) &&
                (!call.name || call.name === item.name) && ((!call.complete && !call.args) || call.args === item.arguments))
              this.pending.delete(index)
            }
            round.addNativeCall(item.call_id, item.name, item.arguments)
            calls++
          } else if (item.type === 'message') {
            check(item.role === 'assistant' && Array.isArray(item.content))
            if (item.content.some(part => record(part) && part.type === 'refusal')) this.refused = true
          } else check(item.type === 'reasoning')
        }
        check(!this.pending.size && !(this.refused && calls))
        if (calls) for (const item of response.output) history.push(item)
        return [{ type: 'done', finishReason: this.refused ? 'content_filter' : calls ? 'tool_calls' : 'stop', usage }]
      }
      default:
        return []
    }
  }
}
