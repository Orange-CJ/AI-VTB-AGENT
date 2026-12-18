import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import type { Payload, ServerPayloads } from '../contracts/index'
import type { PluginCapability, PluginHostFrame } from '../contracts/plugin'
import { buildManagedKernelArgs, parseDesktopArgs } from '../desktop/cli.mjs'
import { normalizePluginChat } from '../server/DanmakuClient'
import { Metrics } from '../server/Metrics'
import { loadPluginConfig, PluginHost } from '../server/PluginHost'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { WorkerProcess } from '../server/WorkerProcess'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { Window, type Decision } from '../server/Window'
import { PluginRPC } from '../server/PluginRPC'

const ready = { type: 'ready', apiVersion: 1 }
const health: Payload<ServerPayloads, 'health'> = { type: 'health', ok: true, status: 'ready', faults: [] }
const control: Payload<ServerPayloads, 'control'> = {
  type: 'control', id: 'turn', text_chunk: 'initial', valence: 0, arousal: 0, emotion_tag: 'neutral',
  mood_baseline: baseSettings.mood_baseline, gaze_target: 'camera', half_life_ms: 500,
}
const chat = { type: 'chat.publish', requestId: 'request', messageId: 'message', viewerId: 'viewer', nickname: 'Viewer', text: 'hello' }
const config = { room: 'test', mentions: [], keywords: [] }
type HostOptions = Parameters<typeof PluginHost.load>[2]

async function tempDir(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'vtuber-plugin-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return realpath(path)
}

async function until(predicate: () => boolean | Promise<boolean>, timeout = 5000) {
  const limit = Date.now() + timeout
  do {
    if (await predicate()) return
    await delay(15)
  } while (Date.now() < limit)
  assert.fail('timed out waiting for plugin test condition')
}

async function workerFixture(t: TestContext, lines: string[], options: ConstructorParameters<typeof WorkerProcess>[5]) {
  const entry = join(await tempDir(t), 'worker.mjs')
  await writeFile(entry, lines.join('\n'))
  const frames: unknown[] = []
  const exits: string[] = []
  const worker = new WorkerProcess(process.execPath, [entry], async frame => {
    frames.push(frame)
  }, reason => exits.push(reason), {}, options)
  worker.start()
  return { worker, frames, exits }
}

async function hostFixture(t: TestContext, granted: PluginCapability[], onFrame: string[], options: Partial<HostOptions> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'vtuber-host-')))
  const entry = join(root, 'plugin.mjs')
  const log = join(root, 'frames.jsonl')
  const metrics = new Metrics()
  const configPath = join(root, 'plugins.json')
  const runtime = join(root, 'state')
  const load = (path = configPath, directory = runtime) => PluginHost.load(path, directory, {
    onChat: () => null,
    getStagePlayback: () => [],
    isAudioReady: () => false,
    count: name => metrics.count(name),
    ...options,
  })
  await writeFile(configPath, JSON.stringify({ plugins: [{ manifest: 'plugin.json', grant: granted }] }))
  await writeFile(join(root, 'plugin.json'), JSON.stringify({
    id: 'fixture', apiVersion: 1, entry: 'plugin.mjs', permissions: granted,
  }))
  await writeFile(log, '')
  await writeFile(entry, [
    "import { appendFileSync, readFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    "const log = new URL('./frames.jsonl', import.meta.url)",
    "const send = (frame, callback) => process.stdout.write(JSON.stringify(frame) + '\\n', callback)",
    "const input = createInterface({ input: process.stdin })",
    "input.on('line', line => {",
    "  appendFileSync(log, line + '\\n')",
    "  const frame = JSON.parse(line)",
    ...onFrame,
    '})',
  ].join('\n'))
  const frames = async (): Promise<PluginHostFrame[]> =>
    (await readFile(log, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line))
  const host = await load()
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })
  return { host, frames, metrics, load, configPath, runtime, root }
}

const sendReady = "if (frame.type === 'hello') send(" + JSON.stringify(ready) + ')'

function sendChats(messages: object[]) {
  return "if (frame.type === 'hello') for (const message of " + JSON.stringify(messages) + ') send(message)'
}

test('loadPluginConfig trims paths and reports each skipped entry', async t => {
  const root = await tempDir(t)
  const folder = join(root, 'plugin')
  await mkdir(folder)
  await writeFile(join(folder, 'index.mjs'), '')
  await writeFile(join(root, 'outside.mjs'), '')
  const manifest = { id: 'plain', apiVersion: 1, entry: 'index.mjs', permissions: ['stage.read'] }
  await writeFile(join(folder, 'plain.json'), JSON.stringify(manifest))
  await writeFile(join(folder, 'trimmed.json'), JSON.stringify({ ...manifest, id: 'trimmed', entry: '  index.mjs\t' }))
  await writeFile(join(folder, 'escape.json'), JSON.stringify({ ...manifest, id: 'escape', entry: ' ../outside.mjs ' }))
  await writeFile(join(folder, 'grant.json'), JSON.stringify({ ...manifest, id: 'grant' }))
  await writeFile(join(folder, 'absolute.json'), JSON.stringify({
    ...manifest, id: 'absolute', entry: ' ' + join(folder, 'index.mjs') + ' ',
  }))
  const path = join(root, 'plugins.json')
  await writeFile(path, JSON.stringify({ plugins: [
    { manifest: 'plugin/plain.json', grant: ['stage.read'] },
    { manifest: '  plugin/trimmed.json  ', interpreter: ' ' + process.execPath + '\t', grant: [] },
    { manifest: 'plugin/escape.json', grant: [] },
    { manifest: 'plugin/grant.json', grant: ['chat.publish'] },
    { manifest: 'plugin/plain.json', grant: [] },
    { manifest: 'plugin/absolute.json', grant: [] },
    { manifest: 'plugin/grant.json', grant: [], tool: ['lookup'] },
  ] }))
  const errors: [number, string][] = []
  const definitions = await loadPluginConfig(path, { onError: (index, error) => errors.push([index, String(error)]) })
  const entry = join(folder, 'index.mjs')
  assert.deepEqual(definitions, [
    { id: 'plain', root: folder, entry, interpreter: process.execPath, granted: ['stage.read'] },
    { id: 'trimmed', root: folder, entry, interpreter: process.execPath, granted: [] },
  ])
  assert.deepEqual(errors, [
    [2, 'Error: plugin entry must be a file inside the plugin directory'],
    [3, 'Error: plugin grant exceeds manifest'],
    [4, 'Error: duplicate plugin id plain'],
    [5, 'Error: invalid V1 plugin manifest'],
    [6, 'Error: unknown plugin config field'],
  ])
  await writeFile(path, '{}')
  await assert.rejects(loadPluginConfig(path), /requires a plugins array/)
})

test('WorkerProcess parses bounded JSONL across chunks and split UTF-8', async t => {
  const { worker, frames } = await workerFixture(t, [
    "const line = Buffer.from('{\"x\":\"中\"}\\n')",
    'process.stdout.write(line.subarray(0, 7))',
    "setTimeout(() => process.stdout.end(Buffer.concat([line.subarray(7), Buffer.from('{}\\n')])), 30)",
  ], { maxFrameBytes: 11 })
  try {
    await worker.stdoutDrained
    assert.deepEqual(frames, [{ x: '中' }, {}])
  } finally {
    await worker.close()
  }
})

