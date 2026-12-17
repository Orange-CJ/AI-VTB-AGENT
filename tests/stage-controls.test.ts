import assert from 'node:assert/strict'
import test from 'node:test'
import { Bus } from '../web/src/bus'
import { assignCalibration, defaultCalibration, loadStoredViewport, parseViewportData, saveStoredViewport } from '../web/src/calibration'
import { FrameStore } from '../web/src/FrameState'
import { Beat } from '../web/src/layers/Beat'
import { Emotion } from '../web/src/layers/Emotion'
import { GazeSpring } from '../web/src/layers/GazeSpring'
import { Live2DHost } from '../web/src/Live2DHost'
import type { PanelContext } from '../web/src/panels/shared'
import { RoutingStore, ThinkingStore, ViewportStore } from '../web/src/state/panelStores'
import { baseSettings } from './fixtures'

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

test('Live2DHost stops dragging when the captured pointer is lost', () => {
  const canvas = Object.assign(new EventTarget(), { style: { cursor: '' }, setPointerCapture() {}, hasPointerCapture: () => false })
  const host: any = Object.assign(Object.create(Live2DHost.prototype), {
    model: {}, activeUrl: 'a', pan: { panX: 0, panY: 0, zoom: 1 },
    place() {}, app: { screen: { height: 1080 } }, bus: new Bus(),
  })
  host.bus.on('viewport', (v: unknown) => host.receiveViewport(v))
  host.enablePointerControls(canvas)
  const down = () => canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0, pointerId: 1, clientX: 0, clientY: 0 }))
  down()
  assert.equal(host.dragging, true)
  const rollback = { modelId: 'a', panX: 12, panY: 0, zoom: 1 }
  host.bus.emit('viewport', rollback)
  assert.equal(host.pan.panX, 0)
  canvas.dispatchEvent(Object.assign(new Event('lostpointercapture'), { pointerId: 1 }))
  assert.equal(host.pan.panX, 12)
  down()
  host.bus.emit('viewport', { ...rollback, panX: 20 })
  canvas.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: 30, clientY: 0 }))
  canvas.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 1 }))
  assert.equal(host.pan.panX, 42)
  assert.equal(host.dragging, false)
  assert.equal(canvas.style.cursor, 'grab')
  host.unbindPointer()
  down()
  assert.equal(host.dragging, false)
})

test('P2-3 saveStoredViewport persists per-model stage drags across model switches and storage errors', () => {
  const backing = new Map<string, string>()
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value) },
  }
  saveStoredViewport('/models/a/a.model3.json', { panX: 250, panY: -120, zoom: 1.8 }, storage)
  saveStoredViewport('/models/b/b.model3.json', { panX: -40, panY: 60, zoom: 0.9 }, storage)
  assert.deepEqual(loadStoredViewport('/models/a/a.model3.json', storage), { panX: 250, panY: -120, zoom: 1.8 })
  assert.deepEqual(loadStoredViewport('/models/b/b.model3.json', storage), { panX: -40, panY: 60, zoom: 0.9 })

  // Throwing storage and invalid bounds do not throw or corrupt
  assert.doesNotThrow(() =>
    saveStoredViewport('/models/a/a.model3.json', { panX: 1, panY: 2, zoom: 1 }, {
      setItem() { throw new DOMException('blocked', 'SecurityError') },
    })
  )
  saveStoredViewport('/models/c/c.model3.json', { panX: 0, panY: 0, zoom: 99 }, storage)
  assert.equal(loadStoredViewport('/models/c/c.model3.json', storage), null)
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
