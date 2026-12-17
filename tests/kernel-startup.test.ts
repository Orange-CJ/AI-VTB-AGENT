import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { baseSettings } from './fixtures'
import {
  loadConfig,
  DEFAULT_PERSONA,
  LEGACY_DEFAULT_PERSONA,
  defaults,
  loadPersistedSettings,
  readPersistedSettings,
  saveSettings,
} from '../server/config'
import { decodeControl } from '../server/StandaloneWSServer'
import { spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'

test('R2-Persona-Default-And-Migration: built-in defaults and persisted legacy persona upgrade seamlessly while preserving custom personas', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-r2-persona-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const exampleCfg = JSON.parse(await readFile(join(process.cwd(), 'config.example.json'), 'utf8'))
  assert.equal(DEFAULT_PERSONA, exampleCfg.persona)

  // 1) Minimal config without persona inherits updated DEFAULT_PERSONA
  const minCfgPath = join(dir, 'min.config.json')
  await writeFile(minCfgPath, JSON.stringify({ port: 8787 }))
  const minCfg = await loadConfig(minCfgPath)
  assert.equal(minCfg.persona, DEFAULT_PERSONA)

  // 2) Config still containing LEGACY_DEFAULT_PERSONA upgrades to DEFAULT_PERSONA
  const legacyCfgPath = join(dir, 'legacy.config.json')
  await writeFile(legacyCfgPath, JSON.stringify({ port: 8787, persona: LEGACY_DEFAULT_PERSONA }))
  const upgradedCfg = await loadConfig(legacyCfgPath)
  assert.equal(upgradedCfg.persona, DEFAULT_PERSONA)

  // 3) Read-only load leaves settings.json untouched; explicit persistence migrates in-place
  const rtLegacy = join(dir, 'rt-legacy')
  await saveSettings(
    {
      ...defaults(minCfg),
      revision: 4,
      temperature: 0.85,
      persona: LEGACY_DEFAULT_PERSONA,
    },
    rtLegacy
  )
  const beforeDisk = await readFile(join(rtLegacy, 'settings.json'), 'utf8')
  const readOnly = await readPersistedSettings(rtLegacy, defaults(minCfg), decodeControl)
  assert.equal(readOnly.migrated, true)
  assert.equal(readOnly.settings.persona, DEFAULT_PERSONA)
  assert.equal(await readFile(join(rtLegacy, 'settings.json'), 'utf8'), beforeDisk)

  const loadedSettings = await loadPersistedSettings(rtLegacy, defaults(minCfg), decodeControl, {
    persistMigration: true,
  })
  assert.equal(loadedSettings.persona, DEFAULT_PERSONA)
  assert.equal(loadedSettings.revision, 4)
  assert.equal(loadedSettings.temperature, 0.85)
  const persistedDisk = JSON.parse(await readFile(join(rtLegacy, 'settings.json'), 'utf8'))
  assert.equal(persistedDisk.persona, DEFAULT_PERSONA)

  // 4) Custom user persona is preserved verbatim in both config and persisted settings
  const customPersona = '你是自定义主播，只用短句回答。'
  const customCfgPath = join(dir, 'custom.config.json')
  await writeFile(customCfgPath, JSON.stringify({ port: 8787, persona: customPersona }))
  const customCfg = await loadConfig(customCfgPath)
  assert.equal(customCfg.persona, customPersona)

  const rtCustom = join(dir, 'rt-custom')
  await saveSettings({ ...defaults(minCfg), revision: 2, persona: customPersona }, rtCustom)
  const loadedCustom = await loadPersistedSettings(rtCustom, defaults(minCfg), decodeControl)
  assert.equal(loadedCustom.persona, customPersona)
})

test('kernel startup handles early managed stop and closes after a token write failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-start-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const probe = createNetServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const addr = probe.address()
  assert.ok(addr && typeof addr === 'object')
  probe.close()
  await once(probe, 'close')
  const config = join(root, 'config.json')
  await writeFile(config, JSON.stringify({ room: '', port: addr.port, blivechatPort: addr.port === 12450 ? 12451 : 12450 }))
  await mkdir(join(root, 'desktop-token'))
  for (const managed of [true, false]) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts', '--config', config, '--runtime-dir', root,
      ...(managed ? ['--managed'] : [])], { windowsHide: true, timeout: 10000 })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data })
    if (managed) child.stdin.end('stop\n')
    const [code] = await once(child, 'close')
    assert.equal(code, managed ? 0 : 1, log)
    assert.doesNotMatch(log, /kernel.ready|\.shutdown/)
    if (!managed) assert.match(log, /kernel.start[\s\S]*desktop-token/)
  }
})

test('R3-Bind-First-Persona-Migration: failed bind leaves settings, recording and audit paths untouched', async t => {
  const blocker = createNetServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(
    () =>
      new Promise<void>(resolve => {
        blocker.close(() => resolve())
      })
  )
  const addr = blocker.address()
  assert.ok(addr && typeof addr === 'object')
  const occupiedPort = addr.port

  const rtDir = await mkdtemp(join(tmpdir(), 'vtuber-r3-bind-'))
  t.after(() => rm(rtDir, { recursive: true, force: true }))
  const cfgPath = join(rtDir, 'config.json')
  const recording = join(rtDir, 'record.jsonl')
  const auditRoot = join('artifacts', 'audits', basename(rtDir))
  t.after(() => rm(auditRoot, { recursive: true, force: true }))
  await writeFile(
    cfgPath,
    JSON.stringify({
      port: occupiedPort,
      blivechatPort: occupiedPort === 12450 ? 12451 : 12450,
      room: '',
    })
  )
  await saveSettings(
    {
      ...baseSettings,
      revision: 5,
      temperature: 0.8,
      persona: LEGACY_DEFAULT_PERSONA,
    },
    rtDir
  )
  const beforeRaw = await readFile(join(rtDir, 'settings.json'), 'utf8')

  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'server/main.ts', '--config', cfgPath, '--runtime-dir', rtDir, '--port', String(occupiedPort),
        '--demo', '--demo-audit', '--record', recording],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stderr }))
  })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /EADDRINUSE/u)
  assert.equal(await readFile(join(rtDir, 'settings.json'), 'utf8'), beforeRaw)
  await assert.rejects(stat(recording), { code: 'ENOENT' })
  await assert.rejects(stat(auditRoot), { code: 'ENOENT' })
})
