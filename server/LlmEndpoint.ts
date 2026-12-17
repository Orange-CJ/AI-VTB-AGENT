import type { Settings } from '../contracts/index'
import type { Config } from './config'

export type ChatProfile = 'generic' | 'minimal' | 'hydrogen' | 'luna'
export type LlmEndpoint = {
  url: string
  model: string
  dialect?: Config['llmDialect']
  profile?: ChatProfile
  onProviderUsage?: (usage: object) => void
  budget?: { remaining: number; maxTokens: number }
}

export function makeLlmEndpoint(config: Config): LlmEndpoint {
  return { url: config.llmUrl, model: config.llmModel, dialect: config.llmDialect, profile: config.llmProfile }
}

// No credential fallback across providers. Old configs keep their original key slot.
export function llmKeyEnv(config: Config) {
  if (config.llmKeyEnv) return config.llmKeyEnv
  if (config.llmDialect === 'responses')
    return new URL(config.llmUrl).origin === 'https://api.openai.com' ? 'OPENAI_API_KEY' : 'LLM_API_KEY'
  if (config.llmDialect === 'anthropic')
    return new URL(config.llmUrl).origin === 'https://api.anthropic.com' ? 'ANTHROPIC_API_KEY' : 'LLM_API_KEY'
  const profile = chatProfile(makeLlmEndpoint(config))
  return profile === 'deepseek' || profile === 'generic' ? 'DEEPSEEK_API_KEY' : 'LLM_API_KEY'
}

export function llmApiKey(config: Config) {
  return process.env[llmKeyEnv(config)]?.trim()
}

// Unknown gateway aliases keep the existing OpenAI Chat contract. Never infer from a substring.
export function chatProfile(endpoint: LlmEndpoint): ChatProfile | 'deepseek' {
  if (endpoint.dialect !== 'openai') return 'deepseek'
  if (endpoint.profile) return endpoint.profile
  if (endpoint.model === 'gemini-4-hydrogen') return 'hydrogen'
  if (endpoint.model === 'gpt-6-luna') return 'luna'
  return 'generic'
}

export function llmToolsEnabled(endpoint: LlmEndpoint, thinking: Settings['thinking']): boolean {
  if (endpoint.dialect === 'responses' || endpoint.dialect === 'anthropic') return true
  const profile = chatProfile(endpoint)
  return profile === 'hydrogen' || (profile !== 'minimal' && thinking === 'disabled')
}
