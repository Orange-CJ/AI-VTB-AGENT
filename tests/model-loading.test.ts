import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../server/config'
import { ContextManager } from '../server/ContextManager'
import { validateModelAssets } from '../server/modelAssets'
import { Metrics } from '../server/Metrics'
import { decodeControl, decodeStageState } from '../server/StandaloneWSServer'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { Bus } from '../web/src/bus'
import { defaultCalibration } from '../web/src/calibration'
import { FrameStore } from '../web/src/FrameState'
import { Live2DHost } from '../web/src/Live2DHost'
import type { PanelContext } from '../web/src/panels/shared'
import { ModelStore } from '../web/src/state/panelStores'
import { baseSettings, makeDummyConfig } from './fixtures'

class MockElement {
  className = ''
  textContent = ''
  value = ''
  type = ''
  min = ''
  max = ''
  step = ''
  rows = 0
  placeholder = ''
  disabled = false
  style = { width: '' }
  children: MockElement[] = []
  listeners = new Map<string, (() => void)[]>()
  onclick: (() => void) | null = null
  oninput: (() => void) | null = null
  append(...children: MockElement[]): void { this.children.push(...children) }
  appendChild(child: MockElement): MockElement { this.append(child); return child }
  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn()
    if (type === 'input' && this.oninput) this.oninput()
    if (type === 'click' && this.onclick) this.onclick()
  }
}

async function createModelFixtures(root: string) {
  const goodDir = join(root, 'models', 'good')
  await mkdir(join(goodDir, 'textures'), { recursive: true })
  await writeFile(join(goodDir, 'good.moc3'), 'moc')
  await writeFile(join(goodDir, 'textures', 'tex.png'), 'png')
  await writeFile(join(goodDir, 'good.physics3.json'), '{}')
  await writeFile(
    join(goodDir, 'good.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'good.moc3',
        Textures: ['textures/tex.png'],
        Physics: 'good.physics3.json',
      },
    })
  )

  const brokenDir = join(root, 'models', 'broken')
  await mkdir(brokenDir, { recursive: true })
  await writeFile(join(brokenDir, 'broken.moc3'), 'moc')
  await writeFile(
    join(brokenDir, 'broken.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'broken.moc3',
        Textures: ['missing.png'],
      },
    })
  )

  const escapeDir = join(root, 'models', 'escape')
  await mkdir(escapeDir, { recursive: true })
  await writeFile(
    join(escapeDir, 'escape.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: '../good/good.moc3',
        Textures: ['../good/textures/tex.png'],
      },
    })
  )
}

test('default model and stage sync use the same URL and asset rules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-model-rules-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cfg = join(root, 'config.json')
  for (const modelUrl of ['/models/a.model3.json?x', '/models/%2e%2e/a.model3.json', 'a.model3.json', '/models/%2Fa.model3.json']) {
    await writeFile(cfg, JSON.stringify({ modelUrl }))
    await assert.rejects(loadConfig(cfg), /config.modelUrl invalid/)
    assert.throws(() => decodeControl({ type: 'STAGE_SYNC', requestId: 'test', modelUrl }), /invalid modelUrl/)
  }
  await createModelFixtures(root)
  const url = '/models/good/good.model3.json'
  const path = join(root, url)
  const data = JSON.parse(await readFile(path, 'utf8'))
  const refs = data.FileReferences
  for (const patch of [
    { Textures: [] }, { Physics: 1 }, { Moc: '%2e%2e/good/good.moc3' },
    { Motions: [] }, { Motions: { Idle: [{ File: 'move', Sound: '%2e%2e/x' }] } },
  ]) {
    await writeFile(path, JSON.stringify({ ...data, FileReferences: { ...refs, ...patch } }))
    assert.equal((await validateModelAssets(url, [root])).ok, false)
  }
  refs.Motions = { Idle: [{ File: 'unused.motion3.json' }] }
  refs.Textures = ['textures/%74ex.png']
  await writeFile(path, JSON.stringify(data))
  assert.deepEqual(await validateModelAssets(url, [root]), { ok: true })
})

