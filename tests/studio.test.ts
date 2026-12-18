import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OperatorDiagnostics } from '../contracts/diagnostics'
import { Metrics } from '../server/Metrics'
import { Bus } from '../web/src/bus'
import { FrameStore } from '../web/src/FrameState'
import { defaultCalibration } from '../web/src/calibration'
import { OperatorApp } from '../web/src/components/OperatorApp'
import { createOperatorStores } from '../web/src/operatorEntry'
import { CalibrationPanel } from '../web/src/panels/CalibrationPanel'
import { DiagnosticsPanel, DiagnosticsReadout } from '../web/src/panels/DiagnosticsPanel'
import { MemoryPanel } from '../web/src/panels/MemoryPanel'
import { ModelPanel } from '../web/src/panels/ModelPanel'
import { QueuePanel } from '../web/src/panels/QueuePanel'
import { isPluginSnapshot, PluginCard } from '../web/src/panels/PluginsPanel'
import { pluginViews } from '../web/src/panels/pluginViews'
import { isVoiceStatus, VoiceInputView } from '../web/src/panels/pluginViews/VoiceInputView'
import { RoutingPanel } from '../web/src/panels/RoutingPanel'
import { ThinkingPanel } from '../web/src/panels/ThinkingPanel'
import type { PanelContext } from '../web/src/panels/shared'
import { frameLabel } from '../web/src/panels/ViewportPanel'
import { MemoryStore } from '../web/src/state/memoryStore'
import { TelemetryStore } from '../web/src/state/telemetryStore'
import { isOperatorDiagnostics, isOperatorStatus, watchDiagnostics, type DiagnosticsState } from '../web/src/state/diagnostics'
import { watchOperatorResource } from '../web/src/state/operatorPolling'

test('operator can interrupt before status and handles overlapping queue acknowledgements', t => {
  const bus = new Bus()
  const sent: { type: string; requestId: string; scope?: string }[] = []
  const client = { operator: true, connected: true, send: (frame: typeof sent[number]) => { sent.push(frame) } }
  const store = new TelemetryStore(bus, 'neutral', client as PanelContext['client'])
  t.after(() => store.dispose())
  store.controlQueue({ op: 'pause' })
  store.bargeIn('current')
  assert.deepEqual(sent.map(x => [x.type, x.scope]), [['BARGE_IN', 'current']])
  const status = { llm: 'idle', failures: 0, paused: false, busy: false, current: null,
    waiting: [], recentPaid: [], lastReplyAt: null, cooldownMs: 0 } as const
  assert.ok(isOperatorStatus(status))
  assert.equal(isOperatorStatus({ ...status, recentPaid: [{ kind: 'sc', id: 'q', text: 'x', nickname: '',
    outcome: 'expired', at: Number.MAX_SAFE_INTEGER }] }), false)
  bus.emit('operator_status', status)
  const ack = (index: number, ok: boolean) => bus.emit('ack', { requestId: sent[index].requestId, ok, revision: 0, message: '已过期' })
  store.controlQueue({ op: 'pin', id: 'q' })
  store.controlQueue({ op: 'pause' })
  ack(1, false)
  ack(2, true)
  assert.equal(store.getSnapshot().queueError, '已过期')
  store.clearQueueError()
  assert.equal(store.getSnapshot().queueError, null)
  store.controlQueue({ op: 'resume' })
  ack(3, false)
  store.bargeIn('all')
  assert.equal(store.getSnapshot().queueError, null)
  client.connected = false
  store.bargeIn('current')
  client.connected = true
  client.operator = false
  store.bargeIn('current')
  assert.equal(sent.length, 5)
})

