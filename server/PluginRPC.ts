import { randomUUID } from 'node:crypto'
import { pluginIdentifierPattern, type PluginHostFrame, type PluginRequest, type PluginResult } from '../contracts/plugin'

const expected = {
  'event.filter': 'event.result',
  'context.request': 'context.result',
  'tool.call': 'tool.result',
  'admin.call': 'admin.result',
} as const
// Allow for host scheduling jitter. A timeout wins only if its callback runs first.
const budgets = { 'event.filter': 40, 'context.request': 40, 'tool.call': 150, 'admin.call': 2000 } as const
const maxInFlight = 32
const maxAdminInFlight = 4

function decode(raw: Record<string, unknown>): PluginResult | null {
  const { type, action, text, entries } = raw
  if (type === 'event.result') {
    if (action === 'pass' || action === 'drop') return { type, action }
    if (action === 'replace' && typeof text === 'string' && text.length <= 1024)
      return { type, action, text }
  }
  if (type === 'context.result' && Array.isArray(entries) && entries.length <= 3 &&
      entries.every(entry => typeof entry === 'string' && entry.length <= 320)) {
    return { type, entries: entries.map(entry => clean(entry, 160)).filter(Boolean) }
  }
  if (type === 'tool.result' && typeof text === 'string' && text.length <= 2048)
    return { type, text: clean(text, 1024) }
  if (type === 'admin.result') {
    if (raw.ok === true) return { type, ok: true, ...(raw.data !== undefined ? { data: raw.data } : {}) }
    if (raw.ok === false && typeof raw.error === 'string') return {
      type, ok: false, error: clean(raw.error, 256) || '插件未提供错误详情',
      ...(typeof raw.code === 'string' && pluginIdentifierPattern.test(raw.code) ? { code: raw.code } : {}),
    }
  }
  return null
}

function clean(text: string, max: number): string {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, max).join('')
}

type RequestFrame = PluginRequest & { requestId: string }
type Pending = { frame: RequestFrame; finish: (reply: PluginResult | null) => void }

// Each worker generation owns its requests. Never await a response on the JSONL reader.
export class PluginRPC {
  private readonly pending = new Map<string, Pending>()
  private readonly queue: RequestFrame[] = []
  private readonly adminQueue: RequestFrame[] = []
  private adminInFlight = 0
  constructor(
    private readonly flush: () => void,
    private readonly count: (name: string) => void,
    private readonly sample: (name: string, ms: number) => void,
  ) {}

  request(request: PluginRequest, signal?: AbortSignal): Promise<PluginResult | { type: 'admin.busy' } | null> {
    if (signal?.aborted) return Promise.resolve(null)
    const admin = request.type === 'admin.call'
    // Reserve live capacity even when the worker is slow to reply to admin calls.
    if (this.pending.size >= maxInFlight || (admin && this.adminInFlight >= maxAdminInFlight)) {
      this.count(request.type + '.busy')
      return Promise.resolve(admin ? { type: 'admin.busy' } : null)
    }
    const requestId = randomUUID()
    const frame = { ...request, requestId }
    const queue = admin ? this.adminQueue : this.queue
    const started = performance.now()
    const budget = frame.type === 'admin.call' && frame.action === 'astraFrames' ? 120 : budgets[frame.type]
    return new Promise(resolve => {
      const cancel = () => {
        // Shutdown drains this promise. A dispatched admin write can still commit after disconnect.
        if (!admin || queue.includes(frame)) finish(null)
      }
      const timer = setTimeout(() => {
        finish(null, true)
      }, budget)
      const finish = (reply: PluginResult | null, timedOut = false) => {
        if (!this.pending.delete(requestId)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (admin) this.adminInFlight--
        const queued = queue.indexOf(frame)
        if (queued !== -1) queue.splice(queued, 1)
        if (reply || timedOut) this.sample(frame.type, performance.now() - started)
        if (timedOut) this.count(frame.type + '.timeout')
        resolve(reply)
      }
      this.pending.set(requestId, { frame, finish })
      if (admin) this.adminInFlight++
      signal?.addEventListener('abort', cancel, { once: true })
      queue.push(frame)
      this.flush()
    })
  }

  next(): PluginHostFrame | undefined { return this.queue.shift() ?? this.adminQueue.shift() }

  receive(requestId: string, raw: Record<string, unknown>): void {
    const pending = this.pending.get(requestId)
    if (!pending || raw.type !== expected[pending.frame.type]) {
      this.count('reply.unmatched')
      return
    }
    const reply = decode(raw)
    if (!reply) this.count(pending.frame.type + '.invalid')
    pending.finish(reply)
  }

  close(): void {
    for (const item of this.pending.values()) item.finish(null)
  }
}
