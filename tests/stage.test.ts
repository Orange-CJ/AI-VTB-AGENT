import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { EmotionTag, RendererSample } from '../contracts/index'
import { parseEmotionConfig, STANDARD_EMOTION_TEMPLATES } from '../contracts/index'
import { Bus } from '../web/src/bus'
import { FrameStore } from '../web/src/FrameState'
import { ParameterMixer, type CoreModel } from '../web/src/ParameterMixer'
import { Emotion } from '../web/src/layers/Emotion'
import { Mouth } from '../web/src/layers/Mouth'
import { Physiology } from '../web/src/layers/Physiology'
import { GazeSpring, Spring } from '../web/src/layers/GazeSpring'
import * as PIXI from 'pixi.js'
import { defaultCalibration, loadStoredCalibration, parseCalibrationData } from '../web/src/calibration'
import { destroyLive2DModel, Live2DHost, releaseOrphanedTextures, startLive2DModelLoad } from '../web/src/Live2DHost'

test('Live2DHost drives Cubism physics before sampling and detaches both frame hooks on model changes', t => {
  const cfg = defaultCalibration('test')
  cfg.idleEnergy = 0
  const bus = new Bus()
  const frames = new FrameStore(bus, cfg)
  frames.microphone = { rms: 0.2, low: 0.1, high: 0.4 }
  const frame = t.mock.method(frames, 'frame')
  const step = t.mock.method(Physiology.prototype, 'step')
  const samples: RendererSample[] = []
  bus.on('render_sample', sample => samples.push(sample))
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const ratio = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio')
  Object.defineProperty(globalThis, 'devicePixelRatio', { value: 1, configurable: true })
  t.after(() => {
    if (ratio === undefined) Reflect.deleteProperty(globalThis, 'devicePixelRatio')
    else Object.defineProperty(globalThis, 'devicePixelRatio', ratio)
  })

  const renderer = Object.assign(new EventEmitter(), {
    gl: { VERSION: 1, getParameter: () => 'WebGL' }, resolution: 1,
  })
  const size = { width: 640, height: 480 }
  const rendered = t.mock.fn()
  const host: Live2DHost = Object.assign(Object.create(Live2DHost.prototype), {
    app: { renderer, view: size, screen: size, stage: { addChild() {} }, ticker: {} },
    cfg, bus, frames, diagnostics: true, onRendered: rendered, generation: 1,
    pan: { panX: 0, panY: 0, zoom: 1 }, model: null, unhook: null, placeholder: {},
  })

  const makeModel = (physicsWeight?: number) => {
    const values = new Float32Array(5)
    const core: CoreModel = { parameters: {
      ids: ['ParamAngleX', 'ParamMouthOpenY', 'ParamMouthForm', 'LipPhysics1', 'AngleX'],
      values,
      minimumValues: Float32Array.of(-30, 0, -1, 0, -30),
      maximumValues: Float32Array.of(30, 1, 1, 1, 30),
      defaultValues: new Float32Array(5),
    } }
    const internalModel = Object.assign(new EventEmitter(), size, {
      coreModel: { getModel: () => core }, motionManager: { stopAllMotions() {}, groups: {} },
      physics: physicsWeight === undefined ? undefined : { _physicsRig: {
        settings: [{
          inputCount: 1, outputCount: 1, baseInputIndex: 0, baseOutputIndex: 0,
          normalizationAngle: { minimum: -57.3, defalut: 0, maximum: 57.3 },
        }],
        inputs: [{ source: { id: 'AngleX' }, type: 2, weight: 100, reflect: false }],
        outputs: [{ destination: { id: 'ParamAngleX' }, type: 2, weight: physicsWeight, reflect: false, angleScale: 28 }],
      } },
    })
    return {
      internalModel, values,
      update: t.mock.fn(), destroy: t.mock.fn(), automator: { autoFocus: false, autoUpdate: false },
      scale: { set() {} }, anchor: { set() {} }, position: { set() {} },
    }
  }

  bus.emit('gaze', { target: 'danmaku_box' })
  const first = makeModel(100)
  host['mountModel'](first, '/first', 1, undefined, () => undefined)
  assert.deepEqual(first.update.mock.calls.map(call => call.arguments), [[0]])
  assert.equal(frame.mock.callCount(), 0)
  const saved = new Float32Array(first.values.length)
  const coreModel = {
    saveParameters: () => saved.set(first.values),
    update: t.mock.fn(() => assert.equal(first.values[3], 0.5)),
    loadParameters: () => first.values.set(saved),
  }
  const physics = {
    evaluate() {
      assert.ok(first.values[1] > 0.8)
      assert.equal(first.values[1], saved[1])
      assert.equal(first.values[0], 0)
      first.values[0] = first.values[4] * 0.9
      first.values.set([0.25, -0.5, 0.5], 1)
    },
  }
  for (let i = 1; i <= 2; i++) {
    first.internalModel.emit('afterMotionUpdate')
    coreModel.saveParameters()
    // autoFocus is disabled. Cubism's focus offsets are zero.
    physics.evaluate()
    first.internalModel.emit('beforeModelUpdate')
    coreModel.update()
    coreModel.loadParameters()
    assert.equal(frame.mock.callCount(), i)
    assert.equal(step.mock.callCount(), i)
    assert.equal(step.mock.calls[i - 1].arguments[0], frame.mock.calls[i - 1].arguments[1])
    assert.deepEqual([samples[i - 1].mouthOpen, samples[i - 1].mouthForm, samples[i - 1].face!.LipPhysics1], [0.25, -0.5, 0.5])
    assert.equal(samples[i - 1].speech, true)
    assert.equal(samples[i - 1].fps, i === 1 ? 0 : 10)
    assert.equal(first.values[3], 0)
    renderer.emit('postrender')
    now += 100
  }
  assert.equal(rendered.mock.callCount(), 1)
  assert.ok(first.values[4] < 0)
  assert.ok(Math.abs(samples[1].face.ParamAngleX - first.values[4] * 0.9) < 1e-5)

  const next = makeModel(50)
  host['generation']++
  host['mountModel'](next, '/next', 2, undefined, () => undefined)
  assert.equal(first.destroy.mock.callCount(), 1)
  assert.equal(first.internalModel.listenerCount('afterMotionUpdate'), 0)
  assert.equal(first.internalModel.listenerCount('beforeModelUpdate'), 0)
  next.internalModel.emit('afterMotionUpdate')
  next.internalModel.emit('beforeModelUpdate')
  now += 100
  next.internalModel.emit('afterMotionUpdate')
  assert.ok(next.values[0] < 0)
  assert.equal(next.values[4], 0)
  assert.equal(renderer.listenerCount('postrender'), 1)
  host.unload()
  assert.equal(next.destroy.mock.callCount(), 1)
  assert.equal(next.internalModel.listenerCount('afterMotionUpdate'), 0)
  assert.equal(next.internalModel.listenerCount('beforeModelUpdate'), 0)
  assert.equal(renderer.listenerCount('postrender'), 0)
})