test('operator renders nine panels and isolates operator tools from viewers and sandbox controls', t => {
  const bus = new Bus()
  const cfg = defaultCalibration('default')
  const client = { connected: false, operator: true } as PanelContext['client']
  const ctx: PanelContext = {
    bus, cfg, client, frames: new FrameStore(bus, cfg), connected: false, confirmed: null, stageState: {},
  }
  const memory = new MemoryStore(ctx)
  const stores = createOperatorStores(ctx, true, false, memory)
  t.after(() => stores.dispose())
  const props = { bus, client, stores, ctx, operator: true, sandbox: false, desktopControl: true, demo: false }
  const desktop = renderToStaticMarkup(createElement(OperatorApp, props))
  assert.equal(desktop.match(/role="tab"/g)?.length, 9)
  assert.match(desktop, /id="tab-queue"/)
  assert.match(desktop, /id="tab-plugins"/)
  assert.match(desktop, /id="tab-diagnostics"/)
  assert.equal(desktop.match(/type="range"/g)?.length, 3)
  assert.match(desktop, /舞台构图/)
  assert.match(desktop, /打断/)
  const status = { llm: 'auth_failed', failures: 1, paused: false, busy: false, current: null,
    waiting: [], recentPaid: [], lastReplyAt: null, cooldownMs: 0 } as const
  assert.ok(isOperatorStatus(status))
  assert.equal(isOperatorStatus({ ...status, waiting: [{}] }), false)
  bus.emit('operator_status', status)
  assert.match(renderToStaticMarkup(createElement(OperatorApp, props)), /LLM 鉴权失败/)
  bus.emit('operator_status', { ...status, llm: 'timeout', failures: 2 })
  assert.match(renderToStaticMarkup(createElement(OperatorApp, props)), /连续 2 轮回复失败/)
  bus.emit('operator_status', { ...status, llm: 'idle', paused: true,
    waiting: [{ kind: 'sc', id: 'turn', text: '<SC>', nickname: '观众', remainingMs: 1900, pinned: true }],
    recentPaid: [{ kind: 'gift', id: 'row', text: '不可显示', nickname: '已删除', outcome: 'revoked', at: 1 }],
  })
  const panel = renderToStaticMarkup(createElement(QueuePanel, { store: stores.telemetry }))
  assert.match(panel, /恢复接话/)
  assert.match(panel, /&lt;SC&gt;/)
  const astra = { state: 'off', runningModel: '', login: 'stored', enabled: false, model: '', revision: 0, issue: '' } as const
  const renderRouting = () => renderToStaticMarkup(createElement(RoutingPanel, { store: stores.routing }))
  bus.emit('operator_status', { ...status, astra })
  assert.match(renderRouting(), /已检测到独立登录凭据.*gpt-6\.3-astra.*填入示例.*设置没有改动.*需先启用 Astra 并重启内核/)
  assert.match(renderRouting(), /Astra · 云端看图.*请先启用 Astra/)
  const withVision = () => renderToStaticMarkup(createElement(RoutingPanel, { store: stores.routing }, '模拟选窗'))
  bus.emit('operator_status', { ...status, astra: { ...astra, enabled: true, model: 'test' } })
  assert.doesNotMatch(withVision(), /模拟选窗/)
  bus.emit('operator_status', { ...status, astra: { ...astra, enabled: true, model: 'test', runningModel: 'test', state: 'ready' } })
  assert.match(withVision(), /模拟选窗/)
  bus.emit('operator_status', { ...status, astra: { ...astra, login: 'waiting' } })
  assert.match(renderRouting(), /等待授权.*请先完成浏览器授权/)
  assert.match(panel, /已置顶 · 剩 2 秒/)
  assert.match(panel, /已撤回/)
  assert.doesNotMatch(panel, /不可显示|已删除/)
  bus.emit('connection', { connected: false, operator: true })
  assert.equal(stores.telemetry.getSnapshot().operator, null)
  assert.doesNotMatch(desktop, /studio-drawer/)
  const drawer = renderToStaticMarkup(createElement(OperatorApp, { ...props, desktopControl: false }))
  assert.match(drawer, /studio-drawer/)
  assert.match(drawer, /id="tab-diagnostics"/)
  assert.match(drawer, /id="tab-plugins"/)
  assert.match(drawer, /收起控制台/)
  const viewerStores = createOperatorStores({ ...ctx, client: { operator: false } as PanelContext['client'] }, false, false, null)
  t.after(() => viewerStores.dispose())
  const viewer = renderToStaticMarkup(createElement(OperatorApp, {
    ...props, stores: viewerStores, operator: false, desktopControl: false,
  }))
  assert.doesNotMatch(viewer, /打断|studio-drawer|role="tab"/)
  const sandbox = renderToStaticMarkup(createElement(OperatorApp, {
    ...props, stores: viewerStores, sandbox: true, operator: false, desktopControl: false,
  }))
  assert.doesNotMatch(sandbox, /tab-diagnostics|tab-plugins|tab-queue/)
  for (const panel of [
    createElement(ModelPanel, { store: stores.model }),
    createElement(RoutingPanel, { store: stores.routing }),
    createElement(CalibrationPanel, { store: stores.calibration, ctx, sandbox: false }),
    createElement(ThinkingPanel, { store: stores.thinking! }),
    createElement(MemoryPanel, { store: memory }),
    createElement(DiagnosticsPanel, { ctx, pin: '', setPin() {} }),
  ]) assert.match(renderToStaticMarkup(panel), /studio-card/)
})

