import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { BliveChatInput, loadBliveChatBridgeConfig, parseBliveChatBridgeConfig } from '../server/BliveChatInput'
import { BliveChatHostManager, resolveBliveChatExecutable } from '../server/BliveChatHostManager'
import { ContextManager } from '../server/ContextManager'
import { resolveRuntimeDirectory } from '../server/config'
import { DanmakuInputManager } from '../server/DanmakuInputManager'
import { normalizeWorld, Recorder, ReplayInput } from '../server/DanmakuClient'
import { Metrics } from '../server/Metrics'
import { priority } from '../server/Window'
import { baseSettings, makeDummyConfig, waitForWorker } from './fixtures'

test('BliveChat validates its own config and keeps open IDs through authenticated reconnect and replay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vtuber-blivechat-'))
  const path = join(directory, 'bridge.jsonl')
  const config = makeDummyConfig({ room: '123456' })
  const token = 'a'.repeat(64)
  const bridgePath = join(directory, 'bridge.json')
  await writeFile(bridgePath, '\uFEFF' + JSON.stringify({ room: config.room, port: 19451, token }))
  const bridge = await loadBliveChatBridgeConfig(bridgePath, config.room, config.port)
  assert.deepEqual(bridge, { room: config.room, port: 19451, token })
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, room: '123457' }, config.room, config.port), /room/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: config.port }, config.room, config.port), /separate/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: 12450 }, config.room, config.port), /separate/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: 19555 }, config.room, config.port, 19555), /separate/)
  const stop = new AbortController()
  const metrics = new Metrics()
  const recorder = new Recorder(path, metrics)
  const status = new EventEmitter()
  const input = new BliveChatInput(config, metrics, (_source, event) => status.emit(String(event.type), event),
    { ...bridge, port: 0 }, recorder)
  const inbox = input.events(stop.signal)
  const ready = once(status, 'listening', { signal: AbortSignal.timeout(2500) })
  let reading = inbox.next()
  let socket: WebSocket | null = null
  let recorded = false
  t.after(async () => {
    socket?.terminate()
    stop.abort()
    await inbox.return(undefined)
    if (!recorded) await recorder.close()
    await rm(directory, { recursive: true, force: true })
  })

  const [listener] = await ready
  const url = `ws://127.0.0.1:${listener.port}/events`
  const unauthorized = new WebSocket(url)
  const [denial] = await once(unauthorized, 'error')
  assert.match(String(denial), /403/)

  const connect = async () => {
    const conn = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    socket = conn
    await once(conn, 'open')
    conn.send(JSON.stringify({ type: 'room_ready', room: config.room }))
    return conn
  }
  const common = { open_id: 'opaque-open-id', nickname: '观众' }
  const send = (conn: WebSocket, raw: object) => conn.send(JSON.stringify({ type: 'event', room: config.room, raw }))
  const before = await connect()
  send(before, { ...common, id: 'm1', kind: 'gift', giftName: '花', count: 2, totalCoin: 200, totalFreeCoin: 0 })
  const first = (await reading).value!
  assert.equal(first.uid, 'blivechat-open:opaque-open-id')
  assert.equal(priority(first), 3)
  send(before, { ...common, id: 'free', kind: 'gift', giftName: '花', count: 1, totalCoin: 0, totalFreeCoin: 100 })
  const free = (await inbox.next()).value!
  assert.equal(priority(free), 0)

  const closed = once(status, 'disconnected', { signal: AbortSignal.timeout(2500) })
  before.close()
  await closed
  reading = inbox.next()
  const after = await connect()
  send(after, { ...common, id: 'm-filtered', kind: 'chat', text: '...' })
  send(after, { ...common, id: 'm2', kind: 'guard', level: 3 })
  const second = (await reading).value!
  assert.equal(second.uid, first.uid)
  assert.equal(priority(second), 4)
  stop.abort()
  await inbox.return(undefined)
  await recorder.close()
  recorded = true
  const { readFile } = await import('node:fs/promises')
  const recordedLines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(recordedLines.length, 4)
  assert.ok(recordedLines.every(row => row.room === config.room))
  assert.equal(recordedLines[2].raw.id, 'm-filtered')
  const replay = []
  for await (const event of new ReplayInput(path, 100, { ...config, room: '222' }).events(new AbortController().signal)) replay.push(event)
  assert.deepEqual(replay, [first, free, second])
})

