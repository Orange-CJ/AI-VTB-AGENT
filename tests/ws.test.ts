import test from 'node:test'
import { formatSummary } from '../contracts/summary'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request, type Server } from 'node:http'
import { WebSocket } from 'ws'
import type { ClientFrame, Payload, ServerPayloads } from '../contracts/index'
import { demoObservation, MAX_DEMO_BODY_BYTES } from '../contracts/demo'
import { generateToken, saveMemory, writeStageReady, writeTokenFile } from '../server/config'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { decodeControl, StandaloneWSServer } from '../server/StandaloneWSServer'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { Window } from '../server/Window'
import { BypassClient } from '../web/src/BypassClient'
import { Bus } from '../web/src/bus'
import { defaultCalibration } from '../web/src/calibration'
import { baseSettings, makeDummyConfig } from './fixtures'
import { EventEmitter, once, on } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

async function exchangeSession(origin: string, body: string): Promise<string> {
  const response = await fetch(origin + '/session', { method: 'POST', body })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.ok(!response.headers.has('set-cookie'))
  const { sessionToken } = await response.json()
  assert.ok(typeof sessionToken === 'string' && /^[0-9a-f]{64}$/.test(sessionToken))
  return sessionToken
}

test('Live2D status is public, install requires an operator and rejects missing consent or invalid ZIP', async t => {
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'bootstrap', metrics: new Metrics(), onCommand: async () => {}, voices: [], modelUrl: '',
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const session = 'Bearer ' + await exchangeSession(origin, 'bootstrap')
  const url = origin + '/live2d/'
  const before = await (await fetch(url + 'status')).json()
  assert.equal(typeof before.core, 'boolean')
  assert.equal(typeof before.adapter, 'boolean')
  for (const part of ['core', 'adapter']) {
    const type = part === 'core' ? 'application/zip' : 'application/json'
    const options = { method: 'POST', headers: { 'Content-Type': type }, body: '{}' }
    assert.equal((await fetch(url + part, options)).status, 403)
    const headers = { ...options.headers, Authorization: session }
    assert.equal((await fetch(url + part, { ...options, headers })).status, 400)
    assert.equal((await fetch(url + part, { ...options, headers: { Authorization: session } })).status, 415)
  }
  assert.deepEqual(await (await fetch(url + 'status')).json(), before)
})

test('diagnostics require operator auth and count only connected self-reported OBS pages', async t => {
  const metrics = new Metrics()
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'bootstrap', metrics, onCommand: async () => {}, voices: [], modelUrl: '',
    getDiagnostics: () => ({
      llm: 'idle', tts: { ready: true, pid: 71, restarts: 0 },
      device: { ready: false, pid: 0, bufferedMs: null, underruns: 2 },
      input: { source: 'web', state: 'disabled', pending: 0, drops: {} },
      memory: { lastSavedAt: null, pending: true, failures: 0 },
    }),
  })
  await server.listen(0)
  t.after(() => server.close())
  const host = '127.0.0.1:' + server.boundPort
  const origin = 'http://' + host
  const url = origin + '/metrics?diagnostics=1'
  assert.equal((await fetch(url)).status, 403)
  const headers = { Authorization: 'Bearer ' + await exchangeSession(origin, 'bootstrap') }
  const get = async () => {
    const response = await fetch(url, { headers })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const stage = new WebSocket('ws://' + host + '/ws?role=stage')
  const obs = new WebSocket('ws://' + host + '/ws?role=stage&source=obs')
  await Promise.all([once(stage, 'open'), once(obs, 'open')])
  const data = await get()
  assert.equal(data.obsConnections, 1)
  assert.equal(data.tts.pid, 71)
  assert.equal(data.memory.pending, true)
  assert.deepEqual(data.timing.turns, [])
  assert.deepEqual(await (await fetch(origin + '/metrics', { headers })).json(), metrics.snapshot())
  const closed = once(obs, 'close')
  obs.close()
  await closed
  assert.equal((await get()).obsConnections, 0)
  stage.close()
})

test('Astra controls whitelist the revision, action and model, never a login path', () => {
  const save = { type: 'ASTRA_SET', requestId: 'test', revision: 0, action: 'save', enabled: true, model: 'model-1.0' }
  assert.deepEqual(decodeControl({ ...save, home: 'ignored' }), save)
  assert.deepEqual(decodeControl({ ...save, action: 'reload' }),
    { type: save.type, requestId: save.requestId, revision: 0, action: 'reload' })
  assert.deepEqual(decodeControl({ ...save, action: 'login', home: 'ignored', args: ['ignored'] }),
    { type: save.type, requestId: save.requestId, revision: 0, action: 'login' })
  for (const patch of [{ revision: -1 }, { revision: 1.1 }, { action: 'start' }, { enabled: 1 },
    { model: '' }, { model: '../file' }, { model: 'x'.repeat(129) }]) {
    assert.throws(() => decodeControl({ ...save, ...patch }))
  }
})

test('reply controls validate scope and only operator sockets receive queue snapshots or issue commands', { timeout: 4000 }, async t => {
  assert.throws(() => decodeControl({ type: 'BARGE_IN', requestId: '1', scope: 'typo' }))
  assert.throws(() => decodeControl({ type: 'QUEUE_CONTROL', requestId: '2', op: 'skip' }))
  const status: ServerPayloads['operator_status'] = {
    llm: 'auth_failed', failures: 1, lastReplyAt: null, cooldownMs: 0, paused: true, busy: false, current: null,
    waiting: [{ id: 'turn', kind: 'sc', nickname: '观众', text: 'private', remainingMs: 6000, pinned: true }], recentPaid: [],
  }
  const commands: ClientFrame[] = []
  const server = new StandaloneWSServer({ settings: baseSettings, metrics: new Metrics(), token: 'token',
    onCommand: async frame => { commands.push(frame) }, voices: [], modelUrl: '', getOperatorStatus: () => status })
  await server.listen(0)
  t.after(() => server.close())
  const host = '127.0.0.1:' + server.boundPort
  const token = await exchangeSession('http://' + host, 'token')
  for (const operator of [false, true, true]) {
    const ws = new WebSocket('ws://' + host + '/ws?role=' + (operator ? 'operator' : 'stage'),
      { headers: operator ? { Authorization: 'Bearer ' + token } : {} })
    const frames: string[] = []
    const done = once(ws, 'close')
    ws.on('message', data => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'operator_status') frames.push(frame.waiting[0].text)
      if (frame.type === 'tick' && frame.at === 0) ws.close()
    })
    await once(ws, 'open')
    ws.send(JSON.stringify({ type: 'QUEUE_CONTROL', requestId: 'reject-stage', op: 'pause' }))
    ws.send(JSON.stringify({ type: 'ASTRA_SET', requestId: 'reload', revision: 0, action: 'reload' }))
    server.publish({ type: 'operator_status', ...status })
    server.publish({ type: 'tick', at: 0 })
    await done
    if (operator) assert.ok(frames.length >= 2)
    else assert.deepEqual(frames, [])
  }
  assert.deepEqual(commands.map(c => c.type), ['QUEUE_CONTROL', 'ASTRA_SET', 'QUEUE_CONTROL', 'ASTRA_SET'])
})

test('invalid HTTP request target receives 400 and the next valid request succeeds', async t => {
  const server = new StandaloneWSServer({ settings: baseSettings, metrics: new Metrics(), token: 'test',
    onCommand: async () => {}, voices: [], modelUrl: '' })
  await server.listen(0)
  t.after(() => server.close())
  const get = (path: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.boundPort, path }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(await get('//['), 400)
  assert.equal(await get('/stage-ready'), 200)
})