for (const [lines, reason] of [
  [["process.stdout.write('12345')", "setTimeout(() => process.stdout.end('67890\\n'), 30)"], 'oversized worker frame'],
  [["process.stdout.end('{}')"], 'unterminated worker frame'],
] as const) {
  test('WorkerProcess rejects ' + reason, async t => {
    const { worker, frames, exits } = await workerFixture(t, [...lines], { maxFrameBytes: 8 })
    try {
      await worker.stdoutDrained
      assert.deepEqual(frames, [])
      assert.ok(exits.includes('worker protocol/IO: Error: ' + reason))
    } finally {
      await worker.close()
    }
  })
}

test('default WorkerProcess rejects oversized data before EOF or a newline', async t => {
  const { worker, exits } = await workerFixture(t, [
    "process.stdout.write('x'.repeat(1048577))", 'process.stdin.resume()',
  ], {})
  try {
    await worker.stdoutDrained
    assert.match(exits[0], /oversized worker frame/)
  } finally {
    await worker.close()
  }
})

test('WorkerProcess times out a blocked stdin write and removes its listeners', { timeout: 5000 }, async t => {
  const { worker } = await workerFixture(t, ['setTimeout(() => {}, 700)'], { writeTimeoutMs: 100 })
  try {
    const { child } = worker
    const closeListeners = child.stdin.listenerCount('close')
    const exitListeners = child.listenerCount('exit')
    await assert.rejects(worker.send({ data: 'x'.repeat(2 ** 20) }), /worker stdin write timeout after 100 ms/)
    assert.equal(child.stdin.listenerCount('close'), closeListeners)
    assert.equal(child.listenerCount('exit'), exitListeners)
  } finally {
    await worker.close()
  }
})

test('WorkerProcess reports stderr drops and respects backpressure from the marker', async t => {
  const marker = '\n[worker stderr dropped 10 bytes]\n'
  const writes: string[] = []
  const stderr = new Writable({
    highWaterMark: marker.length,
    write(chunk: Buffer, _encoding, done) {
      writes.push(chunk.toString())
      queueMicrotask(done)
    },
  })
  const { worker } = await workerFixture(t, [], { stderr })
  t.after(() => worker.close())
  const emit = (text: string) => worker.child.stderr.emit('data', Buffer.from(text))

  const preload = 'x'.repeat(marker.length)
  assert.equal(stderr.write(preload), false)
  emit('0123456789')
  await once(stderr, 'drain')
  assert.deepEqual(writes, [preload])

  emit('x')
  assert.equal(stderr.writableNeedDrain, true)
  await once(stderr, 'drain')
  assert.deepEqual(writes, [preload, marker])

  emit('y')
  stderr.end()
  emit('ended')
  await once(stderr, 'finish')
  assert.deepEqual(writes, [preload, marker, '\n[worker stderr dropped 1 bytes]\n', 'y'])
})

test('WorkerProcess caps stderr bytes per second and resumes in the next window', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const writes: string[] = []
  const stderr = new Writable({
    write(chunk: Buffer, _encoding, done) {
      writes.push(chunk.toString())
      done()
    },
  })
  const { worker } = await workerFixture(t, [], { stderr, stderrMaxBytesPerSec: 4 })
  t.after(() => worker.close())
  const emit = (text: string) => worker.child.stderr.emit('data', Buffer.from(text))

  emit('aaa')
  emit('bb')
  assert.deepEqual(writes, ['aaa'])
  now = 1000
  emit('c')
  assert.deepEqual(writes, ['aaa', '\n[worker stderr dropped 2 bytes]\n', 'c'])
})

test('operator controls persist opt-outs per config and runtime without editing the registration', async t => {
  const { host, load, configPath, runtime } = await hostFixture(t, ['stage.read'], [sendReady])
  const config = await readFile(configPath, 'utf8')
  host.start()
  const plugin = () => host.status().plugins[0]
  await until(() => plugin().state === 'ready')
  assert.deepEqual(plugin().granted, ['stage.read'])
  const pid = plugin().pid
  assert.ok(pid)
  await host.control('fixture', 'enable')
  assert.equal(plugin().pid, pid)
  const restart = host.control('fixture', 'restart')
  assert.equal(await host.control('fixture', 'stop'), 'busy')
  assert.equal(await restart, 'ok')
  await until(() => plugin().state === 'ready')
  assert.notEqual(plugin().pid, pid)
  await host.control('fixture', 'stop')
  assert.equal(plugin().state, 'stopped')
  assert.equal(plugin().enabled, true)
  await host.control('fixture', 'start')
  await until(() => plugin().state === 'ready')
  await host.control('fixture', 'disable')
  assert.equal(plugin().pid, null)
  assert.equal(await host.control('fixture', 'start'), 'disabled')
  assert.equal(await host.control('missing', 'enable'), 'unknown')
  await host.close()
  const next = await load()
  t.after(() => next.close())
  next.start()
  assert.equal(next.status().plugins[0].enabled, false)
  assert.equal(next.status().plugins[0].pid, null)
  const other = configPath + '.other'
  await writeFile(other, config)
  assert.equal((await load(other)).status().plugins[0].enabled, true)
  assert.equal((await load(configPath, runtime + '-other')).status().plugins[0].enabled, true)
  await next.control('fixture', 'enable')
  await until(() => next.status().plugins[0].state === 'ready')
  await next.close()
  assert.equal((await load()).status().plugins[0].enabled, true)
  assert.equal(await readFile(configPath, 'utf8'), config)
  await writeFile(join(runtime, (await readdir(runtime))[0]), '{')
  const corrupt = await load()
  assert.equal(corrupt.status().plugins.length, 0)
  assert.match(corrupt.status().errors[0], /plugins-.*json/)
})

test('a failed plugin preference write leaves the current run intact and shutdown cancels a restart', async t => {
  const { host, runtime } = await hostFixture(t, [], [sendReady])
  host.start()
  const plugin = () => host.status().plugins[0]
  await until(() => plugin().state === 'ready')
  const pid = plugin().pid
  await writeFile(runtime, 'not a directory')
  await assert.rejects(host.control('fixture', 'disable'))
  assert.equal(plugin().pid, pid)
  assert.equal(plugin().enabled, true)
  assert.equal(host.status().busy, null)
  const restart = host.control('fixture', 'restart')
  await host.close()
  assert.equal(await restart, 'closed')
  assert.equal(await host.control('fixture', 'start'), 'closed')
  assert.equal(plugin().pid, null)
})