// Opt in on a desktop with Electron installed. Static markup cannot test reconciliation or portals.
test('voice navigation preserves listening, stops from the header and cancels push-to-talk', {
  skip: process.env.VTUBER_TEST_VOICE_UI !== '1',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-voice-ui-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const vite = createRequire(resolve('web/package.json')).resolve('vite')
  const { build } = await import(pathToFileURL(vite).href)
  await build({
    configFile: false, publicDir: false, envDir: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { outDir: dir, emptyOutDir: false, lib: {
      entry: resolve('tests/fixtures/voiceNavigation.ts'), name: 'VoiceNavigation', formats: ['iife'], fileName: () => 'test.js',
    } },
  })
  await writeFile(join(dir, 'index.html'), '<meta charset="utf-8"><body><script src="./test.js"></script>')
  const main = join(dir, 'main.cjs')
  await writeFile(main, `
    const { app, BrowserWindow } = require('electron')
    app.setPath('userData', __dirname)
    app.disableHardwareAcceleration()
    setTimeout(() => app.exit(2), 15000)
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } })
      const session = win.webContents.session
      session.setPermissionRequestHandler((_, __, allow) => allow(false))
      session.setPermissionCheckHandler(() => false)
      session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !req.url.startsWith('file:') }))
      await win.loadFile('index.html')
      await win.webContents.executeJavaScript('window.voiceTest()')
      app.exit(0)
    }).catch(error => { console.error(error); app.exit(1) })
  `)
  const binary = resolve(process.env.ELECTRON_OVERRIDE_DIST_PATH || 'node_modules/electron/dist', 'electron.exe')
  await promisify(execFile)(binary, [main], {
    cwd: dir, windowsHide: true, timeout: 20000,
  })
})

