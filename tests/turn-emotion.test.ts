import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  audioFormat,
  initial,
  type AudioChunk,
  type Payload,
  type Sentence,
  type ServerPayloads,
  parseEmotionConfig,
  type EmotionTag,
} from '../contracts/index'
import { Window } from '../server/Window'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { DeviceSink } from '../server/DeviceSink'
import { TurnCoordinator, type CoordinatorDeps } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import WebSocket from 'ws'
import { validateModelAssets } from '../server/modelAssets'
import { Bus } from '../web/src/bus'
import { FrameStore } from '../web/src/FrameState'
import { ParameterMixer, type CoreModel } from '../web/src/ParameterMixer'
import { defaultCalibration } from '../web/src/calibration'
import { Emotion } from '../web/src/layers/Emotion'
import { Mouth } from '../web/src/layers/Mouth'
import { writeDelta, finishStream } from './fixtures/sse'
import { samplePcm } from './fixtures/coordinator'

async function setupCoordinator(
  t: TestContext,
  llm: RequestListener,
  device?: CoordinatorDeps['device'],
  configOverrides?: Partial<ReturnType<typeof makeDummyConfig>>
) {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p2-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const endpoint = createServer(llm)
  endpoint.listen(0, '127.0.0.1')
  t.after(() => {
    endpoint.close()
    endpoint.closeAllConnections()
  })
  await once(endpoint, 'listening')
  const address = endpoint.address()
  assert.ok(address && typeof address === 'object')

  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'p2-test-key'
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
  })

  const metrics = new Metrics()
  const context = new ContextManager(async () => '')
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const spokenSentences: Sentence[] = []

  const sink: CoordinatorDeps['device'] = device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit() {
      return true
    },
    async end() {
      return true
    },
    async cutoff() {},
  }

  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({
      llmUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      ttsPlaybackMode: 'stream',
      ...configOverrides,
    }),
    runtimeDirectory: dir,
    metrics,
    context,
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence: Sentence): AsyncGenerator<AudioChunk> {
        spokenSentences.push({ ...sentence })
        yield { samples: samplePcm, sampleRate: audioFormat.sampleRate }
      },
    },
    device: sink,
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish(event) {
        events.push(event)
        notices.emit(event.type, event)
      },
      updateSettings() {},
      updateStageState() {},
    },
    window
  )

  return { coordinator, metrics, events, notices, spokenSentences, window }
}

test('P2-1: Acoustic high-frequency envelope drives bidirectional ParamMouthForm and validates wire inputs', async t => {
  // 1) DeviceSink rejects malformed high arrays while remaining backward-compatible when omitted
  const badHighWorker = [
    "const rl = require('node:readline').createInterface({ input: process.stdin })",
    "console.log(JSON.stringify({ type: 'ready' }))",
    "console.log(JSON.stringify({ type: 'envelope', id: 'legacy', frames: [0.3], ts: 10, latencyMs: 1 }))",
    "rl.on('line', line => { const m = JSON.parse(line); if (m.type === 'close') process.exit(0) })",
  ].join('\n')
  const emitted: Array<Record<string, unknown>> = []
  const metrics = new Metrics()
  let readyResolve!: () => void
  const ready = new Promise<void>(resolve => {
    readyResolve = resolve
  })
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    metrics,
    frame => {
      emitted.push(frame as unknown as Record<string, unknown>)
      if (frame.type === 'envelope') readyResolve()
    },
    () => {},
    null,
    { stallMs: 400, cutoffMs: 200, workerArgs: ['-e', badHighWorker] }
  )
  t.after(() => sink.close())
  sink.start()
  await Promise.race([
    ready,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('envelope timeout')), 3000)),
  ])
  assert.equal(emitted.some(e => e.type === 'envelope' && e.high === undefined), true)

  // 2) Full FrameStore -> EnvelopePlayer -> Mouth -> ParameterMixer bidirectional lip-form modulation
  const bus = new Bus()
  const cfg = defaultCalibration('test')
  const store = new FrameStore(bus, cfg)
  const emotion = new Emotion(cfg)
  const mouth = new Mouth(cfg, emotion, { open: 0, form: 0 })
  const core: CoreModel = {
    parameters: {
      ids: ['ParamMouthOpenY', 'ParamMouthForm', 'JawOpen'],
      values: new Float32Array(3),
      minimumValues: new Float32Array([0, -1, 0]),
      maximumValues: new Float32Array([1, 1, 1]),
      defaultValues: new Float32Array(3),
    },
  }
  const mixer = new ParameterMixer([emotion, mouth], core)

  const measureHigh = (high: number, startOffsetMs: number) => {
    store.envelope.reset()
    const baseNow = performance.now()
    bus.emit('envelope', {
      id: 'lip-test',
      frames: [0.25, 0.25, 0.25, 0.25],
      high: [high, high, high, high],
      hopMs: 20,
      ts: Date.now() - 80,
      frameTimes: [Date.now() - 80, Date.now() - 60, Date.now() - 40, Date.now() - 20],
      latencyMs: 0,
    })
    for (let i = 0; i < 6; i++) {
      mixer.tick(core, store.frame(baseNow + startOffsetMs + i * 20, 0.02, 1))
    }
    return { open: core.parameters.values[0], form: core.parameters.values[1] }
  }

  const dark = measureHigh(0.08, 120)
  const central = measureHigh(0.27, 120)
  const bright = measureHigh(0.70, 120)
  assert.ok(dark.open > 0.2 && central.open > 0.2 && bright.open > 0.2)
  assert.ok(dark.form < -0.05, `Expected dark /u/ vowel to round lips negatively, got ${dark.form}`)
  assert.ok(Math.abs(central.form) < 0.05, `Expected central /a/ vowel near neutral, got ${central.form}`)
  assert.ok(bright.form > 0.15, `Expected bright /i/ vowel to spread lips positively, got ${bright.form}`)
})

