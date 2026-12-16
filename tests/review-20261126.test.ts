import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { parseDesktopArgs } from '../desktop/cli.mjs'
import { ContextManager } from '../server/ContextManager'
import { DeviceSink } from '../server/DeviceSink'
import { LLMStreamWorker } from '../server/LLMStreamWorker'
import { Metrics } from '../server/Metrics'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { Window } from '../server/Window'
import { Bus } from '../web/src/bus'
import {
  assignCalibration,
  defaultCalibration,
  loadStoredViewport,
  parseViewportData,
} from '../web/src/calibration'
import { FrameStore } from '../web/src/FrameState'
import { Beat } from '../web/src/layers/Beat'
import { Emotion } from '../web/src/layers/Emotion'
import { GazeSpring } from '../web/src/layers/GazeSpring'
import type { PanelContext } from '../web/src/panels/shared'
import { RoutingStore, ThinkingStore, ViewportStore } from '../web/src/state/panelStores'
import { baseSettings, makeDummyConfig } from './fixtures'

class MockElement {
  className = ''
  textContent = ''
  value = ''
  valueAsNumber = 0
  checked = false
  type = ''
  min = ''
  max = ''
  step = ''
  rows = 0
  placeholder = ''
  hidden = false
  disabled = false
  style = { width: '', transform: '' }
  children: MockElement[] = []
  listeners = new Map<string, (() => void)[]>()
  onclick: (() => void) | null = null
  oninput: (() => void) | null = null
  append(...children: MockElement[]): void { this.children.push(...children) }
  appendChild(child: MockElement): MockElement { this.append(child); return child }
  replaceChildren(...children: MockElement[]): void { this.children = [...children] }
  setAttribute(): void {}
  getBoundingClientRect() { return { width: 320, height: 180, left: 0, top: 0 } }
  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn()
    if (type === 'input' && this.oninput) this.oninput()
    if (type === 'click' && this.onclick) this.onclick()
  }
}

function collectElements(root: MockElement): MockElement[] {
  const result: MockElement[] = [root]
  for (const child of root.children) result.push(...collectElements(child))
  return result
}

test('W1 assignCalibration preserves head/lid references so live GazeSpring and Beat pick up stiffness edits', () => {
  const cfg = defaultCalibration('model-a')
  const headRef = cfg.head
  const lidRef = cfg.lid
  const emotion = new Emotion(cfg)
  const gaze = new GazeSpring(cfg, emotion, () => 0.5)
  const beat = new Beat(cfg)

  const updated = defaultCalibration('model-b')
  updated.head.k = 320
  updated.head.d = 14
  assignCalibration(cfg, updated)

  assert.equal(cfg.head, headRef)
  assert.equal(cfg.lid, lidRef)
  assert.equal(cfg.modelId, 'model-b')
  assert.equal(cfg.head.k, 320)

  const gazeOut = gaze.update({
    dt: 1 / 60,
    time: 0.1,
    audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
    emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
    baseline: { valence: 0, arousal: 0.2 },
    gaze_target: 'danmaku_box',
    speech: true,
    thinking: false,
    eyeGate: 1,
  })
  assert.ok(Math.abs(gazeOut.ParamAngleX ?? 0) > 0)

  // Beat spring reacts with the updated stiffness on an onset impulse
  beat.update({
    dt: 1 / 60,
    time: 0.2,
    audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
    emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
    baseline: { valence: 0, arousal: 0.2 },
    gaze_target: 'camera',
    speech: true,
    thinking: false,
    eyeGate: 1,
  })
  const beatOut = beat.update({
    dt: 1 / 60,
    time: 0.22,
    audio: { rms: 0.2, viseme: undefined, low: 0, high: 0 },
    emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
    baseline: { valence: 0, arousal: 0.2 },
    gaze_target: 'camera',
    speech: true,
    thinking: false,
    eyeGate: 1,
  })
  assert.ok((beatOut.ParamAngleY ?? 0) > 0)
})

test('W2 EnvelopePlayer resets active after filler envelope decays so thinking animation resumes', t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const bus = new Bus()
  const store = new FrameStore(bus, defaultCalibration('test'))

  bus.emit('STATE_THINKING', { id: 'turn-1' })
  assert.equal(store.frame(now, 1 / 60, 1).thinking, true)

  // Filler plays (pushes envelope without speech_end)
  bus.emit('envelope', { id: 'turn-1', frames: [0.2], hopMs: 20, ts: Date.now(), latencyMs: 0 })
  now += 50
  const duringFiller = store.frame(now, 1 / 60, 1)
  assert.equal(duringFiller.speech, true)
  assert.equal(duringFiller.thinking, false)

  // Advance past 250ms decay window without speech_end (filler ended naturally)
  for (let i = 0; i < 60; i++) {
    now += 1 / 30 * 1000
    store.frame(now, 1 / 30, 1)
  }
  const afterFiller = store.frame(now, 1 / 30, 1)
  assert.equal(afterFiller.speech, false)
  assert.equal(afterFiller.thinking, true)
})

