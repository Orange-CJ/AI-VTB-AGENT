import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { MemorySnapshotPayload } from '../contracts/index'
import { formatSummary } from '../contracts/summary'
import { Bus } from '../web/src/bus'
import { TelemetryStore } from '../web/src/state/telemetryStore'
import { ModelStore, RoutingStore } from '../web/src/state/panelStores'
import { MemoryStore } from '../web/src/state/memoryStore'
import type { PanelContext } from '../web/src/panels/shared'
import { defaultCalibration } from '../web/src/calibration'
import { baseSettings } from './fixtures'

function setupTelemetry(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const bus = new Bus()
  const store = new TelemetryStore(bus, 'neutral')
  t.after(() => store.dispose())
  return {
    bus,
    store,
    width: () => `${store.getSnapshot().rmsPct}%`,
    tick: (ms: number) => {
      now += ms
      t.mock.timers.tick(ms)
    },
    envelope: (id: string, rms = 0.1) =>
      bus.emit('envelope', {
        id,
        frames: [rms],
        hopMs: 20,
        ts: 0,
        latencyMs: 0,
      }),
    end: (id: string, delay: number) => bus.emit('speech_end', { id, ts: 0, at: now + delay }),
  }
}

test('TelemetryStore clears at the buffered speech end, including overdue ends', t => {
  const s = setupTelemetry(t)
  s.envelope('one')
  s.end('one', 40)
  s.tick(39)
  assert.equal(s.width(), '60%')
  s.tick(1)
  assert.equal(s.width(), '0%')
  s.envelope('two')
  s.end('two', -1)
  assert.equal(s.width(), '0%')
})

test('TelemetryStore new envelope cancels the previous turn end and decay', t => {
  const s = setupTelemetry(t)
  s.envelope('old')
  s.end('old', 40)
  s.tick(20)
  s.envelope('new', 0.15)
  s.tick(240)
  assert.equal(s.width(), '90%')
  s.tick(20)
  assert.equal(s.width(), '0%')
})

for (const delay of [-1, 40]) {
  test(`TelemetryStore ignores a late old speech end (${delay} ms) after a new envelope`, t => {
    const s = setupTelemetry(t)
    s.envelope('old')
    s.envelope('new', 0.15)
    s.end('old', delay)
    s.tick(40)
    assert.equal(s.width(), '90%')
    s.end('new', 40)
    s.tick(40)
    assert.equal(s.width(), '0%')
  })
}

test('TelemetryStore decay does not preempt a scheduled speech end', t => {
  const s = setupTelemetry(t)
  s.envelope('one')
  s.tick(240)
  s.end('one', 40)
  s.tick(39)
  assert.equal(s.width(), '60%')
  s.tick(1)
  assert.equal(s.width(), '0%')
})

for (const event of ['BARGE_IN', 'disconnect'] as const) {
  test(`TelemetryStore ${event} clears both timers before the next turn`, t => {
    const s = setupTelemetry(t)
    s.envelope('old')
    s.end('old', 40)
    if (event === 'BARGE_IN') s.bus.emit('BARGE_IN', { id: 'old', reason: 'operator' })
    else s.bus.emit('connection', { connected: false, operator: false })
    assert.equal(s.width(), '0%')
    s.tick(20)
    s.envelope('new', 0.15)
    s.tick(240)
    assert.equal(s.width(), '90%')
  })
}

test('TelemetryStore silence clears the meter without leaving its decay armed', t => {
  const s = setupTelemetry(t)
  s.envelope('one')
  s.envelope('one', 0)
  assert.equal(s.width(), '0%')
  s.tick(260)
  assert.equal(s.width(), '0%')
})

test('TelemetryStore an old end cannot replace the new turn end timer', t => {
  const s = setupTelemetry(t)
  s.envelope('old')
  s.envelope('new')
  s.end('new', 40)
  s.end('old', 100)
  s.tick(40)
  assert.equal(s.width(), '0%')
})

test('TelemetryStore a late old interrupt leaves the new turn meter running', t => {
  const s = setupTelemetry(t)
  s.envelope('old')
  s.envelope('new', 0.15)
  s.bus.emit('BARGE_IN', { id: 'old', reason: 'operator' })
  s.tick(40)
  assert.equal(s.width(), '90%')
})