test('stage reconnect restores mixed Unicode captions at the reply limit', async () => {
  const server = new StandaloneWSServer({ settings: baseSettings, metrics: new Metrics(), token: 'test',
    onCommand: async () => {}, voices: [], modelUrl: '' })
  await server.listen(0)
  const url = `ws://127.0.0.1:${server.boundPort}/ws?role=stage`
  const live = new WebSocket(url)
  try {
    await once(live, 'open')
    for (const length of [2001, 4000]) {
      const id = String(length)
      const chunks = ['中A', '😀'.repeat(length - 2)]
      let received = ''
      const collect = (data: Buffer) => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'control' && frame.id === id) received += frame.text_chunk
      }
      live.on('message', collect)
      for (const text_chunk of chunks) server.publish({ type: 'control', id, text_chunk, valence: 0,
        arousal: 0, emotion_tag: 'neutral', mood_baseline: baseSettings.mood_baseline,
        gaze_target: 'camera', half_life_ms: 500 })
      const reconnected = new WebSocket(url)
      try {
        for await (const [data] of on(reconnected, 'message', { signal: AbortSignal.timeout(3000) })) {
          const frame = JSON.parse(data.toString())
          if (frame.type !== 'control') continue
          assert.equal(received, chunks.join(''))
          assert.equal(frame.text_chunk, received)
          break
        }
      } finally {
        live.off('message', collect)
        reconnected.close()
      }
    }
  } finally {
    live.close()
    await server.close()
  }
})

test('StandaloneWSServer closes an upgrade when URL parsing throws', async t => {
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'unit-test-token', metrics: new Metrics(),
    onCommand: async () => {}, voices: [], modelUrl: '',
  })
  await server.listen(0)
  t.after(() => server.close())
  const http: Server = (server as any).http
  const replies: string[] = []
  let errorHandlers = 0
  const url = { toString() { throw new TypeError('invalid request target') } }
  http.emit('upgrade', { url }, {
    once: (event: string) => { if (event === 'error') errorHandlers++ },
    end: (reply: string) => replies.push(reply),
  }, Buffer.alloc(0))
  assert.deepEqual(replies, ['HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'])
  assert.equal(errorHandlers, 1)
  assert.ok(http.listening)
})

test('decodeControl enforces strict whitelist and rejects invalid payloads', () => {
  assert.throws(() => decodeControl({ type: 'SETTINGS_SET', requestId: 'invalid', revision: 0,
    patch: { thinking: ['low'] } }))
  const ok = decodeControl({
    type: 'SETTINGS_SET',
    requestId: 'req-1',
    revision: 0,
    patch: { thinking: 'high', temperature: 0.8 },
  })
  assert.equal(ok.type, 'SETTINGS_SET')

  assert.throws(() =>
    decodeControl({
      type: 'SETTINGS_SET',
      requestId: 'req-2',
      revision: 0,
      patch: { unknownField: 123 },
    })
  )
  assert.throws(() => decodeControl({ type: 'PREVIEW', requestId: 'req-3', voice: '../etc/passwd' }))
  assert.deepEqual(decodeControl({ type: 'DANMAKU_SOURCE_SET', requestId: 'req-4', source: 'blivechat' }), {
    type: 'DANMAKU_SOURCE_SET',
    requestId: 'req-4',
    source: 'blivechat',
  })
  assert.deepEqual(decodeControl({ type: 'DANMAKU_SOURCE_SET', requestId: 'req-5', source: 'web' }), {
    type: 'DANMAKU_SOURCE_SET',
    requestId: 'req-5',
    source: 'web',
  })
  assert.throws(() => decodeControl({ type: 'DANMAKU_SOURCE_SET', requestId: 'req-6', source: 'replay' }))
  assert.deepEqual(decodeControl({ type: 'BLIVECHAT_HOST_SET', requestId: 'req-7', action: 'start' }), {
    type: 'BLIVECHAT_HOST_SET',
    requestId: 'req-7',
    action: 'start',
  })
  assert.deepEqual(decodeControl({ type: 'BLIVECHAT_HOST_SET', requestId: 'req-8', action: 'stop' }), {
    type: 'BLIVECHAT_HOST_SET',
    requestId: 'req-8',
    action: 'stop',
  })
  assert.throws(() => decodeControl({ type: 'BLIVECHAT_HOST_SET', requestId: 'req-9', action: 'restart' }))
})

test('decodeControl validates memory request IDs and trait payloads', () => {
  assert.throws(() => decodeControl({ type: 'MEMORY_READ', requestId: '' }), /invalid requestId/)
  const trait = { type: 'MEMORY_OP', requestId: 'trait', uid: '12345' }
  assert.throws(() => decodeControl({ type: 'MEMORY_OP', requestId: 'x', op: 'set_summary', summary: 'stale' }))
  const parts = { facts: '🐋'.repeat(180), plans: '约'.repeat(140), recent: '事'.repeat(180) }
  const summary = formatSummary(parts)
  const op = { type: 'MEMORY_OP', requestId: 'x', op: 'set_summary', baseSummary: summary, summary }
  assert.deepEqual(decodeControl(op), op)
  assert.throws(() => decodeControl({ ...op, summary: formatSummary({ ...parts, plans: parts.plans + '满' }) }))
  const context = new ContextManager(async () => '')
  assert.throws(() => decodeControl({ ...trait, uid: '1'.repeat(129), op: 'delete_profile' }))
  for (const uid of ['1'.repeat(128), 'blivechat-open:' + 'a'.repeat(128), 'plugin:' + 'p'.repeat(48) + ':' + 'v'.repeat(96)]) {
    for (const op of ['add_trait', 'delete_trait', 'delete_profile']) {
      const command = decodeControl({ ...trait, uid, op, text: '猫', eventId: null })
      assert.ok(command.type === 'MEMORY_OP')
      assert.ok(context.applyMemoryOp(command).ok)
    }
    assert.throws(() => decodeControl({ ...trait, uid: uid + 'x', op: 'delete_profile' }))
  }
  const text = '🐟'.repeat(24)
  assert.deepEqual(decodeControl({ ...trait, op: 'add_trait', text: `  ${text}  ` }), {
    ...trait, op: 'add_trait', text,
  })
  for (const invalid of ['  ', text + '🐟']) {
    assert.throws(() => decodeControl({ ...trait, op: 'add_trait', text: invalid }), /invalid memory op/)
  }
  const deletion = { ...trait, op: 'delete_trait', text: ' 喜欢鱼 ' }
  for (const eventId of [null, 'event-1']) {
    assert.deepEqual(decodeControl({ ...deletion, eventId }), { ...deletion, eventId })
  }
  const eventId = '🐟'.repeat(200)
  context.importState({ schemaVersion: 1, profiles: {
    [trait.uid]: { traits: [text], traitEventIds: [eventId], hitCount: 2, lastSeen: Date.now() },
  } })
  const saved = context.getMemorySnapshot().profiles[0].traits[0]
  const command = decodeControl({ ...deletion, ...saved })
  assert.ok(command.type === 'MEMORY_OP')
  assert.equal(context.applyMemoryOp(command).ok, true)
  for (const eventId of [undefined, '', 'x'.repeat(201), '🐟'.repeat(201)]) {
    assert.throws(() => decodeControl({ ...deletion, eventId }), /invalid memory op/)
  }
  assert.throws(() => decodeControl({ ...trait, op: 'delete_trait', index: 0 }), /invalid memory op/)
})