test('replay isolates live state and keeps the recorded room on SC deletes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(await resolveRuntimeDirectory(undefined), 'runtime')
  assert.equal(await resolveRuntimeDirectory(undefined, '222'), resolve('runtime/replay/222'))
  assert.equal(await resolveRuntimeDirectory(dir, '222'), dir)
  await assert.rejects(resolveRuntimeDirectory(resolve('runtime/replay/..'), '222'), /separate/)
  const path = join(dir, 'delete.jsonl')
  const recorder = new Recorder(path, new Metrics())
  recorder.record({ kind: 'sc_del', ids: ['9981'] }, Date.now(), 'blivechat-open', '111')
  await recorder.close()
  const context = new ContextManager(async () => '')
  context.importState({ schemaVersion: 1, summary: 'keep', summarizedEventIds: ['blivechat-open:222:9981'] })
  const input = new ReplayInput(path, 100, makeDummyConfig({ room: '222' }), ids => context.revoke(new Set(ids)))
  assert.equal((await input.events(new AbortController().signal).next()).done, true)
  assert.equal(context.exportState().summary, 'keep')
  assert.deepEqual(context.exportState().revokedEventIds, ['blivechat-open:111:9981'])

  await writeFile(path, JSON.stringify({ schemaVersion: 1, offsetMs: 3600000, ts: 1, source: 'blivechat-open',
    raw: { kind: 'sc_del', ids: ['9981'] } }))
  const slow = new ReplayInput(path, 0.001, makeDummyConfig(), () => assert.fail('early delete'))
  await assert.rejects(slow.events(AbortSignal.timeout(100)).next(), { name: 'AbortError' })
})

test('BliveChat viewer identity survives loading persisted profiles', () => {
  const opts = { enabled: true, ttlDays: 30 }
  const context = new ContextManager(async () => '', undefined, opts)
  const uid = 'blivechat-open:opaque-open-id'
  context.importState({ schemaVersion: 1, summary: '', profiles: { [uid]: { traits: ['爱喝茶'], lastSeen: Date.now(), hitCount: 1 } } })
  assert.ok(context.exportState().profiles[uid])
  const prompt = context.assemble({ source: 'blivechat-open', uid, id: 'm', nickname: '观众', text: '你好', ts: 0, intensity: 0, tags: ['chat'] }, [], baseSettings)
  assert.match(prompt.at(-1)!.content, /爱喝茶/)
})

test('CLI validates --danmaku-source and --blivechat-config combinations before starting workers', async () => {
  const loader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
  const entry = resolve('server/main.ts')
  const cases: Array<[string[], RegExp]> = [
    [['--danmaku-source', 'invalid'], /--danmaku-source must be web or blivechat/],
    [['--danmaku-source', 'blivechat'], /blivechat requires --blivechat-config/],
    [['--danmaku-source', 'web', '--blivechat-config', 'bridge.json'], /--blivechat-config requires --danmaku-source blivechat/],
    [['--blivechat-config', 'bridge.json'], /--blivechat-config requires --danmaku-source blivechat/],
    [['--input', 'replay.jsonl', '--danmaku-source', 'blivechat', '--blivechat-config', 'bridge.json'], /--input uses only replay/],
  ]
  for (const [extraArgs, expected] of cases) {
    const child = spawn(process.execPath, ['--import', loader, entry, ...extraArgs], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code] = await once(child, 'exit')
    assert.equal(code, 1)
    assert.match(stderr, expected)
  }
})

test('BliveChatInput handles failed rejection writes and listener errors after binding', async t => {
  const metrics = new Metrics()
  const input = new BliveChatInput(makeDummyConfig(), metrics, () => {}, { room: '42', token: 'a'.repeat(64), port: 0 }, null)
  await input.listen()
  t.after(() => input.close())
  const server = input['server']!
  let destroyed = false
  const wire = Object.assign(new EventEmitter(), {
    end(this: EventEmitter, line: string) {
      assert.match(line, /403/)
      this.emit('error', new Error('peer reset'))
    },
    destroy() { destroyed = true },
  })
  server.emit('upgrade', { headers: {}, url: '/events' }, wire, Buffer.alloc(0))
  assert.equal(destroyed, true)
  server.emit('error', new Error('listener failed'))
  assert.equal(server.listening, true)
})