test('W3 loadStoredViewport validates bounds, guards throwing localStorage, and Viewport updates on load_model', t => {
  const storage = new Map<string, string>([
    ['viewport:/models/b.model3.json', JSON.stringify({ panX: 120, panY: -80, zoom: 1.75 })],
    ['viewport:bad-zoom', JSON.stringify({ panX: 0, panY: 0, zoom: 99 })],
  ])
  const mockStorage = { getItem: (k: string) => storage.get(k) ?? null }
  assert.deepEqual(loadStoredViewport('/models/b.model3.json', mockStorage), { panX: 120, panY: -80, zoom: 1.75 })
  assert.equal(loadStoredViewport('bad-zoom', mockStorage), null)
  assert.equal(parseViewportData({ panX: NaN, panY: 0, zoom: 1 }), null)
  assert.equal(
    loadStoredViewport('any', {
      getItem() {
        throw new DOMException('blocked', 'SecurityError')
      },
    }),
    null
  )

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => new MockElement() },
  })
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  })
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (cb: () => void) => { cb(); return 1 },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: mockStorage,
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    Reflect.deleteProperty(globalThis, 'localStorage')
  })

  const bus = new Bus()
  const ctx: PanelContext = {
    bus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: defaultCalibration('/models/a.model3.json'),
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: { viewport: { panX: 10, panY: 20, zoom: 1.2 } },
    connected: true,
  }
  const store = new ViewportStore(ctx)
  t.after(() => store.dispose())

  assert.equal(store.getSnapshot().readout, 'X 10 · Y 20 · 120%')

  ctx.stageState = {}
  bus.emit('load_model', { url: '/models/b.model3.json' })
  assert.equal(store.getSnapshot().readout, 'X 120 · Y -80 · 175%')

  bus.emit('load_model', { url: '/models/c.model3.json' })
  assert.equal(store.getSnapshot().readout, 'X 0 · Y 0 · 100%')
})

test('W4 Routing and Thinking ignore unrelated STAGE_SYNC or PREVIEW acks', t => {
  const bus = new Bus()
  const sent: Array<Record<string, unknown>> = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: Record<string, unknown>) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings, temperature: 0.7, thinking: 'disabled' },
      tuning: {} as any,
      models: ['deepseek-flash'],
      voices: ['bench'],
    },
    stageState: {},
    connected: true,
  }

  const routing = new RoutingStore(ctx)
  const thinking = new ThinkingStore(ctx)
  t.after(() => {
    routing.dispose()
    thinking.dispose()
  })

  routing.setTemperature(1.25)

  const beforeThinking = sent.length
  thinking.save()
  assert.equal(sent.length, beforeThinking)
  thinking.setThinking('low')
  thinking.setThinking('disabled')
  thinking.save()
  assert.equal(sent.length, beforeThinking)
  thinking.setThinking('high')

  // Unrelated failed STAGE_SYNC ack must not reset sliders/selects or display in panel ackLine
  bus.emit('ack', { requestId: 'stage-sync-unrelated', ok: false, revision: 0, message: '舞台冲突' })
  assert.equal(routing.getSnapshot().temperature, 1.25)
  assert.equal(thinking.getSnapshot().thinking, 'high')
  assert.equal(routing.getSnapshot().samplingAck, null)
  assert.equal(routing.getSnapshot().idleAck, null)

  // Failed PREVIEW ack shows in Routing sampling ack without resetting edited temperature slider
  routing.previewVoice()
  const previewReq = sent.at(-1)!
  assert.equal(previewReq.type, 'PREVIEW')
  bus.emit('ack', { requestId: String(previewReq.requestId), ok: false, revision: 0, message: '直播忙' })
  assert.equal(routing.getSnapshot().temperature, 1.25)
  assert.ok(routing.getSnapshot().samplingAck?.text.includes('直播忙'))
  bus.emit('settings', ctx.confirmed!)
  assert.equal(thinking.getSnapshot().thinking, 'high')
  thinking.save()
  assert.deepEqual(sent.at(-1)!.patch, { thinking: 'high' })
})

