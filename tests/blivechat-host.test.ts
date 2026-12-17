import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BliveChatHostManager, isTaskkillProcessNotFound } from '../server/BliveChatHostManager'
import { loadConfig } from '../server/config'
import { waitForWorker } from './fixtures'
import { loopback } from './fixtures/http'
import { fixtureDir } from './fixtures/workspace'

class FakeHost extends EventEmitter {
  readonly pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout = null
  readonly stderr = null
  finish() {
    this.exitCode = 0
    this.emit('close', 0, null)
  }
  get child(): ChildProcess { return this as unknown as ChildProcess }
}

test('R05 BliveChat drains both pipes without unbounded logging while disk is stalled', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  const stdout = new EventEmitter(), stderr = new EventEmitter()
  Object.assign(child, { stdout, stderr })
  let release!: () => void
  const lines: string[] = []
  const log = new Writable({
    highWaterMark: 16384,
    write(chunk, _, done) {
      lines.push(chunk.toString())
      if (chunk.length === 16384) release = done
      else done()
    },
  })
  const mock = t.mock.method(fs, 'createWriteStream', () => log)
  syncBuiltinESMExports()
  let live = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, probeUrl: async () => live ? 'blivechat' : 'offline',
    spawnProcess: () => { live = true; return child.child }, killTree: async () => child.finish(),
  })
  try {
    await manager.start()
    const chunk = Buffer.alloc(16384)
    for (let i = 0; i < 128; i++) {
      stdout.emit('data', chunk)
      stderr.emit('data', chunk)
    }
    assert.equal(log.writableLength, chunk.length)
    release()
    assert.match(lines.at(-1)!, /dropped 4177920 bytes/)
    stdout.emit('data', Buffer.from('recovered'))
    assert.equal(lines.at(-1), 'recovered')
    stdout.emit('data', chunk)
    stderr.emit('data', chunk)
    child.finish()
    const closed = manager.close()
    const released = delay(20).then(() => release())
    await closed
    assert.equal(log.writableFinished, true)
    await released
    assert.match(lines.at(-1)!, /dropped 16384 bytes/)
    assert.equal(lines.filter(line => line.includes('dropped')).length, 2)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    await manager.close()
  }
})

test('R05 closing cancels a stalled launch log before spawning BliveChat', { timeout: 2000 }, async t => {
  const dir = await fixtureDir(t)
  let started!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  let release!: () => void
  const log = new Writable({ write(_chunk, _enc, done) { release = done; started() } })
  const mock = t.mock.method(fs, 'createWriteStream', () => log)
  syncBuiltinESMExports()
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, probeUrl: async () => 'offline',
    spawnProcess: () => assert.fail('spawned after close'),
  })
  try {
    const start = assert.rejects(manager.start(), /内核正在关闭/u)
    await writing
    await manager.close()
    await start
    assert.equal(log.destroyed, true)
    assert.equal(manager.status.state, 'stopped')
  } finally {
    release?.()
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('B03 original mkdir failure rolls back startup and allows a retry', async t => {
  const dir = await fixtureDir(t)
  const notDirectory = join(dir, 'regular-file')
  await writeFile(notDirectory, 'fixture')
  const child = new FakeHost()
  let reachable = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: notDirectory, probeUrl: async () => reachable ? 'blivechat' : 'offline',
    spawnProcess: () => { reachable = true; return child.child }, killTree: async () => child.finish(),
  })
  t.after(() => manager.close())
  await assert.rejects(manager.start(), /EEXIST|ENOTDIR/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  assert.ok(manager.status.error)
  await rm(notDirectory)
  assert.equal(await manager.start(), 'started')
  await manager.stop()
  t.diagnostic('B03: mkdir failure restored stopped/unmanaged/no PID; retry started and stopped the fixture')
})

test('B03 original unconfirmed exit fails stop, retains ownership and permits retry', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  let killAttempts = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: async () => spawned ? 'blivechat' : 'offline', spawnProcess: () => { spawned = true; return child.child },
    killTree: async () => { if (++killAttempts === 2) child.finish() }, stopTimeoutMs: 30,
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  await assert.rejects(manager.stop(), /进程退出超时/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['error', true, child.pid])
  await assert.rejects(manager.start(), /重试停止/u)
  assert.equal(await manager.stop(), 'stopped')
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  t.diagnostic('B03: stop failed with original PID retained; only observed close released ownership')
})

test('B03 failed log open and failed kill command report errors without losing the owned child', async t => {
  const dir = await fixtureDir(t)
  const logPath = join(dir, 'blivechat-host.log')
  await mkdir(logPath)
  const child = new FakeHost()
  let spawned = false
  let failKill = true
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: async () => spawned ? 'blivechat' : 'offline', spawnProcess: () => { spawned = true; return child.child },
    killTree: async () => { if (failKill) throw new Error('taskkill exit=1'); child.finish() },
  })
  try {
    await assert.rejects(manager.start(), /EISDIR|EACCES|EPERM/u)
    assert.equal(spawned, false)
    assert.equal(manager.status.state, 'stopped')
    await rmdir(logPath)
    assert.equal(await manager.start(), 'started')
    await assert.rejects(manager.close(), /taskkill exit=1/u)
    assert.equal(manager.status.pid, child.pid)
    assert.equal(manager.status.state, 'error')
  } finally {
    failKill = false
    await manager.close()
  }
  assert.equal(manager.status.pid, null)
})

