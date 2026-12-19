import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { decodeControl } from '../server/StandaloneWSServer'
import { defaults, loadConfig, loadDotEnv, readPersistedSettings, saveSettings, saveStageState, ttsWorkerPath, writeStageReady, writeTokenFile } from '../server/config'
import { baseSettings, makeDummyConfig } from './fixtures'

test('loadDotEnv loads unset keys from .env without overriding existing process.env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-env-'))
  const envFile = join(dir, 'dotenv.fixture')
  const keyNew = 'VTUBER_TEST_DOTENV_NEW'
  const keyExisting = 'VTUBER_TEST_DOTENV_EXISTING'
  const keyQuote = 'VTUBER_TEST_DOTENV_QUOTE'
  const keyEmpty = 'VTUBER_TEST_DOTENV_EMPTY'
  process.env[keyExisting] = 'from-shell'
  delete process.env[keyNew]
  delete process.env[keyQuote]
  delete process.env[keyEmpty]
  try {
    await writeFile(
      envFile,
      `\uFEFF${keyNew}="loaded-value"\n# comment\n${keyExisting}=should-not-override\n${keyQuote}='\n${keyEmpty}=''\n`,
      'utf8'
    )
    await loadDotEnv(envFile)
    assert.equal(process.env[keyNew], 'loaded-value')
    assert.equal(process.env[keyExisting], 'from-shell')
    assert.equal(process.env[keyQuote], "'")
    assert.equal(process.env[keyEmpty], '')
  } finally {
    delete process.env[keyNew]
    delete process.env[keyExisting]
    delete process.env[keyQuote]
    delete process.env[keyEmpty]
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadDotEnv handles export and inline comments without logging credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-env-'))
  const file = join(dir, 'dotenv.fixture')
  const prefix = 'VTUBER_TEST_ENV_' + process.pid + '_'
  const expected = ['abc', 'abc#def==', 'abc # def', '  #  ', '', 'from-shell']
  t.after(async () => {
    expected.forEach((_, i) => { delete process.env[prefix + i] })
    await rm(dir, { recursive: true, force: true })
  })
  process.env[prefix + 5] = 'from-shell'
  const warn = t.mock.method(console, 'warn', () => {})
  await writeFile(file, [
    '\uFEFFexport ' + prefix + '0=abc # comment',
    prefix + '1=abc#def==',
    prefix + '2="abc # def" # comment',
    prefix + "3='  #  ' # comment",
    prefix + '4= # comment',
    'export ' + prefix + '5=ignored',
    '# comment', '', 'invalid-key=secret-fixture', 'secret-without-assignment',
  ].join('\r\n'))
  await loadDotEnv(file)
  assert.deepEqual(expected.map((_, i) => process.env[prefix + i]), expected)
  const logs = warn.mock.calls.map(call => call.arguments.join(' '))
  assert.equal(logs.length, 2)
  assert.match(logs[0], /第 9 行/)
  assert.match(logs[1], /第 10 行/)
  assert.doesNotMatch(logs.join(' '), /invalid-key|secret/)
})

test('R06 oversized default and legacy personas round-trip without losing other settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vt-persona-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')
  const persona = '🐈'.repeat(3001)
  await writeFile(path, JSON.stringify({ persona }))
  const base = defaults(await loadConfig(path))
  assert.equal(base.persona, '🐈'.repeat(3000))
  for (const value of [base.persona, persona]) {
    await saveSettings({ ...base, persona: value, temperature: 1.3 }, dir)
    const { settings, migrated } = await readPersistedSettings(dir, base, decodeControl)
    assert.equal(migrated, value === persona)
    assert.equal(settings.persona, base.persona)
    assert.equal(settings.temperature, 1.3)
  }
})

test('a provider key must not implicitly target the default DeepSeek URL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-llm-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')
  for (const config of [{ llmKeyEnv: 'OPENAI_API_KEY' }, { llmDialect: 'openai', llmModel: 'gemini-4-hydrogen' }]) {
    await writeFile(path, JSON.stringify(config))
    await assert.rejects(loadConfig(path), /llmUrl/)
  }
  for (const llmUrl of ['   ', 'not a URL', 7, {}]) {
    await writeFile(path, JSON.stringify({ llmDialect: 'responses', llmUrl, llmModel: 'test' }))
    await assert.rejects(loadConfig(path), /^Error: config\.llmUrl /)
  }
  await writeFile(path, JSON.stringify({ llmDialect: 'anthropic', llmUrl: 'https://example.org', llmModel: '   ' }))
  await assert.rejects(loadConfig(path), /config\.llmModel/)
})

test('loadConfig defaults viewer profiles to off and validates overrides at the disk boundary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')
  await writeFile(path, '{}')
  const defaults = await loadConfig(path)
  assert.equal(defaults.viewerProfilesEnabled, false)
  assert.equal(defaults.viewerProfileTtlDays, 30)

  await writeFile(path, '{"viewerProfilesEnabled":true,"viewerProfileTtlDays":7}')
  const enabled = await loadConfig(path)
  assert.equal(enabled.viewerProfilesEnabled, true)
  assert.equal(enabled.viewerProfileTtlDays, 7)

  await writeFile(path, '{"viewerProfileTtlDays":0}')
  await assert.rejects(loadConfig(path), /viewerProfileTtlDays/u)
  await writeFile(path, '{"viewerProfilesEnabled":"false"}')
  await assert.rejects(loadConfig(path), /viewerProfilesEnabled/u)
})