test('ModelStore keeps draft, saved target and host load result separate', async t => {
  const bus = new Bus()
  const initialUrl = '/models/initial/initial.model3.json'
  const draftUrl = '/models/draft/draft.model3.json'
  const nextUrl = '/models/next/next.model3.json'
  const failed = Promise.resolve({ ok: false, message: '模型加载超时', loadFailed: true })
  const ctx: PanelContext = {
    bus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: defaultCalibration(initialUrl),
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: { modelUrl: initialUrl },
    connected: true,
    switchModel: () => failed,
  }
  const store = new ModelStore(ctx)
  t.after(() => store.dispose())

  store.setModelUrl(` ${draftUrl} `)
  store.loadModel()
  await failed
  bus.emit('stage_sync', { modelUrl: initialUrl })
  bus.emit('load_model', { url: nextUrl })
  assert.equal(store.getSnapshot().modelUrl, ` ${draftUrl} `)

  bus.emit('stage_sync', { modelUrl: draftUrl })
  assert.equal(store.getSnapshot().modelUrl, draftUrl)
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  assert.equal(store.getSnapshot().kernelModelUrl, draftUrl)
  assert.equal(store.getSnapshot().stageModel, null)
  bus.emit('stage_model', { renderedUrl: initialUrl, failedUrl: draftUrl })
  assert.equal(store.getSnapshot().modelAck?.tone, 'err')
  bus.emit('stage_model', { renderedUrl: draftUrl })
  assert.equal(store.getSnapshot().modelAck, null)
  bus.emit('stage_sync', { modelUrl: nextUrl })
  assert.equal(store.getSnapshot().modelUrl, nextUrl)
  assert.equal(store.getSnapshot().stageModel?.renderedUrl, draftUrl)

  const loaded = Promise.resolve({ ok: true, message: '模型已加载' })
  ctx.switchModel = () => loaded
  store.setModelUrl(draftUrl)
  store.loadModel()
  await loaded
  bus.emit('stage_sync', { modelUrl: initialUrl })
  assert.equal(store.getSnapshot().modelUrl, initialUrl)
  assert.equal(store.getSnapshot().modelAck, null)

  // A host report can arrive before the control socket. It cannot confirm persistence.
  ctx.switchModel = async () => ({ ok: false, message: '舞台状态写入失败' })
  store.setModelUrl(draftUrl)
  store.loadModel()
  await Promise.resolve()
  bus.emit('stage_model', { renderedUrl: draftUrl })
  assert.equal(store.getSnapshot().modelAck?.text, '舞台状态写入失败')
  bus.emit('stage_sync', { modelUrl: draftUrl })
  bus.emit('stage_model', null)
  bus.emit('stage_model', { renderedUrl: draftUrl })
  assert.equal(store.getSnapshot().modelAck?.text, '舞台状态写入失败')

  ctx.switchModel = () => loaded
  for (const editAgain of [true, false]) {
    store.setModelUrl(draftUrl)
    store.loadModel()
    if (editAgain) {
      store.setModelUrl(nextUrl)
      store.setModelUrl(draftUrl)
    }
    bus.emit('stage_sync', { modelUrl: draftUrl })
    bus.emit('stage_sync', { modelUrl: nextUrl })
    await loaded
    assert.equal(store.getSnapshot().modelUrl, editAgain ? draftUrl : nextUrl)
    assert.equal(store.getSnapshot().modelAck, null)
    assert.equal(store.getSnapshot().loadingModel, false)
  }
})

test('ModelStore preserves persona draft on failed ack and enforces Unicode code point limit', t => {
  const bus = new Bus()
  const sent: unknown[] = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: unknown) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings, persona: '初始人设' },
      tuning: {} as any,
      models: ['test'],
      voices: ['bench'],
    },
    stageState: {},
    connected: true,
  }
  const store = new ModelStore(ctx)
  t.after(() => store.dispose())

  store.setPersona('未保存人设草稿')

  // Unrelated failed ack does not clear dirty persona draft
  bus.emit('ack', { requestId: 'unrelated-req', ok: false, revision: 0, message: 'err' })
  assert.equal(store.getSnapshot().persona, '未保存人设草稿')

  // Saving persona and failing also preserves the draft for editing
  store.savePersona()
  const sentFrame = sent.at(-1) as { requestId: string }
  bus.emit('ack', { requestId: sentFrame.requestId, ok: false, revision: 0, message: 'err' })
  assert.equal(store.getSnapshot().persona, '未保存人设草稿')

  // Saving draft A, then typing draft B before settings(A) + ack(ok:true) arrive preserves draft B
  store.setPersona('草稿A')
  store.savePersona()
  const reqA = sent.at(-1) as { requestId: string }
  store.setPersona('草稿B')
  const countInFlight = sent.length
  store.savePersona()
  assert.equal(sent.length, countInFlight)
  ctx.confirmed = { ...ctx.confirmed!, settings: { ...ctx.confirmed!.settings, persona: '草稿A', revision: 1 } }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: reqA.requestId, ok: true, revision: 1, message: 'ok' })
  assert.equal(store.getSnapshot().persona, '草稿B')

  // Saving draft B without further edits clears dirty state so subsequent server push updates textarea
  store.savePersona()
  const reqB = sent.at(-1) as { requestId: string }
  ctx.confirmed = { ...ctx.confirmed!, settings: { ...ctx.confirmed!.settings, persona: '草稿B', revision: 2 } }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: reqB.requestId, ok: true, revision: 2, message: 'ok' })
  ctx.confirmed = { ...ctx.confirmed!, settings: { ...ctx.confirmed!.settings, persona: '服务端新值', revision: 3 } }
  bus.emit('settings', ctx.confirmed)
  assert.equal(store.getSnapshot().persona, '服务端新值')

  // Unicode code point limit allows 3000 surrogate-pair emoji and trims 3001st
  store.setPersona('😀'.repeat(3005))
  assert.equal(Array.from(store.getSnapshot().persona).length, 3000)
})

