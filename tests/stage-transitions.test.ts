import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { timing, type ClientPayloads, type StageSync } from '../contracts/index'
import { Bus } from '../web/src/bus'
import { defaultCalibration, loadStoredViewport } from '../web/src/calibration'
import { createStageController } from '../web/src/stageController'
import { ModelStore } from '../web/src/state/panelStores'
import { transitionEdits, type StageEdits } from '../web/src/stageState'
import type { PanelContext } from '../web/src/panels/shared'

const a = '/models/a/a.model3.json'
const b = '/models/b/b.model3.json'
const viewport = (panX: number) => ({ panX, panY: 0, zoom: 1 })
type Write = ClientPayloads['STAGE_SYNC']

test('an older receipt cannot reclaim a field after a newer write settles', () => {
  const confirmed = { modelUrl: a, viewport: viewport(7), calibration: defaultCalibration(a) }
  let state: StageEdits = { confirmed }
  const step = (event: Parameters<typeof transitionEdits>[1]) => {
    const result = transitionEdits(state, event)
    state = result.state
    return result
  }
  step({ type: 'edit', requestId: 'old', modelId: a, patch: { viewport: viewport(20), calibration: defaultCalibration(a) } })
  step({ type: 'flush' })
  step({ type: 'edit', requestId: 'new', modelId: a, patch: { viewport: viewport(30) } })
  assert.equal(step({ type: 'flush' }).send?.viewport?.panX, 30)
  assert.deepEqual(step({ type: 'settle', requestId: 'new', modelId: a, ok: false }).restore, { viewport: viewport(7) })
  assert.deepEqual(step({ type: 'settle', requestId: 'old', modelId: a, ok: false }).restore, { calibration: confirmed.calibration })
  assert.equal(state.confirmed, confirmed)
})

function pair(t: TestContext) {
  const storageData = new Map<string, string>()
  const shared = {
    channelName: crypto.randomUUID(), desktop: true, sandbox: false, demo: false, revealStage() {},
    storage: {
      getItem: (key: string) => storageData.get(key) ?? null,
      setItem: (key: string, value: string) => { storageData.set(key, value) },
    },
  }
  const context = (): PanelContext => ({
    bus: new Bus(), connected: true, confirmed: null, stageState: {}, cfg: defaultCalibration('default'),
    client: {} as PanelContext['client'], frames: {} as PanelContext['frames'],
  })
  const control = context(), stage = context()
  const writes: Write[] = []
  const sent = new EventEmitter()
  const nextWrite = () => once(sent, 'sent', { signal: AbortSignal.timeout(2000) })
  const failures: string[] = []
  let rendered = ''
  const host = {
    get currentModelUrl() { return rendered },
    async load(url: string) { rendered = url; return true },
    unload() { rendered = '' },
  }
  const display = createStageController({
    ...shared, ctx: stage, bus: stage.bus, calibration: stage.cfg, host,
    operator: false, controlOnly: false, client: { send() { assert.fail('stage sent a write') } },
  })
  const operator = createStageController({
    ...shared, ctx: control, bus: control.bus, calibration: control.cfg, host: null,
    operator: true, controlOnly: true,
    client: { send(frame) {
      if (frame.type !== 'STAGE_SYNC') return
      writes.push(frame)
      sent.emit('sent')
    } },
  })
  t.after(() => { operator.close(); display.close() })
  control.bus.on('resource_error', e => failures.push(e.message))
  const snapshot = (state: StageSync, id?: string) => {
    for (const { bus } of [stage, control]) bus.emit('stage_sync', { ...structuredClone(state), viewportRequestId: id })
  }
  const settle = (index: number, ok: boolean) => {
    const { requestId, modelUrl, viewportModelId, viewport, calibration } = writes[index]
    if (ok) snapshot({ modelUrl: modelUrl ?? viewportModelId, viewport, ...(calibration && { calibration }) }, requestId)
    control.bus.emit('ack', { requestId, ok, message: ok ? 'ok' : 'rejected', revision: index })
  }
  const expectBoth = (url: string, x: number) => {
    assert.equal(rendered, url)
    assert.equal(operator.activeModelUrl, url)
    assert.equal(display.activeModelUrl, url)
    for (const ctx of [control, stage]) {
      assert.equal(ctx.cfg.modelId, url || 'default')
      assert.equal(ctx.stageState.modelUrl, url)
      assert.equal(ctx.stageState.viewport?.panX, x)
    }
  }
  return { control, stage, host, operator, display, channelName: shared.channelName, writes, nextWrite, snapshot, settle, expectBoth, failures,
    cached: (url: string) => loadStoredViewport(url, shared.storage)?.panX }
}

