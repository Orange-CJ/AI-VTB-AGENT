import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { initial } from '../contracts/index'
import { digest } from './Window'
import { WorkerProcess } from './WorkerProcess'
import { blivechatSource, blivechatViewerPrefix, Channel, numericViewerIdPattern, openIdPattern } from './types'
import type { Config } from './config'
import type { Metrics } from './Metrics'
import type { WorldEvent } from '../contracts/index'
import { pluginIdentifierPattern, type PluginChat } from '../contracts/plugin'
const clean = (value: string, max: number): string =>
  Array.from(
    value
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
  )
    .slice(0, max)
    .join('')
const guardNames = { 1: '总督', 2: '提督', 3: '舰长' } as const
const guardName = (level: unknown): string => level === 1 || level === 2 || level === 3 ? guardNames[level] : '大航海'
type EventKind = 'chat' | 'gift' | 'free_gift' | 'guard' | 'sc'
const giftKind = (gold: unknown) =>
  typeof gold === 'number' && Number.isFinite(gold) && gold > 0 ? 'gift' : 'free_gift'

// The Web worker sends large integer IDs as decimal strings. Never round-trip them through Number.
function webScBusinessId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim()
    : typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
  return /^[A-Za-z0-9_.:-]{1,160}$/u.test(id) ? `sc:${id}` : null
}

/** 第三方 raw 唯一语义入口；重放也走这里。 */
export function normalizeWorld(
  raw: unknown,
  ts: number,
  source: string,
  room: string,
  config: Pick<Config, 'mentions' | 'keywords'>
): WorldEvent | null {
  if (raw === null || typeof raw !== 'object') return null
  if (source === blivechatSource) {
    const message = raw as Record<string, unknown>
    if (
      typeof message.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(message.id) ||
      typeof message.open_id !== 'string' || !openIdPattern.test(message.open_id) ||
      typeof message.nickname !== 'string'
    ) return null
    let kind: EventKind
    let text: string
    if (message.kind === 'chat' && typeof message.text === 'string') {
      kind = 'chat'
      text = message.text
    } else if (
      message.kind === 'gift' && typeof message.giftName === 'string' &&
      typeof message.count === 'number' && Number.isSafeInteger(message.count) && message.count > 0
    ) {
      // BliveChat v1.10.4 reports paid gold in totalCoin and free coins separately.
      kind = giftKind(message.totalCoin)
      text = `送出 ${clean(message.giftName, 64) || '礼物'} ×${message.count}`
    } else if (message.kind === 'guard' && (message.level === 1 || message.level === 2 || message.level === 3)) {
      kind = 'guard'
      text = `开通${guardName(message.level)}`
    } else if (message.kind === 'sc' && typeof message.text === 'string') {
      kind = 'sc'
      const price =
        typeof message.price === 'number' && Number.isFinite(message.price) && message.price > 0
          ? Math.round(message.price)
          : null
      const content = clean(message.text, 200) || '支持主播'
      text = price !== null ? `醒目留言(¥${price})：${content}` : `醒目留言：${content}`
    } else return null
    return makeWorld(kind, text, message.nickname, blivechatViewerPrefix + message.open_id, message.id, ts, ts, source, room, config)
  }
  const payload = raw as Record<string, any>
  if (typeof payload.cmd !== 'string') return null
  const command = payload.cmd.split(':')[0]
  let uid: unknown,
    nickname: unknown,
    text: unknown,
    businessId: unknown,
    upstream: unknown,
    kind: EventKind
  if (command === 'DANMU_MSG') {
    const info = payload.info
    if (!Array.isArray(info) || !Array.isArray(info[2]) || !Array.isArray(info[0])) return null
    uid = info[2][0]
    nickname = info[2][1]
    text = info[1]
    upstream = info[0][4]
    let extra: unknown = info[0][15]?.extra
    if (typeof extra === 'string') {
      try {
        extra = JSON.parse(extra)
      } catch {
        extra = undefined
      }
    }
    const legacyId = info[0][5]
    if (extra && typeof extra === 'object' && 'id_str' in extra &&
        typeof extra.id_str === 'string' && extra.id_str.trim()) {
      businessId = extra.id_str
    } else if ((typeof legacyId === 'string' && legacyId.length > 0) ||
        (typeof legacyId === 'number' && Number.isInteger(legacyId) && legacyId > 0)) {
      businessId = legacyId
    }
    kind = 'chat'
  } else if (command === 'SEND_GIFT' || command === 'GUARD_BUY') {
    const data = payload.data
    if (data === null || typeof data !== 'object') return null
    uid = data.uid
    nickname = data.uname ?? data.username
    kind = command === 'GUARD_BUY' ? 'guard' : giftKind(data.coin_type === 'gold' ? data.total_coin : 0)
    if (kind === 'guard') {
      const months = Number.isSafeInteger(data.num) && data.num > 0 ? ` ${data.num} 个月` : ''
      text = `开通${guardName(data.guard_level)}${months}`
    } else {
      const name = data.giftName ?? data.gift_name
      const gift = typeof name === 'string' ? clean(name, 80) : ''
      text = `送出 ${gift || '礼物'} ×${Number.isSafeInteger(data.num) && data.num > 0 ? data.num : 1}`
    }
    upstream = data.timestamp ?? data.start_time
    businessId = data.tid ?? data.id
  } else if (command === 'SUPER_CHAT_MESSAGE') {
    const data = payload.data
    if (data === null || typeof data !== 'object') return null
    uid = data.uid
    const userInfo = data.user_info !== null && typeof data.user_info === 'object' ? data.user_info : null
    nickname = userInfo?.uname ?? data.uname ?? data.username
    const rawMsg = typeof data.message === 'string' ? data.message : ''
    const cleanedMsg = clean(rawMsg, 200) || '支持主播'
    const price =
      typeof data.price === 'number' && Number.isFinite(data.price) && data.price > 0
        ? Math.round(data.price)
        : null
    text = price !== null ? `醒目留言(¥${price})：${cleanedMsg}` : `醒目留言：${cleanedMsg}`
    upstream = data.start_time ?? data.timestamp
    businessId = webScBusinessId(data.id) ?? data.token
    kind = 'sc'
  } else return null
  if (typeof nickname !== 'string' || typeof text !== 'string') return null
  const viewer =
    (typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) ||
    (typeof uid === 'string' && numericViewerIdPattern.test(uid))
      ? String(uid)
      : null
  return makeWorld(kind, text, nickname, viewer, businessId, upstream, ts, source, room, config)
}