test('StandaloneWSServer keeps memory commands and events operator-only', { timeout: 5000 }, async t => {
  const metrics = new Metrics()
  const commands: ClientFrame[] = []
  const context = new ContextManager(async () => '', undefined, undefined, undefined,
    dirty => server.publish({ type: 'memory_dirty', ...dirty }, 'operator'))
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(), runtimeDirectory: '.', metrics, context,
    tts: { ready: false, voice: 'bench', productionRtf: 1, async *synthesize() { assert.fail('unexpected TTS') } },
    device: { ready: false, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
    voices: [], initialSettings: baseSettings, initialStageState: {},
    shutdownSignal: new AbortController().signal, observe() {}, auditDirectory: null,
    flushMemory: async () => true,
  })
  const server = new StandaloneWSServer({
    settings: baseSettings, metrics, token: 'memory-bootstrap', voices: [], modelUrl: '',
    getMemoryDirty: () => context.getDirtyPayload(),
    onCommand: (frame, admittedByHub) => {
      commands.push(frame)
      return coordinator.handleCommand(frame, admittedByHub)
    },
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  coordinator.attach(server, window)
  t.after(async () => {
    window.close()
    coordinator.close()
    await server.close()
  })
  await server.listen(0)
  const host = `127.0.0.1:${server.boundPort}`
  const sessionToken = await exchangeSession(`http://${host}`, 'memory-bootstrap')
  const stage = new WebSocket(`ws://${host}/ws?role=stage`)
  const operator = new WebSocket(`ws://${host}/ws?role=operator`, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  })
  const stageMessages = on(stage, 'message')
  const operatorMessages = on(operator, 'message')
  await Promise.all([once(stage, 'open'), once(operator, 'open')])

  stage.send(JSON.stringify({ type: 'MEMORY_READ', requestId: 'stage-read' }))
  stage.send(JSON.stringify({ type: 'MEMORY_OP', requestId: 'stage-write', op: 'set_summary', baseSummary: '', summary: '非法修改' }))
  // The pong follows both memory commands on the same connection.
  const pong = once(stage, 'pong')
  stage.ping()
  await pong

  const read = { type: 'MEMORY_READ', requestId: 'operator-read' } as const
  const add = { type: 'MEMORY_OP', requestId: 'operator-write', op: 'add_trait', uid: '12345', text: '  喜欢鱼  ' } as const
  operator.send(JSON.stringify(read))
  operator.send(JSON.stringify(add))
  const operatorFrames: Payload<ServerPayloads>[] = []
  for await (const [message] of operatorMessages) {
    const frame = JSON.parse(message.toString()) as Payload<ServerPayloads>
    operatorFrames.push(frame)
    if (frame.type === 'ack' && frame.requestId === add.requestId) {
      assert.equal(frame.ok, true)
      break
    }
  }
  assert.deepEqual(commands, [read, { ...add, text: '喜欢鱼' }])
  const snapshots = operatorFrames.filter(frame => frame.type === 'memory_snapshot')
  assert.deepEqual(snapshots.map(frame => frame.requestId), [read.requestId, undefined])
  assert.equal(snapshots[0].summary, '')
  assert.deepEqual(snapshots[1].profiles[0].traits, [{ text: '喜欢鱼', eventId: null }])
  assert.deepEqual(operatorFrames.filter(frame => frame.type === 'memory_dirty').map(frame => frame.version),
    snapshots.map(frame => frame.version))

  // This marker arrives after every preceding server frame on the stage connection.
  server.publish({ type: 'tick', at: 0 }, 'stage')
  for await (const [message] of stageMessages) {
    const frame = JSON.parse(message.toString())
    if (frame.type === 'tick' && frame.at === 0) break
    assert.ok(frame.type !== 'memory_dirty' && frame.type !== 'memory_snapshot')
  }
})