for (const order of ['before', 'after']) for (const saved of [true, false]) {
  test(`A rejected ${order} switching, B saved=${saved}: revisiting A sends only its confirmed viewport`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { control, snapshot, settle, writes, nextWrite, cached, failures, expectBoth } = pair(t)
    snapshot({ modelUrl: a, viewport: viewport(7) })
    await setImmediate()
    expectBoth(a, 7)
    control.bus.emit('viewport', { ...viewport(88), modelId: a })
    t.mock.timers.tick(80)
    assert.equal(cached(a), 7)
    if (order === 'before') settle(0, false)
    const sentB = nextWrite()
    const switching = control.switchModel!(b)
    await sentB
    if (order === 'after') settle(0, false)
    settle(1, saved)
    assert.equal((await switching).ok, saved)
    expectBoth(saved ? b : a, saved ? 0 : 7)
    assert.deepEqual(failures, ['rejected'])
    assert.equal(cached(a), 7)
    const sentA = nextWrite()
    const back = control.switchModel!(a)
    await sentA
    assert.equal(writes[2].viewport?.panX, 7)
    settle(2, true)
    assert.ok((await back).ok)
    expectBoth(a, 7)
    t.mock.timers.tick(4000)
    assert.equal(writes.length, 3)
  })
}

test('confirmed edit survives a newer preview, lost ACK and reconnect on independent sockets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { control, stage, snapshot, settle, writes, cached, expectBoth } = pair(t)
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await setImmediate()
  control.bus.emit('viewport', { ...viewport(88), modelId: a })
  t.mock.timers.tick(80)
  control.bus.emit('viewport', { ...viewport(99), modelId: a })
  settle(0, true)
  assert.equal(cached(a), 88)
  assert.equal(control.stageState.viewport?.panX, 99)
  t.mock.timers.tick(80)
  stage.bus.emit('connection', { connected: false, operator: false })
  control.bus.emit('connection', { connected: false, operator: true })
  control.bus.emit('connection', { connected: true, operator: true })
  control.bus.emit('stage_sync', { modelUrl: a, viewport: viewport(88) })
  settle(1, false)
  stage.bus.emit('connection', { connected: true, operator: false })
  stage.bus.emit('stage_sync', { modelUrl: a, viewport: viewport(88) })
  t.mock.timers.tick(4000)
  expectBoth(a, 88)
  assert.equal(writes.length, 2)
})

test('a desktop preview received during a download still rolls back after mounting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { control, stage, host, snapshot, settle, cached, expectBoth } = pair(t)
  const original = host.load
  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  host.load = async url => { await hold; return original(url) }
  snapshot({ modelUrl: b, viewport: viewport(7) })
  const barrier = () => new Promise<void>(resolve => {
    const off = stage.bus.on('preview_request', () => { off(); resolve() })
    control.bus.emit('preview_request', undefined)
  })
  control.bus.emit('viewport', { ...viewport(88), modelId: b })
  await barrier()
  t.mock.timers.tick(80)
  finish()
  await setImmediate()
  expectBoth(b, 88)
  settle(0, false)
  await barrier()
  expectBoth(b, 7)
  assert.equal(cached(b), 7)
})

test('retrying the saved URL without editing preserves the rejection when the host rolls back', async t => {
  const bus = new Bus()
  const ctx: PanelContext = {
    bus, connected: true, confirmed: null, stageState: {}, cfg: defaultCalibration('default'),
    client: {} as PanelContext['client'], frames: {} as PanelContext['frames'],
  }
  let rejectB = true
  const host = {
    currentModelUrl: '',
    async load(url: string) {
      if (url === b && rejectB) return false
      this.currentModelUrl = url
      return true
    },
    unload() { this.currentModelUrl = '' },
  }
  const controller = createStageController({
    bus, ctx, calibration: ctx.cfg, host, operator: true, controlOnly: false, sandbox: false,
    desktop: false, demo: false, revealStage() {}, storage: null,
    client: { send(frame) {
      assert.equal(frame.type, 'STAGE_SYNC')
      bus.emit('ack', { requestId: frame.requestId, ok: false, revision: 1, message: '写入失败' })
    } },
  })
  const store = new ModelStore(ctx)
  t.after(() => { store.dispose(); controller.close() })
  bus.emit('stage_sync', { modelUrl: a })
  await setImmediate()
  bus.emit('stage_sync', { modelUrl: b })
  await setImmediate()
  assert.deepEqual(store.getSnapshot().stageModel, { renderedUrl: a, failedUrl: b })
  rejectB = false
  store.loadModel()
  await setImmediate()
  assert.equal(host.currentModelUrl, a)
  assert.equal(store.getSnapshot().stageModel?.renderedUrl, a)
  assert.equal(store.getSnapshot().kernelModelUrl, b)
  assert.equal(store.getSnapshot().modelUrl, b)
  assert.deepEqual(store.getSnapshot().modelAck, { tone: 'err', text: '写入失败' })
})

