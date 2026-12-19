import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { buildManagedKernelArgs, desktopAppArgs, parseDesktopArgs } from '../desktop/cli.mjs'
import { loadConfig } from '../server/config'
import { parseLaunchArgs, parseSpeakArgs, readConfigSource } from '../server/config-source.mjs'

test('only an omitted --config tolerates a missing config.local.json in desktop and kernel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cli-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = process.cwd()
  try {
    process.chdir(dir)
    const implicit = parseDesktopArgs([])
    assert.equal(implicit.configPath, undefined)
    assert.equal(buildManagedKernelArgs(implicit, 8787).includes('--config'), false)
    assert.equal((await readConfigSource(implicit.configPath)).port, 8787)
    assert.equal((await loadConfig()).port, 8787)
    for (const args of [['--config', 'config.local.json'], ['--config=./config.local.json']]) {
      const desktop = parseDesktopArgs(args)
      const managed = parseLaunchArgs(buildManagedKernelArgs(desktop, 8787).slice(3))
      assert.equal(managed.options.get('--config'), parseLaunchArgs(args).options.get('--config'))
      await assert.rejects(readConfigSource(desktop.configPath), { code: 'ENOENT' })
      await assert.rejects(loadConfig(managed.options.get('--config')), { code: 'ENOENT' })
    }
    const path = join(dir, 'config.local.json')
    await writeFile(path, '{"port":19080}')
    assert.equal((await loadConfig()).port, 19080)
    assert.equal((await loadConfig('config.local.json')).port, 19080)
    await writeFile(path, '{')
    await assert.rejects(loadConfig(), SyntaxError)
  } finally {
    process.chdir(original)
  }
})

test('CLI preserves isolated desktop options and audit when starting a managed kernel', () => {
  const args = ['--config=isolated/a=b.json', '--runtime-dir=state dir', '--port=19888', '--manifest=files.json',
    '--token-file=custom.token', '--demo', '--demo-audit', '--plugins-config=plugins.json',
    '--danmaku-source=blivechat', '--blivechat-config=bridge.json']
  const desktop = parseDesktopArgs(desktopAppArgs(['electron', '--remote-debugging-port=18981', 'desktop/main.mjs', ...args]))
  assert.deepEqual(desktopAppArgs(['electron', '--config=isolated.json', 'desktop/main.mjs', '--demo']),
    ['--config=isolated.json', '--demo'])
  assert.equal(desktop.userDataDir, resolve('state dir', 'desktop-profile'))
  assert.equal(desktop.tokenFile, resolve('custom.token'))
  assert.equal(desktop.explicitPort, '19888')
  const kernel = parseLaunchArgs(buildManagedKernelArgs(desktop, Number(desktop.explicitPort)).slice(3))
  assert.equal(kernel.explicitPort, 19888)
  assert.equal(kernel.danmakuSource, 'blivechat')
  assert.deepEqual(kernel.options, parseLaunchArgs(['--managed', '--config', 'isolated/a=b.json', '--runtime-dir',
    'state dir', '--port', '19888', '--manifest', 'files.json', '--demo', '--demo-audit', '--plugins-config',
    'plugins.json', '--danmaku-source', 'blivechat', '--blivechat-config', 'bridge.json']).options)
  assert.equal(parseDesktopArgs(['--no-kernel', '--danmaku-source=blivechat']).noKernel, true)
  assert.throws(() => parseDesktopArgs(['--no-kernel', '--demo', '--demo-audit']), /--demo-audit/)
})

test('packaged desktop has no script operand and preserves split options for the managed kernel', () => {
  const args = ['--port', '19119', '--config', 'config dir/test.json', '--runtime-dir', 'state dir']
  const packaged = (...argv: string[]) => desktopAppArgs(['CueTori.exe', ...argv], true)
  assert.deepEqual(packaged(), [])
  assert.deepEqual(packaged(...args), args)
  assert.deepEqual(packaged('--disable-gpu', '--enable-logging=stderr', ...args), args)
  assert.deepEqual(packaged('--no-kernel'), ['--no-kernel'])
  assert.throws(() => parseDesktopArgs(packaged('--prot', '19119')), /Unknown option/)
  const cli = parseDesktopArgs(packaged(...args))
  const kernel = parseLaunchArgs(buildManagedKernelArgs(cli, Number(cli.explicitPort)).slice(3))
  assert.equal(kernel.explicitPort, 19119)
  assert.equal(kernel.options.get('--config'), 'config dir/test.json')
  assert.equal(kernel.options.get('--runtime-dir'), 'state dir')
})

test('CLI accepts known Electron switches only before the app entry', () => {
  const entry = 'desktop/main.mjs'
  const switches = ['--enable-logging', '--enable-logging=stderr', '--disable-logging',
    '--disable-features=HardwareMediaKeyHandling', '--enable-features=CanvasOopRasterization',
    '--inspect=127.0.0.1:0', '--inspect', '--inspect-brk=0']
  const desktop = (...args: string[]) => parseDesktopArgs(desktopAppArgs(['electron', ...args]))
  for (const script of [entry, '--app=' + entry]) {
    const args = desktop(...switches, '--require', 'a.cjs', '-r', 'b.cjs', '--config=isolated.json', script, '--demo')
    assert.equal(args.configPath, 'isolated.json')
    assert.ok(args.demo)
    assert.throws(() => desktop('--runtime-dri=bad', script), /Unknown option/)
    assert.throws(() => desktop('--enable-feature=typo', script), /Unknown option/)
    for (const flag of switches) assert.throws(() => desktop(script, flag), /Unknown option/)
  }
  assert.throws(() => desktop('--remote-debugging-port', '0', entry, '--demo'))
})