test('BliveChatInput ignores frames after invalid JSON close and recovers on reconnect', async t => {
  const config = makeDummyConfig({ room: '123456' })
  const token = 'b'.repeat(64)
  const stop = new AbortController()
  const metrics = new Metrics()
  const status = new EventEmitter()
  const input = new BliveChatInput(
    config,
    metrics,
    (_source, event) => status.emit(String(event.type), event),
    { room: config.room, port: 0, token },
    null
  )
  const inbox = input.events(stop.signal)
  const ready = once(status, 'listening', { signal: AbortSignal.timeout(2500) })
  const nextEvent = inbox.next()
  let socket: WebSocket | null = null
  t.after(async () => {
    socket?.terminate()
    stop.abort()
    await inbox.return(undefined)
  })

  const [listener] = await ready
  const url = `ws://127.0.0.1:${listener.port}/events`
  const first = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  socket = first
  await once(first, 'open')
  first.send(JSON.stringify({ type: 'room_ready', room: config.room }))
  await once(status, 'room_ready', { signal: AbortSignal.timeout(2500) })
  assert.equal(metrics.faults.has('bili_down'), false)

  const closed = once(first, 'close', { signal: AbortSignal.timeout(2500) })
  const disconnected = once(status, 'disconnected', { signal: AbortSignal.timeout(2500) })
  first.send('{not-json')
  first.send(JSON.stringify({
    type: 'event',
    room: config.room,
    raw: { id: 'ignored-after-invalid', open_id: 'u1', nickname: '观众', kind: 'chat', text: '不应投递' },
  }))
  const [closeCode] = await closed
  await disconnected
  assert.equal(closeCode, 1007)
  assert.equal(metrics.faults.has('bili_down'), true)

  const second = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  socket = second
  await once(second, 'open')
  second.send(JSON.stringify({ type: 'room_ready', room: config.room }))
  second.send(JSON.stringify({
    type: 'event',
    room: config.room,
    raw: { id: 'after-reconnect', open_id: 'u1', nickname: '观众', kind: 'chat', text: '重连成功' },
  }))
  const delivered = await nextEvent
  assert.equal(delivered.value?.id, 'blivechat-open:123456:after-reconnect')
})

test('normalizeWorld falls back to default gift label and Metrics.health includes danmakuSource when set', () => {
  const config = makeDummyConfig({ room: '123456' })
  const event = normalizeWorld(
    { id: 'g1', open_id: 'u1', nickname: '观众', kind: 'gift', giftName: '   ', count: 2 },
    1000,
    'blivechat-open',
    config.room,
    config
  )
  assert.equal(event?.text, '送出 礼物 ×2')
  assert.equal(priority(event!), 0) // Legacy recordings have no evidence of payment.

  const metrics = new Metrics()
  assert.equal('danmakuSource' in metrics.health(), false)
  metrics.danmakuSource = 'blivechat'
  assert.equal(metrics.health().danmakuSource, 'blivechat')
})

test('BliveChatInput shares a pending bind and closes it before shutdown settles', async () => {
  const input = new BliveChatInput(makeDummyConfig(), new Metrics(), () => {},
    { room: '123456', port: 0, token: 'c'.repeat(64) }, null)
  const pending = input.listen()
  assert.equal(input.listen(), pending)
  const server = input['server']!
  await Promise.all([assert.rejects(pending, /stopped/), input.close()])
  assert.equal(server.listening, false)
  await assert.rejects(input.listen(), /stopped/)
})

test('BliveChatInput.listen fails fast on EADDRINUSE', async t => {
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => new Promise<void>(resolveClose => blocker.close(() => resolveClose())))
  const occupiedPort = (blocker.address() as AddressInfo).port
  const input = new BliveChatInput(
    makeDummyConfig({ room: '123456' }),
    new Metrics(),
    () => {},
    { room: '123456', port: occupiedPort, token: 'c'.repeat(64) },
    null
  )
  t.after(() => input.close())
  await assert.rejects(() => input.listen(), (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE')
})

test('shutdown during bridge startup releases the reservation without launching fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-start-close-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'bridge.json')
  const config = makeDummyConfig({ room: '123456' })
  await writeFile(path, JSON.stringify({ room: config.room, token: 'a'.repeat(64), port: 19451 }))
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  let closed = 0, launched = 0
  const manager = new DanmakuInputManager({
    config, metrics: new Metrics(), observe() {}, recorder: null, onEvent() {}, blivechatConfigPath: path,
    createWeb: () => assert.fail('no fallback while closing'),
    createBliveChat: () => ({
      async listen() { events.emit('binding'); await once(events, 'finish'); return 19451 },
      async close() { closed++ },
      async *events() { launched++ },
    }),
  })
  const started = manager.start('blivechat', true)
  await binding
  const stopping = manager.close()
  events.emit('finish')
  await Promise.all([stopping, assert.rejects(started, /关闭/)])
  assert.equal(closed, 1)
  assert.equal(launched, 0)
})