test('B03 shutdown during initial probing prevents a late child spawn', async t => {
  const dir = await fixtureDir(t)
  let finishProbe!: (state: 'offline') => void
  const probing = new Promise<'offline'>(resolve => { finishProbe = resolve })
  const observed = new EventEmitter()
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: () => { observed.emit('probe'); return probing },
    spawnProcess: () => assert.fail('spawn after shutdown started'),
  })
  const probe = once(observed, 'probe')
  const start = assert.rejects(manager.start(), /内核正在关闭/u)
  await probe
  const closed = manager.close()
  finishProbe('offline')
  await Promise.all([start, closed])
  assert.equal(manager.status.state, 'stopped')
})

test('M05 parent exit releases ownership before pipes close and late close cannot release the next host', async t => {
  const dir = await fixtureDir(t)
  const old = new FakeHost()
  const next = new FakeHost()
  let running: FakeHost | null = null
  let starts = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    probeUrl: async () => running === null ? 'offline' : 'blivechat',
    spawnProcess: () => {
      running = ++starts === 1 ? old : next
      return running.child
    },
    killTree: async target => {
      assert.equal(target, next.child)
      next.finish()
    },
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  running = null
  old.exitCode = 1
  old.emit('exit', 1, null)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  assert.equal(await manager.stop(), 'already_stopped')
  assert.equal(await manager.start(), 'started')
  old.emit('close', 1, null)
  assert.equal(manager.status.state, 'running')
  assert.equal(await manager.stop(), 'stopped')
})

test('B03 stop settles cleanly when child closes before killTree rejects', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    probeUrl: async () => (spawned ? 'blivechat' : 'offline'),
    spawnProcess: () => {
      spawned = true
      return child.child
    },
    killTree: async () => {
      child.finish()
      throw new Error('taskkill race exit=128')
    },
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  assert.equal(await manager.stop(), 'stopped')
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
})

test('B03 early exit and close during starting skips killTree and restores stopped state', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let killCalls = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    pollIntervalMs: 5,
    probeUrl: async () => 'offline',
    spawnProcess: () => {
      setTimeout(() => {
        child.exitCode = 1
        child.emit('exit', 1, null)
        child.emit('close', 1, null)
      }, 5)
      return child.child
    },
    killTree: async () => {
      killCalls++
    },
  })
  t.after(() => manager.close())
  await waitForWorker(assert.rejects(manager.start(), /提前退出/u), 3000)
  assert.equal(killCalls, 0)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
})

test('B03 late killTree rejection after stopTimeoutMs does not trigger unhandledRejection', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    stopTimeoutMs: 25,
    probeUrl: async () => (spawned ? 'blivechat' : 'offline'),
    spawnProcess: () => {
      spawned = true
      return child.child
    },
    killTree: async () => {
      await delay(60)
      throw new Error('late taskkill failure')
    },
  })
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled)
    child.finish()
    await manager.close()
  })
  assert.equal(await manager.start(), 'started')
  await assert.rejects(manager.stop(), /进程退出超时/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['error', true, child.pid])
  await delay(80)
  assert.deepEqual(unhandled, [])
})

test('isTaskkillProcessNotFound matches numeric exit code 128 only', () => {
  assert.equal(isTaskkillProcessNotFound(Object.assign(new Error('not found'), { code: 128 })), true)
  assert.equal(isTaskkillProcessNotFound({ code: 128 }), true)
  assert.equal(isTaskkillProcessNotFound({ code: 1 }), false)
  assert.equal(isTaskkillProcessNotFound({ code: '128' }), false)
  assert.equal(isTaskkillProcessNotFound({ code: 'ENOENT' }), false)
  assert.equal(isTaskkillProcessNotFound(null), false)
  assert.equal(isTaskkillProcessNotFound(undefined), false)
})

test('B06 original omitted port and 404 fixture reject collision and identify only BliveChat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p2-blivechat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'fixture.json')
  for (const config of [{ port: 12450 }, { port: 12450, blivechatPort: 12450 }]) {
    await writeFile(configPath, JSON.stringify(config))
    await assert.rejects(loadConfig(configPath), /cannot match/u)
  }
  await writeFile(configPath, JSON.stringify({ port: 12450, blivechatPort: 12451 }))
  assert.equal((await loadConfig(configPath)).blivechatPort, 12451)

  let payload: object | null = null
  const port = await loopback(t, (request, response) => {
    if (payload === null || request.url !== '/api/plugin/plugins') response.writeHead(404).end()
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, port,
    spawnProcess: () => assert.fail('a listener occupied by another service must not spawn a host'),
  })
  t.after(() => manager.close())
  assert.equal((await manager.refreshProbe()).state, 'stopped')
  await assert.rejects(manager.start(), /已被其他 HTTP 服务占用/u)
  payload = { plugins: [{ id: 'unrelated' }] }
  assert.equal((await manager.refreshProbe()).state, 'stopped')
  payload = { plugins: [{ id: 'fixture', enabled: true, isStarted: true, isConnected: false }] }
  assert.equal((await manager.refreshProbe()).state, 'external')
  await assert.rejects(manager.stop(), /外部/u)
  t.diagnostic('default and explicit collisions rejected, 404 and unrelated JSON rejected, BliveChat schema recognized')
})