test('CLI port accepts decimal digits only, within the existing port range', () => {
  for (const token of ['0x2222', '1e3', '100.0', '+123', ' 123', '123 ', '0', '65536']) {
    assert.throws(() => parseLaunchArgs(['--port', token]), /port/u)
    assert.throws(() => parseDesktopArgs(['--port=' + token]), /port/u)
  }
  assert.equal(parseLaunchArgs(['--port=0001']).explicitPort, 1)
  assert.equal(parseLaunchArgs(['--port', '65535']).explicitPort, 65535)
})

test('CLI preserves replay and TTS destinations and rejects ambiguous startup arguments', () => {
  const replay = parseLaunchArgs(['--input=fixture.jsonl', '--speed=2', '--runtime-dir=isolated'])
  assert.equal(replay.options.get('--input'), 'fixture.jsonl')
  assert.equal(replay.speed, 2)
  assert.equal(parseLaunchArgs([]).options.size, 0)
  for (const args of [['--config='], ['--runtime-dir', '  '], ['--config=a', '--config', 'b'], ['--port=0'],
    ['--demo', '--demo'], ['--demo=false'], ['--demo-audit'], ['--runtime-dri=bad'], ['--config', '--demo']]) {
    assert.throws(() => parseLaunchArgs(args))
    assert.throws(() => parseDesktopArgs(args))
  }
  for (const args of [['--input='], ['--input=a', '--input', 'b'], ['--input=a', '--danmaku-source=web'],
    ['--input=a', '--record=b'], ['--speed=2'], ['--dev', '--manifest=files.json']])
    assert.throws(() => parseLaunchArgs(args))
  assert.deepEqual(parseSpeakArgs(['--text=--demo', '--config=isolated.json', '--out=a=b.pcm']),
    { text: '--demo', configPath: 'isolated.json', outPath: 'a=b.pcm' })
  assert.deepEqual(parseSpeakArgs(['--text', '测试', '--config', 'isolated.json', '--out', 'out.pcm']),
    { text: '测试', configPath: 'isolated.json', outPath: 'out.pcm' })
  for (const args of [['--out='], ['--config', '--out=x'], ['--out=a', '--out', 'b'], ['--ot=file.pcm']])
    assert.throws(() => parseSpeakArgs(['--text=x', ...args]))
})

test('P2-4 desktop forwards --port to managed kernel and loadConfig / server enforce --port override', async t => {
  const withPort = parseDesktopArgs(['--config', 'config.example.json', '--port', '19888', '--demo', '--manifest', 'files.json'])
  const argvWithPort = buildManagedKernelArgs(withPort, 19888)
  assert.equal(argvWithPort[argvWithPort.indexOf('--manifest') + 1], 'files.json')
  assert.throws(() => parseDesktopArgs(['--manifest', '--demo']), /--manifest/)
  assert.equal(parseDesktopArgs(['--manifest=build.json']).manifest, 'build.json')
  assert.throws(() => parseDesktopArgs(['--manifest=']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--manifest', 'b']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--no-kernel']), /--manifest/)
  const portFlag = argvWithPort.indexOf('--port')
  assert.ok(portFlag >= 0)
  assert.equal(argvWithPort[portFlag + 1], '19888')

  const withoutPort = parseDesktopArgs(['--config', 'config.example.json'])
  const argvWithoutPort = buildManagedKernelArgs(withoutPort, 8787)
  assert.equal(argvWithoutPort.includes('--port'), false)
  assert.equal(argvWithoutPort.includes('--manifest'), false)

  const dir = await mkdtemp(join(tmpdir(), 'vtuber-port-override-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfgPath = join(dir, 'config.json')
  await writeFile(cfgPath, JSON.stringify({ port: 8787, blivechatPort: 12450 }))
  assert.equal((await loadConfig(cfgPath, 19888)).port, 19888)
  await assert.rejects(loadConfig(cfgPath, 12450), /cannot match/u)

  // Keep main's chdir inside the fixture so its dotenv lookup cannot reach the checkout.
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e',
    'process.chdir = () => {}; await import(process.argv[1])',
    new URL('../server/main.ts', import.meta.url).href, '--config', cfgPath, '--port', '12450'], {
    cwd: dir, windowsHide: true, timeout: 10000, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, VTUBER_EVENT_TOKENS: '' },
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.ok(stderr.includes('Error: config.blivechatPort cannot match config.port'))
})

test('D1/D2 parseDesktopArgs isolates userData under --runtime-dir and rejects missing values', () => {
  const parsed = parseDesktopArgs(['--config', 'configs/c.json', '--runtime-dir', 'runtime/cosy-candidate', '--demo'])
  assert.equal(parsed.runtimeDir, 'runtime/cosy-candidate')
  assert.equal(parsed.userDataDir, resolve('runtime/cosy-candidate', 'desktop-profile'))
  assert.equal(parsed.demo, true)

  assert.throws(() => parseDesktopArgs(['--runtime-dir', '--demo']), /requires a value/u)
  assert.throws(() => parseDesktopArgs(['--config']), /requires a value/u)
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