test('plugin cards show grants and bounded failure details, with no start action while disabled', () => {
  const plugin = {
    id: 'local', state: 'failed', enabled: true, granted: ['stage.read'], restarts: 3, pid: null,
    events: [{ at: 1000, message: '<bad frame>' }],
  }
  const data = { config: 'plugins.json', busy: null, plugins: [plugin], errors: [] }
  assert.ok(isPluginSnapshot(data))
  for (const bad of [{ state: 'online' }, { granted: ['shell'] }, { events: [null] }, { pid: -1 }])
    assert.equal(isPluginSnapshot({ ...data, plugins: [{ ...plugin, ...bad }] }), false)
  const withAdmin = (admin: unknown, granted = ['admin.provide']) =>
    ({ ...data, plugins: [{ ...plugin, granted, admin }] })
  const admin = { ui: 'meme-wiki', actions: ['list', 'test'] }
  const managed = withAdmin(admin)
  assert.ok(isPluginSnapshot(managed))
  assert.ok(isPluginSnapshot(withAdmin({ actions: ['list'] })))
  assert.equal(isPluginSnapshot(withAdmin(admin, [])), false)
  for (const invalid of [null, { ...admin, extra: true }, { ...admin, ui: '/script' }, { actions: [] }, { actions: ['bad action'] },
    { actions: ['list', 'list'] }, { actions: [1] }, { actions: Array.from({ length: 17 }, (_, i) => String(i)) }])
    assert.equal(isPluginSnapshot(withAdmin(invalid)), false)
  const render = (enabled: boolean) => renderToStaticMarkup(createElement(PluginCard, {
    plugin: { ...data.plugins[0], enabled }, locked: false, busy: false, control() {}, select() {},
  }))
  assert.match(render(true), /查看详情/)
  assert.match(render(true), /重试耗尽.*stage.read.*&lt;bad frame&gt;.*启动/)
  assert.doesNotMatch(render(false), /启动|重启/)
  const builtin = { ...data.plugins[0], id: 'meme-wiki', builtin: true, toolBlock: 'thinking',
    granted: ['admin.provide', 'context.provide'], enabled: false, state: 'stopped' }
  const snapshot = { ...data, plugins: [builtin] }
  assert.ok(isPluginSnapshot(snapshot))
  for (const bad of [{ builtin: 'yes' }, { id: 'external' }, { toolBlock: 'constructor' }])
    assert.equal(isPluginSnapshot({ ...data, plugins: [{ ...builtin, ...bad }] }), false)
  const wiki = renderToStaticMarkup(createElement(PluginCard, {
    plugin: snapshot.plugins[0], locked: true, busy: false, control() {}, select() {},
  }))
  assert.match(wiki, /启用梗百科.*被动匹配.*aria-checked="true".*模型主动查询.*aria-checked="false".*思考档/)
  assert.equal(wiki.match(/role="switch"[^>]*disabled/g)?.length, 3)
  const voice = { ...data.plugins[0], builtin: true, id: 'voice-input', enabled: false, state: 'stopped' }
  const voiceData = { ...data, plugins: [voice] }
  assert.ok(isPluginSnapshot(voiceData))
  const markup = renderToStaticMarkup(createElement(PluginCard, {
    plugin: voiceData.plugins[0], locked: false, busy: false, control() {}, select() {},
  }))
  assert.match(markup, /启用语音识别.*麦克风与对话/)
  assert.doesNotMatch(markup, /被动匹配|模型主动查询/)
  const loading = renderToStaticMarkup(createElement(VoiceInputView, {
    plugin: voiceData.plugins[0], locked: false, callAdmin: async () => assert.fail(),
  }))
  assert.match(loading, /<option[^>]*selected=""[^>]*>正在检查识别引擎/)
  const status = { state: 'ready', devices: [{ index: 0, name: 'mic' }], message: '', preview: '', muted: false, senseVoiceError: '' }
  assert.ok(isVoiceStatus(status))
  assert.ok(isVoiceStatus({ ...status, senseVoiceError: '未安装 SenseVoice' }))
  for (const bad of [{ state: 'constructor' }, { devices: [null] }, { devices: [{ index: -1, name: 'mic' }] },
    { muted: 1 }, { senseVoiceError: false }])
    assert.equal(isVoiceStatus({ ...status, ...bad }), false)
  const View = pluginViews.get(admin.ui)
  assert.ok(View)
  const props = { plugin: managed.plugins[0], locked: false, callAdmin: async () => assert.fail() }
  assert.match(renderToStaticMarkup(createElement(View, props)), /请先启用并启动插件/)
  const readOnly = renderToStaticMarkup(createElement(View, { ...props, plugin: { ...props.plugin, state: 'ready' } }))
  assert.match(readOnly, /测试命中.*检索词库/)
  assert.doesNotMatch(readOnly, /新增词条|保存并热生效/)
  assert.equal(pluginViews.get('constructor'), undefined)
})

function diagnostics(): OperatorDiagnostics {
  const metrics = new Metrics()
  const stages = {
    window: 50, queue: 30, request: 2, token: 10, reasoning: 7, sentence: 0,
    synthesis: 250, buffer: 80, submit: 1, device: 20, total: 450,
  }
  metrics.recordTurn({ id: 'first', outcome: 'ok', stages })
  metrics.recordTurn({ id: 'second', outcome: 'interrupted', stages: { ...stages, device: null, total: null } })
  return {
    timing: metrics.timings(), llm: 'requesting', tts: { ready: true, pid: 12, restarts: 2 },
    device: { ready: true, pid: 34, bufferedMs: 90, underruns: 2 },
    input: { source: 'web', state: 'receiving', pending: 2, drops: {
      'input.delivery_failed': 1, 'input.blivechat_backpressure': 3, 'bili.dropped': 39,
    } },
    memory: { lastSavedAt: null, pending: true, failures: 1 }, obsConnections: 2, modelUrl: '/models/a.model3.json',
  }
}