test('spring converges at the maximum calibrated damping and stiffness', () => {
  const spring = new Spring({ k: 2000, d: 500, m: 0.1 })
  for (let frame = 0; frame < 180; frame++) spring.step(1, 1 / 60)
  assert.ok(Math.abs(spring.x - 1) < 0.001)
})

function setupPlayback() {
  const bus = new Bus()
  const store = new FrameStore(bus, defaultCalibration('test'))
  const clock = performance.now()
  const changes: EmotionTag[] = []
  bus.on('expression_changed', e => changes.push(e.tag))

  return {
    bus,
    store,
    changes,
    frame: (ms: number) => store.frame(clock + ms, 1 / 60, 1),
    control: (id: string, tag: EmotionTag) => bus.emit('control', {
      id,
      emotion_tag: tag,
      valence: 0,
      arousal: 0.2,
      mood_baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      half_life_ms: 60000,
    }),
    start: (id: string, ms: number) => bus.emit('playback_start', { id, at: clock + ms, ts: ms, latencyMs: 0 }),
    end: (id: string, ms: number) => bus.emit('speech_end', { id, at: clock + ms, ts: ms }),
    queueEnvelope: (id: string) => bus.emit('envelope', {
      id, frames: [0.5], hopMs: 20, ts: Date.now() + 10000, latencyMs: 0,
    }),
  }
}

test('FrameStore drains expired hidden-tab playback on server ticks without rendering', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { hidden: true }) })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { control, start, end, store, bus, frame } = setupPlayback()
  for (let i = 0; i < 1000; i++) {
    const id = String(i)
    control(id, 'happy')
    start(id, now + 10)
    end(id, now + 50)
    now += 100
    if (i % 10 === 9) bus.emit('tick', { at: now })
  }
  assert.equal(store['playbackStarts'].length, 0)
  assert.equal(store['playbackEnds'].size, 0)
  control('future', 'happy')
  start('future', now + 100)
  bus.emit('tick', { at: now })
  assert.equal(store.emotionTag, 'neutral')
  assert.equal(frame(now + 100).emotion.tag, 'happy')
})

test('FrameStore applies the control emotion on the first frame at playback start', () => {
  const { control, start, frame, changes } = setupPlayback()
  control('turn', 'happy')
  assert.equal(frame(0).emotion.tag, 'neutral')

  start('turn', 100)
  assert.equal(frame(99).emotion.tag, 'neutral')
  assert.deepEqual(changes, [])
  assert.equal(frame(100).emotion.tag, 'happy')
  assert.equal(frame(116).emotion.tag, 'happy')
  assert.deepEqual(changes, ['happy'])
})

test('FrameStore releases the expression and envelope on the first frame at speech end', () => {
  const { store, control, start, end, queueEnvelope, frame, changes } = setupPlayback()
  control('turn', 'happy')
  start('turn', 100)
  end('turn', 200)
  queueEnvelope('turn')
  assert.equal(frame(199).emotion.tag, 'happy')
  assert.equal(store.envelope.queued, 1)

  const ended = frame(200)
  assert.equal(ended.emotion.tag, 'neutral')
  assert.equal(ended.speech, false)
  assert.equal(store.envelope.queued, 0)
  assert.deepEqual(changes, ['happy', 'neutral'])
})