test('ThinkingStore clears stale reasoning when a subsequent turn emits text/metrics without reasoning', t => {
  const bus = new Bus()
  const ctx: PanelContext = {
    bus,
    client: { send: () => {} } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings, thinking: 'low' },
      tuning: {} as any,
      models: ['deepseek-flash'],
      voices: ['bench'],
    },
    stageState: {},
    connected: true,
  }

  const store = new ThinkingStore(ctx)
  t.after(() => store.dispose())

  // Turn A emits reasoning, text, and metrics: reasoning stays visible for Turn A
  bus.emit('STATE_THINKING', { id: 'turn-a' })
  bus.emit('reasoning', { id: 'turn-a', delta: '先分析问题' })
  bus.emit('text', { id: 'turn-a', delta: '你好' })
  bus.emit('metrics', {
    id: 'turn-a',
    firstTokenMs: 120,
    firstTextMs: 240,
    usage: { prompt_tokens: 10, completion_tokens: 5, reasoning_tokens: 12 },
    cacheHitRate: 0.5,
    p95Ms: { arrivalToFiller: null, arrivalToDecision: null, decisionToFirstToken: null, firstTokenToPcm: null, pcmToAudible: null },
  })
  assert.equal(store.getSnapshot().reasoningText, '先分析问题')

  // Turn B emits only text and metrics without STATE_THINKING or reasoning: stale reasoning is cleared
  bus.emit('text', { id: 'turn-b', delta: '直接回答' })
  bus.emit('metrics', {
    id: 'turn-b',
    firstTokenMs: 80,
    firstTextMs: 90,
    usage: null,
    cacheHitRate: null,
    p95Ms: { arrivalToFiller: null, arrivalToDecision: null, decisionToFirstToken: null, firstTokenToPcm: null, pcmToAudible: null },
  })
  assert.equal(store.getSnapshot().reasoningText.includes('先分析问题'), false)
  assert.equal(store.getSnapshot().reasoningText, '本轮未输出思考过程')

  // Turn C starts STATE_THINKING then streams new reasoning
  bus.emit('STATE_THINKING', { id: 'turn-c' })
  assert.equal(store.getSnapshot().reasoningText, '等待模型输出思考过程...')
  bus.emit('reasoning', { id: 'turn-c', delta: '新推理' })
  assert.equal(store.getSnapshot().reasoningText, '新推理')
})

test('S1 TurnCoordinator playLocal fails when device loses readiness mid-synthesis and recovers on restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-s1-turn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  let deviceReady = true
  const device = {
    get ready() { return deviceReady },
    pid: 1,
    filler: () => false,
    submit: async () => {
      if (!deviceReady) return false
      deviceReady = false
      return true
    },
    end: async () => true,
    cutoff: async () => {},
  }
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics: new Metrics(),
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      segmentText: false,
      firstBufferSec: 0,
      async *synthesize(_s: Sentence, _sig: AbortSignal): AsyncGenerator<AudioChunk> {
        yield { samples: Float32Array.of(0.1, 0.2), sampleRate: audioFormat.sampleRate }
        // Simulate fast device restart before second chunk arrives
        deviceReady = true
        yield { samples: Float32Array.of(0.3, 0.4), sampleRate: audioFormat.sampleRate }
      },
    },
    device,
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  coordinator.attach(
    { publish: e => published.push(e), updateSettings() {}, updateStageState() {} },
    new Window(new Metrics(), coordinator.schedule, coordinator.canTriggerFiller)
  )

  await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'prev-s1', voice: 'bench' })
  const done = published.find((e): e is Payload<ServerPayloads, 'speak_done'> => e.type === 'speak_done')
  const ack = published.find((e): e is Payload<ServerPayloads, 'ack'> => e.type === 'ack' && e.requestId === 'prev-s1')
  assert.equal(done?.ok, false)
  assert.equal(done?.cancelled, false)
  assert.equal(ack?.ok, false)
})