test('diagnostics distinguish estimated playout gaps, per-stage counts and stage reports', () => {
  const data = diagnostics()
  assert.ok(isOperatorDiagnostics(data))
  const html = renderToStaticMarkup(createElement(DiagnosticsReadout, {
    data, pin: '', setPin() {}, stage: { renderedUrl: '/models/b.model3.json', failedUrl: data.modelUrl },
  }))
  assert.match(html, /跟随最新 · second · 已打断/)
  assert.match(html, /首个 PCM · 250 ms/)
  assert.match(html, /总计<\/th><td>—<\/td><td>450<\/td><td>450<\/td><td>1<\/td>/)
  assert.match(html, /输入投递失败 · 1/)
  assert.match(html, /桥接背压断连次数 · 3/)
  assert.match(html, /直连队列丢弃 · 39/)
  assert.match(html, /自报连接 2 个 · 首帧未知/)
  assert.match(html, /本机舞台<\/dt><dd[^>]*>\/models\/b.model3.json/)
  assert.match(html, /加载失败/)
  for (const invalid of [
    { llm: 'ok' }, { device: { ...data.device, bufferedMs: -1 } }, { input: { ...data.input, drops: { x: -1 } } },
    { timing: { ...data.timing, turns: Array(101).fill(data.timing.turns[0]) } },
    { timing: { ...data.timing, percentiles: {} } }, { obsConnections: 1.5 }, { modelUrl: 'https://invalid' },
  ]) assert.equal(isOperatorDiagnostics({ ...data, ...invalid }), false)
})

test('diagnostic polling aborts on hide, disconnect and disposal, ignoring prior sessions and bad data', async t => {
  const bus = new Bus()
  let token = 'first'
  const client = { operator: true, authHeaders: () => ({ Authorization: 'Bearer ' + token }) }
  const ctx = { bus, client, connected: true }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const page = Object.assign(new EventTarget(), { hidden: false })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: { url: string; init: RequestInit; respond: (value: Response) => void }[] = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) =>
    new Promise<Response>(respond => calls.push({ url, init, respond })))
  const states: DiagnosticsState[] = []
  const notify = (state: DiagnosticsState) => states.push(state)
  watchDiagnostics({ ...ctx, client: { ...client, operator: false } }, notify)()
  assert.equal(calls.length, 0)
  const stop = watchDiagnostics(ctx, notify)
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls[0].url, '/metrics?diagnostics=1')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.redirect, 'error')
  assert.deepEqual(calls[0].init.headers, { Authorization: 'Bearer first' })
  bus.emit('connection', { connected: false, operator: true })
  assert.ok(calls[0].init.signal?.aborted)
  assert.equal(states.at(-1), 'offline')
  token = 'next'
  bus.emit('connection', { connected: true, operator: true })
  assert.deepEqual(calls[1].init.headers, { Authorization: 'Bearer next' })
  calls[1].respond(Response.json(diagnostics()))
  await settle()
  calls[0].respond(new Response(null, { status: 403 }))
  await settle()
  assert.deepEqual(states.at(-1), diagnostics())
  t.mock.timers.tick(2000)
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  assert.ok(calls[2].init.signal?.aborted)
  t.mock.timers.tick(10000)
  assert.equal(calls.length, 3)
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  calls[3].respond(Response.json({ timing: {} }))
  await settle()
  assert.equal(states.at(-1), 'invalid')
  t.mock.timers.tick(2000)
  t.mock.timers.tick(6000)
  assert.ok(calls[4].init.signal?.aborted)
  assert.equal(states.at(-1), 'failed')
  t.mock.timers.tick(2000)
  calls[5].respond(new Response(null, { status: 403 }))
  await settle()
  assert.equal(states.at(-1), 'denied')
  t.mock.timers.tick(10000)
  assert.equal(calls.length, 6)
  bus.emit('connection', { connected: true, operator: true })
  stop()
  assert.ok(calls[6].init.signal?.aborted)
  bus.emit('connection', { connected: true, operator: true })
  t.mock.timers.tick(10000)
  assert.equal(calls.length, 7)
})


