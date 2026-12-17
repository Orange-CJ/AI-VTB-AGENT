import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { desktopExitCode, stopManagedKernel } from '../desktop/shutdown.mjs'
import { attachChildSignals } from '../tools/accept.mjs'

const unexpectedKill = () => assert.fail('unexpected forced stop')

for (const code of [0, 1, 23]) {
  test(`AR03 desktop reports managed kernel exit ${code} after stop`, async () => {
    const child = spawn(process.execPath, ['-e', `
      let input = ''
      process.stdin.on('data', chunk => { input += chunk })
      process.stdin.on('end', () => { process.exitCode = input === 'stop\\n' ? ${code} : 97 })
    `], { windowsHide: true })
    const result = await stopManagedKernel(child, unexpectedKill)
    assert.equal(child.exitCode, code)
    assert.deepEqual(result, { code, signal: null })
    assert.equal(desktopExitCode(0, result), code)
  })
}

test('AR03 a signal during shutdown is a failure', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null as NodeJS.Signals | null,
    stdin: { end() { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM') } },
  })
  const result = await stopManagedKernel(child, unexpectedKill)
  assert.deepEqual(result, { code: null, signal: 'SIGTERM' })
  assert.equal(desktopExitCode(0, result), 1)
})

test('AR03 a timed-out kernel cannot report success after a forced stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const kills: string[] = []
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, stdin: { end() {} },
    kill(signal: string) { kills.push(signal); child.emit('exit', 0, null) },
  })
  const result = stopManagedKernel(child, () => child.kill('SIGKILL'))
  t.mock.timers.tick(14_999)
  await setImmediate()
  assert.deepEqual(kills, [])
  t.mock.timers.tick(1)
  const done = await result
  assert.deepEqual(kills, ['SIGKILL'])
  assert.deepEqual(done, { timeoutMs: 15_000 })
  assert.equal(desktopExitCode(0, done), 1)
})

test('AR03 a prior kernel exit counts, and an existing application failure takes precedence', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: 23, signalCode: null })
  const result = await stopManagedKernel(child, unexpectedKill)
  assert.equal(desktopExitCode(0, result), 23)
  assert.equal(desktopExitCode(7, result), 7)
  assert.equal(desktopExitCode(0, await stopManagedKernel({ pid: undefined }, unexpectedKill)), 1)
})

test('AR03 --no-kernel keeps the desktop result', async () => {
  const result = await stopManagedKernel(null, unexpectedKill)
  assert.equal(desktopExitCode(0, result), 0)
  assert.equal(desktopExitCode(7, result), 7)
})

test('OP03 a late clean exit after control and input drain cancels the desktop deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, stdin: { end() {} },
  })
  const stopped = stopManagedKernel(child, unexpectedKill)
  t.mock.timers.tick(14_000)
  child.emit('exit', 0, null)
  assert.equal(desktopExitCode(0, await stopped), 0)
  t.mock.timers.tick(1_000)
})

for (const [audit, graceMs] of [[false, 15_000], [true, 20_000]] as const) {
  test(`OP03 CLI reserves final write time with audit=${audit}`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const signals = new EventEmitter()
    const child = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, kill: t.mock.fn(() => true),
    })
    attachChildSignals(child, { platform: 'win32', signals, audit })
    signals.emit('SIGINT')
    t.mock.timers.tick(graceMs - 1)
    assert.equal(child.kill.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(child.kill.mock.callCount(), 1)
    child.emit('exit', null, 'SIGTERM')
  })
}

test('OP03 kernel reports shutdown phases and preserves the startup failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-stop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const blocker = createServer().listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => { blocker.close() })
  const address = blocker.address()
  assert.ok(address && typeof address === 'object')
  const config = join(root, 'config.json')
  const port = address.port
  await writeFile(config, JSON.stringify({ room: '', port, blivechatPort: port === 12450 ? 12451 : 12450 }))
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts', '--config', config,
    '--runtime-dir', root, '--managed'], { windowsHide: true, timeout: 10_000 })
  let output = ''
  let errors = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { errors += chunk })
  const [code] = await once(child, 'close')
  assert.equal(code, 1, errors)
  assert.match(errors, /EADDRINUSE/)
  const report = output.trim().split('\n').filter(Boolean).map(row => JSON.parse(row)).find(row => row.type === 'kernel.stopped')
  assert.ok(report, output)
  assert.equal(report.exitCode, 1)
  assert.equal(report.graceMs, 15_000)
  for (const stage of ['hub.drain', 'input', 'turn', 'memory.force', 'tts', 'device', 'audit', 'memory.drain']) {
    assert.ok(report.phasesMs[stage] >= 0 && report.phasesMs[stage] <= report.elapsedMs, stage)
  }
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