test('BliveChat preparation and canceled activation leave the live source health alone', async t => {
  const room = '123456'
  const token = 'e'.repeat(64)
  const metrics = new Metrics()
  const status = new EventEmitter()
  const input = new BliveChatInput(makeDummyConfig({ room }), metrics,
    (_source, event) => status.emit(String(event.type)), { room, port: 0, token }, null)
  t.after(() => input.close())

  const port = await input.listen()
  assert.equal(metrics.faults.has('bili_down'), false)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Authorization: `Bearer ${token}` } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const closed = once(status, 'room_closed', { signal: AbortSignal.timeout(2500) })
  ws.send(JSON.stringify({ type: 'room_closed', room }))
  await closed
  assert.equal(metrics.faults.has('bili_down'), false)

  assert.equal((await input.events(AbortSignal.abort()).next()).done, true)
  assert.equal(metrics.faults.has('bili_down'), false)
})

test('M36 pre-bound bridge ignores events until ownership passes, then delivers after a callback failure', async t => {
  const config = makeDummyConfig()
  const room = config.room
  const token = 'c'.repeat(64)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-m36-'))
  const path = join(dir, 'bridge.json')
  await writeFile(path, JSON.stringify({ room, token, port: 19451 }))
  const metrics = new Metrics()
  const notices = new EventEmitter()
  const recorder = new Recorder(join(dir, 'record.jsonl'), metrics)
  const record = t.mock.method(recorder, 'record')
  const revoke = t.mock.fn()
  let release!: () => void
  const draining = new Promise<void>(done => { release = done })
  const manager = new DanmakuInputManager({
    config, metrics, recorder, observe() {}, blivechatConfigPath: path,
    createWeb: () => ({ async *events(signal) { await once(signal, 'abort'); await draining } }),
    createBliveChat: bridge => new BliveChatInput(config, metrics,
      (_, e) => notices.emit(String(e.type), e), { ...bridge, port: 0 }, recorder, revoke),
    onEvent(event) {
      if (event.id.endsWith(':fail')) throw new Error('injected delivery failure')
      notices.emit('delivered', event.id)
    },
  })
  t.after(async () => {
    release()
    await manager.close()
    await recorder.close()
    await rm(dir, { recursive: true, force: true })
  })
  const notice = (type: string) => once(notices, type, { signal: AbortSignal.timeout(3000) })
  await manager.start('web', false)
  const listening = notice('listening')
  const switching = manager.switchTo('blivechat')
  const [bound] = await listening
  const ws = new WebSocket(`ws://127.0.0.1:${bound.port}/events`, { headers: { Authorization: `Bearer ${token}` } })
  await once(ws, 'open')
  const send = (raw: object) => ws.send(JSON.stringify({ type: 'event', room, raw }))
  const chat = (id: string) => send({ kind: 'chat', nickname: '测试', open_id: 'user', text: '你好', id })
  const ready = () => ws.send(JSON.stringify({ type: 'room_ready', room }))
  const closed = notice('room_closed')
  ready()
  chat('early')
  send({ kind: 'sc_del', ids: ['a'] })
  ws.send(JSON.stringify({ type: 'room_closed', room }))
  await closed
  assert.equal(record.mock.callCount(), 0)
  assert.equal(revoke.mock.callCount(), 0)
  release()
  await switching
  const delivered = notice('delivered')
  ready()
  send({ kind: 'sc_del', ids: ['b'] })
  chat('fail')
  chat('late')
  assert.deepEqual(await delivered, [`blivechat-open:${room}:late`])
  assert.equal(metrics.counters.get('input.delivery_failed'), 1)
  assert.equal(metrics.faults.has('bili_down'), false)
  assert.equal(record.mock.callCount(), 3)
  assert.equal(revoke.mock.callCount(), 1)
  ws.terminate()
})

