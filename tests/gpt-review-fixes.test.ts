import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { buildManagedKernelArgs, desktopAppArgs, parseDesktopArgs } from '../desktop/cli.mjs'
import { loadConfig } from '../server/config'
import { parseLaunchArgs, parseSpeakArgs } from '../server/config-source.mjs'
import { ContextManager } from '../server/ContextManager'
import { validateModelAssets } from '../server/modelAssets'
import { Metrics } from '../server/Metrics'
import { decodeControl, decodeStageState } from '../server/StandaloneWSServer'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { Bus } from '../web/src/bus'
import { defaultCalibration, loadStoredCalibration, loadStoredViewport, saveStoredCalibration, saveStoredViewport } from '../web/src/calibration'
import { FrameStore } from '../web/src/FrameState'
import { Live2DHost } from '../web/src/Live2DHost'
import { ModelStore } from '../web/src/state/panelStores'
import type { PanelContext } from '../web/src/panels/shared'
import { createStageController } from '../web/src/stageController'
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

test('CLI preserves isolated desktop options and audit when starting a managed kernel', () => {
  const args = ['--config=isolated/a=b.json', '--runtime-dir=state dir', '--port=19888', '--manifest=files.json',
    '--token-file=custom.token', '--demo', '--demo-audit', '--plugins-config=plugins.json',
    '--danmaku-source=blivechat', '--blivechat-config=bridge.json']
  const desktop = parseDesktopArgs(desktopAppArgs(['electron', '--remote-debugging-port=18981', 'desktop/main.mjs', ...args]))
  assert.deepEqual(desktopAppArgs(['electron', '--config=isolated.json', 'desktop/main.mjs', '--demo']),
    ['--config=isolated.json', '--demo'])
  assert.equal(desktop.userDataDir, resolve('state dir', 'desktop-profile'))
  assert.equal(desktop.tokenFile, resolve('custom.token'))
  assert.equal(desktop.explicitPort, '19888')
  const kernel = parseLaunchArgs(buildManagedKernelArgs(desktop, Number(desktop.explicitPort)).slice(3))
  assert.equal(kernel.explicitPort, 19888)
  assert.equal(kernel.danmakuSource, 'blivechat')
  assert.deepEqual(kernel.options, parseLaunchArgs(['--managed', '--config', 'isolated/a=b.json', '--runtime-dir',
    'state dir', '--port', '19888', '--manifest', 'files.json', '--demo', '--demo-audit', '--plugins-config',
    'plugins.json', '--danmaku-source', 'blivechat', '--blivechat-config', 'bridge.json']).options)
  assert.equal(parseDesktopArgs(['--no-kernel', '--danmaku-source=blivechat']).noKernel, true)
  assert.throws(() => parseDesktopArgs(['--no-kernel', '--demo', '--demo-audit']), /--demo-audit/)
})

test('CLI accepts known Electron switches only before the app entry', () => {
  const entry = 'desktop/main.mjs'
  const switches = ['--enable-logging', '--enable-logging=stderr', '--disable-logging',
    '--disable-features=HardwareMediaKeyHandling', '--enable-features=CanvasOopRasterization',
    '--inspect=127.0.0.1:0', '--inspect', '--inspect-brk=0']
  const desktop = (...args: string[]) => parseDesktopArgs(desktopAppArgs(['electron', ...args]))
  for (const script of [entry, '--app=' + entry]) {
    const args = desktop(...switches, '--require', 'a.cjs', '-r', 'b.cjs', '--config=isolated.json', script, '--demo')
    assert.equal(args.configPath, 'isolated.json')
    assert.ok(args.demo)
    assert.throws(() => desktop('--runtime-dri=bad', script), /Unknown option/)
    assert.throws(() => desktop('--enable-feature=typo', script), /Unknown option/)
    for (const flag of switches) assert.throws(() => desktop(script, flag), /Unknown option/)
  }
  assert.throws(() => desktop('--remote-debugging-port', '0', entry, '--demo'))
})

test('CLI port accepts decimal digits only, within the existing port range', () => {
  for (const token of ['0x2222', '1e3', '100.0', '+123', ' 123', '123 ', '0', '65536']) {
    assert.throws(() => parseLaunchArgs(['--port', token]), /port/u)
    assert.throws(() => parseDesktopArgs(['--port=' + token]), /port/u)
  }
  assert.equal(parseLaunchArgs(['--port=0001']).explicitPort, 1)
  assert.equal(parseLaunchArgs(['--port', '65535']).explicitPort, 65535)
})

test('CLI preserves replay and TTS destinations and rejects ambiguous startup arguments', () => {
  const replay = parseLaunchArgs(['--input=fixture.jsonl', '--speed=2', '--runtime-dir=isolated'])
  assert.equal(replay.options.get('--input'), 'fixture.jsonl')
  assert.equal(replay.speed, 2)
  assert.equal(parseLaunchArgs([]).options.size, 0)
  for (const args of [['--config='], ['--runtime-dir', '  '], ['--config=a', '--config', 'b'], ['--port=0'],
    ['--demo', '--demo'], ['--demo=false'], ['--demo-audit'], ['--runtime-dri=bad'], ['--config', '--demo']]) {
    assert.throws(() => parseLaunchArgs(args))
    assert.throws(() => parseDesktopArgs(args))
  }
  for (const args of [['--input='], ['--input=a', '--input', 'b'], ['--input=a', '--danmaku-source=web'],
    ['--input=a', '--record=b'], ['--speed=2'], ['--dev', '--manifest=files.json']])
    assert.throws(() => parseLaunchArgs(args))
  assert.deepEqual(parseSpeakArgs(['--text=--demo', '--config=isolated.json', '--out=a=b.pcm']),
    { text: '--demo', configPath: 'isolated.json', outPath: 'a=b.pcm' })
  assert.deepEqual(parseSpeakArgs(['--text', '测试', '--config', 'isolated.json', '--out', 'out.pcm']),
    { text: '测试', configPath: 'isolated.json', outPath: 'out.pcm' })
  for (const args of [['--out='], ['--config', '--out=x'], ['--out=a', '--out', 'b'], ['--ot=file.pcm']])
    assert.throws(() => parseSpeakArgs(['--text=x', ...args]))
})