test('desktop reports actual host failure and recovery independently of the two sockets', async t => {
  const { control, stage, host, snapshot, writes, operator, channelName } = pair(t)
  const store = new ModelStore(control)
  t.after(() => store.dispose())
  const delivered = async () => {
    await setImmediate()
    const received = new Promise<void>(resolve => {
      const off = control.bus.on('stage_preview', () => { off(); resolve() })
    })
    stage.bus.emit('stage_preview', {
      width: 1, height: 1, modelId: operator.activeModelUrl, image: 'data:image/webp;base64,AAAA', viewport: viewport(7),
    })
    await received
  }
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await delivered()
  const load = host.load
  host.load = async () => false
  store.setModelUrl(b)
  const failed = new Promise<void>(resolve => {
    const off = store.subscribe(() => {
      if (!store.getSnapshot().loadingModel) { off(); resolve() }
    })
  })
  store.loadModel()
  await failed
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  control.bus.emit('stage_sync', { modelUrl: b })
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  stage.bus.emit('stage_sync', { modelUrl: b })
  await delivered()
  assert.equal(host.currentModelUrl, a)
  assert.deepEqual(store.getSnapshot().stageModel, { renderedUrl: a, failedUrl: b })

  stage.bus.emit('stage_sync', { modelUrl: a })
  await delivered()
  assert.deepEqual(store.getSnapshot().stageModel, { renderedUrl: a })
  stage.bus.emit('stage_sync', { modelUrl: b })
  await delivered()
  assert.equal(store.getSnapshot().stageModel?.failedUrl, b)

  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  host.load = async url => { await hold; return load(url) }
  stage.bus.emit('stage_sync', { modelUrl: b })
  await delivered()
  assert.deepEqual(store.getSnapshot().stageModel, { renderedUrl: a })
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  finish()
  await delivered()
  assert.deepEqual(store.getSnapshot().stageModel, { renderedUrl: b })
  assert.equal(store.getSnapshot().modelAck, null)
  stage.bus.emit('stage_sync', { modelUrl: a })
  await delivered()
  assert.equal(store.getSnapshot().kernelModelUrl, b)
  assert.equal(store.getSnapshot().stageModel?.renderedUrl, a)
  control.bus.emit('stage_sync', { modelUrl: a })
  assert.equal(store.getSnapshot().kernelModelUrl, a)
  assert.equal(writes.length, 0)
  const peer = new BroadcastChannel(channelName)
  t.after(() => peer.close())
  peer.postMessage({ type: 'stage_model', value: { renderedUrl: '/bad' } })
  await delivered()
  assert.equal(store.getSnapshot().stageModel?.renderedUrl, a)
})

test('a delayed gesture remains a local preference when the console is offline', async t => {
  const { control, stage, snapshot, cached, writes, expectBoth } = pair(t)
  snapshot({ modelUrl: b, viewport: viewport(7) })
  await setImmediate()
  control.connected = false
  control.bus.emit('connection', { connected: false, operator: true })
  // The preview travels on the same channel after the gesture.
  const delivered = new Promise<void>(resolve => control.bus.on('stage_preview', () => resolve()))
  stage.bus.emit('viewport', { modelId: a, ...viewport(88) })
  stage.bus.emit('stage_preview', {
    width: 1, height: 1, modelId: b, image: 'data:image/webp;base64,AAAA', viewport: viewport(7),
  })
  await delivered
  expectBoth(b, 7)
  assert.equal(cached(a), 88)
  assert.equal(writes.length, 0)
})

test('desktop bootstrap does not consume the first server snapshot', async t => {
  const { control, stage, display, cached, writes } = pair(t)
  const mounted = new Promise<void>(resolve => stage.bus.on('load_model', () => resolve()))
  control.bus.emit('load_model', { url: a })
  await mounted
  assert.equal(display.hasStageSnapshot, false)
  stage.bus.emit('stage_sync', { modelUrl: a, viewport: viewport(7) })
  assert.equal(display.hasStageSnapshot, true)
  assert.equal(stage.stageState.viewport?.panX, 7)
  assert.equal(cached(a), 7)
  assert.equal(writes.length, 0)
})

test('a reconnected empty stage drops a rejected desktop trial', async t => {
  const { control, stage, snapshot, nextWrite, settle, expectBoth } = pair(t)
  const empty = { modelUrl: '', viewport: viewport(7) }
  snapshot(empty)
  const sent = nextWrite()
  const switching = control.switchModel!(b)
  await sent
  stage.bus.emit('connection', { connected: false, operator: false })
  stage.bus.emit('connection', { connected: true, operator: false })
  stage.bus.emit('stage_sync', empty)
  settle(0, false)
  assert.equal((await switching).ok, false)
  expectBoth('', 7)
})