test('P1 & P2-2 validateModelAssets and TurnCoordinator reject broken models and stale model viewports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-stage-model-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const webRoot = join(dir, 'dist')
  const runtimeDir = join(dir, 'runtime')
  await createModelFixtures(webRoot)
  await mkdir(runtimeDir, { recursive: true })

  assert.deepEqual(await validateModelAssets('/models/good/good.model3.json', [webRoot]), { ok: true })
  assert.equal((await validateModelAssets('/models/good/good.model3.json/bad.model3.json', [webRoot])).ok, false)
  assert.equal((await validateModelAssets('/models/broken/broken.model3.json', [webRoot])).ok, false)
  assert.equal((await validateModelAssets('/models/escape/escape.model3.json', [webRoot])).ok, false)
  assert.equal((await validateModelAssets('/models/missing/none.model3.json', [webRoot])).ok, false)

  const events: Record<string, unknown>[] = []
  let broadcastState: Record<string, unknown> | null = null
  let broadcastId: string | undefined
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({ modelUrl: '/models/good/good.model3.json' }),
    runtimeDirectory: runtimeDir,
    metrics: new Metrics(),
    context: new ContextManager(async () => '', undefined, { enabled: false, ttlDays: 30 }),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} },
    device: { ready: true, pid: 0, filler: () => false, async submit() {}, async end() {}, async cutoff() {} },
    voices: ['bench'],
    initialSettings: baseSettings,
    initialStageState: { modelUrl: '/models/good/good.model3.json', viewport: { panX: 10, panY: 20, zoom: 1.5 } },
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    validateModelUrl: url => validateModelAssets(url, [webRoot]),
  })
  t.after(() => coordinator.close())
  coordinator.attach(
    {
      publish(event) { events.push(event as unknown as Record<string, unknown>) },
      updateSettings() {},
      updateStageState(state, id) { broadcastState = { ...state }; broadcastId = id },
    },
    { markReplied() {} } as any
  )

  // Invalid modelUrl is rejected and stage-state.json is never polluted
  await coordinator.handleCommand({
    type: 'STAGE_SYNC',
    requestId: 'bad-model',
    modelUrl: '/models/broken/broken.model3.json',
    viewport: { panX: 0, panY: 0, zoom: 1 },
  })
  assert.equal((events.at(-1) as any).ok, false)
  assert.equal(coordinator.currentStageState.modelUrl, '/models/good/good.model3.json')
  assert.equal(broadcastState, null)

  // Stale viewport from model A while active model is good.model3.json is rejected
  const staleViewport = decodeControl({
    type: 'STAGE_SYNC',
    requestId: 'stale-vp',
    viewport: { panX: 99, panY: 88, zoom: 2.5 },
    viewportModelId: '/models/other/other.model3.json',
  })
  assert.equal(staleViewport.type, 'STAGE_SYNC')
  await coordinator.handleCommand(staleViewport)
  assert.equal((events.at(-1) as any).ok, false)
  assert.deepEqual(coordinator.currentStageState.viewport, { panX: 10, panY: 20, zoom: 1.5 })

  // Stale calibration from another model is rejected
  await coordinator.handleCommand({
    type: 'STAGE_SYNC',
    requestId: 'stale-cal',
    calibration: defaultCalibration('/models/other/other.model3.json'),
  })
  assert.equal((events.at(-1) as any).ok, false)

  // Correlate the broadcast without persisting the gesture ID.
  const viewportId = `viewport:${crypto.randomUUID()}`
  await coordinator.handleCommand({
    type: 'STAGE_SYNC',
    requestId: viewportId,
    viewport: { panX: 33, panY: 44, zoom: 1.8 },
    viewportModelId: '/models/good/good.model3.json',
  })
  assert.equal((events.at(-1) as any).ok, true)
  const disk = JSON.parse(await readFile(join(runtimeDir, 'stage-state.json'), 'utf8'))
  assert.equal(disk.modelUrl, '/models/good/good.model3.json')
  assert.deepEqual(disk.viewport, { panX: 33, panY: 44, zoom: 1.8 })
  assert.equal(broadcastId, viewportId)
  assert.equal('viewportRequestId' in disk, false)
  assert.equal('viewportModelId' in disk, false)
  assert.deepEqual(decodeStageState(disk, '/models/b/b.model3.json'), disk)

  // R02: a default model must own its viewport without being pinned across config changes.
  const modelUrl = disk.modelUrl
  const other = '/models/b/b.model3.json'
  const { viewport } = disk
  const legacy = { viewport, calibration: defaultCalibration(modelUrl) }
  assert.deepEqual(decodeStageState(legacy, modelUrl), legacy)
  assert.deepEqual(decodeStageState({ ...legacy, modelUrl: '' }, modelUrl), { ...legacy, modelUrl: '' })
  assert.deepEqual(decodeStageState({ viewport }, modelUrl), {})
  assert.deepEqual(decodeStageState(legacy, other), {})
  assert.deepEqual(decodeStageState({ viewport, viewportModelId: modelUrl }, modelUrl), { viewport })
  assert.deepEqual(decodeStageState({ viewport, viewportModelId: modelUrl }, other), {})

  assert.throws(() =>
    decodeControl({ type: 'STAGE_SYNC', requestId: 'empty-vm', viewport: { panX: 0, panY: 0, zoom: 1 }, viewportModelId: '' })
  )
})

