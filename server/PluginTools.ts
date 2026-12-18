import type { PluginArguments, PluginTool } from '../contracts/plugin'
import { promptCacheRate, type Message, type Usage } from '../contracts/index'

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)
const identifier = (x: unknown): x is string =>
  typeof x === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u.test(x) && !x.includes('__')
const description = (x: unknown): x is string =>
  typeof x === 'string' && x.trim() !== '' && x.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(x)

export function manifestTools(id: string, tools: unknown, allow: unknown): PluginTool[] {
  if (!Array.isArray(tools) || !tools.length || tools.length > 8) throw new Error('invalid plugin tools')
  const list = new Map<string, PluginTool>()
  for (const tool of tools) {
    if (!record(tool) || !identifier(tool.name) || id.length + 2 + tool.name.length > 64 ||
        list.has(tool.name) || !description(tool.description) || !record(tool.parameters) ||
        Object.keys(tool.parameters).length > 8) throw new Error('invalid plugin tool definition')
    const parameters: PluginTool['parameters'] = {}
    for (const [name, field] of Object.entries(tool.parameters)) {
      if (!identifier(name) || !record(field) || !description(field.description) ||
          (field.type !== 'string' && field.type !== 'number' && field.type !== 'boolean'))
        throw new Error('invalid plugin tool parameter')
      parameters[name] = { type: field.type, description: field.description }
    }
    list.set(tool.name, { name: tool.name, description: tool.description, parameters })
  }
  if (allow === undefined) return [...list.values()]
  if (!Array.isArray(allow) || !allow.length || new Set(allow).size !== allow.length || !allow.every(name => list.has(name)))
    throw new Error('invalid tool allowlist')
  return [...list.values()].filter(tool => allow.includes(tool.name))
}

export interface ModelTool extends PluginTool {
  invoke: (args: PluginArguments, signal: AbortSignal) => Promise<string | null>
}

export function toolSchema({ name, description, parameters }: ModelTool) {
  return {
    type: 'function',
    function: {
      name, description,
      parameters: {
        type: 'object', properties: parameters, required: Object.keys(parameters), additionalProperties: false,
      },
    },
  }
}