test('TelemetryStore shows danmakuSource label on health badges', t => {
  const bus = new Bus()
  const store = new TelemetryStore(bus, 'neutral')
  t.after(() => store.dispose())

  bus.emit('health', { ok: false, status: 'degraded', faults: ['bili_down'], danmakuSource: 'blivechat' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(身份码) 待机')
  bus.emit('health', { ok: true, status: 'ready', faults: [], danmakuSource: 'blivechat' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(身份码) 在线')
  bus.emit('health', { ok: true, status: 'ready', faults: [], danmakuSource: 'web' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(Web) 在线')
  bus.emit('health', { ok: true, status: 'ready', faults: [], danmakuSource: 'replay' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(回放) 在线')
  const ready = { ok: true, status: 'ready' as const, faults: [] }
  bus.emit('health', { ...ready, danmakuSource: 'web', danmakuState: 'disabled' })
  assert.deepEqual(store.getSnapshot().danmaku, { label: '弹幕(Web) 未配置房间', tone: 'muted' })
  bus.emit('health', { ...ready, danmakuSource: 'replay', danmakuState: 'replay' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(回放) 回放中')
  bus.emit('health', { ...ready, danmakuSource: 'replay', danmakuState: 'ended' })
  assert.deepEqual(store.getSnapshot().danmaku, { label: '弹幕(回放) 读取完毕', tone: 'muted' })
  bus.emit('health', { ok: false, status: 'degraded', faults: ['bili_down'], danmakuSource: 'replay', danmakuState: 'offline' })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕(回放) 读取失败')
  bus.emit('health', { ok: false, status: 'degraded', faults: ['bili_down'] })
  assert.equal(store.getSnapshot().danmaku.label, '弹幕 待机')
})

test('host settings broadcasts and stale save acknowledgements preserve panel drafts', t => {
  const bus = new Bus()
  const sent: { requestId: string; patch?: Record<string, unknown> }[] = []
  const ctx: PanelContext = {
    bus,
    client: { send: (f: { requestId: string }) => sent.push(f) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    connected: true,
    stageState: {},
    confirmed: { settings: baseSettings, tuning: {} as any, models: [], voices: ['bench', 'alt'] },
  }
  const model = new ModelStore(ctx)
  const routing = new RoutingStore(ctx)
  t.after(() => {
    model.dispose()
    routing.dispose()
  })

  model.setValence(-0.4)
  model.setArousal(0.8)
  routing.setTemperature(1.2)
  routing.setTopP(0.5)
  routing.setVoice('alt')
  routing.setIdleEnabled(true)
  routing.setIdleInterval(180)
  routing.setStreamInfo('streamTopic', '老街散步')
  routing.setStreamInfo('streamActivity', '看图\t猜地名')

  model.saveMood()
  routing.saveSampling()
  routing.saveIdle()
  assert.deepEqual(sent.at(-1)?.patch, {
    idleTalkEnabled: true, idleTalkIntervalSec: 180, streamTopic: '老街散步', streamActivity: '看图 猜地名',
  })

  model.setValence(-0.5)
  routing.setTemperature(1.4)
  routing.setIdleInterval(240)
  routing.setStreamInfo('streamTopic', '新主题')

  ctx.confirmed = {
    ...ctx.confirmed!,
    blivechatHost: { state: 'starting', available: true, managed: true, pid: null, url: null },
  }
  bus.emit('settings', ctx.confirmed)
  for (const { requestId } of sent) bus.emit('ack', { requestId, ok: false, revision: 0, message: '冲突' })

  assert.deepEqual(
    [
      model.getSnapshot().valence,
      model.getSnapshot().arousal,
      routing.getSnapshot().temperature,
      routing.getSnapshot().topP,
      routing.getSnapshot().idleInterval,
    ],
    [-0.5, 0.8, 1.4, 0.5, 240]
  )
  assert.equal(routing.getSnapshot().voice, 'alt')
  assert.equal(routing.getSnapshot().idleEnabled, true)
  assert.equal(routing.getSnapshot().streamTopic, '新主题')

  model.saveMood()
  bus.emit('ack', { requestId: sent.at(-1)!.requestId, ok: false, revision: 0, message: '冲突' })
  routing.saveSampling()
  bus.emit('ack', { requestId: sent.at(-1)!.requestId, ok: false, revision: 0, message: '冲突' })
  routing.saveIdle()
  bus.emit('ack', { requestId: sent.at(-1)!.requestId, ok: false, revision: 0, message: '冲突' })

  assert.deepEqual(
    [
      model.getSnapshot().valence,
      model.getSnapshot().arousal,
      routing.getSnapshot().temperature,
      routing.getSnapshot().topP,
      routing.getSnapshot().idleInterval,
    ],
    [0.1, 0.2, 0.7, 0.95, 75]
  )

  routing.setTemperature(1.2)
  ctx.confirmed = { ...ctx.confirmed!, settings: { ...baseSettings, revision: 1, voice: 'alt', top_p: 0.6 } }
  bus.emit('settings', ctx.confirmed)
  routing.saveSampling()
  assert.equal(routing.getSnapshot().voice, 'alt')
  assert.equal(routing.getSnapshot().topP, 0.6)

  routing.setTopP(0.5)
  const count = sent.length
  routing.saveSampling()
  assert.equal(sent.length, count)
  assert.deepEqual(sent.at(-1), {
    type: 'SETTINGS_SET',
    requestId: sent.at(-1)!.requestId,
    revision: 1,
    patch: { temperature: 1.2 },
  })
  bus.emit('ack', { requestId: sent.at(-1)!.requestId, revision: 2, message: 'ok', ok: true })
  assert.equal(routing.getSnapshot().topP, 0.5)

  routing.saveSampling()
  const stale = sent.at(-1)!.requestId
  routing.setVoice('bench')
  ctx.confirmed = { ...ctx.confirmed, voices: ['alt'], settings: { ...ctx.confirmed.settings, revision: 3 } }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: stale, revision: 3, message: 'revision 冲突', ok: false })
  assert.equal(routing.getSnapshot().topP, 0.5)

  routing.saveSampling()
  assert.deepEqual(sent.at(-1), {
    type: 'SETTINGS_SET',
    requestId: sent.at(-1)!.requestId,
    revision: 3,
    patch: { top_p: 0.5 },
  })
})

test('RoutingStore accepts Astra issue and running model changes without a settings revision', t => {
  const bus = new Bus()
  const store = new RoutingStore({ bus, connected: true, confirmed: null } as PanelContext)
  t.after(() => store.dispose())
  const astra = { state: 'fallback', login: 'stored', runningModel: 'one', enabled: true, model: 'one', issue: '', revision: 0 } as const
  const status = { llm: 'idle' as const, failures: 0, cooldownMs: 0, lastReplyAt: null, current: null,
    waiting: [], recentPaid: [], paused: false, busy: false, astra }
  bus.emit('operator_status', status)
  const initial = store.getSnapshot()
  bus.emit('operator_status', { ...status, astra: { ...astra } })
  assert.equal(store.getSnapshot(), initial)
  const issue = { ...astra, issue: 'login' }
  bus.emit('operator_status', { ...status, astra: issue })
  assert.equal(store.getSnapshot().astra?.issue, 'login')
  bus.emit('operator_status', { ...status, astra: { ...issue, runningModel: 'two' } })
  assert.equal(store.getSnapshot().astra?.runningModel, 'two')
  bus.emit('operator_status', { ...status, astra: { ...issue, runningModel: 'two', login: 'waiting' } })
  assert.equal(store.getSnapshot().astra?.login, 'waiting')
})

test('RoutingStore hot-switches danmaku source and respects availability', t => {
  const bus = new Bus()
  const sent: Array<Record<string, unknown>> = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: Record<string, unknown>) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings },
      tuning: {} as any,
      models: ['deepseek-flash'],
      voices: ['bench'],
      danmakuSource: 'web',
      blivechatAvailable: false,
    },
    stageState: {},
    connected: true,
  }
  const store = new RoutingStore(ctx)
  t.after(() => store.dispose())

  assert.equal(store.getSnapshot().webDisabled, true)
  assert.equal(store.getSnapshot().bliveDisabled, true)

  ctx.confirmed = { ...ctx.confirmed!, blivechatAvailable: true }
  bus.emit('settings', ctx.confirmed)
  assert.equal(store.getSnapshot().webDisabled, true)
  assert.equal(store.getSnapshot().bliveDisabled, false)

  ctx.connected = false
  const lastSettings = ctx.confirmed
  ctx.confirmed = null
  bus.emit('connection', { connected: false, operator: true })
  store.switchSource('blivechat')
  assert.equal(sent.length, 0)
  assert.equal(store.getSnapshot().bliveDisabled, true)

  ctx.connected = true
  bus.emit('connection', { connected: true, operator: true })
  assert.equal(store.getSnapshot().previewDisabled, true)
  store.previewVoice()
  assert.equal(store.getSnapshot().bliveDisabled, true)
  store.switchSource('blivechat')
  assert.equal(sent.length, 0)

  ctx.confirmed = lastSettings
  bus.emit('settings', lastSettings)
  assert.equal(store.getSnapshot().bliveDisabled, false)
  store.switchSource('blivechat')
  const frame = sent.at(-1)!
  assert.equal(frame.type, 'DANMAKU_SOURCE_SET')
  assert.equal(frame.source, 'blivechat')
  assert.equal(store.getSnapshot().webDisabled, true)
  assert.equal(store.getSnapshot().bliveDisabled, true)

  ctx.confirmed = { ...ctx.confirmed!, danmakuSource: 'blivechat' }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: String(frame.requestId), ok: true, revision: 0, message: '已切换' })
  assert.equal(store.getSnapshot().webDisabled, false)
  assert.equal(store.getSnapshot().bliveDisabled, true)
  assert.equal(store.getSnapshot().activeSource, 'blivechat')
})

test('RoutingStore controls local BliveChat host process and opens web page safely', t => {
  const opened: unknown[][] = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { open: (...args: unknown[]) => opened.push(args) },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })

  const bus = new Bus()
  const sent: Array<Record<string, unknown>> = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: Record<string, unknown>) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings },
      tuning: {} as any,
      models: ['deepseek-flash'],
      voices: ['bench'],
      danmakuSource: 'blivechat',
      blivechatAvailable: true,
      blivechatHost: {
        available: true,
        state: 'stopped',
        url: 'http://127.0.0.1:12450',
        managed: false,
        pid: null,
      },
    },
    stageState: {},
    connected: true,
  }
  const store = new RoutingStore(ctx)
  t.after(() => store.dispose())

  assert.equal(store.getSnapshot().startBliveDisabled, false)
  assert.equal(store.getSnapshot().stopBliveDisabled, true)
  assert.equal(store.getSnapshot().openBliveDisabled, true)

  store.controlHost('start')
  const startReq = sent.at(-1)!
  assert.equal(startReq.type, 'BLIVECHAT_HOST_SET')
  assert.equal(startReq.action, 'start')
  assert.equal(store.getSnapshot().startBliveDisabled, true)

  ctx.confirmed = {
    ...ctx.confirmed!,
    blivechatHost: {
      available: true,
      state: 'running',
      url: 'http://127.0.0.1:12450',
      managed: true,
      pid: 7777,
    },
  }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: String(startReq.requestId), ok: true, revision: 0, message: '已启动' })
  assert.equal(store.getSnapshot().startBliveDisabled, true)
  assert.equal(store.getSnapshot().stopBliveDisabled, false)
  assert.equal(store.getSnapshot().openBliveDisabled, false)

  store.openBlivePage()
  assert.deepEqual(opened, [['http://127.0.0.1:12450', '_blank', 'noopener,noreferrer']])

  store.controlHost('stop')
  const stopReq = sent.at(-1)!
  assert.equal(stopReq.type, 'BLIVECHAT_HOST_SET')
  assert.equal(stopReq.action, 'stop')
  assert.equal(store.getSnapshot().stopBliveDisabled, true)

  ctx.confirmed = {
    ...ctx.confirmed!,
    blivechatHost: {
      available: true,
      state: 'external',
      url: 'http://127.0.0.1:12450',
      managed: false,
      pid: null,
    },
  }
  bus.emit('settings', ctx.confirmed)
  bus.emit('ack', { requestId: String(stopReq.requestId), ok: false, revision: 0, message: '外部实例' })
  assert.equal(store.getSnapshot().startBliveDisabled, true)
  assert.equal(store.getSnapshot().stopBliveDisabled, true)
  assert.equal(store.getSnapshot().openBliveDisabled, false)

  bus.emit('settings', ctx.confirmed)
  assert.match(store.getSnapshot().hostAck!.text, /外部实例/)

  ctx.confirmed = { ...ctx.confirmed, danmakuSource: 'web',
    blivechatHost: { ...ctx.confirmed.blivechatHost!, state: 'stopped' } }
  bus.emit('settings', ctx.confirmed)
  store.switchSource('blivechat')
  store.controlHost('start')
  const before = ctx.confirmed
  ctx.connected = false
  ctx.confirmed = null
  bus.emit('connection', { connected: false, operator: true })
  ctx.connected = true
  bus.emit('connection', { connected: true, operator: true })
  assert.match(store.getSnapshot().hostAck!.text, /等待内核同步/)
  assert.match(store.getSnapshot().sourceAck!.text, /等待内核同步/)
  ctx.confirmed = { ...before, danmakuSource: 'blivechat',
    blivechatHost: { ...before.blivechatHost!, state: 'running', managed: true, pid: 7777 } }
  bus.emit('settings', ctx.confirmed)
  assert.equal(store.getSnapshot().hostState, 'running')
  assert.equal(store.getSnapshot().activeSource, 'blivechat')
  assert.equal(store.getSnapshot().hostAck, null)
  assert.equal(store.getSnapshot().sourceAck, null)
})

