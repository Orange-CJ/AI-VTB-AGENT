import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ClientFrame, type Payload, type ServerPayloads } from '../contracts/index'
import { Window } from '../server/Window'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig } from './fixtures'

test('B2 missing saved voice must not block mood or unrelated settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-review-settings-'))
  try {
    for (const voices of [['bench'], []]) {
      const events: any[] = []
      const c = new TurnCoordinator({
        config: makeDummyConfig(), runtimeDirectory: dir, metrics: new Metrics(),
        context: new ContextManager(async () => ''), tts: {} as any, device: {} as any,
        voices, initialSettings: { ...baseSettings, voice: 'deleted' }, initialStageState: {},
        shutdownSignal: new AbortController().signal, observe() {}, auditDirectory: null,
      })
      c.attach({ publish: e => events.push(e), updateSettings() {}, updateStageState() {} }, {} as any)
      await c.handleCommand({ type: 'MOOD_SET', op: 'write', requestId: 'm', revision: 0, mood_baseline: { valence: 0, arousal: 0 } })
      assert.equal(events.at(-1).ok, true)
      await c.handleCommand({ type: 'SETTINGS_SET', requestId: 's', revision: 1, patch: { temperature: 0.5 } })
      assert.equal(events.at(-1).ok, true)
      await c.handleCommand({ type: 'SETTINGS_SET', requestId: 'v', revision: 2, patch: { voice: 'missing' } })
      assert.equal(events.at(-1).ok, false)
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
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

test('TurnCoordinator DANMAKU_SOURCE_SET switches source, persists settings, and preserves state on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-source-switch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const metrics = new Metrics()
  metrics.danmakuSource = 'web'
  const published: Payload<ServerPayloads>[] = []
  let updatedSettings: any = null
  let shouldFail = false
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    switchDanmakuSource: async source => {
      if (shouldFail) throw new Error('port busy')
      metrics.danmakuSource = source
    },
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: next => {
        updatedSettings = next
      },
      updateStageState: () => {},
    },
    {} as Window
  )

  await coordinator.handleCommand({ type: 'DANMAKU_SOURCE_SET', requestId: 'sw-1', source: 'blivechat' })
  assert.equal(updatedSettings?.danmakuSource, 'blivechat')
  assert.equal(updatedSettings?.revision, 1)
  assert.equal(coordinator.currentSettings.danmakuSource, 'blivechat')
  assert.equal(coordinator.currentSettings.revision, 1)
  const { readFile } = await import('node:fs/promises')
  const saved = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
  assert.equal(saved.danmakuSource, 'blivechat')
  assert.equal(saved.revision, 1)
  assert.ok(published.some(e => e.type === 'health' && e.danmakuSource === 'blivechat'))
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'sw-1' && e.ok === true && e.revision === 1))

  shouldFail = true
  await coordinator.handleCommand({ type: 'DANMAKU_SOURCE_SET', requestId: 'sw-2', source: 'web' })
  assert.equal(coordinator.currentSettings.danmakuSource, 'blivechat')
  assert.equal(coordinator.currentSettings.revision, 1)
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'sw-2' && e.ok === false && /port busy/.test(e.message)))
})

test('TurnCoordinator BLIVECHAT_HOST_SET relays action results and handles errors and unsupported mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-cmd-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const makeCoordinator = (controlBlivechatHost?: (action: 'start' | 'stop') => Promise<string>) => {
    const published: Payload<ServerPayloads>[] = []
    const coordinator = new TurnCoordinator({
      config: makeDummyConfig(),
      runtimeDirectory: dir,
      metrics: new Metrics(),
      context: new ContextManager(async () => ''),
      tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
      device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
      voices: ['bench'],
      initialSettings: { ...baseSettings },
      initialStageState: {},
      shutdownSignal: new AbortController().signal,
      observe: () => {},
      auditDirectory: null,
      controlBlivechatHost,
    })
    coordinator.attach(
      {
        publish: event => published.push(event),
        updateSettings: () => {},
        updateStageState: () => {},
      },
      {} as Window
    )
    return { coordinator, published }
  }

  const unsupported = makeCoordinator()
  await unsupported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-0', action: 'start' })
  assert.ok(unsupported.published.some(e => e.type === 'ack' && e.requestId === 'h-0' && e.ok === false))

  const supported = makeCoordinator(async action => {
    if (action === 'stop') throw new Error('external process')
    return '已启动 BliveChat'
  })
  await supported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-1', action: 'start' })
  assert.ok(supported.published.some(e => e.type === 'ack' && e.requestId === 'h-1' && e.ok === true && /已启动/.test(e.message)))
  await supported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-2', action: 'stop' })
  assert.ok(supported.published.some(e => e.type === 'ack' && e.requestId === 'h-2' && e.ok === false && /external process/.test(e.message)))
})

test('TurnCoordinator rejects mutating commands during shutdown and still serves mood reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-control-shutdown-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const frames: Exclude<ClientFrame, { type: 'PONG' }>[] = [
    { type: 'STAGE_SYNC', requestId: 'stage', viewport: { panX: 10, panY: 0, zoom: 1 } },
    { type: 'SETTINGS_SET', requestId: 'settings', revision: 0, patch: { temperature: 0.5 } },
    { type: 'MOOD_SET', requestId: 'mood', op: 'write', revision: 0, mood_baseline: { valence: 0, arousal: 0 } },
    { type: 'DANMAKU_SOURCE_SET', requestId: 'source', source: 'blivechat' },
    { type: 'BLIVECHAT_HOST_SET', requestId: 'host', action: 'start' },
    { type: 'PREVIEW', requestId: 'preview', voice: 'bench' },
  ]
  for (const reason of ['close', 'abort']) {
    const shutdown = new AbortController()
    const published: Payload<ServerPayloads>[] = []
    const coordinator = new TurnCoordinator({
      config: makeDummyConfig(), runtimeDirectory: dir, metrics: new Metrics(),
      context: new ContextManager(async () => ''),
      tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() { assert.fail('unexpected preview') } },
      device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
      voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
      shutdownSignal: shutdown.signal, observe() {}, auditDirectory: null,
      async switchDanmakuSource() { assert.fail('unexpected source switch') },
      async controlBlivechatHost() { assert.fail('unexpected host operation') },
    })
    coordinator.attach({
      publish: event => published.push(event),
      updateSettings() { assert.fail('unexpected settings update') },
      updateStageState() { assert.fail('unexpected stage update') },
    }, {} as Window)
    if (reason === 'close') coordinator.close()
    else shutdown.abort()
    for (const frame of frames) await coordinator.handleCommand(frame)
    assert.deepEqual(published, frames.map(frame => ({
      type: 'ack', requestId: frame.requestId,
      ok: false, revision: 0, message: '服务正在关闭',
    })))
    await coordinator.handleCommand({ type: 'MOOD_SET', requestId: 'read', op: 'read' })
    assert.deepEqual(published.at(-1), { type: 'baseline', revision: 0, mood_baseline: baseSettings.mood_baseline })
  }
  assert.deepEqual(await readdir(dir), [])
})