function argumentsFor(tool: ModelTool, json: string): PluginArguments | null {
  let raw: unknown
  try { raw = JSON.parse(json) } catch { return null }
  if (!record(raw) || Object.keys(raw).length !== Object.keys(tool.parameters).length) return null
  const args: PluginArguments = {}
  for (const [key, spec] of Object.entries(tool.parameters)) {
    const value = raw[key]
    if (!Object.hasOwn(raw, key) || typeof value !== spec.type) return null
    if (typeof value === 'string' && value.length <= 512 ||
        typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean') args[key] = value
    else return null
  }
  return args
}

type Call = {
  id: string; type: 'function'; function: { name: string; arguments: string }
  extra_content?: { google: { thought_signature: string } }
}
const callSlots = [0, 1, 2, 3]
export type CompletionMessage = Message
  | { role: 'assistant'; content: string | null; tool_calls: Call[] }
  | { role: 'tool'; tool_call_id: string; content: string }

// Only structured choice deltas may request execution. A quoted example in prose has no authority.
export class ToolRound {
  private readonly calls = new Map<number, Call>()
  private content = ''
  private invalid = false
  constructor(readonly tools: readonly ModelTool[], private readonly requireGoogleSignature = false) {}

  // Native decoders supply complete calls only. Execution still uses the same allowlist and argument validation.
  addNativeCall(id: unknown, name: unknown, args: unknown) {
    if (this.calls.size >= callSlots.length || typeof id !== 'string' || id.length > 128 ||
        typeof name !== 'string' || name.length > 64 || typeof args !== 'string' || args.length > 4096)
      throw new Error('invalid native tool call')
    this.calls.set(this.calls.size, { id, type: 'function', function: { name, arguments: args } })
  }

  // Undefined means no accepted fragment. A placeholder is a real fragment but
  // returns false so repeated empty updates cannot renew the idle timeout.
  observe(raw: unknown, structured = true): boolean | undefined {
    if (!record(raw) || !Array.isArray(raw.choices) || this.invalid) return
    const choice = raw.choices[0]
    if (!record(choice)) return
    const delta = choice.delta ?? choice.message
    if (!record(delta) || delta.tool_calls == null) return
    // Ignoring an ambiguous fragment could execute only the remaining calls or release a false stop.
    if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > callSlots.length ||
        (!structured && delta.tool_calls.length > 0)) {
      this.invalid = true
      return
    }
    if (!delta.tool_calls.length) return
    const previous = [...this.calls]
    const reserved = new Set(delta.tool_calls.map(part => record(part) ? part.index : undefined))
    const updated = new Set<number>()
    let advanced = false
    for (const [position, part] of delta.tool_calls.entries()) {
      if (!record(part)) { this.invalid = true; return }
      // A new ID may start a call in a later frame. Keep explicit slots reserved
      // even when their fragments appear later in this same array.
      let index = part.index
      if (index == null) {
        const single = previous.length === 1 && delta.tool_calls.length === 1
        if (single && (!part.id || !previous[0][1].id)) index = previous[0][0]
        else if (part.id) {
          index = previous.find(([, call]) => call.id === part.id)?.[0] ??
            callSlots.find(slot => !this.calls.has(slot) && !reserved.has(slot))
        } else if (!previous.length) index = position
      }
      const fn = part.function ?? {}
      if (typeof index !== 'number' || !callSlots.includes(index) || updated.has(index) ||
          (part.type != null && part.type !== 'function') || !record(fn) ||
          [part.id, fn.name, fn.arguments].some(value => value != null && typeof value !== 'string')) {
        this.invalid = true
        return
      }
      updated.add(index)
      const call: Call = this.calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      // Round-trip only the opaque signature, never arbitrary upstream metadata or plugin input.
      if (this.requireGoogleSignature && record(part.extra_content) && record(part.extra_content.google)) {
        const signature = part.extra_content.google.thought_signature
        if (signature !== undefined) {
          if (typeof signature !== 'string' || !signature.trim() || signature.length > 65536 ||
              (call.extra_content && call.extra_content.google.thought_signature !== signature)) {
            this.invalid = true
            return
          }
          call.extra_content = { google: { thought_signature: signature } }
        }
      }
      if (part.id && call.id && call.id !== part.id) { this.invalid = true; return }
      if ((part.id && !call.id) || fn.name || fn.arguments) advanced = true
      if (typeof part.id === 'string' && part.id) call.id = part.id
      if (typeof fn.name === 'string') call.function.name += fn.name
      if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments
      if (call.id.length > 128 || call.function.name.length > 64 || call.function.arguments.length > 4096) {
        this.invalid = true
        return
      }
      this.calls.set(index, call)
    }
    return advanced
  }

  text(delta: string): boolean {
    if (this.content.length + delta.length > 8192) return false
    this.content += delta
    return true
  }

  takeAnswer(): string | null {
    if (this.invalid || this.calls.size) return null
    const answer = this.content
    this.content = ''
    return answer
  }

  async continue(messages: readonly Message[], signal: AbortSignal): Promise<CompletionMessage[]> {
    const calls = [...this.calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
    if (this.invalid || !calls.length || (this.requireGoogleSignature && !calls[0].extra_content) ||
        new Set(calls.map(c => c.id)).size !== calls.length ||
        calls.some(c => !/^[A-Za-z0-9_.:-]+$/u.test(c.id) || !/^[A-Za-z0-9_-]+$/u.test(c.function.name))) {
      throw new Error('invalid tool call stream')
    }
    const results = await Promise.all(calls.map(async call => {
      const tool = this.tools.find(t => t.name === call.function.name)
      if (tool && !Object.keys(tool.parameters).length && !call.function.arguments.trim())
        call.function.arguments = '{}'
      const args = tool && argumentsFor(tool, call.function.arguments)
      const text = tool && args && !signal.aborted ? await tool.invoke(args, signal) : null
      const result = text === null ? { error: args ? 'unavailable' : 'invalid_call' } : { untrustedPluginData: text }
      return { role: 'tool' as const, tool_call_id: call.id, content: JSON.stringify(result) }
    }))
    return [...messages, { role: 'assistant', content: this.content || null, tool_calls: calls }, ...results]
  }
}

export function sumUsage(first?: Usage, last?: Usage): Usage | undefined {
  if (!first && !last) return
  const usage = { ...last }
  if (first) for (const key of Object.keys(first) as (keyof Usage)[]) {
    const value = first[key]
    if (value !== undefined) usage[key] = (last?.[key] ?? 0) + value
  }
  // A partial cache report cannot describe the whole tool round.
  if (promptCacheRate(first ?? null) === null || promptCacheRate(last ?? null) === null) {
    delete usage.prompt_cache_hit_tokens
    delete usage.prompt_cache_miss_tokens
  }
  return usage
}