test('P1 Live2DHost.load keeps existing model intact on fetch error and Model panel displays result', async t => {
  const created: MockElement[] = []
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => {
        const el = new MockElement()
        created.push(el)
        return el
      },
    },
  })
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:8787' },
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('missing', { status: 404 })) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'location')
  })

  const bus = new Bus()
  const errors: string[] = []
  bus.on('resource_error', e => errors.push(e.message))

  let destroyCalls = 0
  let unhookCalls = 0
  const existingModel = {
    destroy() { destroyCalls++ },
  }
  const fakeHost = {
    model: existingModel,
    activeUrl: '/models/good/good.model3.json',
    generation: 0,
    unhook: () => { unhookCalls++ },
    placeholder: { text: '', visible: false },
    bus,
    app: { stage: { addChild() {} }, ticker: {}, renderer: { gl: {}, once() {} } },
  }
  const ok = await Live2DHost.prototype.load.call(fakeHost, '/models/missing/bad.model3.json')
  assert.equal(ok, false)
  assert.equal(fakeHost.model, existingModel)
  assert.equal(destroyCalls, 0)
  assert.equal(unhookCalls, 0)
  assert.equal(fakeHost.placeholder.visible, false)
  assert.match(errors[0] ?? '', /404/)

  let resolveSwitch!: (result: { ok: boolean; message: string }) => void
  const switching = new Promise<{ ok: boolean; message: string }>(resolve => {
    resolveSwitch = resolve
  })
  const ctx: PanelContext = {
    bus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: defaultCalibration('/models/good/good.model3.json'),
    frames: {} as PanelContext['frames'],
    confirmed: { settings: baseSettings, tuning: {} as any, models: ['test'], voices: ['bench'] },
    stageState: { modelUrl: '/models/good/good.model3.json' },
    connected: true,
    switchModel: url => {
      assert.equal(url, '/models/missing/bad.model3.json')
      return switching
    },
  }
  const store = new ModelStore(ctx)
  t.after(() => store.dispose())

  store.setModelUrl('/models/missing/bad.model3.json')
  store.loadModel()
  assert.equal(store.getSnapshot().loadingModel, true)
  resolveSwitch({ ok: false, message: '模型文件不存在' })
  await switching
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  assert.match(store.getSnapshot().modelAck?.text ?? '', /模型文件不存在/)
  assert.equal(store.getSnapshot().loadingModel, false)
})

test('B7 superseded model fetch failure must not emit current resource error', async t => {
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'http://localhost' } })
  t.after(() => location ? Object.defineProperty(globalThis, 'location', location) : Reflect.deleteProperty(globalThis, 'location'))
  const failures: ((error: Error) => void)[] = []
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>((_, reject) => failures.push(reject)))
  t.mock.method(console, 'error', () => {})
  const events: unknown[] = []
  const host = {
    generation: 0, model: null, placeholder: { visible: false, text: 'new model' },
    bus: { emit: (...args: unknown[]) => events.push(args) },
  }
  const old = Live2DHost.prototype.load.call(host, '/models/old.model3.json')
  const current = Live2DHost.prototype.load.call(host, '/models/new.model3.json')
  failures[0](new Error('old fetch failed'))
  assert.equal(await old, false)
  assert.deepEqual(events, [])
  assert.equal(host.placeholder.text, 'new model')
  failures[1](new Error('new fetch failed'))
  assert.equal(await current, false)
  assert.deepEqual(events, [['resource_error', { code: 'model_load', message: 'new fetch failed' }]])
})