test('StandaloneWSServer reassembles multi-byte Chinese UTF-8 split across HTTP chunks', async () => {
  let receivedText = ''
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'unit-test-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
    demo: async req => {
      if (req.type === 'speak') receivedText = req.text
      return { ok: true, message: 'ok', id: '1', devicePid: 0, directory: null }
    },
  })
  await server.listen(0)
  const port = server.boundPort
  try {
    const sessionToken = await exchangeSession(`http://127.0.0.1:${port}`, 'unit-test-token')
    const headers = { Authorization: `Bearer ${sessionToken}` }

    const raw = Buffer.from(
      JSON.stringify({ type: 'speak', text: '测试多字节汉字分片重组', emotion: 'neutral' }),
      'utf8'
    )
    const cut = raw.indexOf(Buffer.from('汉', 'utf8')) + 1
    await new Promise<void>((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', port, path: '/demo', method: 'POST', headers },
        res => {
          assert.equal(res.statusCode, 200)
          res.resume()
          res.on('end', resolve)
        }
      )
      req.on('error', reject)
      req.write(raw.subarray(0, cut))
      setTimeout(() => req.end(raw.subarray(cut)), 15)
    })
    assert.equal(receivedText, '测试多字节汉字分片重组')
    for (const model of ['model', '模型'.repeat(240)]) {
      const samples = Array.from({ length: 100 }, (_, frame) => ({
        frame, model, at: 1, rms: 0, mouthOpen: 0, mouthForm: 0, canvasWidth: 800, canvasHeight: 600,
        speech: false, envelopeQueued: 0, envelopeActive: false, face: {}, resolution: 1,
        logicalWidth: 800, logicalHeight: 600, devicePixelRatio: 1, fps: 60,
        masks: { contexts: 0, highPrecision: false, bufferSize: 0, webgl: '2' },
      }))
      const observation = demoObservation(samples)
      assert.equal(observation.samples.at(-1)?.frame, 99)
      if (model === 'model') assert.equal(observation.samples.length, 30)
      else assert.ok(observation.samples.length < 30)
      const body = JSON.stringify(observation)
      assert.ok(Buffer.byteLength(body) <= MAX_DEMO_BODY_BYTES)
      const result = await fetch(`http://127.0.0.1:${port}/demo`, { method: 'POST', headers, body })
      assert.equal(result.status, 200)
    }
    for (const invalid of [{ type: ['status'] }, { type: 'speak', text: 'x', emotion: ['neutral'] },
      { type: 'stop_demo' }, { type: 'stop_demo', id: ' ' }, { type: 'stop_demo', id: 2 }]) {
      const result = await fetch(`http://127.0.0.1:${port}/demo`, {
        method: 'POST', headers, body: JSON.stringify(invalid),
      })
      assert.equal(result.status, 400)
    }
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer replays active playback to both roles and clears it on turn end', { timeout: 5000 }, async () => {
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'stage-snap-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
  })
  await server.listen(0)
  const port = server.boundPort
  const origin = `http://127.0.0.1:${port}`
  const collectInitial = (role: 'stage' | 'operator', sessionToken: string): Promise<Record<string, unknown>[]> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=${role}`, {
        headers: role === 'operator' ? { Origin: origin, Authorization: `Bearer ${sessionToken}` } : { Origin: origin },
      })
      const frames: Record<string, unknown>[] = []
      ws.on('error', reject)
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'tick' && frame.at === 0) {
          ws.close()
          resolve(frames)
        } else if (['settings', 'STATE_THINKING', 'control', 'playback_start'].includes(frame.type)) {
          frames.push(frame)
        }
      })
      // The marker follows the initial sync on the same connection.
      ws.on('open', () => server.publish({ type: 'tick', at: 0 }, role))
    })

  try {
    const sessionToken = await exchangeSession(origin, 'stage-snap-token')
    const reconnectBoth = () => Promise.all([collectInitial('stage', sessionToken), collectInitial('operator', sessionToken)])

    const baseControl = {
      type: 'control' as const,
      id: 'turn-replay-1',
      valence: 0.2,
      arousal: 0.5,
      emotion_tag: 'happy' as const,
      mood_baseline: baseSettings.mood_baseline,
      gaze_target: 'camera' as const,
      half_life_ms: 60000,
    }
    server.publish({ type: 'STATE_THINKING', id: baseControl.id })
    server.publish({ ...baseControl, gaze_target: 'danmaku_box' })
    server.publish({ type: 'THINKING_END', id: 'old' })
    const [reading, panel] = await reconnectBoth()
    assert.deepEqual(reading.map(frame => frame.type), ['STATE_THINKING', 'control'])
    assert.equal(reading[0].id, baseControl.id)
    assert.deepEqual(panel.map(frame => frame.type), ['settings', 'control'])
    server.publish({ type: 'THINKING_END', id: baseControl.id })
    assert.deepEqual((await collectInitial('stage', sessionToken)).map(frame => frame.type), ['control'])
    server.publish({ ...baseControl, text_chunk: '前半句，' })
    server.publish({ ...baseControl, text_chunk: '后半句。' })
    server.publish({ ...baseControl, gaze_target: 'danmaku_box' })
    const playback = { type: 'playback_start' as const, id: baseControl.id, ts: Date.now() - 1000, latencyMs: 20 }
    server.publish(playback)

    const [stage, operator] = await reconnectBoth()
    assert.deepEqual(stage.map(frame => frame.type), ['control', 'playback_start'])
    assert.deepEqual(operator.map(frame => frame.type), ['settings', 'control', 'playback_start'])
    for (const [control, start] of [stage, operator.slice(1)]) {
      assert.equal(control.id, baseControl.id)
      assert.equal(control.emotion_tag, 'happy')
      assert.equal(control.text_chunk, '前半句，后半句。')
      assert.equal(control.gaze_target, 'danmaku_box')
      assert.equal(start.id, baseControl.id)
      assert.equal(start.ts, playback.ts)
    }

    server.publish({ type: 'speech_end', id: baseControl.id, ts: Date.now() })
    const [stageEnded, operatorEnded] = await reconnectBoth()
    assert.deepEqual(stageEnded.map(frame => frame.type), ['control'])
    assert.deepEqual(operatorEnded.map(frame => frame.type), ['settings', 'control'])

    const terminals = [
      { type: 'BARGE_IN', id: 'interrupted', reason: 'operator' },
      { type: 'speak_done', id: 'completed', ok: true, cancelled: false, firstAudioMs: 100 },
    ] as const
    for (const terminal of terminals) {
      server.publish({ ...baseControl, id: terminal.id })
      server.publish({ ...playback, id: terminal.id })
      server.publish(terminal)
      const [stageCleared, operatorCleared] = await reconnectBoth()
      assert.deepEqual(stageCleared.map(frame => frame.type), [])
      assert.deepEqual(operatorCleared.map(frame => frame.type), ['settings'])
    }
  } finally {
    await server.close()
  }
})

test('STAGE_SYNC validation, /stage-config hydration, and live WS broadcast work end-to-end', async () => {
  const valid = decodeControl({
    type: 'STAGE_SYNC',
    requestId: 'sync-1',
    viewport: { panX: 12, panY: 360, zoom: 1.85 },
    modelUrl: '/models/example/test.model3.json',
  })
  assert.equal(valid.type, 'STAGE_SYNC')
  assert.throws(() =>
    decodeControl({ type: 'STAGE_SYNC', requestId: 'bad-1', viewport: { panX: 0, panY: 0, zoom: 99 } })
  )
  assert.throws(() =>
    decodeControl({ type: 'STAGE_SYNC', requestId: 'bad-2', modelUrl: '/models/../secret.model3.json' })
  )

  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'stage-sync-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '/models/default/a.model3.json',
    stageState: { viewport: { panX: 5, panY: 200, zoom: 1.5 } },
    llmModel: 'custom-llm-model',
  })
  const viewportId = `viewport:${crypto.randomUUID()}`
  await server.listen(0)
  const port = server.boundPort
  try {
    const cfg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/stage-config', method: 'GET' }, res => {
        let body = ''
        res.on('data', c => {
          body += c
        })
        res.on('end', () => resolve(JSON.parse(body)))
      })
      req.on('error', reject)
      req.end()
    })
    assert.deepEqual(cfg.viewport, { panX: 5, panY: 200, zoom: 1.5 })
    assert.equal(cfg.modelUrl, '/models/default/a.model3.json')

    const received = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      ws.on('error', reject)
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'stage_sync' && frame.viewport?.zoom === 2.1) {
          ws.close()
          resolve(frame)
        }
      })
      ws.on('open', () => {
        server.updateStageState({ viewport: { panX: 0, panY: 400, zoom: 2.1 } }, viewportId)
      })
    })
    assert.deepEqual(received.viewport, { panX: 0, panY: 400, zoom: 2.1 })
    assert.equal(received.modelUrl, cfg.modelUrl)
    assert.equal(received.viewportRequestId, viewportId)
    const hydrated = await fetch(`http://127.0.0.1:${port}/stage-config`)
    assert.equal((await hydrated.json()).viewportRequestId, undefined)
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer /stage-ready increments sequence and triggers ready marker hook', async () => {
  let hookCalls = 0
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'ready-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
    onStageReady: () => {
      hookCalls++
    },
  })
  await server.listen(0)
  const port = server.boundPort
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/stage-ready', method: 'POST' }, res => {
        assert.equal(res.statusCode, 204)
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(hookCalls, 1)
    const state = await new Promise<{ seq: number; at: number }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/stage-ready', method: 'GET' }, res => {
        let body = ''
        res.on('data', c => {
          body += c
        })
        res.on('end', () => resolve(JSON.parse(body)))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(state.seq, 1)
    assert.ok(state.at > 0)
  } finally {
    await server.close()
  }
})

test('decodeControl STAGE_SYNC defaults legacy missing idleEnergy to 1 and bounds valid range', () => {
  const legacyCal = defaultCalibration('test') as unknown as Record<string, unknown>
  delete legacyCal.idleEnergy
  const decodedLegacy = decodeControl({
    type: 'STAGE_SYNC',
    requestId: 'sync-1',
    calibration: legacyCal,
  })
  assert.equal(decodedLegacy.type, 'STAGE_SYNC')
  assert.equal(decodedLegacy.calibration?.idleEnergy, 1)

  const decodedCustom = decodeControl({
    type: 'STAGE_SYNC',
    requestId: 'sync-2',
    calibration: { ...defaultCalibration('test'), idleEnergy: 1.35 },
  })
  assert.equal(decodedCustom.type, 'STAGE_SYNC')
  assert.equal(decodedCustom.calibration?.idleEnergy, 1.35)

  assert.throws(() =>
    decodeControl({
      type: 'STAGE_SYNC',
      requestId: 'sync-3',
      calibration: { ...defaultCalibration('test'), idleEnergy: 2.5 },
    })
  )
})