test('DanmakuInputManager supports hot-switching round-trip, preserves active source on bind failure, and handles persisted fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-input-mgr-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const probeServer = createServer()
  probeServer.listen(0, '127.0.0.1')
  await once(probeServer, 'listening')
  const freePort = (probeServer.address() as AddressInfo).port
  await new Promise<void>(resolveClose => probeServer.close(() => resolveClose()))

  const bridgePath = join(dir, 'bridge.json')
  const token = 'd'.repeat(64)
  await writeFile(bridgePath, JSON.stringify({ room: '123456', port: freePort, token }))

  const config = makeDummyConfig({ room: '123456' })
  const metrics = new Metrics()
  const received: string[] = []
  let webStarts = 0
  let webAborted = 0
  const manager = new DanmakuInputManager({
    config,
    metrics,
    observe: () => {},
    recorder: null,
    onEvent: event => received.push(event.id),
    blivechatConfigPath: bridgePath,
    createWeb: () => ({
      async *events(signal) {
        webStarts++
        metrics.faults.delete('bili_down')
        yield {
          source: 'bilibili',
          id: `web-${webStarts}`,
          ts: 1,
          intensity: 0.2,
          tags: ['chat'],
          uid: '100',
          nickname: '观众',
          text: 'web',
        }
        await new Promise<void>(resolveStop => {
          if (signal.aborted) {
            webAborted++
            resolveStop()
            return
          }
          signal.addEventListener('abort', () => {
            webAborted++
            resolveStop()
          }, { once: true })
        })
      },
    }),
  })
  t.after(() => manager.close())

  assert.equal(await manager.start('web', false), 'web')
  assert.equal(manager.source, 'web')
  assert.equal(metrics.danmakuSource, 'web')
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 20))
  assert.deepEqual(received, ['web-1'])

  await manager.switchTo('blivechat')
  assert.equal(manager.source, 'blivechat')
  assert.equal(metrics.danmakuSource, 'blivechat')
  assert.equal(metrics.faults.has('bili_down'), true)
  assert.equal(webAborted, 1)

  const ws = new WebSocket(`ws://127.0.0.1:${freePort}/events`, { headers: { Authorization: `Bearer ${token}` } })
  await once(ws, 'open')
  ws.send(JSON.stringify({ type: 'room_ready', room: '123456' }))
  ws.send(JSON.stringify({
    type: 'event',
    room: '123456',
    raw: { id: 'bc-1', open_id: 'u1', nickname: '观众', kind: 'chat', text: 'blive' },
  }))
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 30))
  assert.deepEqual(received, ['web-1', 'blivechat-open:123456:bc-1'])
  ws.close()

  await manager.switchTo('web')
  assert.equal(manager.source, 'web')
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 20))
  assert.equal(webStarts, 2)

  // Re-bind the exact same port after switching back to web
  await manager.switchTo('blivechat')
  assert.equal(manager.source, 'blivechat')
  await manager.switchTo('web')
  assert.equal(manager.source, 'web')

  // If target bridge port is occupied, switch fails and preserves active web input
  const blocker = createServer()
  blocker.listen(freePort, '127.0.0.1')
  await once(blocker, 'listening')
  try {
    await assert.rejects(() => manager.switchTo('blivechat'), (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE')
    assert.equal(manager.source, 'web')
    assert.equal(metrics.danmakuSource, 'web')
    assert.equal(metrics.faults.has('bili_down'), false)
  } finally {
    await new Promise<void>(resolveClose => blocker.close(() => resolveClose()))
  }

  // Persisted fallback falls back to web when allowPersistedFallback=true, but throws when false
  const fallbackManager = new DanmakuInputManager({
    config,
    metrics: new Metrics(),
    observe: () => {},
    recorder: null,
    onEvent: () => {},
    blivechatConfigPath: null,
    createWeb: () => ({ async *events() {} }),
  })
  t.after(() => fallbackManager.close())
  assert.equal(await fallbackManager.start('blivechat', true), 'web')
  const current = fallbackManager['activeAbort']
  assert.equal(await fallbackManager.start('web', false), 'web')
  assert.equal(fallbackManager['activeAbort'], current)
  await assert.rejects(() => fallbackManager.start('blivechat', false), /blivechatConfig/)

  // Replay mode rejects live switching
  const replayPath = join(dir, 'replay.jsonl')
  await mkdir(dir, { recursive: true })
  await writeFile(replayPath, '')
  const replayManager = new DanmakuInputManager({
    config,
    metrics: new Metrics(),
    observe: () => {},
    recorder: null,
    onEvent: () => {},
    blivechatConfigPath: bridgePath,
    replay: { path: replayPath, speed: 10 },
  })
  t.after(() => replayManager.close())
  assert.equal(await replayManager.start('web', false), 'replay')
  await assert.rejects(() => replayManager.switchTo('blivechat'), /回放模式/)
})