test('Live2DHost.load coalesces concurrent requests for the same model URL', async t => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:8787' },
  })
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  let aborted = 0
  let releaseFetch: (() => void) | null = null
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls++
    init?.signal?.addEventListener('abort', () => { aborted++ })
    await new Promise<void>(resolve => { releaseFetch = resolve })
    return new Response('missing', { status: 404 })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
    Reflect.deleteProperty(globalThis, 'location')
  })

  const bus = new Bus()
  const fakeHost = {
    model: null,
    activeUrl: '',
    loadingUrl: '',
    loadingAbort: null as AbortController | null,
    loadingPromise: null as Promise<boolean> | null,
    generation: 0,
    unhook() {},
    placeholder: { text: '', visible: false },
    bus,
    app: { stage: { addChild() {} }, ticker: {}, renderer: { gl: {}, once() {} } },
  }
  const p1 = Live2DHost.prototype.load.call(fakeHost, '/models/b/fixture.model3.json')
  const p2 = Live2DHost.prototype.load.call(fakeHost, '/models/b/fixture.model3.json')
  assert.ok(fakeHost.loadingPromise)
  assert.equal(fetchCalls, 1)
  assert.equal(aborted, 0)
  ;(releaseFetch as (() => void) | null)?.()
  const [ok1, ok2] = await Promise.all([p1, p2])
  assert.equal(ok1, false)
  assert.equal(ok2, false)
  assert.equal(fetchCalls, 1)
  assert.equal(aborted, 0)
  assert.equal(fakeHost.loadingUrl, '')
  assert.equal(fakeHost.loadingPromise, null)
})