test('StandaloneWSServer preserves one-time browser token while allowing desktop attach token', async () => {
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'browser-once-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
    desktopToken: 'desktop-attach-token',
  })
  await server.listen(0)
  const port = server.boundPort
  const origin = `http://127.0.0.1:${port}`

  try {
    const first = await exchangeSession(origin, 'browser-once-token')
    const replay = await fetch(origin + '/session', { method: 'POST', body: 'browser-once-token' })
    assert.equal(replay.status, 403)
    const desktop = await exchangeSession(origin, 'desktop-attach-token')
    assert.ok(first === desktop)
    const oversized = await fetch(origin + '/session', { method: 'POST', body: 'a'.repeat(257) })
    assert.equal(oversized.status, 413)
  } finally {
    await server.close()
  }
})

test('operator headers and WS protocols authenticate without authorizing legacy cookies', async t => {
  const server = new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), token: 'operator-bootstrap', voices: [], modelUrl: '',
    onCommand: async () => {},
    demo: async () => ({ ok: true, message: 'ok', id: null, devicePid: 0, directory: null }),
  })
  await server.listen(0)
  t.after(() => server.close())
  const host = `127.0.0.1:${server.boundPort}`
  const origin = `http://${host}`
  const operatorUrl = `ws://${host}/ws?role=operator`
  const token = await exchangeSession(origin, 'operator-bootstrap')
  const openProtocol = async (ws: WebSocket) => {
    await once(ws, 'open')
    ws.close()
    return ws.protocol
  }
  const httpStatuses = async (headers: Record<string, string>) => {
    const demo = await fetch(origin + '/demo', { method: 'POST', body: '{"type":"status"}', headers })
    const metrics = await fetch(origin + '/metrics', { headers })
    return [demo.status, metrics.status]
  }
  const headerVariants: Record<string, string>[] = [
    { Authorization: `bEaReR   ${token}` },
    { 'X-VTuber-Session': token },
  ]
  for (const headers of headerVariants) {
    assert.deepEqual(await httpStatuses(headers), [200, 200])
    assert.equal(await openProtocol(new WebSocket(operatorUrl, { headers })), '')
  }
  const legacy = { Cookie: `vtuber_session=${token}` }
  assert.deepEqual(await httpStatuses(legacy), [403, 403])
  await assert.rejects(once(new WebSocket(operatorUrl, { headers: legacy }), 'open'), /Unexpected server response: 403/)

  const protocols = ['vtuber.v1', `vtuber-session.${token}`]
  assert.ok(await openProtocol(new WebSocket(operatorUrl, protocols)) === 'vtuber.v1')
  const secretOnly = new WebSocket(operatorUrl, [protocols[1]])
  const headers = once(secretOnly, 'upgrade')
  const rejected = assert.rejects(once(secretOnly, 'open'), /Server sent no subprotocol/)
  const [upgrade] = await headers
  assert.ok(upgrade.headers['sec-websocket-protocol'] === undefined)
  await rejected
  await assert.rejects(once(new WebSocket(operatorUrl, ['vtuber.v1', 'vtuber-session.invalid']), 'open'),
    /Unexpected server response: 403/)
  assert.deepEqual(await httpStatuses({ 'Sec-WebSocket-Protocol': protocols.join(', ') }), [403, 403])

  const foreignOrigin = { Origin: 'http://127.0.0.1:1', Authorization: `Bearer ${token}` }
  assert.deepEqual(await httpStatuses(foreignOrigin), [403, 403])
  await assert.rejects(once(new WebSocket(operatorUrl, { headers: foreignOrigin }), 'open'),
    /Unexpected server response: 403/)
  assert.equal(await openProtocol(new WebSocket(`ws://${host}/ws?role=stage`)), '')
  assert.equal((await fetch(origin + '/stage-config')).status, 200)
  assert.equal((await fetch(origin + '/stage-ready')).status, 200)
  assert.equal((await fetch(origin + '/stage-ready', { method: 'POST' })).status, 204)
})