test('P2-2: Sentence-level multi-emotion switching aligns audible FrameStore transitions and preserves safety gate', async t => {
  // Part A: Inline emotion tag cannot split or bypass ContentSafetyFilter
  const safetyTurn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      writeDelta(response, '违[emotion:happy]禁词。')
      finishStream(response)
    },
    undefined,
    { blockedWords: ['违禁词'], blockedReply: '' }
  )
  const safetyDone = once(safetyTurn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  safetyTurn.window.accept(makeEvent({ id: 'p2-safety', uid: '9201', text: '试探标签绕过' }))
  safetyTurn.window.flush()
  const [sd] = (await safetyDone) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(sd.ok, false)
  assert.equal(safetyTurn.metrics.counters.get('safety.blocked'), 1)
  assert.equal(safetyTurn.spokenSentences.length, 0)

  // Part B: End-to-end TurnCoordinator -> real DeviceSink -> FrameStore sentence transition timing
  const mockWorker = [
    "const rl = require('node:readline').createInterface({ input: process.stdin })",
    'const submitted = []',
    'console.log(JSON.stringify({ type: "ready", fillers: false }))',
    'console.log(JSON.stringify({ type: "capacity", samples: 11520 }))',
    'rl.on("line", line => {',
    '  const m = JSON.parse(line)',
    '  if (m.type === "submit") {',
    '    submitted.push({ id: m.id, index: m.index })',
    '    console.log(JSON.stringify({ type: "capacity", samples: m.sampleCount }))',
    '  } else if (m.type === "end") {',
    '    const now = Date.now()',
    '    submitted.forEach((item, pos) => {',
    '      console.log(JSON.stringify({ type: "played", id: item.id, index: item.index, ts: now + pos * 40, latencyMs: 0 }))',
    '    })',
    '    console.log(JSON.stringify({ type: "ended", id: m.id, ts: now + submitted.length * 40 }))',
    '  }',
    '})',
  ].join('\n')

  const bus = new Bus()
  const store = new FrameStore(bus, defaultCalibration('test'))
  const storeChanges: EmotionTag[] = []
  const scheduledStarts: number[] = []
  bus.on('expression_changed', e => storeChanges.push(e.tag))

  let readyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    readyResolve = resolve
  })
  const device = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    frame => {
      if (frame.type === 'playback_start' || frame.type === 'speech_end') {
        const at = performance.now() + 500 + (frame.ts - Date.now())
        if (frame.type === 'playback_start') scheduledStarts.push(at)
        bus.emit(frame.type, { ...frame, at })
      } else if (frame.type === 'BARGE_IN' || frame.type === 'speak_done') {
        bus.emit(frame.type, frame)
      }
    },
    () => {},
    null,
    { workerArgs: ['-e', mockWorker], onWorkerReady: () => readyResolve() }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  const turn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // Keep safety filter active so safetyBuffer holdback exercises offset mapping too
      writeDelta(response, '[emotion:happy]第一句很开心！')
      writeDelta(response, '[emotion:sad]第二句有点难过。')
      writeDelta(response, '[emotion:surprised]第三句真惊喜！[emotion:angry]')
      finishStream(response)
    },
    device,
    { blockedWords: ['绝不出现的敏感词'] }
  )

  const originalEmit = turn.coordinator.emit
  turn.coordinator.emit = (ev, audience) => {
    originalEmit(ev, audience)
    if (ev.type === 'control') bus.emit('control', ev)
    else if (ev.type === 'speak_done' || ev.type === 'BARGE_IN') bus.emit(ev.type, ev)
  }

  const donePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  turn.window.accept(makeEvent({ id: 'p2-multi-ev', uid: '9202', text: '讲个起伏的故事' }))
  turn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(done.ok, true)
  assert.deepEqual(
    turn.spokenSentences.map(s => [s.index, s.emotion, s.text]),
    [
      [0, 'happy', '第一句很开心！'],
      [1, 'sad', '第二句有点难过。'],
      [2, 'surprised', '第三句真惊喜！'],
    ]
  )

  assert.equal(scheduledStarts.length, 3)
  assert.equal(store.frame(scheduledStarts[0]! - 10, 0.02, 1).emotion.tag, 'neutral')
  assert.equal(store.frame(scheduledStarts[0]! + 1, 0.02, 1).emotion.tag, 'happy')
  assert.equal(store.frame(scheduledStarts[1]! + 1, 0.02, 1).emotion.tag, 'sad')
  assert.equal(store.frame(scheduledStarts[2]! + 1, 0.02, 1).emotion.tag, 'surprised')
  assert.equal(store.frame(scheduledStarts[2]! + 200, 0.02, 1).emotion.tag, 'neutral')
  assert.deepEqual(storeChanges, ['happy', 'sad', 'surprised', 'neutral'])

  // Part C: StandaloneWSServer hydrates active audible sentence emotion instead of future LLM chunk
  const server = new StandaloneWSServer({
    settings: { ...baseSettings },
    token: 't',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
  })
  await server.listen(0)
  t.after(() => server.close())
  const port = Number(((server as any).http.address() as { port: number }).port)
  const ctrlBase = {
    id: 'ws-multi-1',
    valence: 0,
    arousal: 0.2,
    mood_baseline: baseSettings.mood_baseline,
    gaze_target: 'camera' as const,
    half_life_ms: 60000,
  }
  server.publish({ type: 'control', ...ctrlBase, emotion_tag: 'happy', text_chunk: '第一句。' })
  server.publish({
    type: 'playback_start',
    id: 'ws-multi-1',
    ts: Date.now() - initial.envelopeBufferMs - 50,
    latencyMs: 0,
    index: 0,
    emotion: 'happy',
  })
  server.publish({ type: 'control', ...ctrlBase, emotion_tag: 'sad', text_chunk: '第二句。' })

  const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  })
  t.after(() => ws1.close())
  const hydrated1: EmotionTag = await new Promise((resolve, reject) => {
    ws1.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      if (msg.type === 'control') resolve(msg.emotion_tag)
    })
    ws1.on('error', reject)
  })
  assert.equal(hydrated1, 'happy')

  server.publish({
    type: 'playback_start',
    id: 'ws-multi-1',
    ts: Date.now() - initial.envelopeBufferMs - 10,
    latencyMs: 0,
    index: 1,
    emotion: 'sad',
  })
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  })
  t.after(() => ws2.close())
  const hydrated2: EmotionTag = await new Promise((resolve, reject) => {
    ws2.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      if (msg.type === 'control') resolve(msg.emotion_tag)
    })
    ws2.on('error', reject)
  })
  assert.equal(hydrated2, 'sad')
})

