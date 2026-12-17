import assert from 'node:assert/strict'
import test from 'node:test'
import { Bus } from '../web/src/bus'
import { defaultCalibration, loadStoredCalibration, loadStoredViewport, saveStoredCalibration, saveStoredViewport } from '../web/src/calibration'
import type { PanelContext } from '../web/src/panels/shared'
import { createStageController } from '../web/src/stageController'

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