test('BypassClient restores the operator session across new tabs and isolates stage access', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const key = 'vtuber_operator_session'
  const location = { hash: '#browser-bootstrap', pathname: '/operator', search: '', protocol: 'http:', host: '127.0.0.1:8787' }
  const storage = new Map<string, string>()
  let blocked = false
  let reads = 0
  let writes = 0
  const sockets: Socket[] = []
  class Socket {
    static CLOSED = 3
    readyState = 1
    onopen = () => {}
    onclose = () => {}
    constructor(readonly url: string, readonly protocols?: string[]) { sockets.push(this) }
    close() { this.readyState = Socket.CLOSED; this.onclose() }
  }
  const globals = {
    location,
    history: { replaceState() { location.hash = '' } },
    localStorage: {
      getItem(name: string) {
        reads++
        if (blocked) throw new Error('storage disabled')
        return storage.get(name) ?? null
      },
      setItem(name: string, value: string) {
        writes++
        if (blocked) throw new Error('storage disabled')
        storage.set(name, value)
      },
      removeItem(name: string) {
        if (blocked) throw new Error('storage disabled')
        storage.delete(name)
      },
    },
    WebSocket: Socket,
    window: { setTimeout, setInterval },
  }
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const post = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/session')
    assert.equal(init.method, 'POST')
    assert.equal(init.credentials, 'omit')
    assert.ok(init.body === 'browser-bootstrap')
    return Response.json({ sessionToken: 'browser-session' })
  })
  const operator = new BypassClient(new Bus(), true)
  await operator.start()
  assert.equal(location.hash, '')
  assert.ok(storage.get(key) === 'browser-session')
  assert.ok(operator.authHeaders().Authorization === 'Bearer browser-session')
  assert.equal(sockets[0].url, 'ws://127.0.0.1:8787/ws?role=operator')
  assert.ok(sockets[0].protocols?.join(',') === 'vtuber.v1,vtuber-session.browser-session')
  sockets[0].onopen()
  sockets[0].close()
  operator.reconnect()
  assert.ok(sockets[1].protocols?.[1] === sockets[0].protocols?.[1])
  operator.close()

  const restored = new BypassClient(new Bus(), true)
  await restored.start()
  assert.ok(restored.authHeaders().Authorization === 'Bearer browser-session')
  restored.close()

  location.hash = '#browser-bootstrap'
  const beforeStage = [reads, writes, post.mock.callCount()]
  const stage = new BypassClient(new Bus(), false)
  await stage.start()
  assert.equal(sockets.at(-1)!.url, 'ws://127.0.0.1:8787/ws?role=stage')
  assert.equal(sockets.at(-1)!.protocols, undefined)
  assert.deepEqual(stage.authHeaders(), {})
  assert.deepEqual([reads, writes, post.mock.callCount()], beforeStage)
  assert.deepEqual([writes, post.mock.callCount()], [1, 1])
  stage.close()

  blocked = true
  const fallback = new BypassClient(new Bus(), true)
  await fallback.start()
  assert.ok(fallback.authHeaders().Authorization === 'Bearer browser-session')
  assert.ok(sockets.at(-1)!.protocols?.[1] === 'vtuber-session.browser-session')
  fallback.close()
  const desktop = new BypassClient(new Bus(), true)
  await desktop.start()
  assert.deepEqual(desktop.authHeaders(), {})
  assert.equal(sockets.at(-1)!.protocols, undefined)
  desktop.close()

  blocked = false
  location.hash = '#browser-bootstrap'
  post.mock.mockImplementation(async (url: string) =>
    url === '/metrics' ? new Response('{}', { status: 200 }) : new Response(null, { status: 403 })
  )
  const reusedLink = new BypassClient(new Bus(), true)
  await reusedLink.start()
  assert.equal(sockets.at(-1)!.protocols?.[1], 'vtuber-session.browser-session')
  assert.equal(location.hash, '')
  reusedLink.close()

  // After a kernel restart, both /session (consumed link) and /metrics (stale stored token) return 403.
  location.hash = '#stale-bootstrap'
  post.mock.mockImplementation(async () => new Response(null, { status: 403 }))
  const expiredBus = new Bus()
  const expiredErrors: string[] = []
  expiredBus.on('resource_error', event => expiredErrors.push(event.code))
  const expired = new BypassClient(expiredBus, true)
  const countBeforeExpired = sockets.length
  await expired.start()
  assert.deepEqual(expiredErrors, ['ws_down'])
  assert.equal(sockets.length, countBeforeExpired)
  assert.equal(storage.has(key), false)
  expired.close()
  storage.set(key, 'browser-session')

  location.hash = '#browser-bootstrap'
  post.mock.mockImplementation(async () => Response.json({ sessionToken: ' ' }))
  const bus = new Bus()
  const errors: string[] = []
  bus.on('resource_error', event => errors.push(event.code))
  const invalid = new BypassClient(bus, true)
  const count = sockets.length
  await invalid.start()
  assert.deepEqual(errors, ['ws_down'])
  assert.equal(sockets.length, count)
  assert.ok(storage.get(key) === 'browser-session')
  invalid.close()

  location.hash = '#fresh-bootstrap'
  post.mock.mockImplementation(async () => Response.json({ sessionToken: 'fresh-session' }))
  const fresh = new BypassClient(new Bus(), true)
  await fresh.start()
  assert.equal(sockets.at(-1)!.protocols?.[1], 'vtuber-session.fresh-session')
  assert.equal(storage.get(key), 'fresh-session')
  fresh.close()

  // Stale old tab failing reconnect after a new tab saved a newer token must preserve and adopt the newer token.
  storage.set(key, 'old-session')
  location.hash = ''
  const oldTab = new BypassClient(new Bus(), true)
  await oldTab.start()
  const oldSocket = sockets.at(-1)!
  assert.equal(oldSocket.protocols?.[1], 'vtuber-session.old-session')
  // Another tab logs into the restarted kernel and updates localStorage before oldTab closes.
  storage.set(key, 'newer-session')
  post.mock.mockImplementation(async () => new Response(null, { status: 403 }))
  oldSocket.close()
  assert.equal(storage.get(key), 'newer-session')
  assert.equal(oldTab.authHeaders().Authorization, 'Bearer newer-session')
  oldTab.close()

  // Reverse order: old tab expires first (clears memory token), then a new tab logs in, then old tab clicks reconnect.
  storage.set(key, 'expired-first')
  const expiredTabBus = new Bus()
  const expiredTabErrors: string[] = []
  expiredTabBus.on('resource_error', event => expiredTabErrors.push(event.code))
  const expiredTab = new BypassClient(expiredTabBus, true)
  await expiredTab.start()
  const expiredSocket = sockets.at(-1)!
  post.mock.mockImplementation(async () => new Response(null, { status: 403 }))
  expiredSocket.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(expiredTabErrors, ['ws_down'])
  assert.equal(storage.has(key), false)
  assert.deepEqual(expiredTab.authHeaders(), {})
  // Another tab now authenticates and saves a fresh session token; clicking reconnect must pick it up.
  storage.set(key, 'relogin-session')
  expiredTab.reconnect()
  assert.equal(sockets.at(-1)!.protocols?.[1], 'vtuber-session.relogin-session')
  assert.equal(expiredTab.authHeaders().Authorization, 'Bearer relogin-session')
  expiredTab.close()
})

test('bind-first token persistence keeps existing desktop-token intact when second listen fails with EADDRINUSE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-token-bind-'))
  const startBindFirst = async (port: number, opToken: string, dtToken: string) => {
    const server = new StandaloneWSServer({
      settings: baseSettings,
      token: opToken,
      metrics: new Metrics(),
      onCommand: async () => {},
      voices: ['bench'],
      modelUrl: '',
      desktopToken: dtToken,
    })
    await server.listen(port)
    await Promise.all([
      writeTokenFile(dir, 'operator-token', opToken),
      writeTokenFile(dir, 'desktop-token', dtToken),
    ])
    return server
  }

  const op1 = generateToken()
  const dt1 = generateToken()
  const server1 = await startBindFirst(0, op1, dt1)
  try {
    const op2 = generateToken()
    const dt2 = generateToken()
    assert.notEqual(dt2, dt1)
    await assert.rejects(
      () => startBindFirst(server1.boundPort, op2, dt2),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE'
    )

    assert.equal(await readFile(join(dir, 'desktop-token'), 'utf8'), dt1)
    assert.equal(await readFile(join(dir, 'operator-token'), 'utf8'), op1)
    const entries = await readdir(dir)
    assert.deepEqual(entries.sort(), ['desktop-token', 'operator-token'])
  } finally {
    await server1.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('StandaloneWSServer returns 503 on /health when tokensReady is false and 200 after setTokensReady(true)', async () => {
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'health-gate-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
  })
  server.setTokensReady(false)
  await server.listen(0)
  const port = server.boundPort

  const getHealth = () =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/health', method: 'GET' }, res => {
        let body = ''
        res.on('data', c => {
          body += c
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) }))
      })
      req.on('error', reject)
      req.end()
    })

  try {
    const before = await getHealth()
    assert.equal(before.status, 503)
    assert.equal(before.body.ok, false)
    assert.equal(before.body.status, 'starting')
    const exchange = () => fetch(`http://127.0.0.1:${port}/session`, { method: 'POST', body: 'health-gate-token' })
    assert.equal((await exchange()).status, 503)
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const [error] = await once(socket, 'error')
    assert.match(error.message, /503/)

    server.setTokensReady(true)
    assert.equal((await exchange()).status, 200)
    const after = await getHealth()
    assert.equal(after.status, 200)
    assert.equal(after.body.ok, true)
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer returns error ack for invalid operator SETTINGS_SET', async () => {
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'ack-validation-token',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
  })
  await server.listen(0)
  const port = server.boundPort
  const origin = `http://127.0.0.1:${port}`
  try {
    const sessionToken = await exchangeSession(origin, 'ack-validation-token')

    const ack = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=operator`, {
        headers: { Origin: origin, Authorization: `Bearer ${sessionToken}` },
      })
      ws.on('error', reject)
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'SETTINGS_SET',
            requestId: 'too-long-persona',
            revision: 0,
            patch: { persona: '测'.repeat(3001) },
          })
        )
      })
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'ack' && frame.requestId === 'too-long-persona') {
          ws.close()
          resolve(frame)
        }
      })
    })
    assert.equal(ack.ok, false)
    assert.match(String(ack.message), /persona/u)
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer serializes concurrent /stage-ready writes cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-stage-ready-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'stage-ready-concurrent',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
    onStageReady: () => writeStageReady(dir),
  })
  await server.listen(0)
  const port = server.boundPort
  try {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => fetch(`http://127.0.0.1:${port}/stage-ready`, { method: 'POST' }))
    )
    for (const res of responses) assert.equal(res.status, 204)
    const state = await fetch(`http://127.0.0.1:${port}/stage-ready`).then(r => r.json())
    assert.equal(state.seq, 12)
    assert.deepEqual(await readdir(dir), ['stage-ready'])
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer does not advance /stage-ready seq on write failure and recovers', async () => {
  let calls = 0
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'stage-ready-fail',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
    onStageReady: async () => {
      if (++calls === 1) throw new Error('simulated write failure')
    },
  })
  await server.listen(0)
  const port = server.boundPort
  try {
    const first = await fetch(`http://127.0.0.1:${port}/stage-ready`, { method: 'POST' })
    assert.equal(first.status, 500)
    const before = await fetch(`http://127.0.0.1:${port}/stage-ready`).then(r => r.json())
    assert.equal(before.seq, 0)
    assert.equal(before.at, 0)

    const second = await fetch(`http://127.0.0.1:${port}/stage-ready`, { method: 'POST' })
    const third = await fetch(`http://127.0.0.1:${port}/stage-ready`, { method: 'POST' })
    assert.equal(second.status, 204)
    assert.equal(third.status, 204)
    const after = await fetch(`http://127.0.0.1:${port}/stage-ready`).then(r => r.json())
    assert.equal(after.seq, 2)
    assert.ok(after.at > 0)
  } finally {
    await server.close()
  }
})