test('plugin shutdown reports a concurrent preference failure only after the worker finishes cleanup', async t => {
  const { host, runtime, frames } = await hostFixture(t, [], [
    sendReady,
    "input.once('close', () => setTimeout(() => appendFileSync(log, JSON.stringify({ type: 'closed' }) + '\\n'), 120))",
  ])
  host.start()
  await until(() => host.status().plugins[0].state === 'ready')
  await writeFile(runtime, 'block preference directory creation')
  const write = host.control('fixture', 'disable')
  await Promise.all([assert.rejects(write), assert.rejects(host.close())])
  assert.deepEqual((await frames()).at(-1), { type: 'closed' })
})

test('plugin preferences migrate old opt-outs once and share the canonical file across aliases', async t => {
  const { configPath, runtime, load } = await hostFixture(t, [], [sendReady])
  const alias = process.platform === 'win32' ? configPath.toUpperCase() : configPath + '.link'
  if (process.platform !== 'win32') await symlink(configPath, alias)
  await mkdir(runtime)
  const file = (path: string) => join(runtime, 'plugins-' + createHash('sha256').update(path).digest('hex').slice(0, 16) + '.json')
  const legacy = file(alias)
  const canonical = file(process.platform === 'win32' ? configPath.toLowerCase() : configPath)
  const original = JSON.stringify({ disabled: ['fixture'] })
  await writeFile(legacy, original)
  const host = await load(alias)
  t.after(() => host.close())
  host.start()
  assert.equal(host.status().plugins[0].pid, null)
  assert.deepEqual(JSON.parse(await readFile(canonical, 'utf8')).disabled, ['fixture'])
  assert.equal((await load()).status().plugins[0].enabled, false)
  await host.control('fixture', 'enable')
  await host.close()
  assert.equal((await load(alias)).status().plugins[0].enabled, true)
  assert.equal(await readFile(legacy, 'utf8'), original)
})

test('operator status redacts file access, JSON parse and worker launch errors', async t => {
  const { configPath, load } = await hostFixture(t, [], [sendReady])
  const missing = await load(configPath + '.missing')
  assert.match(missing.status().errors[0], /ENOENT/)
  assert.doesNotMatch(JSON.stringify(missing.status()), /vtuber-host-/)
  await writeFile(configPath + '.invalid', '"private fragment" invalid')
  await writeFile(configPath, JSON.stringify({ plugins: [
    { manifest: 'missing.json', grant: [] },
    { manifest: 'plugins.json.invalid', grant: [] },
    { manifest: 'plugin.json', grant: [], interpreter: configPath + '.missing.exe' },
  ] }))
  const host = await load()
  // This second host must release its working directory before the fixture removes it.
  try {
    host.start()
    await until(() => host.status().plugins[0].state === 'retrying')
  } finally {
    await host.close()
  }
  const data = host.status()
  assert.match(data.errors[0], /missing.json.*ENOENT/)
  assert.match(data.errors[1], /JSON/)
  assert.match(data.plugins[0].events[0].message, /ENOENT/)
  assert.doesNotMatch(JSON.stringify(data), /vtuber-host-|private fragment|missing.exe/)
})

for (const command of ['python.exe', 'python']) test(`Windows venv ${command} EOF withdraws capabilities and permits a new start`,
  { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    const { root, configPath, load } = await hostFixture(t, ['context.provide'], [])
    const env = join(root, '插件 venv')
    execFileSync('python', ['-I', '-m', 'venv', '--without-pip', env], { windowsHide: true, timeout: 8000 })
    const interpreter = join(env, 'Scripts', command)
    await writeFile(configPath, JSON.stringify({ plugins: [{ manifest: 'plugin.json', grant: ['context.provide'], interpreter }] }))
    await writeFile(join(root, 'plugin.mjs'), [
      'import os, sys',
      'assert os.path.samefile(sys.prefix, "插件 venv")',
      'assert os.path.samefile(sys.executable, "插件 venv/Scripts/python.exe")',
      'sys.stdin.readline()',
      'print(\'{"type":"ready","apiVersion":1}\', flush=True)',
      'if not os.path.exists("first"):',
      '    open("first", "w").close()',
      '    os.close(1)',
      'sys.stdin.read()',
    ].join('\n'))
    const host = await load()
    const start = t.mock.method(WorkerProcess.prototype, 'start')
    try {
      host.start()
      const worker = start.mock.calls[0].this as WorkerProcess
      await Promise.race([worker.stdoutDrained, delay(3000, null, { ref: false }).then(() => assert.fail('missing EOF'))])
      assert.equal(host.status().plugins[0].state, 'stopped')
      assert.equal(host.status().plugins[0].pid, null)
      assert.equal(await host.control('fixture', 'start'), 'ok')
      assert.equal(start.mock.callCount(), 2)
      await until(() => host.status().plugins[0].state === 'ready')
      assert.ok(host.status().plugins[0].pid)
      assert.equal(host.status().plugins[0].restarts, 0)
    } finally {
      await host.close()
    }
  })

test('Windows supervisor launch diagnostics survive exit before fd 3 drains', { skip: process.platform !== 'win32' }, async t => {
  const failures: string[] = []
  const worker = new WorkerProcess(join(await tempDir(t), 'missing.exe'), [], async () => {},
    reason => failures.push(reason), {}, { pluginJobPython: 'python' })
  worker.start()
  t.after(() => worker.close())
  const control = worker.child.stdio[3]
  assert.ok(control && 'pause' in control)
  control.pause()
  worker.child.once('exit', () => control.resume())
  await once(worker.child, 'close')
  assert.deepEqual(failures, ['Error: spawn plugin ENOENT'])
})

test('Windows plugins never launch unsupervised when Python is missing', { skip: process.platform !== 'win32' }, async t => {
  const python = join(await tempDir(t), 'missing-supervisor.exe')
  const { host, metrics } = await hostFixture(t, [], [sendReady], { python })
  host.start()
  const snapshot = host.status()
  assert.deepEqual(snapshot.plugins, [])
  assert.match(snapshot.errors[0], /Python/)
  assert.doesNotMatch(snapshot.errors[0], /missing-supervisor/)
  assert.equal(metrics.counters.get('plugin.supervisor.failed'), 1)
  const runtime = await tempDir(t)
  const wiki = await PluginHost.load(undefined, runtime, {
    python, count: name => metrics.count(name), onChat: () => assert.fail(),
    getStagePlayback: () => [], isAudioReady: () => false,
  })
  t.after(() => wiki.close())
  wiki.start()
  assert.equal(metrics.counters.get('plugin.supervisor.failed'), 1)
  await assert.rejects(wiki.control('meme-wiki', 'enable'), /Python/)
  assert.equal(metrics.counters.get('plugin.supervisor.failed'), 2)
  assert.equal(wiki.status().plugins[0].enabled, false)
  assert.equal(wiki.status().plugins[0].pid, null)
  assert.deepEqual(await readdir(runtime), [])
})