test('RoutingStore refuses credentialed, non-local and non-root BliveChat URLs', t => {
  const opened: unknown[][] = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { open: (...args: unknown[]) => opened.push(args) },
  })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window') })

  const bus = new Bus()
  const settings = {
    settings: baseSettings,
    tuning: {} as any,
    models: [],
    voices: ['bench'],
  }
  const ctx: PanelContext = {
    bus,
    client: { send() {} } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: null,
    stageState: {},
    connected: true,
  }
  const store = new RoutingStore(ctx)
  t.after(() => store.dispose())

  for (const url of [
    'http://user:pass@127.0.0.1:12450',
    'http://example.com:12450/',
    'http://localhost:12450/admin',
  ]) {
    ctx.confirmed = {
      ...settings,
      blivechatHost: { available: true, state: 'running', url, managed: true, pid: 7777 },
    }
    bus.emit('settings', ctx.confirmed)
    assert.equal(store.getSnapshot().openBliveDisabled, true, url)
    store.openBlivePage()
  }
  assert.deepEqual(opened, [])
})

test('RoutingStore previewVoice tracks selected voice availability and ModelStore ack keeps save buttons synced', t => {
  const bus = new Bus()
  const sent: Array<{ requestId: string }> = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: { requestId: string }) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings, voice: 'removed-voice' },
      tuning: {} as any,
      models: [],
      voices: ['bench', 'alt'],
    },
    stageState: {},
    connected: true,
  }
  const routing = new RoutingStore(ctx)
  const model = new ModelStore(ctx)
  t.after(() => {
    routing.dispose()
    model.dispose()
  })

  assert.equal(routing.getSnapshot().previewDisabled, true)
  routing.setVoice('alt')
  assert.equal(routing.getSnapshot().previewDisabled, false)

  model.savePersona()
  const personaReq = sent.at(-1)!.requestId
  model.saveMood()
  const moodReq = sent.at(-1)!.requestId
  ctx.confirmed = null
  bus.emit('ack', { requestId: personaReq, ok: false, revision: 0, message: 'err' })
  bus.emit('ack', { requestId: moodReq, ok: false, revision: 0, message: 'err' })
  assert.equal(model.getSnapshot().savePersonaDisabled, true)
  assert.equal(model.getSnapshot().saveMoodDisabled, true)
})