test('FrameStore keeps the new turn and its scheduled end when an old end arrives late', () => {
  const { store, control, start, end, queueEnvelope, frame, changes } = setupPlayback()
  control('old', 'happy')
  start('old', 100)
  assert.equal(frame(100).emotion.tag, 'happy')
  end('old', 220)

  control('new', 'sad')
  start('new', 180)
  queueEnvelope('new')
  assert.equal(frame(180).emotion.tag, 'sad')
  end('new', 300)
  end('old', 230)

  assert.equal(frame(230).emotion.tag, 'sad')
  assert.equal(store.envelope.queued, 1)
  assert.equal(frame(300).emotion.tag, 'neutral')
  assert.equal(store.envelope.queued, 0)
  assert.deepEqual(changes, ['happy', 'sad', 'neutral'])
})

const playbackResets: [string, (bus: Bus, id: string) => void][] = [
  ['BARGE_IN', (bus, id) => bus.emit('BARGE_IN', { id, reason: 'operator' })],
  ['failed speak_done', (bus, id) =>
    bus.emit('speak_done', { id, ok: false, cancelled: false, firstAudioMs: null })],
  ['disconnect', bus => bus.emit('connection', { connected: false, operator: false })],
  ['reconnect', bus => bus.emit('connection', { connected: true, operator: true })],
]

for (const [label, reset] of playbackResets) {
  test('FrameStore releases only the active reading gaze on ' + label, () => {
    const { bus, control, frame } = setupPlayback()
    bus.emit('STATE_THINKING', { id: 'next' })
    control('next', 'happy')
    bus.emit('gaze', { target: 'danmaku_box' })
    bus.emit('THINKING_END', { id: 'old' })
    bus.emit('BARGE_IN', { id: 'old', reason: 'operator' })
    assert.equal(frame(0).thinking, true)
    assert.equal(frame(10).gaze_target, 'danmaku_box')
    reset(bus, 'next')
    assert.equal(frame(20).thinking, false)
    assert.equal(frame(30).gaze_target, 'camera')
    assert.equal(frame(40).emotion.tag, 'neutral')
  })

  test('FrameStore clears active and pending playback on ' + label, () => {
    const { bus, store, control, start, end, queueEnvelope, frame, changes } = setupPlayback()
    control('turn', 'happy')
    start('turn', 100)
    end('turn', 200)
    queueEnvelope('turn')
    assert.equal(frame(100).emotion.tag, 'happy')

    reset(bus, 'turn')
    assert.equal(store.emotionTag, 'neutral')
    assert.equal(store.envelope.queued, 0)
    start('turn', 150)
    assert.equal(frame(200).emotion.tag, 'happy')

    control('next', 'sad')
    start('next', 250)
    reset(bus, 'next')
    reset(bus, 'turn')
    assert.equal(frame(300).emotion.tag, 'neutral')
    assert.deepEqual(changes, ['happy', 'neutral', 'happy', 'neutral'])
  })
}

test('FrameStore applies a replayed playback start on the first frame after reconnect', () => {
  const { bus, control, start, frame, changes } = setupPlayback()
  bus.emit('connection', { connected: true, operator: true })
  control('turn', 'surprised')
  start('turn', -1000)

  assert.equal(frame(0).emotion.tag, 'surprised')
  assert.deepEqual(changes, ['surprised'])
})

test('FrameStore skips a playback that started and ended between frames', () => {
  const { control, start, end, frame, changes } = setupPlayback()
  control('turn', 'happy')
  start('turn', 100)
  end('turn', 150)

  assert.equal(frame(200).emotion.tag, 'neutral')
  assert.deepEqual(changes, [])
})

test('ParameterMixer leaves incompatible and explicitly bound physics inputs alone', () => {
  const parameters = {
    ids: ['ParamAngleX', 'AngleX'],
    values: new Float32Array(2),
    minimumValues: Float32Array.of(-30, -1),
    maximumValues: Float32Array.of(30, 1),
    defaultValues: new Float32Array(2),
  }
  const layer = {
    name: 'head', priority: 1, blend: 'add' as const, parameters: ['ParamAngleX'],
    update: () => ({ ParamAngleX: 5 }),
  }
  const bind = () => new ParameterMixer([layer], { parameters }, new Map([['ParamAngleX', 'AngleX']]))
  assert.equal(bind().bindings[0].index, 0)
  parameters.minimumValues[1] = -30
  parameters.maximumValues[1] = 30
  parameters.defaultValues[1] = 5
  assert.equal(bind().bindings[0].index, 0)
  parameters.defaultValues[1] = 0
  assert.equal(bind().bindings[0].index, 1)
  layer.parameters.push('AngleX')
  assert.deepEqual(bind().bindings.map(b => b.index), [0, 1])
})