test('plugin commands survive visibility changes but disconnects cancel them and stale replies cannot unlock a later command', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const page = Object.assign(new EventTarget(), { hidden: false })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page })
  const setHidden = (hidden: boolean) => {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: { init: RequestInit; respond: (response: Response) => void }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) =>
    new Promise<Response>(respond => calls.push({ init, respond })))
  const bus = new Bus()
  const ctx = { bus, connected: true, client: { operator: true, authHeaders: () => ({}) } }
  const states: unknown[] = []
  const resource = watchOperatorResource(ctx, '/plugins', isPluginSnapshot,
    (state, error) => states.push(error ?? state))
  t.after(() => {
    resource.dispose()
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const snapshot = { config: 'plugins.json', busy: null, plugins: [], errors: [] }
  const command = { id: 'fixture', action: 'restart' }
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(resource.post(command), true)
  assert.equal(calls[0].init.signal?.aborted, true)
  assert.equal(calls[1].init.method, 'POST')
  setHidden(true)
  setHidden(false)
  assert.equal(calls[1].init.signal?.aborted, false)
  assert.equal(resource.post(command), false)
  assert.deepEqual(states, ['loading'])
  calls[1].respond(Response.json(snapshot))
  calls[0].respond(new Response(null, { status: 403 }))
  await settle()
  assert.deepEqual(states, ['loading', snapshot])
  assert.equal(calls.length, 2)
  assert.equal(resource.post(command), true)
  setHidden(true)
  bus.emit('connection', { connected: false, operator: true })
  assert.ok(calls[2].init.signal?.aborted)
  assert.equal(states.at(-1), 'offline')
  setHidden(false)
  bus.emit('connection', { connected: true, operator: true })
  calls[3].respond(Response.json(snapshot))
  await settle()
  assert.equal(resource.post(command), true)
  calls[2].respond(Response.json({ ...snapshot, config: 'stale' }))
  await settle()
  assert.equal(resource.post(command), false)
  assert.deepEqual(states.at(-1), snapshot)
  resource.setActive(false)
  setHidden(true)
  calls[4].respond(new Response(null, { status: 500 }))
  await settle()
  assert.equal(states.at(-1), 500)
  t.mock.timers.tick(2000)
  assert.equal(calls.length, 5)
  setHidden(false)
  assert.equal(resource.post(command), false)
  t.mock.timers.tick(4000)
  assert.equal(calls.length, 5)
  resource.setActive(true)
  assert.equal(calls[5].init.method ?? 'GET', 'GET')
  calls[5].respond(Response.json(snapshot))
  await settle()
  assert.deepEqual(states.at(-1), snapshot)
  assert.equal(resource.post(command), true)
  t.mock.timers.tick(8000)
  setHidden(true)
  t.mock.timers.tick(2000)
  assert.ok(calls[6].init.signal?.aborted)
  assert.equal(states.at(-1), 0)
  t.mock.timers.tick(2000)
  assert.equal(calls.length, 7)
  setHidden(false)
  assert.equal(resource.post(command), true)
  setHidden(true)
  calls[8].respond(new Response(null, { status: 403 }))
  await settle()
  setHidden(false)
  assert.equal(states.at(-1), 'denied')
  t.mock.timers.tick(12000)
  assert.equal(calls.length, 9)
})

test('desktop diagnostics allow main-process session injection without a renderer token', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const states: DiagnosticsState[] = []
  t.mock.method(globalThis, 'fetch', async () => Response.json(diagnostics()))
  const stop = watchDiagnostics({
    bus: new Bus(), connected: true, client: { operator: true, authHeaders: () => ({}) },
  }, state => states.push(state))
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(states.at(-1), diagnostics())
  } finally {
    stop()
  }
})

test('framing labels use the actual stage, including portrait and custom windows', () => {
  assert.equal(frameLabel(1440, 1080), '4:3')
  assert.equal(frameLabel(1920, 1080), '16:9')
  assert.equal(frameLabel(1080, 1920), '9:16')
  assert.equal(frameLabel(1241, 733), '1241 × 733')
})