export function decodePluginChat(raw: Record<string, unknown>): PluginChat | null {
  const { messageId, viewerId, nickname, text } = raw
  if (typeof messageId === 'string' && pluginIdentifierPattern.test(messageId) &&
      typeof viewerId === 'string' && pluginIdentifierPattern.test(viewerId) &&
      typeof nickname === 'string' && nickname.length <= 128 && typeof text === 'string' && text.length <= 1024)
    return { messageId, viewerId, nickname, text }
  return null
}

export function normalizePluginChat(
  chat: PluginChat, pluginId: string, ts: number, config: Pick<Config, 'room' | 'mentions' | 'keywords'>,
  namespace: 'plugin' | 'external' = 'plugin',
): WorldEvent | null {
  const source = `${namespace}:${pluginId}`
  const event = makeWorld('chat', chat.text, chat.nickname, `${source}:${chat.viewerId}`, chat.messageId,
    ts, ts, source, config.room, config)
  return event !== null && event.nickname !== '' ? event : null
}

export function rewriteChat(
  input: WorldEvent, text: string, config: Pick<Config, 'mentions' | 'keywords'>,
): WorldEvent | null {
  if (input.tags[0] !== 'chat') return null
  const content = classifyText('chat', text, config)
  return content && { ...input, ...content }
}

function classifyText(
  kind: EventKind, text: string, config: Pick<Config, 'mentions' | 'keywords'>,
): Pick<WorldEvent, 'text' | 'tags'> | null {
  const body = clean(text, 256)
  if (!body || (kind === 'chat' && !/[\p{L}\p{N}]/u.test(body))) return null
  const tags: WorldEvent['tags'][number][] = [kind]
  if (kind === 'free_gift') return { text: body, tags }
  if (config.mentions.some(word => body.includes(`@${word}`))) tags.push('mention')
  if (config.keywords.some(word => body.includes(word))) tags.push('keyword')
  return { text: body, tags }
}

