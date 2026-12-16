import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { saveSettings } from '../server/config'
import { AuditSession } from '../server/AuditSession'
import { ContextManager } from '../server/ContextManager'
import { BypassClient } from '../web/src/BypassClient'
import { Bus } from '../web/src/bus'
import { baseSettings } from './fixtures'
import { initial } from '../contracts/index'
import { serveStatic, serveStaticWithCanonicalPath } from '../server/static'

async function temporaryProject(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-review-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // Both static and audit paths use path.resolve(). Leave the OS working directory alone.
  t.mock.method(process, 'cwd', () => root)
  return root
}

test('D02 hardware session reports failed scene restore, still restores the profile and records hashes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-obs-restore-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const session = 'artifacts/acceptance/fixture'
  const base = 'dependencies/obs-isolated/config/obs-studio/basic'
  const scene = base + '/scenes/isolated.json'
  const profile = base + '/profiles/未命名/basic.ini'
  const files: Record<string, string> = {
    [scene]: JSON.stringify({ sources: [{ name: '刷新占位', settings: {} }] }),
    [profile]: 'FilePath=original',
    'artifacts/recordings/obs-hold.png': '',
    'config.local.json': '{"voiceId":"test"}',
    'config.cosy-candidate.json': '{}',
    'configs/cosy-obs-cable-a.local.json': '{}',
    'runtime/settings.json': '{"voice":"missing"}',
    'runtime/stage-state.json': '{}',
    'build/cosy-native/bin/cosy-worker.exe': '',
  }
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), value)
  }
  await mkdir(join(root, 'tools'))
  await copyFile('tools/hardware-session.mjs', join(root, 'tools/hardware-session.mjs'))
  await mkdir(join(root, 'desktop'))
  await copyFile('desktop/auth.mjs', join(root, 'desktop/auth.mjs'))
  await mkdir(join(root, 'contracts'))
  await copyFile('contracts/shutdown.mjs', join(root, 'contracts/shutdown.mjs'))
  await writeFile(join(root, 'fail-scene.mjs'), `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const copy = fs.copyFile
    fs.copyFile = async (src, dst) => {
      if (src.endsWith('obs-scene-before.json')) {
        await fs.unlink('config.cosy-candidate.json')
        throw new Error('injected scene failure')
      }
      return copy(src, dst)
    }
    syncBuiltinESMExports()
  `)
  const child = spawn(process.execPath, ['--import', './fail-scene.mjs', 'tools/hardware-session.mjs', session],
    { cwd: root, windowsHide: true })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(stderr, /Current voice missing/)
  assert.match(stderr, /OBS restore failed/)
  assert.match(stderr, /Protected file changed/)
  const before = JSON.parse(await readFile(join(root, session, 'protected-before.json'), 'utf8'))
  const after = JSON.parse(await readFile(join(root, session, 'protected-after.json'), 'utf8'))
  assert.equal(after['config.cosy-candidate.json'], null)
  assert.notEqual(before[scene], after[scene])
  assert.equal(before[profile], after[profile])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])

  // A log open failure is asynchronous and must still reach both restore operations.
  await writeFile(join(root, 'config.cosy-candidate.json'), files['config.cosy-candidate.json'])
  await writeFile(join(root, scene), files[scene])
  await writeFile(join(root, 'runtime/settings.json'), '{"voice":"test","idleTalkEnabled":true}')
  const logFailure = session + '-bad-log'
  await mkdir(join(root, logFailure, 'kernel.log'), { recursive: true })
  const broken = spawn(process.execPath, ['tools/hardware-session.mjs', logFailure],
    { cwd: root, windowsHide: true, timeout: 5000 })
  let error = ''
  broken.stderr.setEncoding('utf8').on('data', text => { error += text })
  const [failed] = await once(broken, 'close')
  assert.equal(failed, 1, error)
  assert.equal(await readFile(join(root, scene), 'utf8'), files[scene])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])
  assert.match(error, /kernel\.log/)
  assert.deepEqual(JSON.parse(await readFile(join(root, logFailure, 'state/settings.json'), 'utf8')),
    { voice: 'test', idleTalkEnabled: false })
  assert.deepEqual(JSON.parse(await readFile(join(root, logFailure, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, logFailure, 'protected-before.json'), 'utf8')))

  // Run the real dotenv loader with the kernel's spawn options, without opening a port or audio device.
  const keys = ['DEEPSEEK_API_KEY', 'BILI_COOKIE', 'VTUBER_EVENT_TOKENS']
  await writeFile(join(root, '.env'), keys.map(key => key + '=fixture-file').join('\n'))
  await writeFile(join(root, 'probe-kernel.mjs'), `
    import { loadDotEnv } from ${JSON.stringify(pathToFileURL(resolve('server/config.ts')).href)}
    await loadDotEnv()
    if (!${JSON.stringify(keys)}.every(key => process.env[key] === '')) process.exitCode = 1
  `)
  await writeFile(join(root, 'probe.mjs'), `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    cp.spawn = (bin, args, options) => {
      if (!args.includes('server/main.ts')) throw new Error('unexpected launch')
      cp.execFileSync(bin, ['--import', ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)}, 'probe-kernel.mjs'], options)
      throw new Error('kernel environment verified')
    }
    syncBuiltinESMExports()
  `)
  const probe = spawn(process.execPath, ['--import', './probe.mjs', 'tools/hardware-session.mjs', session + '-env'],
    { cwd: root, windowsHide: true, timeout: 8000, env: { ...process.env, ...Object.fromEntries(keys.map(k => [k, 'fixture-parent'])) } })
  let diagnostic = ''
  probe.stderr.setEncoding('utf8').on('data', text => { diagnostic += text })
  await once(probe, 'close')
  assert.match(diagnostic, /kernel environment verified/)

  // Deliver a signal after both writes. The fixture must stop before spawning a kernel.
  await writeFile(join(root, 'interrupt.mjs'), `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const write = fs.writeFile
    fs.writeFile = async (path, ...args) => {
      await write(path, ...args)
      if (path.endsWith('basic.ini')) process.emit('SIGINT', 'SIGINT')
    }
    syncBuiltinESMExports()
  `)
  const interrupted = session + '-interrupted'
  const stop = spawn(process.execPath, ['--import', './interrupt.mjs', 'tools/hardware-session.mjs', interrupted],
    { cwd: root, windowsHide: true, timeout: 5000 })
  let reason = ''
  stop.stderr.setEncoding('utf8').on('data', text => { reason += text })
  await once(stop, 'close')
  assert.match(reason, /Session interrupted during startup/)
  assert.deepEqual(JSON.parse(await readFile(join(root, interrupted, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, interrupted, 'protected-before.json'), 'utf8')))
  await assert.rejects(stat(join(root, interrupted, 'pids.json')), { code: 'ENOENT' })
})