test('S1 DeviceSink rejects cross-epoch submit and end after worker restart while accepting next turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-s1-dev-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scriptPath = join(dir, 'restart-device.mjs')
  await writeFile(
    scriptPath,
    [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const runFile = ${JSON.stringify(join(dir, 'run.txt'))}`,
      'let run = 0; try { run = Number(readFileSync(runFile, "utf8")) || 0 } catch {}',
      'writeFileSync(runFile, String(++run))',
      'console.log(JSON.stringify({ type: "ready", fillers: false }))',
      'console.log(JSON.stringify({ type: "capacity", samples: 1920 }))',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line)',
      '  if (msg.type === "submit") {',
      '    if (run === 1) process.exit(1)',
      '    console.log(JSON.stringify({ type: "capacity", samples: msg.sampleCount }))',
      '  } else if (msg.type === "end") {',
      '    console.log(JSON.stringify({ type: "ended", id: msg.id, ts: Date.now() }))',
      '  }',
      '}',
    ].join('\n'),
    'utf8'
  )

  let readyCount = 0
  const readyEvents = new EventEmitter()
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    () => {},
    () => {},
    null,
    {
      stallMs: 500,
      cutoffMs: 500,
      workerArgs: [scriptPath],
      onWorkerReady: (_pid, launch) => {
        readyCount = launch
        readyEvents.emit('ready', launch)
      },
    }
  )
  t.after(() => sink.close())
  sink.start()
  await once(readyEvents, 'ready', { signal: AbortSignal.timeout(3000) })

  const signal = AbortSignal.timeout(4000)
  const chunk: AudioChunk = { samples: Float32Array.of(0.1, 0.2), sampleRate: audioFormat.sampleRate }
  assert.equal(await sink.submit(chunk, { id: 'turn-old', index: 0, text: 'a', emotion: 'neutral' }, signal), true)

  // Wait for crashed worker #1 to respawn as worker #2
  while (readyCount < 2 || !sink.ready) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(await sink.submit(chunk, { id: 'turn-old', index: 1, text: 'b', emotion: 'neutral' }, signal), false)
  assert.equal(await sink.end('turn-old'), false)

  // A fresh turn on worker #2 succeeds normally
  assert.equal(await sink.submit(chunk, { id: 'turn-new', index: 0, text: 'c', emotion: 'neutral' }, signal), true)
  assert.equal(await sink.end('turn-new'), true)
})

test('D1/D2 parseDesktopArgs isolates userData under --runtime-dir and rejects missing values', () => {
  const parsed = parseDesktopArgs(['--config', 'configs/c.json', '--runtime-dir', 'runtime/cosy-candidate', '--demo'])
  assert.equal(parsed.runtimeDir, 'runtime/cosy-candidate')
  assert.equal(parsed.userDataDir, resolve('runtime/cosy-candidate', 'desktop-profile'))
  assert.equal(parsed.demo, true)

  assert.throws(() => parseDesktopArgs(['--runtime-dir', '--demo']), /requires a value/u)
  assert.throws(() => parseDesktopArgs(['--config']), /requires a value/u)
})

test('R3 TurnCoordinator reports config_io fault and preserves state on saveStageState or saveSettings failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-r3-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fileAsRuntime = join(dir, 'not-a-directory')
  await writeFile(fileAsRuntime, 'occupied')

  const metrics = new Metrics()
  const published: Payload<ServerPayloads>[] = []
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: fileAsRuntime,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: { ready: true, pid: 0, filler: () => false, submit: async () => true, end: async () => true, cutoff: async () => {} },
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: { viewport: { panX: 0, panY: 0, zoom: 1 } },
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  coordinator.attach(
    { publish: e => published.push(e), updateSettings() {}, updateStageState() {} },
    new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  )

  await coordinator.handleCommand({ type: 'STAGE_SYNC', requestId: 'stage-fail', viewport: { panX: 50, panY: 0, zoom: 2 } })
  assert.equal(metrics.faults.has('config_io'), true)
  assert.deepEqual(coordinator.currentStageState.viewport, { panX: 0, panY: 0, zoom: 1 })
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'stage-fail' && e.ok === false))

  await coordinator.handleCommand({ type: 'SETTINGS_SET', requestId: 'set-fail', revision: 0, patch: { temperature: 1.5 } })
  assert.equal(metrics.faults.has('config_io'), true)
  assert.equal(coordinator.currentSettings.temperature, baseSettings.temperature)
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'set-fail' && e.ok === false))
})

test('R6 LLMStreamWorker strips only one optional SSE space on final unterminated chunk', async t => {
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"A"},"finish_reason":null}]}\n\n')
    res.end('data:  {"choices":[{"delta":{"content":"B"},"finish_reason":"stop"}]}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as AddressInfo).port

  const worker = new LLMStreamWorker('fixture-key', baseSettings, AbortSignal.timeout(2000), {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'deepseek-flash',
  })
  const events = []
  for await (const event of worker.stream([{ role: 'user', content: 'hi' }])) events.push(event)
  assert.deepEqual(events, [
    { type: 'text', delta: 'A' },
    { type: 'text', delta: 'B' },
    { type: 'done', finishReason: 'stop' },
  ])
})