function makeWorld(
  kind: EventKind, text: string, nickname: string, viewer: string | null,
  businessId: unknown, upstream: unknown, ts: number, source: string, room: string,
  config: Pick<Config, 'mentions' | 'keywords'>
): WorldEvent | null {
  const content = classifyText(kind, text, config)
  if (!content) return null
  const { text: body, tags } = content
  const name = clean(nickname, 32)
  const normalizedBusinessId =
    typeof businessId === 'string' && businessId
      ? businessId
      : typeof businessId === 'number' && Number.isFinite(businessId)
        ? String(businessId)
        : null
  const id =
    normalizedBusinessId !== null
      ? `${source}:${room}:${normalizedBusinessId}`
      : `${source}:${room}:${digest(JSON.stringify([upstream ?? ts, viewer, body]))}`
  return {
    source,
    id,
    ts,
    uid: viewer,
    nickname: name,
    text: body,
    tags,
    intensity: kind === 'sc' ? 1 : kind === 'guard' ? 0.9 : kind === 'gift' ? 0.6 : 0.2,
  }
}

export function normalizeRevocations(raw: unknown, source: string, room: string): string[] {
  if (raw === null || typeof raw !== 'object') return []
  if (source === blivechatSource) {
    const message = raw as Record<string, unknown>
    if (message.kind !== 'sc_del' || !Array.isArray(message.ids)) return []
    const revoked: string[] = []
    for (const item of message.ids) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (/^[A-Za-z0-9_.:-]{1,160}$/u.test(id)) revoked.push(`${source}:${room}:${id}`)
    }
    return revoked
  }
  const payload = raw as Record<string, any>
  if (typeof payload.cmd !== 'string' || payload.cmd.split(':')[0] !== 'SUPER_CHAT_MESSAGE_DELETE') return []
  const data = payload.data
  if (data === null || typeof data !== 'object' || !Array.isArray(data.ids)) return []
  const revoked: string[] = []
  for (const item of data.ids) {
    const id = webScBusinessId(item)
    if (id !== null) revoked.push(`${source}:${room}:${id}`)
  }
  return revoked
}

// Match workers/bili.py. Keep SCs and their deletions in one FIFO.
const RECORDING_LIMIT = 1024
const RECORDING_REVOKE_RESERVE = 64