test('diagnostics distinguish replay EOF from an unreadable recording', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-status-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'replay.jsonl')
  for (const [content, expected] of [['', 'ended'], ['{}', 'offline']] as const) {
    await writeFile(path, content)
    const metrics = new Metrics()
    const manager = new DanmakuInputManager({
      config: makeDummyConfig(), metrics, observe() {}, recorder: null, onEvent() {},
      blivechatConfigPath: null, replay: { path, speed: 1 },
    })
    metrics.readDanmakuState = () => manager.state
    try {
      await manager.start('web', false)
      assert.equal(manager.state, 'replay')
      assert.equal(metrics.health().danmakuState, 'replay')
      const signal = AbortSignal.timeout(2500)
      while (manager.state === 'replay') await delay(10, undefined, { signal })
      assert.equal(manager.state, expected)
      assert.equal(metrics.health().danmakuState, expected)
    } finally {
      await manager.close()
    }
  }
})

test('resolveBliveChatExecutable resolves explicit paths and infers sibling host binary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-resolve-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pluginDir = join(dir, 'data/plugins/live2d-input')
  await mkdir(pluginDir, { recursive: true })
  const configPath = join(pluginDir, 'config.blivechat-bridge.local.json')
  await writeFile(configPath, '{}')

  assert.equal(resolveBliveChatExecutable(undefined, configPath), null)
  const binaryPath = join(dir, process.platform === 'win32' ? 'blivechat.exe' : 'blivechat')
  await writeFile(binaryPath, '')
  assert.equal(resolveBliveChatExecutable(undefined, configPath), binaryPath)
  const explicitPath = join(dir, 'custom.exe')
  assert.equal(resolveBliveChatExecutable(explicitPath, configPath), explicitPath)
})

test('BliveChatHostManager manages lifecycle, external instances, unexpected exits, timeouts, and in-flight close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-mgr-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const exePath = join(dir, 'blivechat.exe')
  await writeFile(exePath, '')

  class FakeChild extends EventEmitter {
    pid: number | undefined = 4242
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    stdout = new EventEmitter() as any
    stderr = new EventEmitter() as any
    kill() {
      this.exitCode = 0
      this.emit('exit', 0, null)
      this.emit('close', 0, null)
      return true
    }
    unref() {}
  }

  let reachable = false
  let spawnedCount = 0
  let killCalls = 0
  let currentChild: FakeChild | null = null
  const statuses: string[] = []
  const manager = new BliveChatHostManager({
    executablePath: exePath,
    port: 19465,
    runtimeDirectory: dir,
    startTimeoutMs: 600,
    pollIntervalMs: 15,
    stopTimeoutMs: 200,
    onStatusChange: status => statuses.push(status.state),
    probeUrl: async () => reachable ? 'blivechat' : 'offline',
    spawnProcess: () => {
      spawnedCount++
      currentChild = new FakeChild()
      setTimeout(() => {
        reachable = true
      }, 25)
      return currentChild as any
    },
    killTree: async child => {
      killCalls++
      reachable = false
      ;(child as unknown as FakeChild).kill()
    },
  })

  assert.equal(manager.status.state, 'stopped')
  assert.equal(await waitForWorker(manager.start(), 3000), 'started')
  assert.equal(manager.status.state, 'running')
  assert.equal(manager.status.pid, 4242)
  assert.equal(spawnedCount, 1)
  assert.equal(await manager.start(), 'already_running')
  assert.equal(spawnedCount, 1)

  assert.equal(await manager.stop(), 'stopped')
  assert.equal(killCalls, 1)
  assert.equal(manager.status.state, 'stopped')
  assert.equal(await manager.stop(), 'already_stopped')

  // Unexpected crash while running flips status to stopped with error
  reachable = false
  assert.equal(await waitForWorker(manager.start(), 3000), 'started')
  currentChild!.exitCode = 1
  currentChild!.emit('exit', 1, null)
  assert.equal(manager.status.state, 'stopped')
  assert.equal(manager.status.pid, null)
  currentChild!.emit('close', 1, null)
  assert.equal(manager.status.state, 'stopped')
  assert.match(manager.status.error ?? '', /code=1/)

  // External instance detection avoids spawn and refuses stop
  reachable = true
  assert.equal(await manager.start(), 'external')
  assert.equal(manager.status.state, 'external')
  assert.equal(manager.status.managed, false)
  await assert.rejects(() => manager.stop(), /外部/)
  reachable = false
  await manager.refreshProbe()
  assert.equal(manager.status.state, 'stopped')

  // Startup timeout cleans up child tree
  let timeoutKills = 0
  const timeoutMgr = new BliveChatHostManager({
    executablePath: exePath,
    port: 19466,
    runtimeDirectory: dir,
    startTimeoutMs: 60,
    pollIntervalMs: 10,
    stopTimeoutMs: 100,
    probeUrl: async () => 'offline',
    spawnProcess: () => new FakeChild() as any,
    killTree: async child => {
      timeoutKills++
      ;(child as unknown as FakeChild).kill()
    },
  })
  await waitForWorker(assert.rejects(() => timeoutMgr.start(), /超时/), 3000)
  assert.equal(timeoutKills, 1)
  assert.equal(timeoutMgr.status.state, 'stopped')

  // close() aborts an in-flight startup immediately and terminates child tree
  let abortKills = 0
  let inFlightChild: FakeChild | null = null
  const abortMgr = new BliveChatHostManager({
    executablePath: exePath,
    port: 19467,
    runtimeDirectory: dir,
    startTimeoutMs: 5000,
    pollIntervalMs: 25,
    stopTimeoutMs: 100,
    probeUrl: async () => 'offline',
    spawnProcess: () => {
      inFlightChild = new FakeChild()
      return inFlightChild as any
    },
    killTree: async child => {
      abortKills++
      ;(child as unknown as FakeChild).kill()
    },
  })
  const startPromise = abortMgr.start()
  while (inFlightChild === null) await new Promise<void>(r => setTimeout(r, 5))
  const t0 = Date.now()
  await abortMgr.close()
  assert.ok(Date.now() - t0 < 1000)
  await assert.rejects(() => startPromise, /关闭/)
  assert.ok(abortKills >= 1)
  assert.ok(statuses.includes('starting'))
  assert.ok(statuses.includes('running'))
})