test('loadConfig defaults to cosy, rejects vox/DSP, and tolerates legacy fields', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-config-cosy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')

  await writeFile(path, '{}')
  const defaults = await loadConfig(path)
  assert.equal(defaults.ttsEngine, 'cosy')
  const example = JSON.parse(await readFile('config.example.json', 'utf8'))
  for (const key of ['ttsModel', 'ttsSha256', 'cosyPrompt'] as const)
    assert.equal(defaults[key], example[key], key)
  assert.equal(defaults.python, process.platform === 'win32' ? example.python : 'python')

  await writeFile(path, '{"ttsEngine":"vox"}')
  await assert.rejects(loadConfig(path), /ttsEngine/u)

  await writeFile(path, '{"ttsDspEnabled":true}')
  await assert.rejects(loadConfig(path), /ttsDspEnabled/u)

  await writeFile(
    path,
    JSON.stringify({
      ttsEngine: 'cosy',
      voiceDirectory: '',
      ttsSteps: 10,
      ttsBackend: 'cuda',
      ttsDspEnabled: false,
    })
  )
  const legacy = await loadConfig(path)
  assert.equal(legacy.ttsEngine, 'cosy')
})

test('loadConfig reads a UTF-8 BOM and normalizes PowerShell SHA-256 without changing custom paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-config-sha-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')
  const digest = 'aB13'.repeat(16)
  const input = { ttsSha256: '  ' + digest + '\r\n', ttsModel: 'custom.gguf', python: 'python', port: 19191 }
  await writeFile(path, '\uFEFF' + JSON.stringify(input))
  const config = await loadConfig(path)
  assert.equal(config.ttsSha256, digest.toLowerCase())
  assert.equal(config.ttsModel, input.ttsModel)
  assert.equal(config.python, input.python)
  assert.equal(config.port, input.port)
  for (const ttsSha256 of [null, 42, '', ' \t\r\n', 'g'.repeat(64), digest.slice(1), digest + '0']) {
    await writeFile(path, JSON.stringify({ ttsSha256 }))
    await assert.rejects(loadConfig(path), /config\.ttsSha256/u)
  }
})

test('loadConfig validates room and voiceId at the disk boundary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-config-boundary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')

  await writeFile(path, '{"room":"","voiceId":"bench"}')
  const validEmptyRoom = await loadConfig(path)
  assert.equal(validEmptyRoom.room, '')
  assert.equal(validEmptyRoom.voiceId, 'bench')

  await writeFile(path, '{"room":"123456","voiceId":"小星_01-a"}')
  const validRoom = await loadConfig(path)
  assert.equal(validRoom.room, '123456')
  assert.equal(validRoom.voiceId, '小星_01-a')

  for (const badRoom of ['abc', '   ', '0', '-1', '0123']) {
    await writeFile(path, JSON.stringify({ room: badRoom }))
    await assert.rejects(loadConfig(path), /config\.room/u)
  }

  for (const badVoiceId of ['', '   ', 'bad voice!', 'a'.repeat(65)]) {
    await writeFile(path, JSON.stringify({ voiceId: badVoiceId }))
    await assert.rejects(loadConfig(path), /config\.voiceId/u)
  }
})

test('ttsWorkerPath safely skips missing or inaccessible directories', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-worker-path-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const regularFile = join(dir, 'not-a-dir')
  await writeFile(regularFile, 'x')
  const config = makeDummyConfig({ cudaBin: regularFile })
  const result = ttsWorkerPath(config, join(dir, 'lib'))
  assert.ok(result.includes(join(dir, 'lib')))
  assert.equal(result.includes(regularFile), false)
})

