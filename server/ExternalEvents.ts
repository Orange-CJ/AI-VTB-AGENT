import { timingSafeEqual } from 'node:crypto'
import type { WorldEvent } from '../contracts/index'
import { pluginIdPattern } from '../contracts/plugin'
import type { Config } from './config'
import { decodePluginChat, normalizePluginChat } from './DanmakuClient'

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

// The ingress credential is independent of the operator session and belongs to one source only.
export function externalTokens(value: string | undefined): Map<string, Buffer> {
  const tokens = new Map<string, Buffer>()
  if (!value?.trim()) return tokens
  let config: unknown
  try { config = JSON.parse(value) } catch { throw new Error('invalid VTUBER_EVENT_TOKENS JSON') }
  if (!record(config) || Object.keys(config).length > 32) throw new Error('invalid VTUBER_EVENT_TOKENS')
  for (const [source, token] of Object.entries(config)) {
    if (!pluginIdPattern.test(source) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(token) ||
        [...tokens.values()].some(other => other.equals(Buffer.from(token))))
      throw new Error('invalid source or non-unique event token')
    tokens.set(source, Buffer.from(token))
  }
  return tokens
}

export class ExternalEvents {
  constructor(
    private readonly tokens: ReadonlyMap<string, Buffer>,
    private readonly config: Pick<Config, 'room' | 'mentions' | 'keywords'>,
    private readonly accept: (event: WorldEvent) => void,
  ) {}

  authenticate(authorization?: string): string | null {
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/iu.exec(authorization ?? '')
    if (!match) return null
    const provided = Buffer.from(match[1])
    for (const [source, token] of this.tokens) {
      if (token.length === provided.length && timingSafeEqual(token, provided)) return source
    }
    return null
  }

  submit(source: string, body: string): number {
    let raw: unknown
    try { raw = JSON.parse(body) } catch { return 400 }
    if (!record(raw) || raw.schemaVersion !== 1 || !Number.isSafeInteger(raw.ts) || Number(raw.ts) <= 0 ||
        typeof raw.source !== 'string' || typeof raw.type !== 'string' ||
        !record(raw.payload) || Object.keys(raw).length !== 5) return 400
    if (source !== raw.source) return 403
    if (raw.type !== 'chat') return 422
    const chat = decodePluginChat(raw.payload)
    if (!chat || Object.keys(raw.payload).length !== 4) return 400
    const event = normalizePluginChat(chat, source, Number(raw.ts), this.config, 'external')
    if (!event) return 400
    this.accept(event)
    return 202
  }
}
