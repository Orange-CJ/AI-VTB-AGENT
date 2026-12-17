import type { Settings } from '../contracts/index'
import { chatProfile, type LlmEndpoint } from './LlmEndpoint'
import { toolSchema, type CompletionMessage, type ModelTool } from './PluginTools'

function generationOptions(profile: ReturnType<typeof chatProfile>, settings: Readonly<Settings>) {
  const { thinking, temperature, top_p } = settings
  switch (profile) {
    case 'deepseek':
      return thinking === 'disabled'
        ? { thinking: { type: 'disabled' }, temperature, top_p }
        : { thinking: { type: 'enabled' }, reasoning_effort: thinking }
    case 'hydrogen':
      return { reasoning_effort: thinking === 'disabled' ? 'low' : thinking === 'max' ? 'xhigh' : thinking }
    case 'luna':
      return { reasoning_effort: thinking === 'disabled' ? 'none' : thinking }
    case 'generic':
      return { temperature, top_p }
    case 'minimal':
      return {}
  }
}

export function chatRequest(endpoint: LlmEndpoint, settings: Readonly<Settings>,
  messages: readonly CompletionMessage[], tools?: readonly ModelTool[]) {
  const profile = chatProfile(endpoint)
  const limit = endpoint.budget?.maxTokens
  return JSON.stringify({
    model: endpoint.model,
    messages,
    stream: true,
    ...(profile !== 'minimal' && { stream_options: { include_usage: true } }),
    ...(limit !== undefined && (profile === 'luna' ? { max_completion_tokens: limit } : { max_tokens: limit })),
    ...(tools && { tools: tools.map(toolSchema) }),
    ...generationOptions(profile, settings),
  })
}