test('Windows plugin jobs retire detached helpers on restart, disable, crash, stop and close',
  { skip: process.platform !== 'win32' }, async t => {
    const { host, root } = await hostFixture(t, ['event.filter'], [
      "if (frame.type === 'event.filter') process.exit(19)",
      "const helper = process.getBuiltinModule('node:child_process').spawn(process.execPath,",
      "  ['-e', 'setTimeout(() => process.exit(), 15000)'], { detached: true, stdio: 'ignore', windowsHide: true })",
      'helper.unref()',
      "appendFileSync('pids', JSON.stringify([process.pid, helper.pid]) + '\\n')",
      sendReady,
    ])
    const generation = async () => {
      await until(() => host.status().plugins[0].state === 'ready')
      const lines = (await readFile(join(root, 'pids'), 'utf8')).trim().split('\n')
      const pair: number[] = JSON.parse(lines.at(-1)!)
      assert.equal(host.status().plugins[0].pid, pair[0])
      for (const pid of pair) process.kill(pid, 0)
      return pair
    }
    const retired = (pair: number[]) => until(() => pair.every(pid => {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        return true
      }
    }))
    host.start()
    for (const action of ['restart', 'disable'] as const) {
      const pair = await generation()
      assert.equal(await host.control('fixture', action), 'ok')
      await retired(pair)
    }
    await host.control('fixture', 'enable')
    const crashed = await generation()
    await host.beforeEvent(makeEvent(), config)
    await retired(crashed)
    const restarted = await generation()
    await host.control('fixture', 'stop')
    await retired(restarted)
    await host.control('fixture', 'start')
    const last = await generation()
    await host.close()
    await retired(last)
  })

test('stop cancels an automatic retry and retains the last error in the event list', async t => {
  const { host, frames } = await hostFixture(t, [], ["if (frame.type === 'hello') process.exit(1)"])
  host.start()
  await until(() => host.status().plugins[0].state === 'retrying')
  await host.control('fixture', 'stop')
  await delay(650)
  assert.equal((await frames()).length, 1)
  assert.equal(host.status().plugins[0].state, 'stopped')
  assert.match(host.status().plugins[0].events[1].message, /exit=1/)
})

test('built-in wiki opts in per runtime and retires old tools without waking stopped workers', async t => {
  const runtime = await tempDir(t)
  const load = async (path?: string) => {
    const host = await PluginHost.load(path, runtime, {
      onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => false, count() {},
    })
    t.after(() => host.close())
    host.start()
    return host
  }
  const id = 'meme-wiki'
  const host = await load()
  const status = () => host.status().plugins[0]
  assert.equal(status().builtin, true)
  assert.equal(status().enabled, false)
  assert.equal(status().pid, null)
  assert.deepEqual(status().granted, ['context.provide', 'admin.provide'])
  assert.deepEqual(await readdir(runtime), [])
  const event = makeEvent({ text: '为什么行波管很难过' })
  const signal = new AbortController().signal
  await host.control(id, 'enable')
  await until(() => status().state === 'ready')
  assert.match((await host.references(event, signal))![0], /Traveling-Wave Tube/)
  assert.deepEqual(host.modelTools(), [])
  await host.control(id, 'disableContext')
  await until(() => status().state === 'ready')
  assert.equal(await host.references(event, signal), undefined)
  assert.equal((await host.adminCall(id, 'list', {})).status, 'ok')
  await host.control(id, 'enableTools')
  await until(() => status().state === 'ready')
  const [lookup] = host.modelTools()
  assert.match((await lookup.invoke({ query: '行波管' }, signal))!, /Traveling-Wave Tube/)
  await host.control(id, 'disableTools')
  await until(() => status().state === 'ready')
  assert.equal(await lookup.invoke({ query: '行波管' }, signal), null)
  assert.deepEqual(host.modelTools(), [])
  await host.control(id, 'stop')
  await host.control(id, 'enableTools')
  assert.equal(status().pid, null)
  await host.close()
  const restored = await load()
  await until(() => restored.status().plugins[0].state === 'ready')
  assert.equal(await restored.references(event, signal), undefined)
  assert.equal(restored.modelTools().length, 2)
  await restored.control(id, 'disable')
  await restored.close()
  const custom = await load(join('plugins', id, 'plugins.json'))
  assert.equal(custom.status().plugins[0].builtin, undefined)
  assert.equal(custom.status().plugins[0].enabled, true)
  assert.equal(await custom.control(id, 'enableTools'), 'forbidden')
  assert.equal(custom.status().plugins[0].tools, undefined)
  await custom.close()
  const disabled = await load()
  assert.equal(disabled.status().plugins[0].pid, null)
  assert.equal(disabled.status().plugins[0].enabled, false)
})

test('built-in preferences fail closed and never commit a failed grant change', async t => {
  const runtime = await tempDir(t)
  const file = join(runtime, 'plugins-builtin.json')
  const load = () => PluginHost.load(undefined, runtime, {
    onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => false, count() {},
  })
  const host = await load()
  t.after(() => host.close())
  await host.control('meme-wiki', 'disableContext')
  assert.equal(host.status().plugins[0].pid, null)
  await rm(file)
  await mkdir(file)
  await assert.rejects(host.control('meme-wiki', 'enableTools'))
  assert.deepEqual(host.status().plugins[0].granted, ['admin.provide'])
  assert.equal(host.status().busy, null)
  await rm(file, { recursive: true })
  await writeFile(file, JSON.stringify({ enabled: true, context: true, tools: 'false' }))
  const corrupt = await load()
  t.after(() => corrupt.close())
  corrupt.start()
  assert.deepEqual(corrupt.status().plugins.map(p => p.id), ['voice-input', 'vision-input'])
  assert.match(corrupt.status().errors[0], /plugins-builtin.json/)
})

test('voice playback edges precede finish even with audio_ready queued during a stalled write', async t => {
  const host = await PluginHost.load(undefined, await tempDir(t), {
    onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => true, count() {},
  })
  let resume!: () => void
  const stalled = new Promise<void>(resolve => { resume = resolve })
  const writes: string[] = []
  const send = WorkerProcess.prototype.send
  t.mock.method(WorkerProcess.prototype, 'send', async function (this: WorkerProcess, frame: PluginHostFrame) {
    writes.push(frame.type === 'voice.playback' ? 'playing=' + frame.active : frame.type)
    if (writes.length === 2) await stalled
    await send.call(this, frame)
  })
  t.after(async () => { resume(); await host.close() })
  await host.control('voice-input', 'enable')
  await until(() => writes.length === 2)
  const finish = host.adminCall('voice-input', 'finish', {})
  for (let i = 0; i < 100; i++)
    host.publishStage({ type: 'playback_start', id: 'test', ts: Date.now(), latencyMs: 0 })
  host.publishStage({ type: 'speech_end', id: 'test', ts: Date.now() })
  resume()
  assert.equal((await finish).status, 'ok')
  await until(() => writes.includes('chat.audio_ready'))
  assert.deepEqual(writes, ['hello', 'playing=false', 'playing=true', 'playing=false', 'admin.call', 'chat.audio_ready'])
})