test('ParameterMixer and Emotion blend deterministically with preallocated buffers', () => {
  const paramIds = ['ParamMouthForm', 'ParamCheek', 'ParamEyeLOpen', 'ParamEyeROpen']
  const core: CoreModel = {
    parameters: {
      ids: paramIds,
      values: new Float32Array([0, 0, 1, 1]),
      minimumValues: new Float32Array([-1, 0, 0, 0]),
      maximumValues: new Float32Array([1, 1, 1, 1]),
      defaultValues: new Float32Array([0, 0, 1, 1]),
    },
  }
  const emotion = new Emotion(defaultCalibration('test'))
  const mixer = new ParameterMixer([emotion], core)
  for (let i = 0; i < 20; i++) {
    mixer.tick(core, {
      dt: 1 / 30,
      time: i / 30,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'happy', valence: 0.6, arousal: 0.4 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: false,
      eyeGate: 1,
    })
  }
  assert.ok(
    core.parameters.values[0] > 0.3,
    `Expected positive ParamMouthForm for happy, got ${core.parameters.values[0]}`
  )
  assert.ok(
    core.parameters.values[1] > 0.1,
    `Expected positive ParamCheek for happy, got ${core.parameters.values[1]}`
  )
  assert.ok(core.parameters.values[2] > 0.8 && core.parameters.values[2] < 0.85)
  assert.equal(core.parameters.values[2], core.parameters.values[3])
})

function makeSeededRng(seed = 42): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

test('Physiology generates gentle multi-axis idle sway, respects idleEnergy=0, and tilts on thinking', () => {
  const cfg = defaultCalibration('test')
  const phys = new Physiology(cfg, makeSeededRng(101))
  let maxBodyZ = 0
  let maxAngleZ = 0
  let minGate = 1
  let maxGate = 0
  for (let i = 0; i < 360; i++) {
    const dt = 1 / 30
    const gate = phys.step(dt)
    minGate = Math.min(minGate, gate)
    maxGate = Math.max(maxGate, gate)
    const out = phys.update({
      dt,
      time: i * dt,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: false,
      eyeGate: gate,
    })
    maxBodyZ = Math.max(maxBodyZ, Math.abs(out.ParamBodyAngleZ ?? 0))
    maxAngleZ = Math.max(maxAngleZ, Math.abs(out.ParamAngleZ ?? 0))
  }
  assert.ok(maxBodyZ > 0.8 && maxBodyZ < 4.5, `Expected calm ParamBodyAngleZ sway, got ${maxBodyZ}`)
  assert.ok(maxAngleZ > 0.8 && maxAngleZ < 8.5, `Expected calm ParamAngleZ sway, got ${maxAngleZ}`)
  assert.ok(minGate >= 0 && minGate < 0.2, `Expected at least one blink within 12s, minGate=${minGate}`)
  assert.ok(maxGate <= 1)

  // Thinking should induce a noticeable smooth head tilt even over calm sway
  let thinkingAngleZ = 0
  for (let i = 0; i < 45; i++) {
    const dt = 1 / 30
    const out = phys.update({
      dt,
      time: 12 + i * dt,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: true,
      eyeGate: 1,
    })
    thinkingAngleZ = Math.abs(out.ParamAngleZ ?? 0)
  }
  assert.ok(thinkingAngleZ > 2.5, `Expected noticeable thinking tilt, got ${thinkingAngleZ}`)

  // idleEnergy = 0 disables body/head idle sway cleanly while preserving breath
  cfg.idleEnergy = 0
  const still = new Physiology(cfg, makeSeededRng(7))
  const out0 = still.update({
    dt: 1 / 30,
    time: 1,
    audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
    emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
    baseline: { valence: 0, arousal: 0.2 },
    gaze_target: 'camera',
    speech: false,
    thinking: false,
    eyeGate: 1,
  })
  assert.equal(out0.ParamBodyAngleZ, 0)
  assert.equal(out0.ParamAngleZ, 0)
})

