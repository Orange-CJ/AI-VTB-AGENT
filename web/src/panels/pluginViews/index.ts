import type { ComponentType } from 'react'
import type { PluginAdminResult, PluginStatus } from '../../../../contracts/plugin'
import { MemeWikiAdminView } from './MemeWikiAdminView'

export interface PluginAdminViewProps {
  plugin: PluginStatus
  locked: boolean
  callAdmin: (action: string, payload?: unknown, signal?: AbortSignal) => Promise<PluginAdminResult>
}

// Only compiled-in React views can be selected by a manifest.
export const pluginViews = new Map<string, ComponentType<PluginAdminViewProps>>([
  ['meme-wiki', MemeWikiAdminView],
])