test('vision worker opts in independently, receives Cosy gates and shares one context slot with voice',
  { skip: process.platform !== 'win32' }, async t => {
    const runtime = await tempDir(t)
    const load = async () => {
      const host = await PluginHost.load(undefined, runtime, {
        onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => false, count() {},
      })
      t.after(() => host.close())
      host.start()
      return host
    }
    const gates: boolean[] = []
    const send = WorkerProcess.prototype.send
    t.mock.method(WorkerProcess.prototype, 'send', async function (this: WorkerProcess, frame: PluginHostFrame) {
      if (frame.type === 'vision.pause') gates.push(frame.active)
      await send.call(this, frame)
    })
    const id = 'vision-input'
    const host = await load()
    const vision = host.status().plugins.find(p => p.id === id)!
    assert.equal(vision.enabled, false)
    assert.equal(vision.pid, null)
    assert.deepEqual(vision.granted, ['context.provide', 'admin.provide'])
    host.pauseVision(false)
    assert.equal(await host.control(id, 'enable'), 'ok')
    await until(() => gates.length === 1)
    host.pauseVision(true)
    await until(() => gates.length === 2)
    assert.deepEqual(gates, [false, true])
    assert.deepEqual(await host.adminCall(id, 'astraFrames', true), { status: 'forbidden' })
    assert.equal(await host.gameFrames(true, new AbortController().signal), null)
    const denied = await host.adminCall(id, 'begin', { id: 'fixture', backend: 'astra' })
    assert.ok(denied.status === 'ok' && !denied.reply.ok && denied.reply.error.includes('Astra'))
    assert.deepEqual(await host.adminCall(id, 'status'), {
      status: 'ok', reply: { ok: true, data: { session: null, backends: ['cpu', 'gpu'] } },
    })
    await host.close()
    assert.deepEqual(JSON.parse(await readFile(join(runtime, 'plugins-vision.json'), 'utf8')), { enabled: true })
    const restored = await load()
    await until(() => gates.length === 3)
    assert.equal(gates[2], true)
    assert.deepEqual(restored.status().plugins.filter(p => p.enabled).map(p => p.id), [id])
    await restored.control('voice-input', 'enable')
    await until(() => restored.status().plugins.some(p => p.id === 'voice-input' && p.state === 'ready'))
    const voice = '🎤'.repeat(160), screen = '画面观察：' + '游'.repeat(64)
    const replies = [voice, screen]
    t.mock.method(PluginRPC.prototype, 'request', async (request: unknown) => {
      assert.deepEqual(request, { type: 'context.request', text: '', tags: [] })
      return { type: 'context.result', entries: [replies.shift()] }
    })
    const refs = await restored.references(makeEvent(), new AbortController().signal)
    assert.deepEqual(refs, ['🎤'.repeat(90) + '｜' + screen])
    assert.equal(Array.from(refs![0]).length, 160)
    await restored.control(id, 'disable')
    assert.deepEqual(JSON.parse(await readFile(join(runtime, 'plugins-voice.json'), 'utf8')), { enabled: true })
    assert.deepEqual(JSON.parse(await readFile(join(runtime, 'plugins-vision.json'), 'utf8')), { enabled: false })
  })

test('voice worker is opt-in, isolated from wiki grants and never opens input on launch', async t => {
  const runtime = await tempDir(t)
  const id = 'voice-input'
  const load = async () => {
    const host = await PluginHost.load(undefined, runtime, {
      onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => true, count() {},
    })
    t.after(() => host.close())
    host.start()
    return host
  }
  const host = await load()
  const voice = () => host.status().plugins.find(p => p.id === id)!
  assert.equal(voice().builtin, true)
  assert.equal(voice().enabled, false)
  assert.equal(voice().pid, null)
  assert.equal(await host.control(id, 'enableTools'), 'forbidden')
  assert.equal(await host.control(id, 'enable'), 'ok')
  await until(() => voice().state === 'ready')
  assert.deepEqual(await host.references(makeEvent(), new AbortController().signal), [])
  assert.equal((await host.adminCall(id, 'upsert')).status, 'forbidden')
  assert.deepEqual(await host.adminCall(id, 'begin', { mode: 'listen' }), {
    status: 'ok', reply: { ok: false, error: '采集会话无效。' },
  })
  assert.deepEqual(await host.adminCall(id, 'pulse', { session: '00000000-0000-4000-8000-000000000000' }), {
    status: 'ok', reply: { ok: false, code: 'session_ended', error: '采集会话已结束。' },
  })
  await host.control('meme-wiki', 'enableTools')
  assert.deepEqual(JSON.parse(await readFile(join(runtime, 'plugins-voice.json'), 'utf8')), { enabled: true })
  await host.close()
  const restored = await load()
  await until(() => restored.status().plugins.find(p => p.id === id)?.state === 'ready')
  assert.equal(restored.status().plugins[0].enabled, false)
  assert.deepEqual(restored.status().plugins[0].tools, ['lookup', 'example'])
  await restored.control(id, 'disable')
  await restored.close()
  await writeFile(join(runtime, 'plugins-voice.json'), '{"enabled":"false"}')
  const corrupt = await load()
  assert.deepEqual(corrupt.status().plugins.map(p => p.id), ['meme-wiki', 'vision-input'])
  assert.match(corrupt.status().errors[0], /plugins-voice.json/)
})

