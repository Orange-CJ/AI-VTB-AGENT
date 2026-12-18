import assert from 'node:assert/strict'
import childProcess, { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseLaunchArgs, parseSpeakArgs } from '../server/config-source.mjs'
import { attachChildSignals, isMainModule, runAcceptance } from '../tools/accept.mjs'
import { loadHardwareRoute, loadObsScene } from '../tools/hardware-config.mjs'

test('accept entrypoint matches Windows paths regardless of casing', () => {
  const moduleUrl = 'file:///C:/Repo/tools/accept.mjs'
  assert.equal(isMainModule(String.raw`c:\repo\tools\accept.mjs`, moduleUrl, 'win32'), true)
  assert.equal(isMainModule(String.raw`c:\repo\tools\other.mjs`, moduleUrl, 'win32'), false)
})

test('B12 original wrapper argv interception verifies record/replay isolation and invalid flags', t => {
  const originalSpawn = childProcess.spawn
  const calls: string[][] = []
  const signals = ['SIGINT', 'SIGTERM'] as const
  const originalListeners = signals.map(signal => process.listeners(signal))
  childProcess.spawn = ((_bin: string, args: string[]) => { calls.push(args); return new EventEmitter() }) as typeof childProcess.spawn
  syncBuiltinESMExports()
  try {
    runAcceptance(['record', '--out', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    runAcceptance(['replay', '--input', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    assert.deepEqual(calls.map(args => args.slice(3)), [
      ['--record', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
      ['--input', 'fixture.jsonl', '--speed', '1', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
    ])
    assert.throws(() => runAcceptance(['record', '--out', 'fixture.jsonl', '--config']), /argument/u)
    assert.throws(() => runAcceptance(['replay', '--input', 'fixture.jsonl', '--runtime-dri', 'isolated-state']), /Unknown option/u)
    for (const args of [['record', '--out', '-h'], ['record', '--out', '-myfile'], ['replay', '--input', '-v'],
      ['record', '--out', 'fixture.jsonl', '--runtime-dir', '-c']])
      assert.throws(() => runAcceptance(args), /requires a value/u)
    assert.equal(calls.length, 2)
    runAcceptance(['record', '--out=-h', '--runtime-dir=-c'])
    runAcceptance(['replay', '--input', '-'])
    runAcceptance(['tts', '--text=-h'])
    const record = parseLaunchArgs(calls[2].slice(3))
    assert.equal(record.options.get('--record'), '-h')
    assert.equal(record.options.get('--runtime-dir'), '-c')
    assert.equal(parseLaunchArgs(calls[3].slice(3)).options.get('--input'), '-')
    assert.equal(parseSpeakArgs(calls[4].slice(3)).text, '-h')
    t.diagnostic('B12: both original argv lists included --config and --runtime-dir; invalid flags did not launch a child')
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!originalListeners[index].includes(listener)) process.removeListener(signal, listener)
      }
    })
  }
})

function childSignals(platform: NodeJS.Platform) {
  const signals = new EventEmitter()
  const kills: Array<NodeJS.Signals | number | undefined> = []
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: NodeJS.Signals | number) {
      kills.push(signal)
      return true
    },
  })
  attachChildSignals(child, { platform, forceKillMs: 10, signals })
  return { signals, child, kills }
}

test('accept Windows first SIGINT leaves the child to exit gracefully and clears its deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [])
  child.emit('exit', 0)
  assert.deepEqual(signals.eventNames(), [])
  await delay(30)
  assert.deepEqual(kills, [])
})

test('accept Windows second SIGINT force-kills immediately', () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [undefined])
  child.emit('error', new Error('child failed'))
  assert.deepEqual(signals.eventNames(), [])
})

test('accept Windows first SIGINT force-kills a stalled child at the deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  await delay(30)
  assert.deepEqual(kills, [undefined])
  child.emit('exit', null, 'SIGTERM')
})

test('accept forwards non-Windows signals and Windows SIGTERM only to a live child', () => {
  const linux = childSignals('linux')
  linux.signals.emit('SIGINT')
  linux.signals.emit('SIGTERM')
  assert.deepEqual(linux.kills, ['SIGINT', 'SIGTERM'])
  linux.child.emit('exit', 0)

  const windows = childSignals('win32')
  windows.signals.emit('SIGTERM')
  windows.child.exitCode = 0
  windows.signals.emit('SIGTERM')
  assert.deepEqual(windows.kills, ['SIGTERM'])
  windows.child.emit('exit', 0)

  const linuxTtySignals = new EventEmitter()
  const linuxTtyKills: Array<number | NodeJS.Signals | undefined> = []
  const linuxTtyChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: number | NodeJS.Signals) {
      linuxTtyKills.push(signal)
      return true
    },
  })
  attachChildSignals(linuxTtyChild, { platform: 'linux', forceKillMs: 10, signals: linuxTtySignals, sharedConsole: true })
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, [])
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, ['SIGKILL'])
  linuxTtyChild.emit('exit', 0)
})