test('P2-4 desktop forwards --port to managed kernel and loadConfig / server enforce --port override', async t => {
  const withPort = parseDesktopArgs(['--config', 'config.example.json', '--port', '19888', '--demo', '--manifest', 'files.json'])
  const argvWithPort = buildManagedKernelArgs(withPort, 19888)
  assert.equal(argvWithPort[argvWithPort.indexOf('--manifest') + 1], 'files.json')
  assert.throws(() => parseDesktopArgs(['--manifest', '--demo']), /--manifest/)
  assert.equal(parseDesktopArgs(['--manifest=build.json']).manifest, 'build.json')
  assert.throws(() => parseDesktopArgs(['--manifest=']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--manifest', 'b']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--no-kernel']), /--manifest/)
  const portFlag = argvWithPort.indexOf('--port')
  assert.ok(portFlag >= 0)
  assert.equal(argvWithPort[portFlag + 1], '19888')

  const withoutPort = parseDesktopArgs(['--config', 'config.example.json'])
  const argvWithoutPort = buildManagedKernelArgs(withoutPort, 8787)
  assert.equal(argvWithoutPort.includes('--port'), false)
  assert.equal(argvWithoutPort.includes('--manifest'), false)

  const dir = await mkdtemp(join(tmpdir(), 'vtuber-port-override-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfgPath = join(dir, 'config.json')
  await writeFile(cfgPath, JSON.stringify({ port: 8787, blivechatPort: 12450 }))
  assert.equal((await loadConfig(cfgPath, 19888)).port, 19888)
  await assert.rejects(loadConfig(cfgPath, 12450), /cannot match/u)

  // Keep main's chdir inside the fixture so its dotenv lookup cannot reach the checkout.
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e',
    'process.chdir = () => {}; await import(process.argv[1])',
    new URL('../server/main.ts', import.meta.url).href, '--config', cfgPath, '--port', '12450'], {
    cwd: dir, windowsHide: true, timeout: 10000, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, VTUBER_EVENT_TOKENS: '' },
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.ok(stderr.includes('Error: config.blivechatPort cannot match config.port'))
})