test('StandaloneWSServer rejects new mutations and drains accepted stage, ready, and host writes', { timeout: 6000 }, async () => {
  const lifecycle = new EventEmitter()
  const completed: string[] = []
  const hold = async (name: string) => {
    const released = once(lifecycle, `release:${name}`)
    lifecycle.emit(`started:${name}`)
    await released
    completed.push(name)
  }
  const server = new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), token: 'shutdown-drain', voices: ['bench'], modelUrl: '',
    onCommand: async frame => {
      if (frame.type === 'STAGE_SYNC') await hold('stage')
      else if (frame.type === 'BLIVECHAT_HOST_SET') await hold('host')
      else assert.fail(`unexpected command ${frame.type}`)
    },
    onStageReady: () => hold('ready'),
  })
  await server.listen(0)
  const origin = `http://127.0.0.1:${server.boundPort}`
  try {
    const sessionToken = await exchangeSession(origin, 'shutdown-drain')
    const ws = new WebSocket(`ws://127.0.0.1:${server.boundPort}/ws?role=operator`, {
      headers: { Origin: origin, Authorization: `Bearer ${sessionToken}` },
    })
    await once(ws, 'open')
    const started = Promise.all(['stage', 'host', 'ready'].map(name => once(lifecycle, `started:${name}`)))
    ws.send(JSON.stringify({ type: 'STAGE_SYNC', requestId: 'stage', viewport: { panX: 0, panY: 0, zoom: 1 } }))
    ws.send(JSON.stringify({ type: 'BLIVECHAT_HOST_SET', requestId: 'host', action: 'start' }))
    const ready = fetch(origin + '/stage-ready', { method: 'POST' }).then(res => res.status)
    void ready.catch(() => {})
    await started

    server.beginShutdown()
    const drained = server.drainControlWrites(2000).then(() => completed.push('drained'))
    void drained.catch(() => {})
    assert.notEqual(server['timer'], null)
    const messages = on(ws, 'message')
    ws.send(JSON.stringify({ type: 'SETTINGS_SET', requestId: 'late-settings', revision: 0, patch: { temperature: 0.5 } }))
    ws.send(JSON.stringify({ type: 'PREVIEW', requestId: 'late-preview', voice: 'bench' }))
    ws.send(JSON.stringify({ type: 'BLIVECHAT_HOST_SET', requestId: 'late-host', action: 'stop' }))
    const rejected = new Set(['late-settings', 'late-preview', 'late-host'])
    for await (const [message] of messages) {
      const frame = JSON.parse(message.toString())
      if (frame.type !== 'ack' || !rejected.delete(frame.requestId)) continue
      assert.equal(frame.ok, false)
      assert.equal(frame.message, '服务正在关闭')
      if (rejected.size === 0) break
    }
    assert.equal((await fetch(origin + '/stage-ready', { method: 'POST' })).status, 503)

    lifecycle.emit('release:stage')
    assert.equal(await Promise.race([drained.then(() => 'drained'), delay(20, 'pending')]), 'pending')
    lifecycle.emit('release:ready')
    assert.equal(await ready, 204)
    assert.equal(await Promise.race([drained.then(() => 'drained'), delay(20, 'pending')]), 'pending')
    lifecycle.emit('release:host')
    await drained
    assert.notEqual(server['timer'], null)
    await server.closeTransport()
    assert.equal(server['timer'], null)
    completed.push('closed')
    assert.deepEqual(completed, ['stage', 'ready', 'host', 'drained', 'closed'])
  } finally {
    for (const name of ['stage', 'ready', 'host']) lifecycle.emit(`release:${name}`)
    await server.close()
  }
})