test('desktop retry fields cannot overwrite a newer snapshot of the same model', async t => {
  const { control, stage, snapshot, nextWrite, settle, expectBoth } = pair(t)
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await setImmediate()
  const sent = nextWrite()
  const switching = control.switchModel!(a)
  await sent // The trial fields are posted but have not crossed the channel yet.
  const newer = { modelUrl: a, viewport: viewport(30), calibration: { ...defaultCalibration(a), noiseFloor: 0.43 } }
  stage.bus.emit('stage_sync', newer)
  settle(0, false)
  assert.equal((await switching).ok, false)
  control.bus.emit('stage_sync', newer)
  expectBoth(a, 30)
  assert.equal(stage.cfg.noiseFloor, newer.calibration.noiseFloor)
})

test('a rejected field during a same-model retry cannot suppress a failed model rollback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { control, host, snapshot, nextWrite, settle } = pair(t)
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await setImmediate()
  const sent = nextWrite()
  const switching = control.switchModel!(a)
  await sent
  control.bus.emit('viewport', { ...viewport(88), modelId: a })
  t.mock.timers.tick(80)
  settle(1, false)
  assert.equal(control.stageState.viewport?.panX, 7)
  host.load = async () => false
  settle(0, false)
  assert.match((await switching).message, /原模型恢复失败/)
})

test('a desktop trial cannot interrupt the authoritative download and can retry afterwards', async t => {
  const { control, host, snapshot, nextWrite, writes, settle, expectBoth } = pair(t)
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await setImmediate()
  const c = '/models/c/c.model3.json'
  const load = host.load
  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  let interrupted = false
  host.load = async url => {
    if (url !== c) { interrupted = true; return false }
    await hold
    return !interrupted && load(c)
  }
  snapshot({ modelUrl: c, viewport: viewport(33) })
  const trial = await control.switchModel!(b)
  finish()
  await setImmediate()
  expectBoth(c, 33)
  assert.equal(trial.ok, false)
  assert.match(trial.message, /稍后重试/)
  assert.equal(writes.length, 0)
  host.load = load
  const sent = nextWrite()
  const retry = control.switchModel!(b)
  await sent
  settle(0, true)
  assert.ok((await retry).ok)
  expectBoth(b, 0)
})

test('disconnect settles a pending model switch and disables the old ACK', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { control, snapshot, nextWrite, writes, expectBoth } = pair(t)
  snapshot({ modelUrl: a, viewport: viewport(7) })
  await setImmediate()
  const sent = nextWrite()
  const result = control.switchModel!(b)
  await sent
  control.bus.emit('connection', { connected: false, operator: true })
  control.bus.emit('ack', { requestId: writes[0].requestId, ok: true, message: 'late', revision: 1 })
  assert.equal((await result).ok, false)
  expectBoth(a, 7)
  assert.equal(writes.length, 1)
})

for (const actual of [a, b, null]) {
  test(`desktop rollback reply lost, renderer reports ${actual ?? 'nothing'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { control, operator, display, channelName, settle, nextWrite, writes } = pair(t)
    display.close()
    const peer = new BroadcastChannel(channelName)
    t.after(() => peer.close())
    const attempts = new EventEmitter()
    peer.onmessage = ({ data }) => {
      if (data.type === 'try_load_model' && data.url === a) attempts.emit('rollingBack')
      if (data.type === 'inspect_model') attempts.emit('inspecting')
      const renderedUrl = data.type === 'try_load_model' && data.url === b ? b :
        data.type === 'inspect_model' ? actual : null
      if (renderedUrl) peer.postMessage({ type: 'load_model_result', requestId: data.requestId, ok: true, renderedUrl })
    }
    control.bus.emit('stage_sync', { modelUrl: a, viewport: viewport(7) })
    const sent = nextWrite()
    const result = control.switchModel!(b)
    await sent
    const started = once(attempts, 'rollingBack')
    settle(0, false)
    await started
    const checking = once(attempts, 'inspecting')
    t.mock.timers.tick(timing.modelLoadMs + 1000)
    await checking
    assert.equal(operator.activeModelUrl, b)
    if (!actual) t.mock.timers.tick(1500)
    const response = await result
    assert.equal(response.ok, false)
    assert.deepEqual(control.stageModel, actual ? { renderedUrl: actual } : null)
    assert.equal(response.message.includes('原模型恢复失败'), actual !== a)
    assert.equal(operator.activeModelUrl, actual === a ? a : b)
    assert.equal(control.stageState.viewport?.panX, actual === a ? 7 : 0)
    assert.equal(writes.length, 1)
  })
}