test('plugin endpoint accepts only authenticated allowlisted actions and returns no executable paths', async t => {
  const { host, configPath } = await hostFixture(t, ['stage.read'], [sendReady])
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'test', metrics: new Metrics(), onCommand: async () => {},
    voices: [], modelUrl: '', pluginHost: host,
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const url = origin + '/plugins'
  const session = await fetch(origin + '/session', { method: 'POST', body: 'test' })
  const headers = { Authorization: 'Bearer ' + (await session.json()).sessionToken }
  const cmd = { id: 'fixture', action: 'start' }
  const post = (body: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  assert.equal((await fetch(url)).status, 403)
  assert.equal((await fetch(url, { method: 'POST', body: JSON.stringify(cmd) })).status, 403)
  assert.equal((await post({ ...cmd, entry: configPath })).status, 400)
  assert.equal((await post({ ...cmd, action: 'install' })).status, 400)
  assert.equal((await post({ ...cmd, action: 'enableTools' })).status, 403)
  assert.equal((await post({ ...cmd, id: 'unknown' })).status, 404)
  assert.equal((await post('x'.repeat(513))).status, 413)
  assert.equal(host.status().plugins[0].pid, null)
  assert.equal((await post(cmd)).status, 200)
  await until(() => host.status().plugins[0].state === 'ready')
  const response = await fetch(url, { headers })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const data = await response.json()
  assert.deepEqual(data, host.status())
  assert.doesNotMatch(JSON.stringify(data), /interpreter|plugin.mjs|vtuber-host-/)
  assert.equal((await post({ ...cmd, action: 'disable' })).status, 200)
  assert.equal((await post(cmd)).status, 409)
  server.beginShutdown()
  assert.equal((await post({ ...cmd, action: 'enable' })).status, 503)
})

test('PluginHost fails a worker that never completes the handshake', { timeout: 7000 }, async t => {
  const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
  const { host, frames } = await hostFixture(t, [], [])
  host.start()
  await until(() => log.mock.calls.some(call => call.arguments[1] === 'handshake timeout'))
  assert.deepEqual((await frames()).map(frame => frame.type), ['hello'])
})

test('PluginHost sends hello, snapshot and increments, then resyncs a full stage queue', async t => {
  let current = control
  const { host, frames, metrics } = await hostFixture(t, ['stage.read'], [sendReady], {
    getStagePlayback: () => [current],
  })
  host.start()
  await until(async () => (await frames()).length === 2)
  assert.deepEqual(await frames(), [
    { type: 'hello', apiVersion: 1, id: 'fixture', granted: ['stage.read'] },
    { type: 'stage.snapshot', seq: 0, events: [{ type: 'caption', turnId: 'turn', emotion: 'neutral', text: 'initial' }] },
  ])
  host.publishStage({ ...control, text_chunk: 'increment' })
  await until(async () => (await frames()).length === 3)
  assert.deepEqual((await frames())[2], {
    type: 'stage.event', seq: 1, event: { type: 'caption', turnId: 'turn', emotion: 'neutral', text: 'increment' },
  })
  for (let i = 1; i <= 35; i++) {
    current = { ...control, text_chunk: String(i) }
    host.publishStage(current)
  }
  await until(async () => (await frames()).length === 6)
  assert.deepEqual((await frames()).slice(3), [
    { type: 'stage.event', seq: 2, event: { type: 'caption', turnId: 'turn', emotion: 'neutral', text: '1' } },
    { type: 'stage.snapshot', seq: 35, events: [{ type: 'caption', turnId: 'turn', emotion: 'neutral', text: '34' }] },
    { type: 'stage.event', seq: 36, event: { type: 'caption', turnId: 'turn', emotion: 'neutral', text: '35' } },
  ])
  assert.equal(metrics.counters.get('plugin.fixture.stage_resync'), 1)
})

test('PluginHost replies to invalid chat and replay without losing the worker, and sends audio readiness once', async t => {
  let audioReady = false
  const admitted: string[] = []
  const messages = [
    { ...chat, requestId: 'large', text: 'x'.repeat(1025) },
    { ...chat, requestId: 'viewer-id', viewerId: 'invalid viewer' },
    { ...chat, requestId: 'message-id', messageId: 'invalid message' },
    { ...chat, requestId: 'blank-name', nickname: ' \u200b\t' },
    { ...chat, requestId: 'replay', messageId: 'replay' },
    chat,
  ]
  const { host, frames } = await hostFixture(t, ['chat.publish'], [sendReady, sendChats(messages)], {
    isAudioReady: () => audioReady,
    onChat: (id, message) => {
      const event = normalizePluginChat(message, id, 0, config)
      if (event === null) return 'invalid_chat'
      if (message.messageId === 'replay') return 'replay_read_only'
      admitted.push(event.id)
      return null
    },
  })
  host.start()
  await until(async () => (await frames()).length === messages.length + 1)
  assert.deepEqual((await frames()).slice(1), [
    ...messages.slice(0, 4).map(({ requestId }) => ({ type: 'chat.result', requestId, ok: false, error: 'invalid_chat' })),
    { type: 'chat.result', requestId: 'replay', ok: false, error: 'replay_read_only' },
    { type: 'chat.result', requestId: 'request', ok: true },
  ])
  assert.deepEqual(admitted, ['plugin:fixture:test:message'])
  audioReady = true
  host.publishStage(health)
  host.publishStage(health)
  await until(async () => (await frames()).length >= messages.length + 2)
  await host.close()
  assert.deepEqual((await frames()).filter(frame => frame.type === 'chat.audio_ready'), [{ type: 'chat.audio_ready' }])
})

test('PluginHost replies forbidden before checking chat fields', async t => {
  const { host, frames } = await hostFixture(t, [], [sendReady, sendChats([
    { type: 'chat.publish', requestId: 'missing-fields' }, chat,
  ])], { onChat: () => assert.fail('forbidden chat reached onChat') })
  host.start()
  await until(async () => (await frames()).length === 3)
  assert.deepEqual((await frames()).slice(1), ['missing-fields', 'request'].map(requestId =>
    ({ type: 'chat.result', requestId, ok: false, error: 'forbidden' })))
})

test('PluginHost terminates malformed protocol frames', async t => {
  const cases = [
    [[[]], /invalid plugin frame/],
    [[{ type: 'ready', apiVersion: 2 }], /invalid plugin API version/],
    [[ready, ready], /duplicate plugin ready/],
    [[chat], /plugin handshake incomplete/],
    [[ready, { type: 'unknown' }], /invalid V1 plugin frame/],
    [[ready, { ...chat, requestId: 'invalid request' }], /invalid V1 plugin frame/],
  ] as const
  for (const [index, [frames, reason]] of cases.entries()) {
    await t.test('invalid frame ' + index, async t => {
      const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
      const { host } = await hostFixture(t, ['chat.publish'], [sendChats([...frames])], {
        onChat: () => assert.fail('invalid frame reached onChat'),
      })
      host.start()
      await until(() => log.mock.calls.some(call => reason.test(String(call.arguments[1]))))
    })
  }
})

test('PluginHost drains a burst while the plugin pauses stdin to write stdout', async t => {
  const messages = Array.from({ length: 56 }, (_, i) => ({ ...chat, requestId: 'x'.repeat(92) + i, text: 'x'.repeat(1024) }))
  const lines = messages.map(message => JSON.stringify(message)).join('\n') + '\n'
  const { host, frames, metrics } = await hostFixture(t, ['chat.publish'], [
    sendReady,
    "if (frame.type === 'hello') {",
    '  input.pause()',
    '  process.stdout.write(' + JSON.stringify(lines) + ', () => input.resume())',
    '}',
  ])
  host.start()
  await until(async () => (await frames()).length === messages.length + 1)
  assert.deepEqual((await frames()).slice(1), messages.map(({ requestId }) => ({ type: 'chat.result', requestId, ok: true })))
  assert.equal(metrics.counters.get('plugin.fixture.failed'), undefined)
})

test('PluginHost caps pending replies while a stage write is blocked', async t => {
  const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
  let admitted = 0
  const { host } = await hostFixture(t, ['stage.read', 'chat.publish'], [
    "if (frame.type === 'hello') input.pause()",
    sendReady,
    sendChats(Array.from({ length: 80 }, (_, i) => ({ ...chat, requestId: String(i) }))),
    "if (frame.type === 'hello') setTimeout(() => process.exit(0), 700)",
  ], {
    getStagePlayback: () => [{ ...control, text_chunk: 'x'.repeat(2 ** 20) }],
    onChat: () => {
      admitted++
      return null
    },
  })
  host.start()
  await until(() => log.mock.calls.some(call => call.arguments[1] === 'reply queue overflow'))
  assert.equal(admitted, 64)
})

test('PluginHost restarts a stalled stage reader after the configured write timeout', { timeout: 8000 }, async t => {
  const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
  let snapshots = 0
  const { host, frames } = await hostFixture(t, ['stage.read'], [
    "if (frame.type === 'hello' && readFileSync(log, 'utf8').split('\\n').length === 2) {",
    '  input.pause()',
    '  setTimeout(() => process.exit(0), 800)',
    '}',
    sendReady,
  ], {
    writeTimeoutMs: 150,
    getStagePlayback: () => ++snapshots === 1 ? [{ ...control, text_chunk: 'x'.repeat(2 ** 20) }] : [],
  })
  host.start()
  await until(() => log.mock.calls.some(call => String(call.arguments[1]).includes('worker stdin write timeout after 150 ms')))
  host.start()
  await until(async () => (await frames()).length >= 3)
  assert.deepEqual((await frames()).map(frame => frame.type), ['hello', 'hello', 'stage.snapshot'])
})

test('PluginHost resets restart budget after a stable ready and caps rapid ready-crash loops', { timeout: 10_000 }, async t => {
  const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
  const { host, frames } = await hostFixture(t, [], [
    "if (frame.type === 'hello') {",
    "  const run = readFileSync(log, 'utf8').split('\\n').length - 1",
    '  send(' + JSON.stringify(ready) + ', () => setTimeout(() => process.exit(1), run === 2 ? 550 : 30))',
    '}',
  ], { restartResetMs: 250 })
  host.start()
  await until(() => log.mock.calls.some(call => String(call.arguments[0]).includes('stopped after 3 restarts')), 8500)
  assert.deepEqual((await frames()).map(frame => frame.type), Array(5).fill('hello'))
})

test('PluginHost start is idempotent and inert after close', async t => {
  const { host, frames } = await hostFixture(t, ['stage.read'], [sendReady])
  host.start()
  host.start()
  await until(async () => (await frames()).length >= 2)
  host.start()
  const stopping = host.control('fixture', 'stop')
  host.start()
  await stopping
  host.start()
  assert.equal(host.status().plugins[0].state, 'stopped')
  await host.close()
  host.start()
  const unopened = await hostFixture(t, [], [sendReady])
  await unopened.host.close()
  unopened.host.start()
  await delay(200)
  assert.deepEqual((await frames()).map(frame => frame.type), ['hello', 'stage.snapshot'])
  assert.deepEqual(await unopened.frames(), [])
})

test('PluginHost drops buffered chat after shutdown starts', async t => {
  let accepted = 0
  let closing: Promise<void> | undefined
  const { host, frames } = await hostFixture(t, ['chat.publish'], [
    sendReady, sendChats([chat, { ...chat, requestId: 'next' }]),
  ], {
    onChat: () => {
      accepted++
      closing = host.close()
      return null
    },
  })
  host.start()
  await until(() => closing !== undefined)
  await closing
  assert.equal(accepted, 1)
  assert.deepEqual((await frames()).map(frame => frame.type), ['hello'])
})

function stageServer(onStageEvent: (event: Payload<ServerPayloads>) => void) {
  return new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), token: 'test',
    onCommand: async () => {}, voices: [], modelUrl: '', onStageEvent,
  })
}