function setupMemory(t: TestContext) {
  const bus = new Bus()
  const sent: Array<Record<string, unknown>> = []
  const ctx: PanelContext = {
    bus,
    client: { send: (frame: Record<string, unknown>) => sent.push(frame) } as unknown as PanelContext['client'],
    cfg: defaultCalibration('test'),
    frames: {} as PanelContext['frames'],
    confirmed: {
      settings: { ...baseSettings, viewerProfilesEnabled: false },
      tuning: {} as any,
      models: ['deepseek-flash'],
      voices: ['bench'],
    },
    stageState: {},
    connected: true,
  }
  const store = new MemoryStore(ctx)
  t.after(() => store.dispose())
  return { bus, ctx, sent, store }
}

const memorySnapshot: MemorySnapshotPayload = {
  version: 1,
  counts: {
    historyCount: 2,
    historyLimit: 8,
    pendingCount: 1,
    activeBatchCount: 0,
    summaryBatchSize: 8,
    summaryChars: 4,
    summaryLimit: 200,
    summarizing: false,
    summaryFailures: 0,
    droppedSummaryPairs: 0,
    profileCount: 1,
    profileLimit: 512,
    revokedCount: 0,
    revokedLimit: 2048,
  },
  viewerProfilesEnabled: false,
  viewerProfileTtlDays: 30,
  summary: '旧摘要',
  summarizedEventCount: 1,
  hasUnattributedSummary: false,
  pairs: [],
  profiles: [],
}