test('P2-3: External emotions.json validates safely, binds custom parameters, and falls back when absent', async t => {
  // 1) Schema validation & merge vs replace semantics
  const merged = parseEmotionConfig({
    schemaVersion: 1,
    mode: 'merge',
    templates: { happy: { CustomTailWag: 0.85, ParamMouthForm: 0.9 } },
  })
  assert.equal(merged.happy.CustomTailWag, 0.85)
  assert.equal(merged.happy.ParamMouthForm, 0.9)
  assert.equal(merged.happy.ParamBrowLY, 0.2)

  const replaced = parseEmotionConfig({
    schemaVersion: 1,
    mode: 'replace',
    templates: { happy: { CustomTailWag: 0.7 } },
  })
  assert.equal(replaced.happy.CustomTailWag, 0.7)
  assert.equal(replaced.happy.ParamBrowLY, undefined)

  assert.throws(
    () =>
      parseEmotionConfig(
        JSON.parse('{"schemaVersion":1,"templates":{"happy":{"__proto__":1}}}')
      ),
    /参数名无效/u
  )
  assert.throws(
    () => parseEmotionConfig({ schemaVersion: 1, templates: { ecstatic: { ParamMouthForm: 1 } } }),
    /未知情绪标签/u
  )
  assert.throws(
    () => parseEmotionConfig({ schemaVersion: 1, templates: { happy: { CustomTailWag: 50 } } }),
    /数值超出/u
  )

  // 2) Model asset validation with optional emotions.json / EmotionMap
  const webRoot = await mkdtemp(join(tmpdir(), 'vtuber-emo-model-'))
  t.after(() => rm(webRoot, { recursive: true, force: true }))
  const makeModel = async (name: string, extra?: Record<string, unknown>, files?: Record<string, string>) => {
    const dir = join(webRoot, 'models', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'avatar.moc3'), 'moc')
    await writeFile(join(dir, 'tex.png'), 'png')
    await writeFile(
      join(dir, `${name}.model3.json`),
      JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'avatar.moc3', Textures: ['tex.png'], ...extra },
      })
    )
    if (files) {
      for (const [rel, body] of Object.entries(files)) await writeFile(join(dir, rel), body)
    }
  }
  await makeModel('no-emo')
  await makeModel('valid-emo', undefined, {
    'emotions.json': JSON.stringify({ schemaVersion: 1, templates: { happy: { CustomEarDroop: -0.4 } } }),
  })
  await makeModel('bad-emo', undefined, {
    'emotions.json': '{"schemaVersion":2}',
  })
  await makeModel('escape-emo', { EmotionMap: '../outside.json' })

  assert.deepEqual(await validateModelAssets('/models/no-emo/no-emo.model3.json', [webRoot]), { ok: true })
  for (const suffix of ['?', '#']) {
    assert.equal((await validateModelAssets('/models/no-emo/no-emo.model3.json' + suffix, [webRoot])).ok, false)
  }
  const manifest = join(webRoot, 'models', 'no-emo', 'no-emo.model3.json')
  await writeFile(manifest, (await readFile(manifest, 'utf8')) + ' '.repeat(2 * 1024 * 1024))
  assert.deepEqual(await validateModelAssets('/models/no-emo/no-emo.model3.json', [webRoot]), {
    ok: false, reason: 'model3.json 文件过大',
  })
  assert.deepEqual(await validateModelAssets('/models/valid-emo/valid-emo.model3.json', [webRoot]), { ok: true })
  assert.equal((await validateModelAssets('/models/bad-emo/bad-emo.model3.json', [webRoot])).ok, false)
  assert.equal((await validateModelAssets('/models/escape-emo/escape-emo.model3.json', [webRoot])).ok, false)

  // 3) Emotion + ParameterMixer animates arbitrary custom model parameters smoothly
  const customCore: CoreModel = {
    parameters: {
      ids: ['ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthForm', 'CustomTailWag'],
      values: new Float32Array([1, 1, 0, 0]),
      minimumValues: new Float32Array([0, 0, -1, 0]),
      maximumValues: new Float32Array([1, 1, 1, 1]),
      defaultValues: new Float32Array([1, 1, 0, 0]),
    },
  }
  const mixer = new ParameterMixer([new Emotion(defaultCalibration('custom'), merged)], customCore)
  for (let i = 0; i < 30; i++) {
    mixer.tick(customCore, {
      dt: 1 / 30,
      time: i / 30,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'happy', valence: 0.4, arousal: 0.4 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: false,
      eyeGate: 1,
    })
  }
  assert.ok(customCore.parameters.values[3] > 0.7, `Expected CustomTailWag > 0.7, got ${customCore.parameters.values[3]}`)
})

