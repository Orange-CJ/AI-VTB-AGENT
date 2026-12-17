import { createServer, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type RawData } from 'ws'
import type { WorldEvent } from '../contracts/index'
import type { Config } from './config'
import { defaultBlivechatPort, parseConfigJson } from './config-source.mjs'
import { normalizeRevocations, normalizeWorld, type Recorder } from './DanmakuClient'
import type { Metrics } from './Metrics'
import { blivechatSource, Channel } from './types'
import { digest } from './Window'

export interface BliveChatBridgeConfig { port: number; token: string; room: string }

export function parseBliveChatBridgeConfig(
  raw: unknown,
  room: string,
  kernelPort: number,
  blivechatPort = defaultBlivechatPort
): BliveChatBridgeConfig {
  if (raw === null || typeof raw !== 'object') throw new Error('Invalid BliveChat bridge config')
  const { port, token, room: bridgeRoom } = raw as Record<string, unknown>
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    port === kernelPort ||
    port === blivechatPort
  )
    throw new Error('BliveChat bridge needs a separate TCP port')
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/iu.test(token)) throw new Error('Invalid BliveChat bridge token')
  if (typeof bridgeRoom !== 'string' || !/^[1-9]\d{0,14}$/u.test(bridgeRoom) || bridgeRoom !== room)
    throw new Error('BliveChat bridge room must match config.room')
  return { port, token, room: bridgeRoom }
}

export async function loadBliveChatBridgeConfig(
  path: string,
  room: string,
  kernelPort: number,
  blivechatPort = defaultBlivechatPort
): Promise<BliveChatBridgeConfig> {
  const body = await readFile(path, 'utf8')
  let decoded: unknown
  try { decoded = parseConfigJson(body) } catch { throw new Error('Invalid JSON in BliveChat bridge config') }
  return parseBliveChatBridgeConfig(decoded, room, kernelPort, blivechatPort)
}

export class BliveChatInput {
  private readonly queue = new Channel<WorldEvent>(64)
  private ws: WebSocketServer | null = null
  private server: Server | null = null
  private binding: Promise<number> | null = null
  private closing: Promise<void> | null = null
  private stopped = false
  private active = false
  private roomReady = false

  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly observe: (source: string, raw: Record<string, unknown>) => void,
    private readonly bridge: BliveChatBridgeConfig,
    private readonly recorder: Recorder | null,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {}
  ) {}

  private syncRoomFault(): void {
    if (!this.active || this.stopped) return
    if (this.roomReady) this.metrics.faults.delete('bili_down')
    else this.metrics.faults.add('bili_down')
  }

  listen(): Promise<number> {
    if (this.stopped) return Promise.reject(new Error('BliveChat input stopped'))
    return this.binding ??= this.bind()
  }

  private async bind(): Promise<number> {
    const ws = new WebSocketServer({ noServer: true, maxPayload: 8192 })
    const server = createServer((_req, res) => { res.writeHead(404).end() })
    this.ws = ws
    this.server = server
    const expected = Buffer.from(`Bearer ${this.bridge.token}`)
    let serial = 0
    server.on('upgrade', (req, wire, head) => {
      const reject = (status: string) => {
        wire.once('error', () => wire.destroy())
        wire.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
      }
      const credential = Buffer.from(req.headers.authorization ?? '')
      if (req.url !== '/events' || credential.length !== expected.length || !timingSafeEqual(credential, expected)) {
        return reject('403 Forbidden')
      }
      if (ws.clients.size > 0) return reject('409 Conflict')
      ws.handleUpgrade(req, wire, head, client => {
        const connection = ++serial
        this.roomReady = false
        let closing = false
        let closeTimer: ReturnType<typeof setTimeout> | null = null
        const rejectClient = (code: number) => {
          if (closing) return
          closing = true
          this.roomReady = false
          this.syncRoomFault()
          client.close(code)
          closeTimer = setTimeout(() => client.terminate(), 1000)
          closeTimer.unref()
        }
        this.observe('blivechat', { type: 'connected', connection })
        client.on('error', () => client.terminate())
        client.on('close', () => {
          closing = true
          this.roomReady = false
          if (closeTimer !== null) {
            clearTimeout(closeTimer)
            closeTimer = null
          }
          this.syncRoomFault()
          this.observe('blivechat', { type: 'disconnected', connection })
        })
        client.on('message', (bytes: RawData, isBinary: boolean) => {
          if (closing || this.stopped) return
          if (isBinary) { rejectClient(1003); return }
          let frame: Record<string, unknown>
          try { frame = JSON.parse(bytes.toString()) } catch { rejectClient(1007); return }
          if (frame === null || typeof frame !== 'object' || frame.room !== this.bridge.room) return
          if (frame.type === 'room_ready' || frame.type === 'room_closed') {
            this.roomReady = frame.type === 'room_ready'
            this.syncRoomFault()
            this.observe('blivechat', { type: frame.type, connection, room: this.bridge.room })
            return
          }
          // listen() reserves the port before the old source finishes draining.
          if (!this.active || !this.roomReady || frame.type !== 'event') return
          const receivedAt = Date.now()
          if (frame.raw !== undefined) this.recorder?.record(frame.raw, receivedAt, blivechatSource, this.bridge.room)
          const revoked = normalizeRevocations(frame.raw, blivechatSource, this.bridge.room)
          if (revoked.length > 0) {
            this.observe('blivechat', { type: 'revoked', connection, ids: revoked })
            this.onRevoke(revoked)
            return
          }
          const event = normalizeWorld(frame.raw, receivedAt, blivechatSource, this.bridge.room, this.config)
          if (event === null) { this.metrics.count('input.filtered'); return }
          if (this.queue.length === this.queue.maxCapacity) {
            this.metrics.count('input.blivechat_backpressure')
            rejectClient(1013)
            return
          }
          this.observe('blivechat', { type: 'received', connection, id: event.id,
            viewer: digest(event.uid!), tags: event.tags, kind: event.tags[0] })
          void this.queue.push(event)
        })
      })
    })
    try {
      await new Promise<void>((done, fail) => {
        const onError = (error: Error) => fail(error)
        server.once('error', onError)
        server.listen(this.bridge.port, '127.0.0.1', () => {
          server.off('error', onError)
          server.on('error', error => {
            this.metrics.count('input.blivechat_listener_error')
            console.error('blivechat.listener', error)
          })
          done()
        })
      })
      if (this.stopped) throw new Error('BliveChat input stopped')
      const port = (server.address() as AddressInfo).port
      this.observe('blivechat', { type: 'listening', port })
      return port
    } catch (error) {
      this.stopped = true
      this.queue.close()
      await this.release()
      throw error
    }
  }

  close(): Promise<void> {
    this.stopped = true
    this.queue.close()
    // A failed bind releases its own resources and reports the failure to listen().
    return this.closing ??= this.binding
      ? this.binding.then(() => this.release(), () => undefined)
      : Promise.resolve()
  }

  private async release(): Promise<void> {
    const ws = this.ws
    const server = this.server
    this.ws = null
    this.server = null
    if (ws !== null) {
      for (const client of ws.clients) client.terminate()
      ws.close()
    }
    if (server !== null && server.listening) {
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    await this.listen()
    this.active = !signal.aborted
    this.syncRoomFault()
    const stop = () => {
      this.stopped = true
      this.queue.close()
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      if (signal.aborted) stop()
      yield* this.queue
    } finally {
      signal.removeEventListener('abort', stop)
      await this.close()
    }
  }
}
