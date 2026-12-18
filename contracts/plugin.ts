import type { EmotionTag, ExternalChatEvent, WorldEvent } from './wire'

export const pluginApiVersion = 1
export const pluginCapabilities = [
  'stage.read', 'chat.publish', 'event.read', 'event.filter', 'context.provide', 'tool.provide', 'admin.provide',
] as const
export type PluginCapability = typeof pluginCapabilities[number]
const pluginId = '[a-z0-9][a-z0-9_-]{0,47}'
const identifier = '[A-Za-z0-9_.-]{1,96}'
export const pluginIdPattern = new RegExp(`^${pluginId}$`, 'u')
export const pluginIdentifierPattern = new RegExp(`^${identifier}$`, 'u')
export const pluginViewerIdPattern = new RegExp(`^plugin:${pluginId}:${identifier}$`, 'u')
export const externalViewerIdPattern = new RegExp(`^external:${pluginId}:${identifier}$`, 'u')

export interface PluginAdminInfo {
  ui?: string
  actions: string[]
}

export function isPluginAdminInfo(value: unknown): value is PluginAdminInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('actions' in value)) return false
  const { actions } = value
  return Object.keys(value).every(key => key === 'ui' || key === 'actions') &&
    (!('ui' in value) || typeof value.ui === 'string' && pluginIdentifierPattern.test(value.ui)) &&
    Array.isArray(actions) && actions.length >= 1 && actions.length <= 16 &&
    actions.every(action => typeof action === 'string' && pluginIdentifierPattern.test(action)) &&
    new Set(actions).size === actions.length
}

export type PluginAdminResult =
  | { ok: true; data?: unknown }
  | { ok: false; error: string; code?: string }

// Operator-only controls. These never enter the plugin JSONL protocol.
export const pluginFeatureActions = ['enableContext', 'disableContext', 'enableTools', 'disableTools'] as const
export const pluginActions = ['enable', 'disable', 'start', 'stop', 'restart', ...pluginFeatureActions] as const
export type PluginAction = typeof pluginActions[number]
export const pluginStates = ['stopped', 'starting', 'ready', 'retrying', 'failed'] as const
export interface PluginStatus {
  id: string
  builtin?: true
  toolBlock?: 'thinking' | 'profile' | 'no-key'
  enabled: boolean
  state: typeof pluginStates[number]
  granted: PluginCapability[]
  tools?: string[]
  admin?: PluginAdminInfo
  context?: { hits: number; misses: number; timeouts: number }
  pid: number | null
  restarts: number
  events: { at: number; message: string }[]
}

export interface PluginSnapshot {
  config: string | null
  errors: string[]
  busy: string | null
  plugins: PluginStatus[]
}

export type PluginChat = ExternalChatEvent['payload']

// No raw platform payload, viewer ID, history, persona or credentials cross these hooks.
export type PluginEvent = Pick<WorldEvent, 'source' | 'id' | 'ts' | 'nickname' | 'text' | 'tags' | 'intensity'>
export type PluginArguments = Record<string, string | number | boolean>
export interface PluginTool {
  name: string
  description: string
  parameters: Record<string, { type: 'string' | 'number' | 'boolean'; description: string }>
}
export type PluginRequest =
  | { type: 'event.filter'; event: PluginEvent }
  | { type: 'context.request'; text: string; tags: WorldEvent['tags'] }
  | { type: 'tool.call'; name: string; arguments: PluginArguments }
  | { type: 'admin.call'; action: string; payload?: unknown }
export type PluginResult =
  | { type: 'event.result'; action: 'pass' | 'drop' }
  | { type: 'event.result'; action: 'replace'; text: string }
  | { type: 'context.result'; entries: string[] }
  | { type: 'tool.result'; text: string }
  | ({ type: 'admin.result' } & PluginAdminResult)

export type PluginFrame =
  | (PluginResult & { requestId: string })
  | { type: 'ready'; apiVersion: typeof pluginApiVersion }
  | ({ type: 'chat.publish'; requestId: string } & PluginChat)

export type PluginStageEvent =
  | { type: 'caption'; turnId: string; emotion: EmotionTag; text?: string }
  | { type: 'playback_start'; turnId: string; at: number; emotion?: EmotionTag }
  | { type: 'playback_end'; turnId: string; at: number }
  | { type: 'turn_end'; turnId: string }

export type PluginStageFrame =
  | { type: 'stage.event'; seq: number; event: PluginStageEvent }
  | { type: 'stage.snapshot'; seq: number; events: PluginStageEvent[] }

export type PluginHostFrame =
  | PluginStageFrame
  | { type: 'voice.playback'; active: boolean }
  | { type: 'vision.pause'; active: boolean }
  | { type: 'event.received'; event: PluginEvent }
  | (PluginRequest & { requestId: string })
  | { type: 'hello'; apiVersion: typeof pluginApiVersion; id: string; granted: PluginCapability[]; tools?: string[]; adminActions?: string[] }
  | { type: 'chat.audio_ready' }
  | { type: 'chat.result'; requestId: string; ok: true }
  | { type: 'chat.result'; requestId: string; ok: false; error: 'forbidden' | 'invalid_chat' | 'replay_read_only' }