test('MemoryStore edits a full layered summary without clipping or saving an oversized section', t => {
  const { bus, sent, store } = setupMemory(t)
  const parts = { facts: '🐋'.repeat(180), plans: '约'.repeat(140), recent: '事' }
  const summary = formatSummary(parts)
  store.setActive(true)
  bus.emit('memory_snapshot', { ...memorySnapshot, summary })
  store.startEditSummary()
  assert.deepEqual(store.getSnapshot().summaryDraft, parts)
  const before = sent.length
  for (const draft of [{ ...parts, facts: parts.facts + '满' },
    { ...parts, facts: '甲\n【未完成约定】乙' }, { ...parts, plans: '原约定\n【近期剧情】丙' }]) {
    store.setSummaryDraft(draft)
    assert.deepEqual(store.getSnapshot().summaryDraft, draft)
    store.saveSummaryDraft()
    assert.equal(sent.length, before)
  }
  const edited = { ...parts, recent: '信已寄出' }
  store.setSummaryDraft(edited)
  store.saveSummaryDraft()
  assert.equal(sent.at(-1)?.baseSummary, summary)
  assert.equal(sent.at(-1)?.summary, formatSummary(edited))
})

test('MemoryStore fetches on demand, debounces dirty refreshes, clips summary draft, and toggles viewerProfilesEnabled', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, sent, store } = setupMemory(t)
  const { counts } = memorySnapshot

  // Inactive tab receives memory_dirty counts without spamming MEMORY_READ
  bus.emit('memory_dirty', { version: 1, counts, viewerProfilesEnabled: false, viewerProfileTtlDays: 30 })
  assert.equal(sent.length, 0)
  assert.equal(store.getSnapshot().counts?.historyCount, 2)

  // Activating tab triggers MEMORY_READ
  store.setActive(true)
  assert.equal(sent.at(-1)?.type, 'MEMORY_READ')
  bus.emit('memory_snapshot', memorySnapshot)
  assert.equal(store.getSnapshot().summary, '旧摘要')

  // Dirty signal while active triggers debounced refresh after 250ms
  bus.emit('memory_dirty', { version: 2, counts, viewerProfilesEnabled: false, viewerProfileTtlDays: 30 })
  const beforeTick = sent.length
  t.mock.timers.tick(249)
  assert.equal(sent.length, beforeTick)
  t.mock.timers.tick(1)
  assert.equal(sent.at(-1)?.type, 'MEMORY_READ')

  // Summary draft clips at 200 code points and submits MEMORY_OP
  store.startEditSummary()
  store.setSummaryDraft('')
  assert.equal(store.getSnapshot().summaryDraft, '')
  store.setSummaryDraft('猫'.repeat(210))
  assert.equal(store.getSnapshot().summaryDraft, '猫'.repeat(200))
  store.saveSummaryDraft()
  const opFrame = sent.at(-1)!
  assert.equal(opFrame.type, 'MEMORY_OP')
  assert.equal(opFrame.op, 'set_summary')
  assert.equal(opFrame.baseSummary, memorySnapshot.summary)
  bus.emit('ack', { requestId: String(opFrame.requestId), ok: true, revision: 0, message: '长期摘要已更新' })
  assert.equal(store.getSnapshot().editingSummary, false)
  assert.equal(store.getSnapshot().pendingOp, false)

  // Toggling viewerProfilesEnabled sends SETTINGS_SET
  store.toggleViewerProfiles(true)
  const toggleFrame = sent.at(-1)!
  assert.equal(toggleFrame.type, 'SETTINGS_SET')
  assert.deepEqual(toggleFrame.patch, { viewerProfilesEnabled: true })
  bus.emit('ack', { requestId: String(toggleFrame.requestId), ok: true, revision: 1, message: '下一轮起生效' })
  assert.equal(store.getSnapshot().toggleProfilesPending, false)
})

