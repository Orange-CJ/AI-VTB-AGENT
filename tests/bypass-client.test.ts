import test from 'node:test'
import assert from 'node:assert/strict'
import { initial } from '../contracts/index'
import { BypassClient } from '../web/src/BypassClient'
import { Bus } from '../web/src/bus'

test('operator session reports a network failure and respects close during token exchange', async t => {
  for (const [key, value] of Object.entries({
    location: { hash: '#token', pathname: '/operator', search: '' }, history: { replaceState() {} },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  const bus = new Bus()
  const errors: string[] = []
  bus.on('resource_error', e => errors.push(e.code))
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const client = new BypassClient(bus, true)
  await client.start()
  assert.deepEqual(errors, ['ws_down'])
  let accept!: (value: Response) => void
  fetchMock.mock.mockImplementation(() => new Promise<Response>(resolve => { accept = resolve }))
  const started = client.start()
  client.close()
  accept(new Response())
  await started
  assert.deepEqual(errors, ['ws_down'])
})

test('B11 BypassClient reconnects on a true gap and consumes the sequence of unknown events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const sockets: Socket[] = []
  class Socket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSING = 2
    readyState = 1
    onopen = () => {}
    onclose = () => {}
    onerror = () => {}
    onmessage = (_event: { data: string }) => {}
    constructor(_url: string) { sockets.push(this) }
    close() { this.readyState = 3; this.onclose() }
  }
  const replacements = {
    WebSocket: Socket,
    location: { protocol: 'http:', host: '127.0.0.1:8787', hash: '' },
    localStorage: { getItem: () => null },
    window: { setTimeout, setInterval },
  }
  for (const [key, value] of Object.entries(replacements)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
      else Object.defineProperty(globalThis, key, descriptor)
    })
  }
  const bus = new Bus()
  const states: boolean[] = []
  let ticks = 0
  bus.on('connection', event => states.push(event.connected))
  bus.on('tick', () => { ticks++ })
  const client = new BypassClient(bus, false)
  await client.start()
  sockets[0].onopen()
  const send = (seq: number, type = 'tick') => sockets.at(-1)!.onmessage({ data: JSON.stringify({
    type, seq, sentAt: Date.now(), t_server: Date.now(), at: Date.now(),
  }) })
  send(1)
  send(3)
  assert.equal(ticks, 1)
  assert.deepEqual(states, [true, false])
  t.mock.timers.tick(initial.reconnectBaseMs)
  assert.equal(sockets.length, 2)
  sockets[1].onopen()
  send(1)
  send(2, 'future_stage_event')
  send(3)
  assert.equal(ticks, 3)
  assert.deepEqual(states, [true, false, true])
  const received: string[] = []
  for (const type of ['control', 'baseline', 'envelope', 'settings', 'operator_status', 'speak_done'] as const)
    bus.on(type, () => received.push(type))
  const mood = { valence: 0, arousal: 0.2 }
  const control = { type: 'control', id: 't', ...mood, emotion_tag: 'happy', gaze_target: 'camera', half_life_ms: 1, mood_baseline: mood }
  const envelope = { type: 'envelope', id: 't', frames: [0], ts: 0, hopMs: 20 }
  const operator = { type: 'operator_status', llm: 'idle', failures: 0, paused: false, busy: false, current: null,
    waiting: [], recentPaid: [], lastReplyAt: null, cooldownMs: 0 }
  const caption = { type: 'speak_done', id: 'c', captionOnly: true, cancelled: false, ok: false, firstAudioMs: null }
  const payloads = [
    operator, { ...operator, waiting: [null] }, { ...caption, ok: true }, { ...caption, cancelled: true },
    { ...caption, firstAudioMs: 20 }, { ...caption, captionOnly: 1 }, caption,
    { ...control, half_life_ms: 0 }, { ...control, mood_baseline: {} },
    { ...envelope, hopMs: -1 }, { type: 'baseline', mood_baseline: { ...mood, valence: 2 } },
    { type: 'settings', settings: { mood_baseline: { ...mood, arousal: -1 } }, tuning: {}, voices: [], models: [] },
    control, envelope, { type: 'baseline', mood_baseline: mood },
  ]
  payloads.forEach((payload, i) => sockets[1].onmessage({ data: JSON.stringify({ ...payload, seq: i + 4, sentAt: 0, t_server: 0 }) }))
  assert.deepEqual(received, ['speak_done', 'control', 'envelope', 'baseline'])
  sockets[1].readyState = Socket.CLOSING
  client.reconnect()
  assert.equal(sockets.length, 3)
  sockets[2].onopen()
  sockets[1].onclose()
  t.mock.timers.tick(initial.reconnectBaseMs)
  assert.equal(sockets.length, 3)
  assert.deepEqual(states, [true, false, true, false, true])
  client.close()

  const admin = new BypassClient(bus, true)
  await admin.start()
  const socket = sockets[3]
  socket.onopen()
  received.length = 0
  for (const [i, payload] of [{ ...operator, waiting: [null] }, operator].entries()) {
    socket.onmessage({ data: JSON.stringify({ ...payload, seq: i + 1, sentAt: 0, t_server: 0 }) })
    assert.deepEqual(received, i === 0 ? [] : ['operator_status'])
  }
  admin.close()
})