test('Live2DHost WebGL context restore keeps the first successful model load and its first frame', async t => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:8787' },
  })
  const origFetch = globalThis.fetch
  const origDpr = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio')
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 1 })
  t.after(() => {
    globalThis.fetch = origFetch
    Reflect.deleteProperty(globalThis, 'location')
    if (origDpr === undefined) Reflect.deleteProperty(globalThis, 'devicePixelRatio')
    else Object.defineProperty(globalThis, 'devicePixelRatio', origDpr)
  })

  for (const restorePhase of ['model JSON', 'model textures']) {
    const requested: string[] = []
    let aborted = 0
    let releaseModelFetch!: () => void
    let markFactoryStarted!: () => void
    const factoryStarted = new Promise<void>(resolve => { markFactoryStarted = resolve })
    let finishModelLoad!: () => void
    const modelAssetsLoaded = new Promise<void>(resolve => { finishModelLoad = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      requested.push(url)
      init?.signal?.addEventListener('abort', () => { aborted++ })
      if (url.endsWith('.model3.json')) {
        if (requested.length === 1) await new Promise<void>(resolve => { releaseModelFetch = resolve })
        return Response.json({
          Version: 3,
          FileReferences: { Moc: 'b.moc3', Textures: ['tex_00.png'] },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const bus = new Bus()
    const cfg = defaultCalibration('default')
    const frames = new FrameStore(bus, cfg)
    const renderer = Object.assign(new EventEmitter(), {
      gl: { VERSION: 1, getParameter: () => 'WebGL' },
      resolution: 1,
    })
    let rendered = 0
    const values = new Float32Array(2)
    const core = {
      parameters: {
        ids: ['ParamMouthOpenY', 'ParamMouthForm'],
        values,
        minimumValues: Float32Array.of(0, -1),
        maximumValues: Float32Array.of(1, 1),
        defaultValues: new Float32Array(2),
      },
    }
    const size = { width: 640, height: 480 }
    const internalModel = Object.assign(new EventEmitter(), size, {
      coreModel: { getModel: () => core },
      motionManager: { stopAllMotions() {}, groups: {} },
    })
    const loadedModel = {
      internalModel,
      update() {},
      destroy() {},
      automator: { autoFocus: false, autoUpdate: false, ticker: null as unknown },
      scale: { set() {} },
      anchor: { set() {} },
      position: { set() {} },
    }
    const host: any = Object.assign(Object.create(Live2DHost.prototype), {
      model: null,
      activeUrl: '/models/a/old.model3.json',
      loadingUrl: '',
      loadingAbort: null,
      loadingPromise: null,
      generation: 0,
      contextGeneration: 0,
      unhook: null,
      dragging: false,
      pan: { panX: 0, panY: 0, zoom: 1 },
      cfg,
      frames,
      diagnostics: false,
      onRendered: () => { rendered++ },
      placeholder: { text: '', visible: false },
      bus,
      app: { stage: { addChild() {} }, ticker: {}, renderer, view: size, screen: size },
      getModelFactory: async () => ({
        fromSync(_data: unknown, opts: { onLoad: () => void }) {
          markFactoryStarted()
          void modelAssetsLoaded.then(opts.onLoad)
          return loadedModel
        },
      }),
    })

    const switching = host.load('/models/b/new.model3.json')
    assert.deepEqual(requested, ['http://127.0.0.1:8787/models/b/new.model3.json'])
    if (restorePhase === 'model JSON') host.handleContextRestored()
    releaseModelFetch()
    await factoryStarted
    if (restorePhase === 'model textures') host.handleContextRestored()
    assert.equal(aborted, 0)
    finishModelLoad()
    assert.equal(await switching, true)
    await Promise.resolve()
    assert.equal(aborted, 0)
    assert.equal(host.activeUrl, '/models/b/new.model3.json')
    assert.equal(host.generation, 1, `duplicate load after restoring during ${restorePhase}`)
    assert.deepEqual(requested, [
      'http://127.0.0.1:8787/models/b/new.model3.json',
      'http://127.0.0.1:8787/models/b/emotions.json',
    ])
    internalModel.emit('afterMotionUpdate')
    internalModel.emit('beforeModelUpdate')
    renderer.emit('postrender')
    assert.equal(rendered, 1)
  }

  // A failed switch after restoration still reloads the previous model.
  {
    const requested: string[] = []
    let aborted = 0
    let releaseFirst: (() => void) | null = null
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(String(input))
      init?.signal?.addEventListener('abort', () => { aborted++ })
      if (requested.length === 1) {
        await new Promise<void>(resolve => { releaseFirst = resolve })
      }
      return new Response('missing', { status: 404 })
    }) as typeof fetch

    const bus = new Bus()
    const host: any = Object.assign(Object.create(Live2DHost.prototype), {
      model: { dummy: true },
      activeUrl: '/models/a/old.model3.json',
      loadingUrl: '',
      loadingAbort: null,
      loadingPromise: null,
      generation: 0,
      contextGeneration: 0,
      unhook: null,
      placeholder: { text: '', visible: false },
      bus,
      app: { stage: { addChild() {} }, ticker: {}, renderer: { gl: {}, once() {} } },
    })

    const switching = host.load('/models/b/new.model3.json')
    assert.equal(requested.length, 1)
    host.handleContextRestored()
    assert.equal(aborted, 0)
    assert.equal(requested.length, 1)
    ;(releaseFirst as (() => void) | null)?.()
    assert.equal(await switching, false)
    await Promise.resolve()
    assert.equal(aborted, 0)
    assert.deepEqual(requested, [
      'http://127.0.0.1:8787/models/b/new.model3.json',
      'http://127.0.0.1:8787/models/a/old.model3.json',
    ])
  }

  // A chained failed switch after restoration still reloads the original mounted model.
  {
    const requested: string[] = []
    let releaseB: (() => void) | null = null
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input))
      if (requested.length === 1) {
        await new Promise<void>(resolve => { releaseB = resolve })
      }
      return new Response('missing', { status: 404 })
    }) as typeof fetch

    const bus = new Bus()
    const host: any = Object.assign(Object.create(Live2DHost.prototype), {
      model: { dummy: true },
      activeUrl: '/models/a/old.model3.json',
      loadingUrl: '',
      loadingAbort: null,
      loadingPromise: null,
      generation: 0,
      contextGeneration: 0,
      pendingContextRestore: false,
      unhook: null,
      placeholder: { text: '', visible: false },
      bus,
      app: { stage: { addChild() {} }, ticker: {}, renderer: { gl: {}, once() {} } },
    })

    const switchB = host.load('/models/b/mid.model3.json')
    host.handleContextRestored()
    const switchC = host.load('/models/c/fail.model3.json')
    ;(releaseB as (() => void) | null)?.()
    assert.equal(await switchB, false)
    assert.equal(await switchC, false)
    await Promise.resolve()
    assert.deepEqual(requested, [
      'http://127.0.0.1:8787/models/b/mid.model3.json',
      'http://127.0.0.1:8787/models/c/fail.model3.json',
      'http://127.0.0.1:8787/models/a/old.model3.json',
    ])
  }
})