test('StandaloneWSServer stage listener failures do not block WebSocket delivery', async t => {
  const log = t.mock.method(console, 'error', (..._args: unknown[]) => {})
  const server = stageServer(() => { throw new Error('listener failed') })
  await server.listen(0)
  const ws = new WebSocket('ws://127.0.0.1:' + server.boundPort + '/ws?role=stage')
  t.after(async () => {
    ws.terminate()
    await server.close()
  })
  await once(ws, 'open')
  const messages = on(ws, 'message', { signal: AbortSignal.timeout(3000) })
  server.publish(control)
  for await (const [data] of messages) {
    const frame = JSON.parse(data.toString())
    if (frame.type !== 'control') continue
    assert.equal(frame.id, control.id)
    assert.ok(log.mock.calls.some(call => call.arguments[0] === 'ws.stage_event'))
    break
  }
})

test('StandaloneWSServer forwards playback events only for the active stage turn', () => {
  const events: Payload<ServerPayloads>[] = []
  const server = stageServer(event => events.push(event))
  const playback = { type: 'playback_start', id: control.id, ts: Date.now(), latencyMs: 0 } as const
  const end = { type: 'speech_end', id: control.id, ts: Date.now() } as const
  const interrupt = { type: 'BARGE_IN', id: control.id, reason: 'operator' } as const
  const done = { type: 'speak_done', id: control.id, ok: true, cancelled: true, firstAudioMs: 0 } as const
  server.publish({ ...interrupt, id: 'filler' })
  server.publish({ ...playback, id: 'filler' })
  server.publish(health)
  server.publish(control)
  server.publish({ ...end, id: 'filler' })
  server.publish({ ...interrupt, id: 'filler' })
  server.publish(playback)
  server.publish(end)
  server.publish(interrupt)
  server.publish(done)
  assert.deepEqual(events, [health, control, playback, end, interrupt])
})

test('desktop CLI validates and forwards --plugins-config to the managed kernel', () => {
  assert.throws(() => parseDesktopArgs(['--input', 'replay.jsonl', '--plugins-config', 'x']), /replay/)
  assert.throws(() => parseDesktopArgs(['--speed=2']), /replay/)
  assert.throws(() => parseDesktopArgs(['--plugins-config']), /--plugins-config requires a value/)
  assert.throws(() => parseDesktopArgs(['--plugins-config', '--demo']), /--plugins-config requires a value/)
  const path = 'path with spaces/plugins.json'
  const args = parseDesktopArgs(['--plugins-config', path])
  assert.equal(args.pluginsConfig, path)
  assert.deepEqual(buildManagedKernelArgs(args, 8787).slice(-2), ['--plugins-config', path])
  assert.ok(!buildManagedKernelArgs(parseDesktopArgs([]), 8787).includes('--plugins-config'))
})

test('event observers and filters get projected input, never raw UID or mutable paid metadata', async t => {
  const { host, frames, metrics } = await hostFixture(t, ['event.read', 'event.filter'], [
    sendReady,
    `if (frame.type === 'event.filter') {
      const action = frame.event.text === 'skip' ? 'drop' : 'replace'
      send({type:'event.result', requestId:frame.requestId, action, text:'  ＠主播 请问  ', tags:['sc'], uid:'other', id:'fake'})
    }`,
  ])
  host.start()
  await until(() => host.status().plugins[0].state === 'ready')
  const config = makeDummyConfig()
  const chat = makeEvent()
  assert.deepEqual(await host.beforeEvent(chat, config), {
    ...chat, text: '@主播 请问', tags: ['chat', 'mention', 'keyword'],
  })
  for (const tag of ['gift', 'sc', 'guard'] as const) {
    const paid = makeEvent({ tags: [tag], id: 'bilibili:12345:upstream-' + tag })
    assert.deepEqual(await host.beforeEvent(paid, config), paid)
  }
  assert.equal(await host.beforeEvent(makeEvent({ text: 'skip' }), config), null)
  assert.equal(metrics.counters.get('drop.plugin_filter'), 1)
  assert.equal(metrics.counters.get('plugin.fixture.event.filter.ignored'), 3)
  assert.equal(host.beforeEvent(makeEvent({ text: 'replay' }), config, true), undefined)
  await until(async () => (await frames()).filter(f => f.type === 'event.received').length === 6)
  const seen = await frames()
  assert.equal(seen.filter(f => f.type === 'event.filter').length, 5)
  assert.doesNotMatch(JSON.stringify(seen), /upstream-sc/)
  for (const frame of seen) {
    if (frame.type === 'event.filter' || frame.type === 'event.received') assert.ok(!('uid' in frame.event))
  }
  assert.equal(await host.references(chat, new AbortController().signal), undefined)
  assert.deepEqual(host.modelTools(), [])
})