test('GazeSpring interpolates saccades smoothly, wanders in idle, and shifts gaze during thinking', () => {
  const cfg = defaultCalibration('test')
  const emotion = new Emotion(cfg)
  const gaze = new GazeSpring(cfg, emotion, makeSeededRng(202))

  // First frame toward danmaku_box (-0.55, -0.25) should NOT teleport eyes instantaneously
  const first = gaze.update({
    dt: 1 / 30,
    time: 0,
    audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
    emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
    baseline: { valence: 0, arousal: 0.2 },
    gaze_target: 'danmaku_box',
    speech: true,
    thinking: false,
    eyeGate: 1,
  })
  assert.ok(Math.abs(first.ParamEyeBallX ?? 0) < 0.35, `Eyes jumped too fast: ${first.ParamEyeBallX}`)

  // Idle camera gaze should gently wander off (0, 0) over several seconds
  let maxWanderX = 0
  for (let i = 0; i < 240; i++) {
    const dt = 1 / 30
    const out = gaze.update({
      dt,
      time: i * dt,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: false,
      eyeGate: 1,
    })
    maxWanderX = Math.max(maxWanderX, Math.abs(out.ParamEyeBallX ?? 0))
  }
  assert.ok(maxWanderX > 0.05, `Expected idle gaze wander off center, got max=${maxWanderX}`)

  // Thinking should raise gaze upward (+Y)
  let thinkEyeY = 0
  for (let i = 0; i < 45; i++) {
    const dt = 1 / 30
    const out = gaze.update({
      dt,
      time: 8 + i * dt,
      audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
      emotion: { tag: 'neutral', valence: 0, arousal: 0.2 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech: false,
      thinking: true,
      eyeGate: 1,
    })
    thinkEyeY = out.ParamEyeBallY ?? 0
  }
  assert.ok(thinkEyeY > 0.15, `Expected upward thinking gaze, got ${thinkEyeY}`)
})

test('Emotion drives standard Cubism channels by default and model-specific channels via external config', () => {
  const paramIds = ['ParamBlush', 'ParamEyeSmile', 'ParamSmileLeft', 'ParamCheekPuff', 'ParamMouthPucker', 'ParamBrowLY', 'ParamAngleZ', 'ParamMouthForm']
  const extendedTemplates = parseEmotionConfig(
    JSON.parse(readFileSync('configs/emotions.extended.example.json', 'utf8'))
  )
  const makeCore = (): CoreModel => ({
    parameters: {
      ids: paramIds,
      values: new Float32Array(paramIds.length),
      minimumValues: new Float32Array([0, 0, 0, 0, 0, -1, -30, -1]),
      maximumValues: new Float32Array([1, 1, 1, 1, 1, 1, 30, 1]),
      defaultValues: new Float32Array(paramIds.length),
    },
  })
  const runTag = (tag: EmotionTag, customTemplates = extendedTemplates) => {
    const core = makeCore()
    const mixer = new ParameterMixer([new Emotion(defaultCalibration('test'), customTemplates)], core)
    for (let i = 0; i < 20; i++) {
      mixer.tick(core, {
        dt: 1 / 30,
        time: i / 30,
        audio: { rms: 0, viseme: undefined, low: 0, high: 0 },
        emotion: { tag, valence: 0, arousal: 0.2 },
        baseline: { valence: 0, arousal: 0.2 },
        gaze_target: 'camera',
        speech: false,
        thinking: false,
        eyeGate: 1,
      })
    }
    return Object.fromEntries(paramIds.map((id, i) => [id, core.parameters.values[i]]))
  }

  const happy = runTag('happy')
  const pout = runTag('pout')
  assert.ok(happy.ParamBlush > 0.2, `Expected happy blush ParamBlush > 0.2, got ${happy.ParamBlush}`)
  assert.ok(happy.ParamEyeSmile > 0.65 && happy.ParamSmileLeft > 0.4 && happy.ParamBrowLY > 0.1)
  assert.ok(pout.ParamBlush > happy.ParamBlush, `Expected pout blush ParamBlush > happy, got ${pout.ParamBlush} vs ${happy.ParamBlush}`)
  assert.ok(pout.ParamCheekPuff > 0.65 && pout.ParamMouthPucker > 0.25 && pout.ParamBrowLY < -0.1 && pout.ParamAngleZ > 1.5)

  const standardHappy = runTag('happy', STANDARD_EMOTION_TEMPLATES)
  assert.equal(standardHappy.ParamBlush, 0)
  assert.ok(standardHappy.ParamMouthForm > 0.4 && standardHappy.ParamBrowLY > 0.1)
})

test('Mouth uses soft-saturation RMS curve across Cosy/Vox, preserves non-zero JawOpen default, and keeps emotion continuous on mic/visemes', () => {
  const cfg = defaultCalibration('test')
  const emotion = new Emotion(cfg)
  const mouth = new Mouth(cfg, emotion, { open: 0, form: 0 })
  const paramIds = ['ParamMouthOpenY', 'ParamMouthForm', 'JawOpen']
  const core: CoreModel = {
    parameters: {
      ids: paramIds,
      values: new Float32Array([0, 0, 0.15]),
      minimumValues: new Float32Array([0, -1, 0]),
      maximumValues: new Float32Array([1, 1, 1]),
      defaultValues: new Float32Array([0, 0, 0.15]),
    },
  }
  const mixer = new ParameterMixer([emotion, mouth], core)
  const step = (rms: number, speech: boolean, opts?: { high?: number; viseme?: 'a' | 'i' | 'u' | 'mbp' }) => {
    mixer.tick(core, {
      dt: 1 / 60,
      time: 1,
      audio: { rms, viseme: opts?.viseme, low: 0, high: opts?.high ?? 0 },
      emotion: { tag: 'happy', valence: 0.6, arousal: 0.5 },
      baseline: { valence: 0, arousal: 0.2 },
      gaze_target: 'camera',
      speech,
      thinking: false,
      eyeGate: 1,
    })
    return { open: core.parameters.values[0], form: core.parameters.values[1], jaw: core.parameters.values[2] }
  }

  for (let i = 0; i < 60; i++) step(0, false)
  const silent = step(0, false)
  assert.equal(silent.open, 0)
  assert.ok(Math.abs(silent.jaw - 0.15) < 1e-6, `Expected silent JawOpen to keep default 0.15, got ${silent.jaw}`)

  const floor = step(cfg.noiseFloor, true)
  assert.equal(floor.open, 0)

  const cosyMid = step(0.02, true)
  const cosyPeak = step(0.065, true)
  const voxMid = step(0.085, true)
  const voxLoud = step(0.1256, true)
  assert.ok(cosyMid.open > 0.3 && cosyMid.open < 0.45, `Expected visible Cosy mid open, got ${cosyMid.open}`)
  assert.ok(cosyPeak.open > cosyMid.open && cosyPeak.open < 0.9, `Expected Cosy peak below clip, got ${cosyPeak.open}`)
  assert.ok(voxMid.open > cosyPeak.open && voxLoud.open > voxMid.open && voxLoud.open < 0.95,
    `Expected monotonic Vox headroom without clipping: ${voxMid.open} -> ${voxLoud.open}`)
  assert.ok(cosyMid.jaw > 0.25 && cosyMid.jaw < 0.4, `Expected additive JawOpen, got ${cosyMid.jaw}`)
  assert.ok(Math.abs(cosyMid.form - silent.form) < 0.02, `Expected no ParamMouthForm jump on speech start`)

  const tinyHigh = step(0.02, true, { high: 1e-9 })
  assert.ok(Math.abs(tinyHigh.form - silent.form) < 0.02, `Expected tiny mic high not to collapse emotion mouthForm`)

  const visA = step(0.04, true, { viseme: 'a' })
  const visI = step(0.04, true, { viseme: 'i' })
  const visU = step(0.04, true, { viseme: 'u' })
  const visMbp = step(0.04, true, { viseme: 'mbp' })
  assert.ok(Math.abs(visA.form - silent.form) < 0.02, `Expected viseme a to preserve full emotion mouthForm`)
  assert.ok(Math.abs(visMbp.form - silent.form) < 0.02 && visMbp.open === 0, `Expected mbp closed without emotion drop`)
  assert.ok(visI.form > visA.form && visU.form < 0, `Expected distinct i/u mouth forms: i=${visI.form}, u=${visU.form}`)
})

test('loadStoredCalibration restores valid data, defaults legacy idleEnergy, and ignores corrupt or out-of-range entries', () => {
  const valid = defaultCalibration('default')
  valid.idleEnergy = 0.45
  const { idleEnergy: _omitted, ...legacy } = valid

  const mockStorage = (raw: string | null) => ({ getItem: () => raw })

  assert.equal(loadStoredCalibration('default', mockStorage(null)), null)
  assert.deepEqual(loadStoredCalibration('default', mockStorage(JSON.stringify(valid))), valid)

  const restoredLegacy = loadStoredCalibration('default', mockStorage(JSON.stringify(legacy)))
  assert.ok(restoredLegacy !== null)
  assert.equal(restoredLegacy.idleEnergy, defaultCalibration('default').idleEnergy)

  assert.equal(loadStoredCalibration('default', mockStorage('{bad json')), null)
  assert.equal(parseCalibrationData({ ...valid, schemaVersion: 2 }, 'default'), null)
  assert.equal(parseCalibrationData({ ...valid, modelId: 'other' }, 'default'), null)
  assert.equal(parseCalibrationData({ ...valid, idleEnergy: 9 }, 'default'), null)
  assert.equal(parseCalibrationData({ ...valid, gaze: { ...valid.gaze, camera: [2, 0] } }, 'default'), null)
})

test('destroyLive2DModel preserves shared textures and baseTextures when reloading or keeping another model', () => {
  const makeFakeTexture = (base: { destroyed: boolean }) => {
    const tex = {
      baseTexture: base,
      destroyed: false,
      destroyBaseCalls: [] as boolean[],
      destroy(destroyBase = false) {
        this.destroyed = true
        this.destroyBaseCalls.push(Boolean(destroyBase))
        if (destroyBase) base.destroyed = true
      },
    }
    return tex
  }
  const makeFakeModel = (textures: any[]) => ({
    textures,
    destroyOptions: null as any,
    destroy(options: any) {
      this.destroyOptions = options
    },
  })

  // 1. Reloading the same model shares identical Texture & BaseTexture objects
  const sharedBase = { destroyed: false }
  const sharedTex = makeFakeTexture(sharedBase)
  const oldSame = makeFakeModel([sharedTex])
  const newSame = makeFakeModel([sharedTex])
  destroyLive2DModel(oldSame, newSame)
  assert.equal(sharedTex.destroyed, false)
  assert.equal(sharedBase.destroyed, false)
  assert.deepEqual(oldSame.destroyOptions, { children: true, texture: false, baseTexture: false })

  // 2. Shared BaseTexture with a distinct Texture wrapper keeps BaseTexture alive
  const oldWrapper = makeFakeTexture(sharedBase)
  const newWrapper = makeFakeTexture(sharedBase)
  const oldSharedBase = makeFakeModel([oldWrapper])
  const newSharedBase = makeFakeModel([newWrapper])
  destroyLive2DModel(oldSharedBase, newSharedBase)
  assert.equal(oldWrapper.destroyed, true)
  assert.deepEqual(oldWrapper.destroyBaseCalls, [false])
  assert.equal(newWrapper.destroyed, false)
  assert.equal(sharedBase.destroyed, false)

  // 3. Switching to an unrelated model destroys old Texture and BaseTexture
  const oldUniqueBase = { destroyed: false }
  const oldUniqueTex = makeFakeTexture(oldUniqueBase)
  const otherBase = { destroyed: false }
  const otherTex = makeFakeTexture(otherBase)
  const oldModel = makeFakeModel([oldUniqueTex])
  const otherModel = makeFakeModel([otherTex])
  destroyLive2DModel(oldModel, otherModel)
  assert.equal(oldUniqueTex.destroyed, true)
  assert.deepEqual(oldUniqueTex.destroyBaseCalls, [true])
  assert.equal(oldUniqueBase.destroyed, true)
  assert.equal(otherTex.destroyed, false)
  assert.equal(otherBase.destroyed, false)

  // 4. Concurrent in-flight model textures protected by URL (including percent-encoded vs decoded forms)
  const sharedUrlBase = {
    destroyed: false,
    cacheId: '/models/example/示例角色/texture_00.png',
    resource: { url: '/models/example/%E7%A4%BA%E4%BE%8B%E8%A7%92%E8%89%B2/texture_00.png' },
  }
  const staleTex = {
    ...makeFakeTexture(sharedUrlBase),
    textureCacheIds: ['/models/example/示例角色/texture_00.png'],
  }
  const unsharedBase = { destroyed: false, resource: { url: '/models/other/unique.png' } }
  const unsharedTex = {
    ...makeFakeTexture(unsharedBase),
    textureCacheIds: ['/models/other/unique.png'],
  }
  const staleModel = makeFakeModel([staleTex, unsharedTex])
  destroyLive2DModel(staleModel, undefined, new Set(['http://localhost/models/example/%E7%A4%BA%E4%BE%8B%E8%A7%92%E8%89%B2/texture_00.png']))
  assert.equal(staleTex.destroyed, false)
  assert.equal(sharedUrlBase.destroyed, false)
  assert.equal(unsharedTex.destroyed, true)
  assert.equal(unsharedBase.destroyed, true)
})

test('releaseOrphanedTextures reclaims cached textures from failed loads without disturbing active or in-flight models', t => {
  const orphanUrl = 'http://localhost/models/orphan/tex_00.png'
  const activeUrl = 'http://localhost/models/active/tex_00.png'
  const inflightUrl = 'http://localhost/models/inflight/tex_00.png'
  const register = (url: string) => {
    const base = new PIXI.BaseTexture()
    PIXI.BaseTexture.addToCache(base, url)
    const tex = new PIXI.Texture(base)
    PIXI.Texture.addToCache(tex, url)
    return { base, tex }
  }
  const cleanupUrl = (url: string) => {
    const tex = PIXI.utils.TextureCache[url]
    if (tex && !tex.destroyed) tex.destroy(true)
    const base = PIXI.utils.BaseTextureCache[url]
    if (base && !base.destroyed) base.destroy()
  }
  t.after(() => {
    for (const url of [orphanUrl, activeUrl, inflightUrl]) cleanupUrl(url)
  })

  // 1. Failed load with no active model and no newer in-flight load clears Pixi caches completely
  const orphan1 = register(orphanUrl)
  assert.ok(PIXI.utils.TextureCache[orphanUrl])
  assert.ok(PIXI.utils.BaseTextureCache[orphanUrl])
  releaseOrphanedTextures(new Set([orphanUrl]))
  assert.equal(orphan1.tex.destroyed, true)
  assert.equal(orphan1.base.destroyed, true)
  assert.equal(PIXI.utils.TextureCache[orphanUrl], undefined)
  assert.equal(PIXI.utils.BaseTextureCache[orphanUrl], undefined)

  // 2. Active model (keep) and newer in-flight load (protectedTextureUrls) remain cached and valid
  const orphan2 = register(orphanUrl)
  const active = register(activeUrl)
  const inflight = register(inflightUrl)
  releaseOrphanedTextures(
    new Set([orphanUrl, activeUrl, inflightUrl]),
    { textures: [active.tex] },
    new Set([inflightUrl])
  )
  assert.equal(orphan2.tex.destroyed, true)
  assert.equal(orphan2.base.destroyed, true)
  assert.equal(PIXI.utils.TextureCache[orphanUrl], undefined)
  assert.equal(active.tex.destroyed, false)
  assert.equal(active.base.destroyed, false)
  assert.equal(inflight.tex.destroyed, false)
  assert.equal(inflight.base.destroyed, false)
  assert.ok(PIXI.utils.TextureCache[activeUrl])
  assert.ok(PIXI.utils.TextureCache[inflightUrl])
})

test('startLive2DModelLoad disposes Cubism internalModel once on abort after modelLoaded and on late modelLoaded', async t => {
  const texUrl = 'http://localhost/models/fromsync/tex_00.png'
  const cleanupUrl = () => {
    const tex = PIXI.utils.TextureCache[texUrl]
    if (tex && !tex.destroyed) tex.destroy(true)
    const base = PIXI.utils.BaseTextureCache[texUrl]
    if (base && !base.destroyed) base.destroy()
  }
  t.after(cleanupUrl)

  const makeMockFactory = () => {
    let modelLoadedCb: (() => void) | null = null
    let loadOpts: { onLoad: () => void; onError: (e: unknown) => void } | null = null
    let destroyCalls = 0
    let coreCreated = 0
    let coreDestroyed = 0
    const candidate: any = {
      textures: [],
      internalModel: undefined,
      once(event: string, cb: () => void) {
        if (event === 'modelLoaded') modelLoadedCb = cb
      },
      destroy() {
        if (!this.internalModel) throw new Error('cannot destroy before internalModel exists')
        destroyCalls++
        coreDestroyed++
      },
    }
    const factory = {
      fromSync(_source: unknown, opts: { onLoad: () => void; onError: (e: unknown) => void }) {
        loadOpts = opts
        const base = new PIXI.BaseTexture()
        PIXI.BaseTexture.addToCache(base, texUrl)
        const tex = new PIXI.Texture(base)
        PIXI.Texture.addToCache(tex, texUrl)
        return candidate
      },
    }
    return {
      factory,
      candidate,
      emitModelLoaded() {
        coreCreated++
        candidate.internalModel = { coreModel: {} }
        modelLoadedCb?.()
      },
      emitLoad() {
        candidate.textures = [PIXI.utils.TextureCache[texUrl]].filter(Boolean)
        loadOpts?.onLoad()
      },
      emitError(err: unknown) {
        loadOpts?.onError(err)
      },
      counts: () => ({ destroyCalls, coreCreated, coreDestroyed }),
    }
  }

  // 1. Slow PNG aborted AFTER modelLoaded: internalModel disposed once, cache cleared, late onLoad/onError is idempotent
  const slow = makeMockFactory()
  const abort1 = new AbortController()
  const session1 = startLive2DModelLoad(
    slow.factory,
    {},
    abort1.signal,
    new Set([texUrl]),
    () => null,
    () => undefined,
    () => false
  )
  slow.emitModelLoaded()
  assert.equal(slow.counts().coreCreated, 1)
  assert.equal(slow.counts().coreDestroyed, 0)
  abort1.abort()
  await assert.rejects(session1.promise, /timed out/)
  assert.equal(slow.counts().coreDestroyed, 1)
  assert.equal(PIXI.utils.TextureCache[texUrl], undefined)
  assert.equal(PIXI.utils.BaseTextureCache[texUrl], undefined)
  slow.emitLoad()
  slow.emitError(new Error('late png error'))
  assert.equal(slow.counts().destroyCalls, 1)

  // 2. Aborted BEFORE modelLoaded: never calls destroy() before internalModel exists; cleans up once when modelLoaded fires late
  const preCore = makeMockFactory()
  const abort2 = new AbortController()
  const session2 = startLive2DModelLoad(
    preCore.factory,
    {},
    abort2.signal,
    new Set([texUrl]),
    () => null,
    () => undefined,
    () => false
  )
  abort2.abort()
  await assert.rejects(session2.promise, /timed out/)
  assert.equal(preCore.counts().destroyCalls, 0)
  assert.equal(PIXI.utils.TextureCache[texUrl], undefined)
  preCore.emitModelLoaded()
  assert.equal(preCore.counts().coreCreated, 1)
  assert.equal(preCore.counts().coreDestroyed, 1)
  assert.equal(preCore.counts().destroyCalls, 1)

  // 3. Shared texture protected for active/in-flight model while Cubism internalModel is still disposed
  const shared = makeMockFactory()
  const abort3 = new AbortController()
  const protectedBase = new PIXI.BaseTexture()
  PIXI.BaseTexture.addToCache(protectedBase, texUrl)
  const protectedTex = new PIXI.Texture(protectedBase)
  PIXI.Texture.addToCache(protectedTex, texUrl)
  const session3 = startLive2DModelLoad(
    {
      fromSync(_s, opts) {
        void opts
        return shared.candidate
      },
    },
    {},
    abort3.signal,
    new Set([texUrl]),
    () => ({ textures: [protectedTex] }),
    () => new Set([texUrl]),
    () => false
  )
  shared.emitModelLoaded()
  abort3.abort()
  await assert.rejects(session3.promise, /timed out/)
  assert.equal(shared.counts().coreDestroyed, 1)
  assert.equal(protectedTex.destroyed, false)
  assert.equal(protectedBase.destroyed, false)
  assert.ok(PIXI.utils.TextureCache[texUrl])
})

test('B07 original throwing storage getter falls back cleanly', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('fixture', 'SecurityError') },
  })
  t.after(() => {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
    else Object.defineProperty(globalThis, 'localStorage', original)
  })
  assert.equal(loadStoredCalibration('default'), null)
  assert.equal(loadStoredCalibration('default', null), null)
})