test('control commands admitted before shutdown still persist through TurnCoordinator', { timeout: 6000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-control-drain-'))
  const shutdown = new AbortController()
  const metrics = new Metrics()
  const modelValidation = new EventEmitter()
  const validatingModel = once(modelValidation, 'started')
  const releaseValidation = once(modelValidation, 'release')
  const context = new ContextManager(async () => '')
  context.importState({ schemaVersion: 1, summary: '旧摘要' })
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(), runtimeDirectory: dir, metrics, context,
    async flushMemory() {
      await saveMemory(context.exportState(), dir)
      return true
    },
    tts: { ready: false, voice: 'bench', productionRtf: 1, async *synthesize() { assert.fail('unexpected TTS') } },
    device: { ready: false, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
    voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
    shutdownSignal: shutdown.signal, observe() {}, auditDirectory: null,
    async validateModelUrl() {
      modelValidation.emit('started')
      await releaseValidation
      return { ok: true }
    },
  })
  const server = new StandaloneWSServer({
    settings: baseSettings, metrics, token: 'shutdown-bootstrap', voices: ['bench'],
    modelUrl: '', onCommand: coordinator.handleCommand,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  coordinator.attach(server, window)
  try {
    await server.listen(0)
    const origin = `http://127.0.0.1:${server.boundPort}`
    const sessionToken = await exchangeSession(origin, 'shutdown-bootstrap')
    const ws = new WebSocket(`ws://127.0.0.1:${server.boundPort}/ws?role=operator`, {
      headers: { Origin: origin, Authorization: `Bearer ${sessionToken}` },
    })
    await once(ws, 'open')
    const messages = on(ws, 'message')
    ws.send(JSON.stringify({ type: 'STAGE_SYNC', requestId: 'first', modelUrl: '/models/test.model3.json' }))
    await validatingModel
    ws.send(JSON.stringify({ type: 'SETTINGS_SET', requestId: 'queued', revision: 0, patch: { temperature: 0.5 } }))
    ws.send(JSON.stringify({ type: 'MEMORY_OP', requestId: 'erase', op: 'clear_summary' }))
    // A validation ACK bypasses the write queue, proving the preceding commands reached the Hub.
    ws.send(JSON.stringify({ type: 'SETTINGS_SET', requestId: 'barrier', revision: 0, patch: { temperature: 'invalid' } }))
    for await (const [message] of messages) {
      if (JSON.parse(message.toString()).requestId === 'barrier') break
    }
    server.beginShutdown()
    shutdown.abort()
    window.close()
    coordinator.close()
    const closed = server.close()
    modelValidation.emit('release')
    await closed
    const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    assert.equal(settings.revision, 1)
    assert.equal(settings.temperature, 0.5)
    assert.equal(JSON.parse(await readFile(join(dir, 'memory.json'), 'utf8')).summary, '')
  } finally {
    modelValidation.emit('release')
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

for (const stall of [true, false]) {
  test(`StandaloneWSServer reports a shutdown ${stall ? 'drain timeout' : 'write failure'}`, { timeout: 3000 }, async t => {
    const logs = t.mock.method(console, 'error', () => {})
    const lifecycle = new EventEmitter()
    const server = new StandaloneWSServer({
      settings: baseSettings, metrics: new Metrics(), token: 'shutdown-error', voices: [], modelUrl: '',
      onCommand: async () => {},
      onStageReady: async () => {
        const released = once(lifecycle, 'release')
        lifecycle.emit('started')
        await released
        if (!stall) throw new Error('ready marker write failed')
      },
    })
    await server.listen(0)
    const started = once(lifecycle, 'started')
    const ready = fetch(`http://127.0.0.1:${server.boundPort}/stage-ready`, { method: 'POST' }).catch(() => {})
    try {
      await started
      const closed = server.close(stall ? 20 : 1000)
      if (!stall) lifecycle.emit('release')
      await assert.rejects(closed, stall ? /写入排空超时/ : /控制面写入失败/)
      const labels = logs.mock.calls.map(call => call.arguments[0])
      assert.deepEqual(labels.filter(label => String(label).startsWith('hub.shutdown_')),
        [stall ? 'hub.shutdown_timeout' : 'hub.shutdown_write'])
    } finally {
      lifecycle.emit('release')
      await server.close().catch(() => {})
      await ready
    }
  })
}

test('StandaloneWSServer broadcasts blivechatHost updates and keeps slow host commands non-blocking', async () => {
  let releaseHost!: () => void
  const hostGate = new Promise<void>(resolve => {
    releaseHost = resolve
  })
  const order: string[] = []
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'blc-host-token',
    metrics: new Metrics(),
    voices: ['bench'],
    modelUrl: '',
    blivechatHost: {
      available: true,
      state: 'stopped',
      url: 'http://127.0.0.1:12450',
      managed: false,
      pid: null,
    },
    onCommand: async frame => {
      if (frame.type === 'BLIVECHAT_HOST_SET') {
        order.push('host:start')
        await hostGate
        order.push('host:end')
        server.publish({ type: 'ack', requestId: frame.requestId, ok: true, revision: 0, message: 'done' }, 'operator')
      } else if (frame.type === 'SETTINGS_SET') {
        order.push('settings')
        server.publish({ type: 'ack', requestId: frame.requestId, ok: true, revision: 1, message: 'ok' }, 'operator')
      }
    },
  })
  await server.listen(0)
  const port = server.boundPort
  const origin = `http://127.0.0.1:${port}`
  try {
    const sessionToken = await exchangeSession(origin, 'blc-host-token')
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=operator`, {
      headers: { Origin: origin, Authorization: `Bearer ${sessionToken}` },
    })
    const events: Record<string, unknown>[] = []
    let sentCommands = false
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        events.push(frame)
        if (!sentCommands && frame.type === 'settings') {
          sentCommands = true
          ws.send(JSON.stringify({ type: 'BLIVECHAT_HOST_SET', requestId: 'host-1', action: 'start' }))
          ws.send(JSON.stringify({ type: 'SETTINGS_SET', requestId: 'set-1', revision: 0, patch: { temperature: 0.5 } }))
        } else if (frame.type === 'ack' && frame.requestId === 'set-1') {
          server.updateBlivechatHost({
            available: true,
            state: 'running',
            url: 'http://127.0.0.1:12450',
            managed: true,
            pid: 999,
          })
          releaseHost()
        } else if (frame.type === 'ack' && frame.requestId === 'host-1') {
          ws.close()
          resolve()
        }
      })
    })
    assert.deepEqual(order, ['host:start', 'settings', 'host:end'])
    assert.ok(events.some(e => e.type === 'settings' && (e.blivechatHost as any)?.state === 'running' && (e.blivechatHost as any)?.pid === 999))
  } finally {
    releaseHost()
    await server.close()
  }
})

test('StandaloneWSServer does not block serialized controls while PREVIEW is in flight', async () => {
  let releasePreview!: () => void
  const previewGate = new Promise<void>(resolve => {
    releasePreview = resolve
  })
  const order: string[] = []
  const server = new StandaloneWSServer({
    settings: baseSettings,
    token: 'preview-nonblock-token',
    metrics: new Metrics(),
    voices: ['bench'],
    modelUrl: '',
    onCommand: async frame => {
      if (frame.type === 'PREVIEW') {
        order.push('preview:start')
        await previewGate
        order.push('preview:end')
        server.publish({ type: 'ack', requestId: frame.requestId, ok: true, revision: 0, message: 'done' }, 'operator')
      } else if (frame.type === 'SETTINGS_SET') {
        order.push('settings')
        server.publish({ type: 'ack', requestId: frame.requestId, ok: true, revision: 1, message: 'ok' }, 'operator')
      } else if (frame.type === 'STAGE_SYNC') {
        order.push('stage')
        server.publish({ type: 'ack', requestId: frame.requestId, ok: true, revision: 1, message: 'ok' }, 'operator')
      }
    },
  })
  await server.listen(0)
  const port = server.boundPort
  const origin = `http://127.0.0.1:${port}`
  try {
    const sessionToken = await exchangeSession(origin, 'preview-nonblock-token')
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=operator`, {
      headers: { Origin: origin, Authorization: `Bearer ${sessionToken}` },
    })
    let sent = false
    let stageDone = false
    let settingsDone = false
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        if (!sent && frame.type === 'settings') {
          sent = true
          ws.send(JSON.stringify({ type: 'PREVIEW', requestId: 'prev-1', voice: 'bench' }))
          ws.send(JSON.stringify({ type: 'SETTINGS_SET', requestId: 'set-1', revision: 0, patch: { temperature: 0.6 } }))
          ws.send(JSON.stringify({ type: 'STAGE_SYNC', requestId: 'sync-1', viewport: { panX: 10, panY: 20, zoom: 1.2 } }))
        } else if (frame.type === 'ack') {
          if (frame.requestId === 'set-1') settingsDone = true
          if (frame.requestId === 'sync-1') stageDone = true
          if (settingsDone && stageDone && frame.requestId !== 'prev-1') releasePreview()
          if (frame.requestId === 'prev-1') {
            ws.close()
            resolve()
          }
        }
      })
    })
    assert.deepEqual(order, ['preview:start', 'settings', 'stage', 'preview:end'])
  } finally {
    releasePreview()
    await server.close()
  }
})

test('B10 production rejects localhost Vite origin', async () => {
  const hub = new StandaloneWSServer({ settings: baseSettings, token: 'review-token', metrics: new Metrics(), onCommand: async () => {}, voices: [], modelUrl: '' })
  await hub.listen(0)
  const port = hub.boundPort
  try {
    const status = await new Promise<number>(resolve => {
      request({ hostname: '127.0.0.1', port, path: '/health', headers: { Origin: 'http://127.0.0.1:5173' } }, res => { res.resume(); resolve(res.statusCode!) }).end()
    })
    assert.equal(status, 403)
  } finally { await hub.close() }
})