/** 有界录制写队列；不 await 磁盘阻塞直播输入。 */
export class Recorder {
  private stream: WriteStream
  private queue: string[] = []
  private writing = false
  private failed = false
  private closing: Promise<void> | null = null
  private started = performance.now()
  constructor(
    path: string,
    private readonly metrics: Metrics
  ) {
    this.stream = createWriteStream(path, { flags: 'wx' })
    this.stream.on('error', error => {
      this.failed = true
      this.queue = []
      metrics.faults.add('recording_io')
      console.error('recording_io', String(error))
    })
  }
  record(raw: unknown, ts: number, source: string, room: string): void {
    if (this.failed || this.closing !== null) return
    const queued = this.queue.length
    if (queued >= RECORDING_LIMIT && (
      queued >= RECORDING_LIMIT + RECORDING_REVOKE_RESERVE ||
      normalizeRevocations(raw, source, room).length === 0
    )) {
      this.metrics.count('recording.dropped')
      this.metrics.faults.add('recording_io')
      return
    }
    this.queue.push(
      JSON.stringify({ schemaVersion: 1, offsetMs: performance.now() - this.started, ts, source, room, raw }) + '\n'
    )
    if (!this.writing) void this.drain()
  }
  private async drain(): Promise<void> {
    this.writing = true
    try {
      while (this.queue.length && !this.failed)
        if (!this.stream.write(this.queue.shift()!)) await once(this.stream, 'drain')
    } catch (error) {
      this.failed = true
      this.metrics.faults.add('recording_io')
      console.error('recording_io', String(error))
    } finally {
      this.writing = false
    }
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      while (this.writing) await delay(10)
      const stream = this.stream
      if (this.failed || stream.writableFinished || stream.destroyed) return
      await new Promise<void>(resolve => {
        stream.once('close', resolve)
        stream.end()
      })
    })()
  }
}
export class DanmakuClient {
  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly recorder: Recorder | null,
    private readonly workerArgs: readonly string[] | null = null,
    private readonly backoffBaseMs: number = initial.reconnectBaseMs,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {}
  ) {}
  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    let failures = 0
    while (!signal.aborted) {
      const queue = new Channel<WorldEvent>(64)
      this.metrics.faults.add('bili_down')
      const worker = new WorkerProcess(
        this.config.python,
        this.workerArgs ? [...this.workerArgs] : ['workers/bili.py', this.config.room],
        async raw => {
          const e = raw as Record<string, unknown>
          if (e === null || typeof e !== 'object') {
            this.metrics.count('input.invalid')
            return
          }
          if (signal.aborted && e.type !== 'raw') return
          if (e.type === 'heartbeatReply') {
            failures = 0
            this.metrics.faults.delete('bili_down')
            this.metrics.count('bili.heartbeatReply')
          } else if (e.type === 'authenticated') this.metrics.count('bili.authenticated')
          else if (e.type === 'disconnected') this.metrics.faults.add('bili_down')
          else if (e.type === 'dropped') {
            const previous = this.metrics.counters.get('bili.dropped') ?? 0
            if (typeof e.count === 'number' && Number.isSafeInteger(e.count) && e.count > 0 &&
                Number.isSafeInteger(previous + e.count))
              this.metrics.count('bili.dropped', e.count)
            else this.metrics.count('input.invalid')
          } else if (e.type === 'raw' && typeof e.ts === 'number' && Number.isFinite(e.ts)) {
            const revoked = normalizeRevocations(e.raw, 'bilibili', this.config.room)
            // Python drains already accepted frames on EOF. Only revocations survive input shutdown.
            if (signal.aborted && revoked.length === 0) return
            this.recorder?.record(e.raw, e.ts, 'bilibili', this.config.room)
            if (revoked.length > 0) {
              this.onRevoke(revoked)
              return
            }
            const event = normalizeWorld(e.raw, e.ts, 'bilibili', this.config.room, this.config)
            if (event !== null) await queue.push(event)
            else this.metrics.count('input.filtered')
          }
        },
        reason => {
          if (!signal.aborted) {
            this.metrics.faults.add('bili_down')
            console.error('bili.exit', reason)
          }
          queue.close()
        },
        { BILI_COOKIE: process.env.BILI_COOKIE ?? '' }
      )
      worker.start()
      const stop = () => {
        void worker.close()
        queue.close()
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        yield* queue
      } finally {
        signal.removeEventListener('abort', stop)
        queue.close()
        await worker.close()
        await worker.stdoutDrained
      }
      if (signal.aborted) break
      const waitMs = Math.min(initial.reconnectCapMs, this.backoffBaseMs * 2 ** Math.min(failures++, 6))
      try {
        await delay(waitMs, undefined, { signal })
      } catch {
        break
      }
    }
  }
}
export class ReplayInput {
  constructor(
    private readonly path: string,
    private readonly speed: number,
    private readonly config: Config,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {}
  ) {}
  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    const input = createReadStream(this.path, 'utf8')
    const lines = createInterface({ input, crlfDelay: Infinity })
    const started = performance.now()
    try {
      for await (const line of lines) {
        const row = JSON.parse(line)
        if (
          row.schemaVersion !== 1 ||
          !Number.isFinite(row.offsetMs) ||
          row.offsetMs < 0 ||
          !Number.isFinite(row.ts) ||
          typeof row.source !== 'string' ||
          (row.room !== undefined && (typeof row.room !== 'string' || !/^[1-9]\d{0,14}$/u.test(row.room)))
        )
          throw new Error('invalid recording')
        const room = row.room ?? this.config.room
        const target = started + row.offsetMs / this.speed
        if (!Number.isFinite(target)) throw new Error('invalid replay timestamp')
        // Node turns delays exceeding a signed int32 into 1 ms.
        let wait = target - performance.now()
        while (wait > 0) {
          await delay(Math.min(wait, 0x7fffffff), undefined, { signal })
          wait = target - performance.now()
        }
        if (signal.aborted) return
        const revoked = normalizeRevocations(row.raw, row.source, room)
        if (revoked.length > 0) {
          this.onRevoke(revoked)
          continue
        }
        const event = normalizeWorld(row.raw, row.ts, row.source, room, this.config)
        if (event !== null) yield event
      }
    } finally {
      lines.close()
      input.destroy()
    }
  }
}