test('R1-WS-Reconnect: Mid-turn WS reconnect keeps currently audible expression when future playback_start is queued', async t => {
  const server = new StandaloneWSServer({
    settings: { ...baseSettings },
    token: 't',
    metrics: new Metrics(),
    onCommand: async () => {},
    voices: ['bench'],
    modelUrl: '',
  })
  await server.listen(0)
  t.after(() => server.close())
  const port = Number(((server as any).http.address() as { port: number }).port)
  const ctrlBase = {
    id: 'ws-r1-1',
    valence: 0,
    arousal: 0.2,
    mood_baseline: baseSettings.mood_baseline,
    gaze_target: 'camera' as const,
    half_life_ms: 60000,
  }
  const now = Date.now()
  server.publish({ type: 'control', ...ctrlBase, emotion_tag: 'happy', text_chunk: '第一句。' })
  server.publish({
    type: 'playback_start',
    id: 'ws-r1-1',
    ts: now - initial.envelopeBufferMs - 120,
    latencyMs: 0,
    index: 0,
    emotion: 'happy',
  })
  server.publish({ type: 'control', ...ctrlBase, emotion_tag: 'sad', text_chunk: '第二句。' })
  server.publish({
    type: 'playback_start',
    id: 'ws-r1-1',
    ts: now + 240,
    latencyMs: 240,
    index: 1,
    emotion: 'sad',
  })

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  })
  t.after(() => ws.close())

  const replayed = await new Promise<Array<Record<string, any>>>((resolve, reject) => {
    const collected: Array<Record<string, any>> = []
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString()) as Record<string, any>
      if (msg.type === 'control' || msg.type === 'playback_start') {
        collected.push(msg)
        const hasControl = collected.some(item => item.type === 'control')
        const playbackCount = collected.filter(item => item.type === 'playback_start').length
        if (hasControl && playbackCount >= 2) resolve(collected)
      }
    })
    ws.on('error', reject)
  })

  const replayedControl = replayed.find(item => item.type === 'control')
  const replayedPlaybacks = replayed.filter(item => item.type === 'playback_start')
  assert.equal(replayedControl?.emotion_tag, 'happy')
  assert.deepEqual(
    replayedPlaybacks.map(item => [item.index, item.emotion]),
    [
      [0, 'happy'],
      [1, 'sad'],
    ]
  )

  const bus = new Bus()
  const store = new FrameStore(bus, defaultCalibration('test'))
  const perfNow = performance.now()
  for (const msg of replayed) {
    if (msg.type === 'control') {
      bus.emit('control', msg as Payload<ServerPayloads, 'control'>)
    } else if (msg.type === 'playback_start') {
      const tServer = typeof msg.t_server === 'number' ? msg.t_server : Date.now()
      const at = perfNow + Number(msg.ts) - tServer + initial.envelopeBufferMs
      bus.emit('playback_start', { ...(msg as Payload<ServerPayloads, 'playback_start'>), at })
    }
  }

  assert.equal(store.frame(perfNow, 1 / 60, 1).emotion.tag, 'happy')
  assert.equal(store.frame(perfNow + 240 + initial.envelopeBufferMs + 20, 1 / 60, 1).emotion.tag, 'sad')
})

test('R1-Emoji-Split: Surrogate-pair emoji split across SSE chunks preserves inline emotion boundary with active safety filter', async t => {
  const turn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      writeDelta(response, '第一句\uD83D')
      writeDelta(response, '\uDE00[emotion:sad]第二句好难过。')
      finishStream(response)
    },
    undefined,
    { blockedWords: ['违禁词'] }
  )

  const donePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  turn.window.accept(makeEvent({ id: 'p2-emoji-split', uid: '9203', text: '测试emoji分段切情绪' }))
  turn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]

  assert.equal(done.ok, true)
  assert.deepEqual(
    turn.spokenSentences.map(s => [s.index, s.emotion, s.text]),
    [
      [0, 'neutral', '第一句😀'],
      [1, 'sad', '第二句好难过。'],
    ]
  )
})
