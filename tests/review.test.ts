import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { Live2DHost } from '../web/src/Live2DHost'
import { WorkerProcess } from '../server/WorkerProcess'
import { AuditSession } from '../server/AuditSession'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { timing } from '../contracts/index'
import { makeDummyConfig, baseSettings, makeEvent } from './fixtures'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

test('B1 close without drain must reject a blocked send', async () => {
  const worker = new WorkerProcess('', [], async () => {}, () => {})
  const stdin = new Writable({ highWaterMark: 1, write() {} })
  worker.child = Object.assign(new EventEmitter(), { stdin }) as any
  const result = worker.send({ data: 'blocked' }).then(() => 'resolved', () => 'rejected')
  stdin.destroy()
  assert.equal(await Promise.race([result, delay(150).then(() => 'hung')]), 'rejected')
})

test('B1 actual non-reading child killed under backpressure settles send', async () => {
  const worker = new WorkerProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], async () => {}, () => {})
  worker.start()
  try {
    const result = worker.send({ data: 'x'.repeat(8 * 1024 * 1024) }).then(() => 'resolved', () => 'rejected')
    worker.child.kill()
    assert.notEqual(await Promise.race([result, delay(1000).then(() => 'hung')]), 'hung')
  } finally { await worker.close() }
})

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

test('B3 cooldown preserves pending priority and delays run without empty UI events', async () => {
  const c = new TurnCoordinator({ initialSettings: baseSettings, initialStageState: {},
    config: makeDummyConfig(), shutdownSignal: new AbortController().signal, metrics: new Metrics(),
  } as any)
  const internal = c as any
  const runs: string[] = []
  internal.run = async (d: any) => { runs.push(d.id) }
  internal.mutedUntil = performance.now() + 80
  const decision = (id: string, priority: number) => ({ id, priority, selected: makeEvent(), others: [], arrived: performance.now() })
  try {
    c.schedule(decision('gift', 3))
    c.schedule(decision('chat', 0))
    assert.deepEqual(runs, [])
    await delay(120)
    assert.deepEqual(runs, ['gift'])
  } finally { c.close() }
})

test('B5 LLM inactivity clock resumes once downstream TTS backpressure clears', t => {
  const metrics = new Metrics()
  const c = new TurnCoordinator({ initialSettings: baseSettings, initialStageState: {}, config: makeDummyConfig(), metrics, observe() {} } as any)
  const started = 1000
  let now = started
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const abort = new AbortController()
  const progress = {
    firstToken: started, firstText: started, requestFlushedAt: started, responsePhase: 'streaming', lastContent: started,
    blockedMs: 0, sentenceBackpressureBaseline: 0 as number | null,
  }
  const timer = (c as any).startWatchdog({ started, decision: { id: 'pressure' } }, progress, abort, {
    backpressureMs: (at: number) => at - started,
  })
  t.after(() => clearInterval(timer))
  now += timing.llmAbortMs + 100
  t.mock.timers.tick(100)
  assert.equal(abort.signal.aborted, false)
  progress.blockedMs = now - started
  progress.lastContent = now
  progress.sentenceBackpressureBaseline = null
  now += timing.llmAbortMs
  t.mock.timers.tick(100)
  assert.equal(abort.signal.aborted, true)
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

test('B8 real spawn ENOENT closes AuditSession after the terminal event', { timeout: 3000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-review-audit-'))
  const cwd = process.cwd()
  try {
    process.chdir(dir)
    const session = new AuditSession(true, dir)
    await session.open()
    session.onDeviceWorkerReady(1, 1)
    const child = (session as any).capture.child
    const closed = new Promise<void>(resolve => child.once('close', resolve))
    const failed = new Promise<NodeJS.ErrnoException>(resolve => child.once('error', resolve))
    assert.equal((await failed).code, 'ENOENT')
    await closed
    await assert.rejects(session.waitForLoopback(AbortSignal.timeout(500)), /回环采集进程已退出/)
    Object.defineProperty(child, 'exitCode', { value: null })
    session.observe('device', { type: 'tap_end' })
    assert.equal(await Promise.race([session.close().then(() => 'closed'), delay(200).then(() => 'hung')]), 'closed')
    assert.match(await readFile(join(session.directory!, 'events.jsonl'), 'utf8'), /ENOENT/)
  } finally {
    process.chdir(cwd)
    await rm(dir, { recursive: true, force: true })
  }
})

test('B10 production rejects localhost Vite origin', async () => {
  const hub = new StandaloneWSServer({ settings: baseSettings, token: 'review-token', metrics: new Metrics(), onCommand: async () => {}, voices: [], modelUrl: '' })
  await hub.listen(0)
  const port = hub.boundPort
  try {
    const status = await new Promise<number>(resolve => {
      request({ hostname: '127.0.0.1', port, path: '/health', headers: { Origin: 'http://127.0.0.1:5173' } }, res => { res.resume(); resolve(res.statusCode!) }).end()
    })
    assert.equal(status, 403)
  } finally { await hub.close() }
})

test('B9 repeated signal forces exit while graceful shutdown is pending', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'vtuber-review-signals-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  // Keep main's cwd inside the fixture and fire both signals during startup.
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
    import { writeSync } from 'node:fs'
    process.chdir = () => {}
    process.on('newListener', name => {
      if (name === 'SIGINT') queueMicrotask(() => {
        process.emit('SIGINT')
        writeSync(1, 'first signal returned')
        try {
          process.emit('SIGINT')
        } finally {
          // A thrown listener must not pass as an intentional exit(1).
          process.exit(2)
        }
      })
    })
    await import(${JSON.stringify(new URL('../server/main.ts', import.meta.url).href)})
  `], { cwd, windowsHide: true, timeout: 10000 })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const [code] = await once(child, 'close')
  assert.equal(stdout, 'first signal returned', stderr)
  assert.equal(code, 1, stderr)
})