test('hooks have a bounded wait, reject wrong/late replies and release pending calls on stop', async t => {
  const { host, frames, metrics } = await hostFixture(t, ['event.filter', 'context.provide'], [
    sendReady,
    `if (frame.type === 'context.request') {
      send({type:'event.result', requestId:frame.requestId, action:'drop'})
      if (frame.text === 'bad') send({type:'context.result', requestId:frame.requestId, entries:[123]})
      if (frame.text === 'hit') send({type:'context.result', requestId:frame.requestId, entries:['  abc  ', 'abc', 'x'.repeat(300)]})
      if (frame.text === 'late') setTimeout(() => send({type:'context.result',requestId:frame.requestId, entries:['stale']}), 120)
    }`,
  ])
  host.start()
  await until(() => host.status().plugins[0].state === 'ready')
  const event = makeEvent()
  assert.deepEqual(await host.beforeEvent(event, config), event)
  assert.equal(metrics.counters.get('plugin.fixture.event.filter.timeout'), 1)
  const lookup = (text: string) => host.references(makeEvent({ text }), new AbortController().signal)
  assert.deepEqual(await lookup('bad'), [])
  assert.deepEqual(await lookup('late'), [])
  assert.deepEqual(await lookup('hit'), ['abc', 'x'.repeat(160)])
  await until(() => (metrics.counters.get('plugin.fixture.reply.unmatched') ?? 0) >= 4)
  const abort = new AbortController()
  const pending = host.references(event, abort.signal)
  abort.abort()
  assert.deepEqual(await pending, [])
  const stop = lookup('stop')
  await host.control('fixture', 'stop')
  assert.deepEqual(await stop, [])
  assert.equal(host.beforeEvent(event, config), undefined)
  for (const frame of await frames()) {
    if (frame.type === 'context.request')
      assert.deepEqual(Object.keys(frame).sort(), ['requestId', 'tags', 'text', 'type'])
  }
})

test('RPC backpressure does not accumulate stale requests or let one reply satisfy two calls', async () => {
  const metrics = new Metrics()
  let samples = 0
  const rpc = new PluginRPC(() => {}, name => metrics.count(name), () => { samples++ })
  const pending = Array.from({ length: 33 }, () => rpc.request({ type: 'context.request', text: 'x', tags: ['chat'] }))
  const first = rpc.next()
  assert.ok(first?.type === 'context.request')
  const reply = { type: 'context.result', entries: ['ok'] }
  rpc.receive(first.requestId, reply)
  rpc.receive(first.requestId, reply)
  rpc.close()
  const result = await Promise.all(pending)
  assert.deepEqual(result.filter(Boolean), [reply])
  assert.equal(metrics.counters.get('context.request.busy'), 1)
  assert.equal(metrics.counters.get('reply.unmatched'), 1)
  assert.equal(rpc.next(), undefined)
  assert.equal(samples, 1)
})

test('concurrent filters preserve arrival order and do not undo revocation, dedup or interrupt', async () => {
  const checks = new Map<string, (event: ReturnType<typeof makeEvent> | null) => void>()
  const aborted: string[] = []
  let filtersEmpty = 0
  const decisions: Decision[] = []
  const metrics = new Metrics()
  const window = new Window(metrics, d => decisions.push(d), () => false, () => false,
    (event, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => aborted.push(event.id))
      checks.set(event.id, resolve)
    }))
  window.onActivity(() => {}, () => { filtersEmpty++ })
  const a = makeEvent({ id: 'a', text: 'first' })
  const b = makeEvent({ id: 'b', text: 'second', uid: '1002' })
  window.accept(a)
  window.accept(a)
  window.accept(b)
  checks.get(b.id)!(b)
  await Promise.resolve()
  window.flush()
  assert.equal(decisions.length, 0)
  checks.get(a.id)!(a)
  await Promise.resolve()
  window.flush()
  assert.equal(decisions[0].selected, a)
  assert.deepEqual(decisions[0].others, [b])
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)
  const sc = makeEvent({ id: 'c', tags: ['sc'] })
  window.accept(sc)
  assert.ok(window.hasCandidates)
  assert.equal(window.revoke([sc.id]), 1)
  checks.get(sc.id)!(sc)
  const next = makeEvent({ id: 'd' })
  window.accept(next)
  window.discard()
  checks.get(next.id)!(next)
  assert.deepEqual(aborted, ['c', 'd'])
  await Promise.resolve()
  window.flush()
  assert.equal(decisions.length, 1)
  assert.ok(!window.hasCandidates)
  const dropped = makeEvent({ id: 'drop' })
  window.accept(dropped)
  checks.get(dropped.id)!(null)
  await Promise.resolve()
  assert.equal(filtersEmpty, 1)
  assert.ok(!window.hasCandidates)
})

test('UTF-8 BOM in both manifest and loading list is accepted', async t => {
  const dir = await tempDir(t)
  const file = join(dir, 'plugins.json')
  await writeFile(join(dir, 'index.mjs'), '')
  await writeFile(join(dir, 'plugin.json'), '\uFEFF' + JSON.stringify({
    id: 'bom', apiVersion: 1, entry: 'index.mjs', permissions: ['context.provide'],
  }))
  await writeFile(file, '\uFEFF' + JSON.stringify({ plugins: [{ manifest: 'plugin.json', grant: ['context.provide'] }] }))
  assert.deepEqual((await loadPluginConfig(file)).map(p => p.id), ['bom'])
})

test('RPC accepts a valid reply before a delayed timeout callback and ignores replies after timeout', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const metrics = new Metrics()
  const rpc = new PluginRPC(() => {}, key => metrics.count(key), (key, ms) => metrics.sample(key, ms))
  const request = { type: 'context.request', text: 'test', tags: ['chat'] } as const
  const reply = { type: 'context.result', entries: ['ok'] }
  const first = rpc.request(request)
  const a = rpc.next()
  assert.ok(a?.type === 'context.request')
  t.mock.timers.tick(30)
  now = 52 // Event loop delayed. The timer is due, but the reader runs first.
  rpc.receive(a.requestId, reply)
  assert.deepEqual(await first, reply)
  t.mock.timers.tick(100)
  assert.equal(metrics.p95(request.type), 52)
  assert.equal(metrics.counters.has('context.request.timeout'), false)
  const second = rpc.request(request)
  const b = rpc.next()
  assert.ok(b?.type === 'context.request')
  now += 40
  t.mock.timers.tick(40)
  rpc.receive(b.requestId, reply)
  assert.equal(await second, null)
  assert.equal(metrics.counters.get('context.request.timeout'), 1)
  assert.equal(metrics.counters.get('reply.unmatched'), 1)
})