test('MemoryStore settles interrupted writes and ignores old acknowledgements after reconnect', t => {
  const { bus, store } = setupMemory(t)
  const id = store.runOp({ op: 'add_trait', uid: '1001', text: 'test' })!
  store.toggleViewerProfiles(true)
  bus.emit('connection', { connected: false, operator: true })
  assert.equal(store.getSnapshot().ack?.tone, 'err')
  assert.equal(store.getSnapshot().pendingOp, false)
  assert.equal(store.getSnapshot().toggleProfilesPending, false)
  bus.emit('connection', { connected: true, operator: true })
  bus.emit('ack', { requestId: id, ok: true, revision: 1, message: 'late' })
  assert.equal(store.getSnapshot().lastAck, null)
  assert.equal(store.getSnapshot().ack?.tone, 'err')
})

test('MemoryStore closes summary editing only for a successful save of the current draft', t => {
  const { bus, sent, store } = setupMemory(t)
  const ack = (requestId: string, ok: boolean) => bus.emit('ack', { requestId, ok, revision: 0, message: '' })
  bus.emit('memory_snapshot', memorySnapshot)
  store.startEditSummary()
  store.setSummaryDraft('草稿A')
  store.saveSummaryDraft()
  const draftA = String(sent.at(-1)!.requestId)
  store.setSummaryDraft('草稿B')
  ack(draftA, true)
  bus.emit('memory_snapshot', { ...memorySnapshot, summary: '' })
  assert.equal(store.getSnapshot().editingSummary, true)
  assert.equal(store.getSnapshot().summaryDraft, '草稿B')

  const other = store.runOp({ op: 'clear_history' })
  assert.ok(other)
  ack(other, true)
  assert.equal(store.getSnapshot().editingSummary, true)
  assert.deepEqual(store.getSnapshot().lastAck, { requestId: other, ok: true })

  store.saveSummaryDraft()
  assert.equal(sent.at(-1)!.baseSummary, '草稿A')
  const rejected = String(sent.at(-1)!.requestId)
  ack(rejected, false)
  assert.equal(store.getSnapshot().editingSummary, true)
  assert.equal(store.getSnapshot().summaryDraft, '草稿B')
  assert.deepEqual(store.getSnapshot().lastAck, { requestId: rejected, ok: false })

  store.saveSummaryDraft()
  ack(String(sent.at(-1)!.requestId), true)
  assert.equal(store.getSnapshot().editingSummary, false)
})