test('CLI rejects missing path values from a foreign cwd before starting workers', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'vtuber-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  for (const name of ['--config', '--runtime-dir', '--input', '--record', '--speed', '--danmaku-source', '--blivechat-config']) {
    const child = spawn(process.execPath, [
      '--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('server/main.ts'), name, '--demo',
    ], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code] = await once(child, 'exit')
    assert.equal(code, 1)
    assert.ok(stderr.includes(`${name} requires a value`), stderr)
  }
})

test('saveSettings creates a fresh instance directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-save-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const instance = join(root, 'nested/instance')
  await saveSettings(baseSettings, instance)
  assert.deepEqual(JSON.parse(await readFile(join(instance, 'settings.json'), 'utf8')), baseSettings)
})

test('static service keeps model ETag and rejects traversal and linked files outside dist', async t => {
  const root = await temporaryProject(t)
  const directory = join(root, 'web/dist/models/fixture')
  const external = join(root, 'external')
  await mkdir(directory, { recursive: true })
  await mkdir(external)
  await writeFile(join(directory, 'model.json'), '{"model":"fixture"}')
  await writeFile(join(external, 'outside.json'), '{"private":true}')
  let canonicalPath: ((path: string) => Promise<string>) | null = null
  let simulatedResolutions = 0
  const link = join(directory, 'linked')
  try {
    await symlink(external, link, 'junction')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('Windows denied junction creation. Simulating link resolution to the real external file.')
    canonicalPath = path => {
      if (path !== join(link, 'outside.json')) return realpath(path)
      simulatedResolutions++
      return realpath(join(external, 'outside.json'))
    }
  }
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(req.url!)
    const handled = canonicalPath === null
      ? serveStatic(req, res, pathname)
      : serveStaticWithCanonicalPath(req, res, pathname, canonicalPath)
    void handled.catch(error => {
      res.writeHead(500).end(String(error))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const path = '/models/fixture'
  const response = await fetch(origin + path + '/model.json')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { model: 'fixture' })
  assert.equal((await fetch(origin + path + '/model.json', {
    headers: { 'If-None-Match': response.headers.get('etag')! },
  })).status, 304)
  assert.equal((await fetch(origin + '/alias%2f..%2f' + path.slice(1) + '/model.json', {
    headers: { 'If-None-Match': response.headers.get('etag')! },
  })).status, 304)
  assert.equal((await fetch(origin + path + '/model.json/child')).status, 404)
  assert.equal((await fetch(origin + path + '/linked/outside.json')).status, 404)
  if (canonicalPath !== null) assert.equal(simulatedResolutions, 1)
  assert.equal((await fetch(origin + '/..%2f..%2foutside.json')).status, 403)
})

test('operator session reports a network failure and respects close during token exchange', async t => {
  for (const [key, value] of Object.entries({
    location: { hash: '#token', pathname: '/operator', search: '' }, history: { replaceState() {} },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  const bus = new Bus()
  const errors: string[] = []
  bus.on('resource_error', e => errors.push(e.code))
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const client = new BypassClient(bus, true)
  await client.start()
  assert.deepEqual(errors, ['ws_down'])
  let accept!: (value: Response) => void
  fetchMock.mock.mockImplementation(() => new Promise<Response>(resolve => { accept = resolve }))
  const started = client.start()
  client.close()
  accept(new Response())
  await started
  assert.deepEqual(errors, ['ws_down'])
})

test('B11 BypassClient reconnects on a true gap and consumes the sequence of unknown events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const sockets: Socket[] = []
  class Socket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSING = 2
    readyState = 1
    onopen = () => {}
    onclose = () => {}
    onerror = () => {}
    onmessage = (_event: { data: string }) => {}
    constructor(_url: string) { sockets.push(this) }
    close() { this.readyState = 3; this.onclose() }
  }
  const replacements = {
    WebSocket: Socket,
    location: { protocol: 'http:', host: '127.0.0.1:8787', hash: '' },
    localStorage: { getItem: () => null },
    window: { setTimeout, setInterval },
  }
  for (const [key, value] of Object.entries(replacements)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
      else Object.defineProperty(globalThis, key, descriptor)
    })
  }
  const bus = new Bus()
  const states: boolean[] = []
  let ticks = 0
  bus.on('connection', event => states.push(event.connected))
  bus.on('tick', () => { ticks++ })
  const client = new BypassClient(bus, false)
  await client.start()
  sockets[0].onopen()
  const send = (seq: number, type = 'tick') => sockets.at(-1)!.onmessage({ data: JSON.stringify({
    type, seq, sentAt: Date.now(), t_server: Date.now(), at: Date.now(),
  }) })
  send(1)
  send(3)
  assert.equal(ticks, 1)
  assert.deepEqual(states, [true, false])
  t.mock.timers.tick(initial.reconnectBaseMs)
  assert.equal(sockets.length, 2)
  sockets[1].onopen()
  send(1)
  send(2, 'future_stage_event')
  send(3)
  assert.equal(ticks, 3)
  assert.deepEqual(states, [true, false, true])
  const received: string[] = []
  for (const type of ['control', 'baseline', 'envelope', 'settings', 'operator_status', 'speak_done'] as const)
    bus.on(type, () => received.push(type))
  const mood = { valence: 0, arousal: 0.2 }
  const control = { type: 'control', id: 't', ...mood, emotion_tag: 'happy', gaze_target: 'camera', half_life_ms: 1, mood_baseline: mood }
  const envelope = { type: 'envelope', id: 't', frames: [0], ts: 0, hopMs: 20 }
  const operator = { type: 'operator_status', llm: 'idle', failures: 0, paused: false, busy: false, current: null,
    waiting: [], recentPaid: [], lastReplyAt: null, cooldownMs: 0 }
  const caption = { type: 'speak_done', id: 'c', captionOnly: true, cancelled: false, ok: false, firstAudioMs: null }
  const payloads = [
    operator, { ...operator, waiting: [null] }, { ...caption, ok: true }, { ...caption, cancelled: true },
    { ...caption, firstAudioMs: 20 }, { ...caption, captionOnly: 1 }, caption,
    { ...control, half_life_ms: 0 }, { ...control, mood_baseline: {} },
    { ...envelope, hopMs: -1 }, { type: 'baseline', mood_baseline: { ...mood, valence: 2 } },
    { type: 'settings', settings: { mood_baseline: { ...mood, arousal: -1 } }, tuning: {}, voices: [], models: [] },
    control, envelope, { type: 'baseline', mood_baseline: mood },
  ]
  payloads.forEach((payload, i) => sockets[1].onmessage({ data: JSON.stringify({ ...payload, seq: i + 4, sentAt: 0, t_server: 0 }) }))
  assert.deepEqual(received, ['speak_done', 'control', 'envelope', 'baseline'])
  sockets[1].readyState = Socket.CLOSING
  client.reconnect()
  assert.equal(sockets.length, 3)
  sockets[2].onopen()
  sockets[1].onclose()
  t.mock.timers.tick(initial.reconnectBaseMs)
  assert.equal(sockets.length, 3)
  assert.deepEqual(states, [true, false, true, false, true])
  client.close()

  const admin = new BypassClient(bus, true)
  await admin.start()
  const socket = sockets[3]
  socket.onopen()
  received.length = 0
  for (const [i, payload] of [{ ...operator, waiting: [null] }, operator].entries()) {
    socket.onmessage({ data: JSON.stringify({ ...payload, seq: i + 1, sentAt: 0, t_server: 0 }) })
    assert.deepEqual(received, i === 0 ? [] : ['operator_status'])
  }
  admin.close()
})