test('desktop dual-window rejects delayed cross-model BroadcastChannel gesture and rolls back failed model sync', { timeout: 15000 }, async t => {
  const models = {
    a: '/models/a/fixture.model3.json',
    b: '/models/b/fixture.model3.json',
    c: '/models/c/fixture.model3.json',
  }
  const channelName = `vtuber-dual-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value) },
  }

  let serverModel = models.a
  let rejectModel = ''
  const sentFrames: any[] = []
  const stageBus = new Bus()
  const controlBus = new Bus()
  const stageCal = defaultCalibration('default')
  const controlCal = defaultCalibration('default')
  const stageCtx: PanelContext = {
    bus: stageBus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: stageCal,
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: {},
    connected: true,
  }
  const controlCtx: PanelContext = {
    bus: controlBus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: controlCal,
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: {},
    connected: true,
  }

  let renderedModel = ''
  let loadingUrl = ''
  let holdLoadUrl = ''
  let heldLoad: Promise<boolean> | undefined
  let releaseHeldLoad: ((ok: boolean) => void) | null = null
  const loadCounts = new Map<string, number>()
  const fakeHost = {
    get currentModelUrl() {
      return renderedModel
    },
    async load(url: string) {
      if (loadingUrl === url && heldLoad) return heldLoad // Live2DHost shares in-flight downloads.
      fakeHost.cancelPendingLoadIfNot(url)
      loadCounts.set(url, (loadCounts.get(url) ?? 0) + 1)
      loadingUrl = url
      if (url === holdLoadUrl) {
        holdLoadUrl = ''
        heldLoad = new Promise<boolean>(resolve => {
          releaseHeldLoad = resolve
        }).then(ok => {
          if (loadingUrl !== url) return false
          loadingUrl = ''
          if (ok) renderedModel = url
          return ok
        })
        return heldLoad
      }
      loadingUrl = ''
      renderedModel = url
      return true
    },
    cancelPendingLoadIfNot(keepUrl: string) {
      if (loadingUrl !== '' && loadingUrl !== keepUrl) {
        loadingUrl = ''
        const finish = releaseHeldLoad
        releaseHeldLoad = null
        finish?.(false)
      }
    },
    unload() {
      loadingUrl = ''
      renderedModel = ''
    },
  }
  stageBus.on('load_model', e => {
    if (renderedModel !== e.url && loadingUrl !== e.url) void fakeHost.load(e.url)
  })

  const stageCtrl = createStageController({
    bus: stageBus,
    client: { send() {} },
    calibration: stageCal,
    ctx: stageCtx,
    host: fakeHost,
    operator: false,
    sandbox: false,
    desktop: true,
    controlOnly: false,
    demo: false,
    revealStage() {},
    channelName,
    storage,
  })
  let holdWrite = false
  let releaseWrite: (() => void) | null = null
  const controlCtrl = createStageController({
    bus: controlBus,
    client: {
      send(frame) {
        if (frame.type !== 'STAGE_SYNC') return
        sentFrames.push(frame)
        const target = frame.modelUrl ?? serverModel
        const ok = target !== rejectModel && (!frame.viewportModelId || frame.viewportModelId === target)
        const apply = () => {
          // TurnCoordinator publishes the durable snapshot before acknowledging the sender.
          if (ok) {
            serverModel = target
            const pushed = { modelUrl: target, ...(frame.viewport ? { viewport: frame.viewport, viewportRequestId: frame.requestId } : {}) }
            stageBus.emit('stage_sync', pushed)
            controlBus.emit('stage_sync', pushed)
          }
          controlBus.emit('ack', {
            requestId: frame.requestId,
            ok,
            revision: 0,
            message: ok ? '舞台状态已保存' : '舞台状态写入失败',
          })
        }
        if (holdWrite && frame.modelUrl) {
          holdWrite = false
          releaseWrite = apply
        } else {
          queueMicrotask(apply)
        }
      },
    },
    calibration: controlCal,
    ctx: controlCtx,
    host: null,
    operator: true,
    sandbox: false,
    desktop: true,
    controlOnly: true,
    demo: false,
    revealStage() {},
    channelName,
    storage,
  })
  t.after(() => {
    stageCtrl.close()
    controlCtrl.close()
  })

  // Hydrate both windows on model A
  const initial = { modelUrl: models.a, viewport: { panX: 0, panY: 0, zoom: 1 } }
  stageBus.emit('stage_sync', initial)
  controlBus.emit('stage_sync', initial)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(renderedModel, models.a)

  // Framing references stay within the desktop pair and never become state writes.
  const preview = { width: 1440, height: 1080, image: 'data:image/webp;base64,AAAA', modelId: models.a, viewport: initial.viewport }
  const unbind = stageBus.on('preview_request', () => {
    stageBus.emit('stage_preview', { ...preview, modelId: models.b })
    stageBus.emit('stage_preview', { ...preview, height: 0 })
    stageBus.emit('stage_preview', preview)
  })
  const received = new Promise<unknown>(resolve => {
    const off = controlBus.on('stage_preview', value => { off(); resolve(value) })
  })
  controlBus.emit('preview_request', undefined)
  assert.deepEqual(await received, preview)
  unbind()

  // The old snapshot arrives while the control window is coalescing the newer gesture.
  stageBus.emit('viewport', { ...initial.viewport, panX: 55, modelId: models.a })
  stageBus.emit('stage_sync', { ...initial, viewport: { ...initial.viewport, panX: 55 } })
  stageBus.emit('stage_sync', { ...initial, viewport: { ...initial.viewport, panX: 10 } })
  assert.equal(stageCtx.stageState.viewport?.panX, 55)
  await new Promise(r => setTimeout(r, 150))
  assert.equal(sentFrames.at(-1)?.viewport?.panX, 55)
  stageBus.emit('stage_sync', initial)
  assert.equal(stageCtx.stageState.viewport?.panX, 0)

  controlBus.emit('viewport', { ...initial.viewport, panX: 27, modelId: models.a })
  await new Promise(r => setTimeout(r, 150))
  assert.equal(stageCtx.stageState.viewport?.panX, 27)
  stageBus.emit('stage_sync', initial)
  assert.equal(stageCtx.stageState.viewport?.panX, 0)

  // R03: reject a stage gesture and roll both windows back to the same committed viewport.
  const committed = { ...initial, viewport: { ...initial.viewport, panX: 26 } }
  stageBus.emit('stage_sync', committed)
  controlBus.emit('stage_sync', committed)
  rejectModel = models.a
  const rejected = new Promise<string>(resolve => {
    const off = controlBus.on('resource_error', e => { off(); resolve(e.message) })
  })
  stageBus.emit('viewport', { ...initial.viewport, panX: 44, modelId: models.a })
  assert.equal(await rejected, '舞台状态写入失败')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(controlCtx.stageState.viewport?.panX, 26)
  assert.equal(stageCtx.stageState.viewport?.panX, 26)
  assert.equal(loadStoredViewport(models.a, storage)?.panX, 26)
  rejectModel = ''

  // Switch cleanly to B, while simulating a delayed BroadcastChannel viewport_from_stage stamped with A
  const delayedProbe = new BroadcastChannel(channelName)
  t.after(() => delayedProbe.close())

  const switchToB = await controlCtx.switchModel!(models.b)
  assert.equal(switchToB.ok, true)
  assert.equal(renderedModel, models.b)
  assert.equal(serverModel, models.b)

  const beforeDelayedCount = sentFrames.length
  delayedProbe.postMessage({
    type: 'viewport_from_stage',
    modelId: models.a,
    value: { panX: 80, panY: -40, zoom: 2.37 },
  })
  await new Promise(r => setTimeout(r, 150))

  // The delayed gesture must not replace A's confirmed viewport, even on the next switch.
  assert.equal(sentFrames.length, beforeDelayedCount)
  assert.deepEqual(controlCtx.stageState.viewport, { panX: 0, panY: 0, zoom: 1 })
  assert.deepEqual(loadStoredViewport(models.a, storage), committed.viewport)
  assert.ok((await controlCtx.switchModel!(models.a)).ok)
  assert.deepEqual(sentFrames.at(-1)?.viewport, committed.viewport)
  assert.ok((await controlCtx.switchModel!(models.b)).ok)

  // Failed STAGE_SYNC write on model C must roll both desktop stage and control back to model B
  rejectModel = models.c
  const rejectedC = await controlCtx.switchModel!(models.c)
  assert.equal(rejectedC.ok, false)
  assert.equal(rejectedC.message, '舞台状态写入失败')
  assert.equal(renderedModel, models.b)
  assert.equal(stageCtrl.activeModelUrl, models.b)
  assert.equal(controlCtrl.activeModelUrl, models.b)
  assert.equal(controlCtx.stageState.modelUrl, models.b)
  assert.equal(serverModel, models.b)

  // The old asset can disappear between the initial render and a rollback.
  holdLoadUrl = models.b
  const failedRestore = controlCtx.switchModel!(models.c)
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 10))
  const failB = releaseHeldLoad as (ok: boolean) => void
  releaseHeldLoad = null
  failB(false)
  assert.match((await failedRestore).message, /原模型恢复失败/)
  assert.equal(serverModel, models.b)
  assert.equal(renderedModel, models.c)
  assert.equal(stageCtrl.activeModelUrl, renderedModel)
  assert.equal(controlCtrl.activeModelUrl, renderedModel)
  assert.ok((await controlCtx.switchModel!(models.b)).ok)

  // Delayed write (>3s timeout) starts rollback load of B, then server finishes saving C: must stay on C
  rejectModel = ''
  holdWrite = true
  holdLoadUrl = models.b
  const slowSwitchC = controlCtx.switchModel!(models.c)
  while (!releaseWrite) await new Promise(r => setTimeout(r, 15))
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 30))
  ;(releaseWrite as (() => void) | null)?.()
  await new Promise(r => setTimeout(r, 40))
  const finishHeldB = releaseHeldLoad as ((ok: boolean) => void) | null
  releaseHeldLoad = null
  finishHeldB?.(true)
  const slowResult = await slowSwitchC
  assert.equal(slowResult.ok, true)
  assert.equal(serverModel, models.c)
  assert.equal(renderedModel, models.c)
  assert.equal(stageCtrl.activeModelUrl, models.c)
  assert.equal(controlCtrl.activeModelUrl, models.c)

  // Remote switch to B while B load is still in flight: gesture on old A must not overwrite B
  const resetToA = { modelUrl: models.a, viewport: { panX: 0, panY: 0, zoom: 1 } }
  stageBus.emit('stage_sync', resetToA)
  controlBus.emit('stage_sync', resetToA)
  serverModel = models.a
  await new Promise(r => setTimeout(r, 20))
  assert.equal(renderedModel, models.a)

  const remoteB = { modelUrl: models.b, viewport: { panX: 0, panY: 0, zoom: 1 } }
  // Each socket sees A then B, but the control socket gets A's last field update after the stage has B.
  const flushChannel = () => new Promise<void>(resolve => {
    const off = stageBus.on('preview_stop', () => { off(); resolve() })
    controlBus.emit('preview_stop', undefined)
  })
  for (const race of ['late trial', 'slow trial', 'mounted trial', 'late rollback', 'return to A']) {
    await t.test(race + ' cannot replace a newer desktop model', async () => {
      const remoteC = { modelUrl: models.c, viewport: { ...initial.viewport, panX: 42 } }
      const updatedA = { ...initial, viewport: { ...initial.viewport, panX: 31 } }
      const before = sentFrames.length
      const rollback = race === 'late rollback'
      if (rollback) {
        rejectModel = models.b
        releaseWrite = null
        holdWrite = true
      }
      if (race === 'slow trial') holdLoadUrl = models.b
      if (race === 'mounted trial') {
        const off = stageBus.on('load_model', () => { off(); controlBus.emit('stage_sync', remoteC) })
      }
      const switching = controlCtx.switchModel!(models.b)
      if (rollback) {
        while (!releaseWrite) await new Promise(r => setTimeout(r, 5))
        ;(releaseWrite as () => void)()
        rejectModel = ''
        await Promise.resolve() // Rollback to A is posted, but has not reached the stage.
        stageBus.emit('stage_sync', updatedA)
        await Promise.resolve()
      }
      if (race === 'slow trial') {
        await flushChannel()
        assert.equal(loadingUrl, models.b)
        controlBus.emit('stage_sync', remoteC)
        await flushChannel()
        const finish = releaseHeldLoad as ((ok: boolean) => void) | null
        releaseHeldLoad = null
        finish?.(true)
      } else if (race !== 'mounted trial') {
        stageBus.emit('stage_sync', remoteC)
        await Promise.resolve()
        if (race === 'return to A') {
          stageBus.emit('stage_sync', updatedA)
          await Promise.resolve()
        }
        if (rollback) controlBus.emit('stage_sync', updatedA)
        controlBus.emit('stage_sync', remoteC)
        if (race === 'return to A') controlBus.emit('stage_sync', updatedA)
      }
      const result = await switching
      await flushChannel()
      const expected = race === 'return to A' ? updatedA : remoteC
      assert.equal(result.ok, false)
      assert.equal(sentFrames.length - before, rollback ? 1 : 0)
      assert.equal(controlCtrl.activeModelUrl, expected.modelUrl)
      assert.equal(stageCtrl.activeModelUrl, expected.modelUrl)
      assert.equal(renderedModel, expected.modelUrl)
      assert.deepEqual(stageCtx.stageState.viewport, expected.viewport)
    })
    stageBus.emit('stage_sync', resetToA)
    controlBus.emit('stage_sync', resetToA)
    await flushChannel()
  }
  stageBus.emit('stage_sync', remoteB)
  await Promise.resolve()
  assert.equal(stageCtrl.activeModelUrl, models.b)
  controlBus.emit('stage_sync', resetToA)
  controlBus.emit('stage_sync', remoteB)
  await flushChannel()
  assert.equal(renderedModel, models.b)
  assert.equal(stageCtrl.activeModelUrl, models.b)
  stageBus.emit('stage_sync', resetToA)
  controlBus.emit('stage_sync', resetToA)
  await Promise.resolve()

  const beforeRemoteLoad = sentFrames.length
  holdLoadUrl = models.b
  stageBus.emit('stage_sync', remoteB)
  controlBus.emit('stage_sync', resetToA)
  controlBus.emit('stage_sync', remoteB)
  await flushChannel()
  assert.equal(loadingUrl, models.b)
  serverModel = models.b
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 15))
  assert.equal(renderedModel, models.a)
  stageBus.emit('viewport', { panX: 40, panY: 20, zoom: 1.54, modelId: fakeHost.currentModelUrl })
  delayedProbe.postMessage({
    type: 'calibration', modelId: models.b, value: { ...defaultCalibration(models.b), noiseFloor: 0.37 },
  })
  await new Promise(r => setTimeout(r, 150))
  assert.equal(sentFrames.slice(beforeRemoteLoad).some(f => f.viewport), false)
  assert.deepEqual(loadStoredViewport(models.a, storage), resetToA.viewport)
  // A rejected preview must not survive in B's pending download and overwrite shared storage.
  rejectModel = models.b
  const rejectedPreview = new Promise<void>(resolve => {
    const off = controlBus.on('resource_error', () => { off(); resolve() })
  })
  controlBus.emit('viewport', { ...remoteB.viewport, modelId: models.b, panX: 88 })
  await rejectedPreview
  await new Promise(r => setTimeout(r, 30))
  rejectModel = ''
  const finishB = releaseHeldLoad as ((ok: boolean) => void) | null
  releaseHeldLoad = null
  finishB?.(true)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(renderedModel, models.b)
  assert.equal(stageCal.noiseFloor, 0.37)
  assert.deepEqual(controlCtx.stageState.viewport, remoteB.viewport)
  assert.deepEqual(stageCtx.stageState.viewport, remoteB.viewport)
  assert.deepEqual(loadStoredViewport(models.b, storage), remoteB.viewport)

  // Same-target stage_sync snapshots arriving during an in-flight load coalesce without restarting host.load
  stageBus.emit('stage_sync', resetToA)
  controlBus.emit('stage_sync', resetToA)
  serverModel = models.a
  await new Promise(r => setTimeout(r, 20))
  assert.equal(renderedModel, models.a)

  loadCounts.delete(models.c)
  holdLoadUrl = models.c
  remoteSyncC(0)
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 15))
  for (let i = 1; i <= 5; i++) remoteSyncC(10 * i)
  function remoteSyncC(panX: number) {
    const sync = { modelUrl: models.c, viewport: { panX, panY: 0, zoom: 1 } }
    stageBus.emit('stage_sync', sync)
    controlBus.emit('stage_sync', sync)
  }
  await new Promise(r => setTimeout(r, 40))
  assert.equal(loadCounts.get(models.c), 1)
  const finishC = releaseHeldLoad as ((ok: boolean) => void) | null
  releaseHeldLoad = null
  finishC?.(true)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(loadCounts.get(models.c), 1)
  assert.equal(renderedModel, models.c)
  assert.deepEqual(stageCtx.stageState.viewport, { panX: 50, panY: 0, zoom: 1 })
  assert.deepEqual(loadStoredViewport(models.c, storage), { panX: 50, panY: 0, zoom: 1 })

  // Same-model viewport stage_sync while desktop try_load_model is in flight must not cancel it
  holdLoadUrl = models.b
  rejectModel = models.b
  const switchPromise = controlCtx.switchModel!(models.b)
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 15))
  const lateSameModelViewport = {
    modelUrl: models.c, viewport: { panX: 55, panY: 0, zoom: 1 },
    calibration: { ...defaultCalibration(models.c), emotionWeight: 1.5 },
  }
  stageBus.emit('stage_sync', lateSameModelViewport)
  controlBus.emit('stage_sync', lateSameModelViewport)
  const finishTryLoadB = releaseHeldLoad as ((ok: boolean) => void) | null
  releaseHeldLoad = null
  finishTryLoadB?.(true)
  const switchOutcome = await switchPromise
  assert.deepEqual(switchOutcome, { ok: false, message: '舞台状态写入失败' })
  assert.equal(renderedModel, models.c)
  assert.equal(controlCal.emotionWeight, 1.5)
  assert.deepEqual(controlCtx.stageState.viewport, lateSameModelViewport.viewport)
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(stageCtx.stageState.viewport, lateSameModelViewport.viewport)
  assert.equal(stageCal.emotionWeight, 1.5)
  rejectModel = ''
  assert.equal((await controlCtx.switchModel!(models.b)).ok, true)
  assert.equal(renderedModel, models.b)

  // A different authoritative model arrives while an ACK timeout is rolling back C to B.
  releaseWrite = null
  holdWrite = true
  holdLoadUrl = models.b
  const rollbackToB = controlCtx.switchModel!(models.c)
  while (!releaseWrite) await new Promise(r => setTimeout(r, 15))
  while (!releaseHeldLoad) await new Promise(r => setTimeout(r, 15))
  holdLoadUrl = models.a
  const authoritative = { modelUrl: models.a, viewport: { panX: 29, panY: -4, zoom: 1.21 } }
  stageBus.emit('stage_sync', authoritative)
  controlBus.emit('stage_sync', authoritative)
  await new Promise(r => setTimeout(r, 40))
  const finishA = releaseHeldLoad as ((ok: boolean) => void) | null
  assert.ok(finishA, 'new authoritative load must survive the rollback cancellation')
  finishA(true)
  releaseHeldLoad = null
  await new Promise(r => setTimeout(r, 20))
  assert.equal((await rollbackToB).message, '模型同步确认超时')
  assert.equal(renderedModel, models.a)
  assert.equal(stageCtrl.activeModelUrl, models.a)
  assert.equal(controlCtrl.activeModelUrl, models.a)
  assert.deepEqual(stageCtx.stageState.viewport, authoritative.viewport)

  // A lost write must not hide the latest authoritative snapshot indefinitely.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  stageBus.emit('viewport', { ...initial.viewport, panX: 90, modelId: models.a })
  stageBus.emit('stage_sync', authoritative)
  assert.equal(stageCtx.stageState.viewport?.panX, 90)
  t.mock.timers.tick(3100)
  assert.deepEqual(stageCtx.stageState.viewport, authoritative.viewport)
  stageBus.emit('viewport', { ...initial.viewport, panX: 91, modelId: models.a })
  stageBus.emit('connection', { connected: false, operator: false })
  assert.deepEqual(stageCtx.stageState.viewport, authoritative.viewport)

  const tryB = async () => {
    holdWrite = true
    const mounted = new Promise<void>(resolve => {
      const off = controlBus.on('load_model', () => { off(); resolve() })
    })
    const switching = controlCtx.switchModel!(models.b)
    await mounted
    const requestId = sentFrames.at(-1).requestId
    const ack = (ok = false) => controlBus.emit('ack', { requestId, ok, revision: 1, message: ok ? 'saved' : 'rejected' })
    return { switching, ack }
  }
  const renderedA = () => new Promise<void>(resolve => {
    const off = controlBus.on('stage_model', e => {
      if (e?.renderedUrl === models.a) { off(); resolve() }
    })
  })
  for (const race of ['delayed viewport echoes', 'late success after A-B-A', 'rejection after A-B-A']) {
    await t.test('both windows keep the last confirmed A on ' + race, async () => {
      const earlier = { ...initial, viewport: { ...initial.viewport, panX: 21 } }
      const latest = { ...initial, viewport: { ...initial.viewport, panX: 31 } }
      const echoes = race === 'delayed viewport echoes'
      const saved = race === 'late success after A-B-A'
      if (echoes) {
        stageBus.emit('stage_sync', earlier)
        stageBus.emit('stage_sync', latest)
      }
      const { switching, ack } = await tryB()
      if (echoes) {
        controlBus.emit('stage_sync', earlier)
        controlBus.emit('stage_sync', latest)
        ack()
      } else {
        // Both sockets see B then A. Only the operator receives the ACK.
        const returned = renderedA()
        stageBus.emit('stage_sync', remoteB)
        stageBus.emit('stage_sync', latest)
        await returned
        if (saved) t.mock.timers.tick(3000)
        else ack() // Both subsequent switches were made by another operator.
        await Promise.resolve() // Let the timeout or rejection start the rollback.
        controlBus.emit('stage_sync', remoteB)
        if (saved) ack(true)
        controlBus.emit('stage_sync', latest)
      }
      assert.equal((await switching).ok, saved)
      await flushChannel()
      assert.equal(controlCtrl.activeModelUrl, models.a)
      assert.equal(stageCtrl.activeModelUrl, models.a)
      assert.equal(renderedModel, models.a)
      assert.deepEqual(stageCtx.stageState.viewport, latest.viewport)
      assert.deepEqual(controlCtx.stageState.viewport, latest.viewport)
    })
  }
  for (const state of ['mounted', 'downloading', 'joining the rollback']) {
    await t.test('a rejected trial follows a reconnected stage with A ' + state, async () => {
      const prior = { ...initial, viewport: { ...initial.viewport, panX: 7 } }
      controlBus.emit('stage_sync', prior)
      stageBus.emit('stage_sync', prior)
      await flushChannel()
      const { switching, ack } = await tryB()
      const loads = loadCounts.get(models.a)!
      const returned = renderedA()
      if (state !== 'mounted') holdLoadUrl = models.a
      if (state === 'joining the rollback') {
        ack()
        await Promise.resolve()
        await flushChannel()
        assert.equal(loadingUrl, models.a)
      }
      stageBus.emit('connection', { connected: false, operator: false })
      stageBus.emit('connection', { connected: true, operator: false })
      stageBus.emit('stage_sync', { ...prior, calibration: { ...defaultCalibration(models.a), noiseFloor: 0.31 } })
      if (state === 'mounted') await returned
      if (state !== 'joining the rollback') ack()
      if (state !== 'mounted') {
        await Promise.resolve()
        await flushChannel()
        assert.equal(loadingUrl, models.a)
        const finish = releaseHeldLoad as ((ok: boolean) => void) | null
        releaseHeldLoad = null
        assert.ok(finish)
        finish(true)
        await returned
      }
      assert.deepEqual(await switching, { ok: false, message: 'rejected' })
      await flushChannel()
      assert.equal(loadCounts.get(models.a), loads + 1)
      assert.equal(stageCal.noiseFloor, 0.31)
      assert.equal(renderedModel, models.a)
      assert.equal(controlCtrl.activeModelUrl, models.a)
      assert.deepEqual(controlCtx.stageState.viewport, prior.viewport)
    })
  }
  await t.test('rollback fields cannot overwrite a later stage snapshot of the same model', async () => {
    const prior = { ...initial, viewport: { ...initial.viewport, panX: 7 } }
    controlBus.emit('stage_sync', prior)
    stageBus.emit('stage_sync', prior)
    await flushChannel()
    const newer = {
      modelUrl: models.a,
      viewport: { ...initial.viewport, panX: 51 },
      calibration: { ...defaultCalibration(models.a), noiseFloor: 0.43 },
    }
    const { switching, ack } = await tryB()
    const off = controlBus.on('load_model', ({ url }) => {
      if (url === models.a) stageBus.emit('stage_sync', newer)
    })
    ack()
    assert.deepEqual(await switching, { ok: false, message: 'rejected' })
    off()
    controlBus.emit('stage_sync', newer)
    await flushChannel()
    assert.deepEqual(controlCtx.stageState.viewport, newer.viewport)
    assert.deepEqual(stageCtx.stageState.viewport, newer.viewport)
    assert.equal(stageCal.noiseFloor, newer.calibration.noiseFloor)
  })
})

for (const scenario of ['negative ACK', 'unrelated sync', 'late positive ACK', 'late positive ACK after sync'] as const) {
  test(`stageController correlates model switch results with the request: ${scenario}`, { timeout: 2000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const previous = '/models/a/fixture.model3.json'
    const attempted = '/models/b/fixture..v2.model3.json'
    const remote = '/models/c/fixture.model3.json'
    const bus = new Bus()
    const calibration = defaultCalibration('default')
    let rendered = ''
    let heldUrl = ''
    let releaseLoad!: (loaded: boolean) => void
    const heldLoad = new Promise<boolean>(resolve => { releaseLoad = resolve })
    const loads: string[] = []
    const host = {
      get currentModelUrl() { return rendered },
      async load(url: string) {
        loads.push(url)
        if (url === heldUrl && !(await heldLoad)) return false
        rendered = url
        return true
      },
      cancelPendingLoadIfNot(url: string) {
        if (heldUrl !== url) releaseLoad(false)
      },
      unload() { assert.fail('unexpected model unload') },
    }
    const ctx: PanelContext = {
      bus,
      client: {} as PanelContext['client'],
      cfg: calibration,
      frames: {} as PanelContext['frames'],
      confirmed: null,
      stageState: {},
      connected: true,
    }
    let onSend!: (requestId: string) => void
    const sent = new Promise<string>(resolve => { onSend = resolve })
    const controller = createStageController({
      bus, ctx, calibration, host,
      client: { send(frame) { if (frame.type === 'STAGE_SYNC') onSend(frame.requestId) } },
      operator: true, sandbox: false, desktop: false, controlOnly: false, demo: false,
      revealStage() {}, storage: null,
    })
    t.after(() => {
      releaseLoad(false)
      controller.close()
    })
    bus.emit('stage_sync', { modelUrl: previous })
    await Promise.resolve()
    assert.equal(controller.activeModelUrl, previous)
    assert.equal((await ctx.switchModel!('/models/%2e%2e/a.model3.json')).ok, false)
    assert.deepEqual(loads, [previous])
    const switching = ctx.switchModel!(attempted)
    const requestId = await sent

    if (scenario === 'negative ACK') {
      heldUrl = remote
      bus.emit('stage_sync', { modelUrl: remote })
      bus.emit('ack', { requestId, revision: 0, ok: false, message: '舞台状态写入失败' })
      assert.deepEqual(await switching, { ok: false, message: '舞台状态写入失败' })
      assert.equal(controller.activeModelUrl, attempted)
      assert.deepEqual(loads, [previous, attempted, remote])
      const remoteLoaded = new Promise<void>(resolve => {
        bus.on('load_model', ({ url }) => { if (url === remote) resolve() })
      })
      releaseLoad(true)
      await remoteLoaded
      assert.equal(controller.activeModelUrl, remote)
      assert.equal(rendered, remote)
    } else if (scenario === 'unrelated sync') {
      bus.emit('stage_sync', { viewport: { panX: 0, panY: 0, zoom: 1 } })
      bus.emit('ack', { requestId: 'unrelated', revision: 0, ok: true, message: 'ok' })
      t.mock.timers.tick(3000)
      assert.deepEqual(await switching, { ok: false, message: '模型同步确认超时' })
      assert.deepEqual(loads, [previous, attempted])
    } else {
      heldUrl = previous
      t.mock.timers.tick(3000)
      await Promise.resolve()
      assert.deepEqual(loads, [previous, attempted, previous])
      if (scenario === 'late positive ACK after sync') bus.emit('stage_sync', { modelUrl: attempted })
      bus.emit('ack', { requestId, revision: 0, ok: true, message: 'ok' })
      assert.deepEqual(await switching, { ok: true, message: '内核已保存模型设置' })
      assert.equal(controller.activeModelUrl, attempted)
      assert.equal(rendered, attempted)
    }
  })
}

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

test('R02/R03 restore only per-model defaults on first rejection, disconnect and late sync', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
  }
  const a = '/models/a/fixture.model3.json'
  const b = '/models/b/fixture.model3.json'
  const viewport = { panX: 117, panY: 0, zoom: 1 }
  saveStoredViewport('default', viewport, storage)
  const calibration = { ...defaultCalibration('default'), emotionWeight: 1.7 }
  const bus = new Bus()
  const ctx: PanelContext = {
    bus, cfg: calibration, client: {} as PanelContext['client'], frames: {} as PanelContext['frames'],
    confirmed: null, stageState: {}, connected: true,
  }
  let requestId = ''
  const controller = createStageController({
    bus, ctx, calibration, storage, host: null, operator: true, sandbox: false,
    desktop: false, controlOnly: false, demo: false, revealStage() {},
    client: { send(frame) { if (frame.type === 'STAGE_SYNC') requestId = frame.requestId } },
  })
  t.after(() => controller.close())
  bus.emit('stage_sync', { modelUrl: a })
  assert.equal(ctx.stageState.viewport?.panX, 0)
  assert.equal(calibration.emotionWeight, 1)
  bus.emit('stage_sync', { modelUrl: a, calibration: defaultCalibration(a) })
  saveStoredViewport(b, viewport, storage)
  saveStoredCalibration({ ...defaultCalibration(b), emotionWeight: 1.4 }, storage)
  bus.emit('stage_sync', { modelUrl: b })
  assert.equal(ctx.stageState.calibration?.modelId, b)
  const edit = () => {
    bus.emit('viewport', { ...viewport, panX: 99, modelId: b })
    calibration.emotionWeight = 0.5
    bus.emit('calibration', calibration)
  }
  const checkRestored = () => {
    assert.equal(ctx.stageState.viewport?.panX, 117)
    assert.equal(calibration.emotionWeight, 1.4)
    assert.equal(loadStoredViewport(b, storage)?.panX, 117)
    assert.equal(loadStoredCalibration(b, storage)?.emotionWeight, 1.4)
  }
  checkRestored()
  edit()
  t.mock.timers.tick(80)
  bus.emit('ack', { requestId, ok: false, message: '写盘失败', revision: 0 })
  checkRestored()
  edit()
  bus.emit('connection', { connected: false, operator: true })
  checkRestored()
  bus.emit('connection', { connected: true, operator: true })
  edit()
  t.mock.timers.tick(80)
  t.mock.timers.tick(3000)
  checkRestored()
  bus.emit('stage_sync', { modelUrl: b, calibration: { ...defaultCalibration(b), emotionWeight: 1.3 } })
  assert.equal(calibration.emotionWeight, 1.3)
  assert.equal(loadStoredCalibration(b, storage)?.emotionWeight, 1.3)
  // A successful switch must also leave the old model's cache at the last confirmed edit.
  edit()
  t.mock.timers.tick(80)
  const rejectedId = requestId
  const switchAway = ctx.switchModel!(a)
  bus.emit('ack', { requestId: rejectedId, ok: false, message: '写盘失败', revision: 0 })
  bus.emit('stage_sync', { modelUrl: a })
  bus.emit('ack', { requestId, ok: true, message: 'ok', revision: 0 })
  assert.ok((await switchAway).ok)
  const switchBack = ctx.switchModel!(b)
  assert.equal(ctx.stageState.viewport?.panX, 117)
  assert.equal(calibration.emotionWeight, 1.3)
  bus.emit('stage_sync', { modelUrl: b })
  bus.emit('ack', { requestId, ok: true, message: 'ok', revision: 0 })
  assert.ok((await switchBack).ok)

  // A model switch can supersede an unacknowledged edit. A failed switch must
  // restore the same committed values on screen and in the next session.
  edit()
  t.mock.timers.tick(80)
  const editId = requestId
  const switching = ctx.switchModel!(a)
  assert.notEqual(requestId, editId)
  bus.emit('ack', { requestId: editId, ok: false, message: '写盘失败', revision: 0 })
  bus.emit('ack', { requestId, ok: false, message: '切模失败', revision: 0 })
  assert.equal((await switching).ok, false)
  assert.equal(ctx.stageState.viewport?.panX, 117)
  assert.equal(loadStoredViewport(b, storage)?.panX, 117)
  assert.equal(calibration.emotionWeight, 1.3)
  assert.equal(loadStoredCalibration(b, storage)?.emotionWeight, 1.3)
})

test('stageController suppresses only locally pending fields on same-model stage_sync', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const modelUrl = '/models/a/fixture.model3.json'
  const bus = new Bus()
  const calibration = defaultCalibration(modelUrl)
  const ctx: PanelContext = {
    bus,
    client: {} as PanelContext['client'],
    cfg: calibration,
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: {},
    connected: true,
  }
  const sent: unknown[] = []
  const controller = createStageController({
    bus,
    ctx,
    calibration,
    host: null,
    client: { send(frame) { sent.push(frame) } },
    operator: true,
    sandbox: false,
    desktop: false,
    controlOnly: false,
    demo: false,
    revealStage() {},
    storage: null,
  })
  t.after(() => controller.close())

  bus.emit('stage_sync', { modelUrl, viewport: { panX: 0, panY: 0, zoom: 1 }, calibration: defaultCalibration(modelUrl) })
  // Local operator edits viewport only (pending in 80ms debounce window).
  bus.emit('viewport', { panX: 40, panY: -10, zoom: 1.5, modelId: modelUrl })
  // Concurrent remote console updates calibration while carrying old viewport.
  const remoteCal = { ...defaultCalibration(modelUrl), emotionWeight: 1.8 }
  bus.emit('stage_sync', { modelUrl, viewport: { panX: 0, panY: 0, zoom: 1 }, calibration: remoteCal })

  assert.equal(calibration.emotionWeight, 1.8)
  assert.equal(ctx.stageState.calibration?.emotionWeight, 1.8)
  assert.deepEqual(ctx.stageState.viewport, { panX: 40, panY: -10, zoom: 1.5 })
  assert.equal(sent.length, 0)

  // Flush viewport sync (now in-flight awaiting ACK) and receive another remote calibration update.
  t.mock.timers.tick(80)
  assert.equal(sent.length, 1)
  bus.emit('stage_sync', {
    modelUrl,
    viewport: { panX: 5, panY: 5, zoom: 1 },
    calibration: { ...defaultCalibration(modelUrl), emotionWeight: 1.4 },
  })
  assert.equal(calibration.emotionWeight, 1.4)
  assert.deepEqual(ctx.stageState.viewport, { panX: 40, panY: -10, zoom: 1.5 })

  // An older rejection must not undo the newer gesture. If that write also fails,
  // fall back to the newest authoritative snapshot, including its calibration.
  bus.emit('viewport', { panX: 60, panY: 0, zoom: 1, modelId: modelUrl })
  calibration.emotionWeight = 0.7
  bus.emit('calibration', calibration)
  const requestId = (sent[0] as { requestId: string }).requestId
  bus.emit('ack', { requestId, ok: false, message: '旧请求失败', revision: 0 })
  assert.equal(ctx.stageState.viewport?.panX, 60)
  t.mock.timers.tick(80)
  t.mock.timers.tick(3000)
  assert.equal(ctx.stageState.viewport?.panX, 5)
  assert.equal(calibration.emotionWeight, 1.4)
  assert.equal(sent.length, 2)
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