test('hardware acceptance requires a named audio endpoint and reads the isolated scene collection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-hardware-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const route = join(root, 'route.json')
  const env = { LIVE2D_ACCEPTANCE_CONFIG: 'custom.json', LIVE2D_ACCEPTANCE_ROUTE: route }
  for (const bad of [{ device: null, deviceName: 'speaker' }, { device: -1, deviceName: 'speaker' }, { device: 1, deviceName: ' ' }]) {
    await writeFile(route, JSON.stringify(bad))
    await assert.rejects(loadHardwareRoute(root, env), /device index and deviceName/)
  }
  await writeFile(route, '\uFEFF{"device":0,"deviceName":"隔离输出"}')
  await writeFile(join(root, 'config.local.json'), '{}')
  const selected = await loadHardwareRoute(root, env)
  assert.ok(selected.protectedFiles.includes('config.local.json'))
  assert.equal(selected.configPath, 'custom.json')
  assert.equal(selected.device, 0)
  assert.equal(selected.deviceName, '隔离输出')
  assert.ok(selected.protectedFiles.includes(route) && selected.protectedFiles.includes('custom.json'))
  const scene = join(root, 'scene.json')
  await writeFile(scene, '{"name":""}')
  await assert.rejects(loadObsScene(scene), /collection name/)
  await writeFile(scene, '\uFEFF{"name":"独立场景"}')
  assert.equal((await loadObsScene(scene)).name, '独立场景')
})

test('D02 hardware session reports failed scene restore, still restores the profile and records hashes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-obs-restore-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^LIVE2D_ACCEPTANCE_/iu.test(key)) delete env[key]
  const session = 'artifacts/acceptance/fixture'
  const base = 'dependencies/obs-isolated/config/obs-studio/basic'
  const scene = base + '/scenes/isolated.json'
  const profile = base + '/profiles/未命名/basic.ini'
  const files: Record<string, string> = {
    [scene]: JSON.stringify({ name: '独立场景', sources: [{ name: '刷新占位', settings: {} }] }),
    [profile]: 'FilePath=original',
    'artifacts/recordings/obs-hold.png': '',
    'config.local.json': '\uFEFF{"voiceId":"test"}',
    'configs/obs-route.local.json': '{"device":7,"deviceName":"隔离输出"}',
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
  await copyFile('tools/hardware-config.mjs', join(root, 'tools/hardware-config.mjs'))
  await mkdir(join(root, 'server'))
  await copyFile('server/config-source.mjs', join(root, 'server/config-source.mjs'))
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
        await fs.unlink('runtime/settings.json')
        throw new Error('injected scene failure')
      }
      return copy(src, dst)
    }
    syncBuiltinESMExports()
  `)
  const child = spawn(process.execPath, ['--import', './fail-scene.mjs', 'tools/hardware-session.mjs', session],
    { cwd: root, windowsHide: true, env })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(stderr, /Current voice missing/)
  assert.match(stderr, /OBS restore failed/)
  assert.match(stderr, /Protected file changed/)
  const before = JSON.parse(await readFile(join(root, session, 'protected-before.json'), 'utf8'))
  const after = JSON.parse(await readFile(join(root, session, 'protected-after.json'), 'utf8'))
  assert.ok(before['runtime/settings.json'])
  assert.equal(after['runtime/settings.json'], null)
  assert.notEqual(before[scene], after[scene])
  assert.equal(before[profile], after[profile])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])

  // A log open failure is asynchronous and must still reach both restore operations.
  await writeFile(join(root, scene), files[scene])
  await writeFile(join(root, 'runtime/settings.json'), '{"voice":"test","idleTalkEnabled":true}')
  const logFailure = session + '-bad-log'
  await mkdir(join(root, logFailure, 'kernel.log'), { recursive: true })
  const broken = spawn(process.execPath, ['tools/hardware-session.mjs', logFailure],
    { cwd: root, env, windowsHide: true, timeout: 5000 })
  let error = ''
  broken.stderr.setEncoding('utf8').on('data', text => { error += text })
  const [failed] = await once(broken, 'close')
  assert.equal(failed, 1, error)
  assert.equal(await readFile(join(root, scene), 'utf8'), files[scene])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])
  assert.match(error, /kernel\.log/)
  assert.equal(JSON.parse(await readFile(join(root, logFailure, 'candidate.json'), 'utf8')).device, 7)
  assert.deepEqual(JSON.parse(await readFile(join(root, logFailure, 'state/settings.json'), 'utf8')),
    { voice: 'test', idleTalkEnabled: false })
  assert.deepEqual(JSON.parse(await readFile(join(root, logFailure, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, logFailure, 'protected-before.json'), 'utf8')))

  // Run the real dotenv loader with the kernel's spawn options, without opening a port or audio device.
  const keys = ['DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_API_KEY',
    'BILI_COOKIE', 'VTUBER_EVENT_TOKENS']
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
    { cwd: root, windowsHide: true, timeout: 8000, env: { ...env, ...Object.fromEntries(keys.map(k => [k, 'fixture-parent'])) } })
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
    { cwd: root, env, windowsHide: true, timeout: 5000 })
  let reason = ''
  stop.stderr.setEncoding('utf8').on('data', text => { reason += text })
  await once(stop, 'close')
  assert.match(reason, /Session interrupted during startup/)
  assert.deepEqual(JSON.parse(await readFile(join(root, interrupted, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, interrupted, 'protected-before.json'), 'utf8')))
  await assert.rejects(stat(join(root, interrupted, 'pids.json')), { code: 'ENOENT' })
})