test('AuditSession rejects reopening before creating directories and checks concurrent opens', async t => {
  const name = await temporaryProject(t)
  t.mock.method(Date, 'now', () => 12345)
  const closed = new AuditSession(true, name)
  await closed.close()
  await assert.rejects(closed.open(), /cannot be reopened/)
  await assert.rejects(stat(closed.directory!), { code: 'ENOENT' })

  const audit = new AuditSession(true, name)
  assert.notEqual(audit.directory, closed.directory)
  const opened = await Promise.allSettled([audit.open(), audit.open()])
  await audit.close()
  assert.equal(opened.filter(result => result.status === 'fulfilled').length, 1)
  const failure = opened.find(result => result.status === 'rejected')
  assert.match(failure?.reason.message, /cannot be reopened/)
})

test('AuditSession caps event JSONL and keeps a visible truncation marker', async t => {
  const root = await temporaryProject(t)
  const audit = new AuditSession(true, root)
  await audit.open()
  const directory = audit.directory!
  audit.observe('device', { type: 'tap_end' })
  const payload = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 40; i++) audit.observe('device', { type: 'bulk', payload })
  await audit.close()
  assert.ok((await stat(join(directory, 'events.jsonl'))).size <= 32 * 1024 * 1024)
  const events = (await readFile(join(directory, 'events.jsonl'), 'utf8')).trim().split('\n')
  assert.equal(JSON.parse(events.at(-1)!).type, 'audit.limit')
})

test('ContextManager retries a failed batch once on the next commit', async () => {
  let calls = 0
  const context = new ContextManager(async (_, batch) => {
    calls++
    assert.deepEqual(batch.map(pair => pair.id), Array.from({ length: initial.summaryBatch }, (_, i) => String(i)))
    if (calls === 1) throw new Error('summary unavailable')
    return '已恢复'
  })
  for (let i = 0; i < initial.contextTurns + initial.summaryBatch; i++) {
    context.commit({ id: String(i), ask: '问', said: '答', ending: 'done' })
  }
  await new Promise<void>(done => setImmediate(done))
  assert.equal(calls, 1)
  assert.equal(context.droppedSummaryPairs, 0)
  context.commit({ id: 'next', ask: '问', said: '答', ending: 'done' })
  await new Promise<void>(done => setImmediate(done))
  assert.equal(calls, 2)
  assert.equal(context.exportState().summary, '已恢复')
})