test('BliveChatHostManager terminates real parent and nested child processes on kernel exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-tree-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pidFile = join(dir, 'pids.json')
  const scriptPath = join(dir, 'parent.mjs')
  await writeFile(
    scriptPath,
    [
      "import { spawn } from 'node:child_process'",
      "import { createServer } from 'node:http'",
      "import { writeFileSync } from 'node:fs'",
      'const port = Number(process.argv[process.argv.indexOf("--port") + 1])',
      // Bound both fixtures independently if the OS refuses tree termination.
      // These deadlines exceed startup + shutdown + the liveness assertion.
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 15000)"], { stdio: "ignore", windowsHide: true })',
      'const server = createServer((req, res) => { if (req.url !== "/api/plugin/plugins") return res.writeHead(404).end(); res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ plugins: [] })) })',
      `server.listen(port, "127.0.0.1", () => writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: child.pid })))`,
      'setTimeout(() => process.exit(1), 15000)',
    ].join('\n')
  )

  const probeServer = createServer()
  probeServer.listen(0, '127.0.0.1')
  await once(probeServer, 'listening')
  const port = (probeServer.address() as AddressInfo).port
  await new Promise<void>(r => probeServer.close(() => r()))

  const dummyExe = join(dir, 'blivechat.exe')
  await writeFile(dummyExe, '')
  const manager = new BliveChatHostManager({
    executablePath: dummyExe,
    port,
    runtimeDirectory: dir,
    startTimeoutMs: 5000,
    pollIntervalMs: 30,
    spawnProcess: (_cmd, args, options) => spawn(process.execPath, [scriptPath, ...args], options),
  })
  t.after(() => manager.close())

  assert.equal(await manager.start(), 'started')
  const { readFile } = await import('node:fs/promises')
  const pids = JSON.parse(await readFile(pidFile, 'utf8')) as { parent: number; child: number }
  assert.ok(pids.parent > 0 && pids.child > 0)

  await manager.close()
  await new Promise<void>(r => setTimeout(r, 150))
  for (const pid of [pids.parent, pids.child]) {
    assert.throws(() => process.kill(pid, 0))
  }
})