test('MemoryStore expires profiles without a version change, including exports while hidden', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { bus, store } = setupMemory(t)
  store.setActive(true)
  const profile = { uid: '123', source: 'bili' as const, traits: [], hitCount: 1, lastSeen: 1000, expiresAt: 1100 }
  bus.emit('memory_snapshot', { ...memorySnapshot, profiles: [profile] })
  assert.equal(store.getExportPayload()?.profiles.length, 1)
  t.mock.timers.tick(100)
  assert.equal(store.getSnapshot().profiles.length, 0)
  assert.equal(store.getSnapshot().counts?.profileCount, 0)
  store.setActive(false)
  bus.emit('memory_snapshot', { ...memorySnapshot, profiles: [{ ...profile, expiresAt: 1200 }] })
  t.mock.timers.tick(100)
  assert.deepEqual(store.getExportPayload()?.profiles, [])
  assert.equal(store.getExportPayload()?.counts.profileCount, 0)
})

test('MemoryStore requires a current full snapshot to export after a withdrawal or reconnect', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, ctx, sent, store } = setupMemory(t)
  assert.equal(store.getExportPayload(), null)
  bus.emit('memory_snapshot', memorySnapshot)
  assert.equal(store.getExportPayload()?.summary, '旧摘要')
  store.setActive(true)
  store.refresh()
  const oldRead = String(sent.at(-1)!.requestId)
  const counts = { ...memorySnapshot.counts, historyCount: 1, summaryChars: 0, revokedCount: 1 }
  bus.emit('memory_dirty', {
    version: 2, counts, viewerProfilesEnabled: false, viewerProfileTtlDays: 30,
  })
  assert.equal(store.getSnapshot().canExport, false)
  assert.equal(store.getExportPayload(), null)
  bus.emit('memory_snapshot', { ...memorySnapshot, requestId: oldRead })
  assert.equal(store.getSnapshot().version, 2)
  assert.deepEqual(store.getSnapshot().counts, counts)
  assert.equal(store.getExportPayload(), null)
  t.mock.timers.tick(250)
  assert.equal(sent.length, 2)
  const latest = { ...memorySnapshot, version: 2, counts, summary: '', summarizedEventCount: 0 }
  bus.emit('memory_snapshot', { ...latest, requestId: String(sent[1].requestId) })

  const payload = store.getExportPayload()
  assert.ok(payload)
  assert.deepEqual(payload, { exportedAt: payload.exportedAt, ...latest })

  ctx.connected = false
  bus.emit('connection', { connected: false, operator: true })
  bus.emit('memory_snapshot', memorySnapshot)
  assert.equal(store.getSnapshot().canExport, false)
  assert.equal(store.getExportPayload(), null)

  ctx.connected = true
  bus.emit('connection', { connected: true, operator: true })
  assert.equal(store.getExportPayload(), null)
  assert.equal(sent.length, 3)
  bus.emit('memory_snapshot', { ...latest, version: 0, requestId: String(sent[2].requestId) })
  assert.equal(store.getSnapshot().canExport, true)
  assert.equal(store.getExportPayload()?.version, 0)
})

test('MemoryStore coalesces reads and retries after a 5000ms timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, sent, store } = setupMemory(t)
  store.refresh()
  store.refresh()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'MEMORY_READ')
  assert.equal(store.getSnapshot().loading, true)
  t.mock.timers.tick(4999)
  assert.equal(store.getSnapshot().loading, true)
  t.mock.timers.tick(1)
  assert.equal(store.getSnapshot().loading, false)

  store.refresh()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].type, 'MEMORY_READ')
  bus.emit('memory_snapshot', { ...memorySnapshot, requestId: String(sent[0].requestId) })
  assert.equal(store.getSnapshot().loading, true)
  store.refresh()
  assert.equal(sent.length, 2)
  bus.emit('memory_snapshot', { ...memorySnapshot, requestId: String(sent[1].requestId) })
  assert.equal(store.getSnapshot().loading, false)
})