test('loadConfig validates loudness normalization settings and cosyVoices gainDb', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-config-loudness-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')

  await writeFile(path, '{}')
  const defaults = await loadConfig(path)
  assert.equal(defaults.ttsLoudnessNormalize, true)
  assert.equal(defaults.ttsTargetRmsDbfs, -28.5)
  assert.equal(defaults.ttsEmotionGainDb.neutral, 0)
  assert.equal(defaults.ttsEmotionGainDb.happy, 1)
  assert.equal(defaults.ttsEmotionGainDb.sad, -1.5)

  await writeFile(
    path,
    JSON.stringify({
      ttsLoudnessNormalize: false,
      ttsTargetRmsDbfs: -26,
      ttsEmotionGainDb: { neutral: 1.5 },
      cosyVoices: [
        {
          id: 'sample',
          prompt: 'assets/tts/cosy/sample-live-prompt.gguf',
          instruction: '请用平静自然的声音回答<|endofprompt|>',
          gainDb: -1,
          emotions: {
            angry: {
              prompt: 'assets/tts/cosy/sample-angry-prompt.gguf',
              instruction: '请用生气的声音回答<|endofprompt|>',
              gainDb: 0.5,
            },
          },
        },
      ],
    })
  )
  const custom = await loadConfig(path)
  assert.equal(custom.ttsLoudnessNormalize, false)
  assert.equal(custom.ttsTargetRmsDbfs, -26)
  assert.equal(custom.ttsEmotionGainDb.neutral, 1.5)
  assert.equal(custom.ttsEmotionGainDb.happy, 1)
  assert.equal(custom.cosyVoices?.[0].gainDb, -1)
  assert.equal(custom.cosyVoices?.[0].emotions?.angry?.gainDb, 0.5)

  await writeFile(path, '{"ttsLoudnessNormalize":"yes"}')
  await assert.rejects(loadConfig(path), /ttsLoudnessNormalize/u)

  for (const badTarget of [-50, -5, 'loud']) {
    await writeFile(path, JSON.stringify({ ttsTargetRmsDbfs: badTarget }))
    await assert.rejects(loadConfig(path), /ttsTargetRmsDbfs/u)
  }

  for (const badEmotionGain of [{ unknown: 1 }, { happy: 20 }, { sad: 'soft' }, []]) {
    await writeFile(path, JSON.stringify({ ttsEmotionGainDb: badEmotionGain }))
    await assert.rejects(loadConfig(path), /ttsEmotionGainDb/u)
  }

  await writeFile(
    path,
    JSON.stringify({
      cosyVoices: [{ id: 'bad', prompt: 'p.gguf', instruction: 'i', gainDb: 25 }],
    })
  )
  await assert.rejects(loadConfig(path), /cosyVoices/u)
})

function mockRenameErrors(t: TestContext, targetPath: string, errors: string[]) {
  const actualRename = fs.rename
  const sources: string[] = []
  const mocked = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === targetPath) {
      sources.push(String(args[0]))
      const code = errors.shift()
      if (code) throw Object.assign(new Error(`mock ${code}`), { code })
    }
    return actualRename(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  return sources
}

test('saveSettings and saveStageState retry transient rename errors and clean up temp files on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-atomic-write-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const settingsPath = join(dir, 'settings.json')
  await writeFile(settingsPath, JSON.stringify(baseSettings))
  const settingsSources = mockRenameErrors(t, settingsPath, ['EACCES', 'EBUSY'])
  const updatedSettings = { ...baseSettings, revision: 3, temperature: 0.9 }
  await saveSettings(updatedSettings, dir)
  assert.equal(settingsSources.length, 3)
  assert.match(basename(settingsSources[0]), new RegExp(`^settings\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`))
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), updatedSettings)
  assert.deepEqual(await readdir(dir), ['settings.json'])

  const stagePath = join(dir, 'stage-state.json')
  const initialStage = { viewport: { panX: 10, panY: 20, zoom: 1.5 } }
  await writeFile(stagePath, JSON.stringify(initialStage))
  const stageSources = mockRenameErrors(t, stagePath, ['EPERM'])
  const nextStage = { viewport: { panX: 30, panY: -40, zoom: 2.0 } }
  await saveStageState(nextStage, dir)
  assert.equal(stageSources.length, 2)
  assert.match(basename(stageSources[0]), new RegExp(`^stage-state\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`))
  assert.deepEqual(JSON.parse(await readFile(stagePath, 'utf8')), nextStage)

  const exhausted = mockRenameErrors(t, stagePath, Array(5).fill('EPERM'))
  await assert.rejects(
    saveStageState({ viewport: { panX: 99, panY: 99, zoom: 3 } }, dir),
    { code: 'EPERM' }
  )
  assert.equal(exhausted.length, 5)
  assert.deepEqual(JSON.parse(await readFile(stagePath, 'utf8')), nextStage)
  assert.deepEqual((await readdir(dir)).sort(), ['settings.json', 'stage-state.json'])
})

test('token and ready marker writes retry locks and remove unpublished temp files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-token-write-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['operator-token', 'stage-ready']) {
    const write = () => name === 'stage-ready' ? writeStageReady(dir) : writeTokenFile(dir, name, 'fixture')
    const errors = ['EPERM']
    const calls = mockRenameErrors(t, join(dir, name), errors)
    await write()
    assert.equal(calls.length, 2)
    const before = await readFile(join(dir, name), 'utf8')
    errors.push('EACCES', 'EACCES', 'EACCES', 'EACCES', 'EACCES')
    await assert.rejects(write(), { code: 'EACCES' })
    assert.equal(await readFile(join(dir, name), 'utf8'), before)
  }
  assert.deepEqual((await readdir(dir)).sort(), ['operator-token', 'stage-ready'])
})

test('saveSettings creates a fresh instance directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-save-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const instance = join(root, 'nested/instance')
  await saveSettings(baseSettings, instance)
  assert.deepEqual(JSON.parse(await readFile(join(instance, 'settings.json'), 'utf8')), baseSettings)
})
