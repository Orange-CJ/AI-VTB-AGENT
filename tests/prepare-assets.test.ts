import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtemp, readdir, rm, readFile, writeFile, link, mkdir, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEmotionConfig } from '../contracts/index'
import { syncBuiltinESMExports } from 'node:module'
import { validateModelAssets } from '../server/modelAssets'
import { EXTENDED_SIGNATURE_PARAMS, installModelEmotionMap, runPrepareAssets } from '../tools/prepare-assets.mjs'

test('R1-Prepare-Assets: installModelEmotionMap deploys extended emotions.json cleanly while respecting standard models and existing overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-prepare-emo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const extendedTemplate = await readFile(join(process.cwd(), 'configs', 'emotions.extended.example.json'), 'utf8')

  // 1) Clean 示例角色 directory automatically gets extended emotions.json
  const extendedDir = join(root, 'example')
  await mkdir(extendedDir, { recursive: true })
  const r1 = await installModelEmotionMap({
    targetDir: extendedDir,
    modelFileName: '示例角色.model3.json',
    parameterIds: [...EXTENDED_SIGNATURE_PARAMS, 'ParamEyeLOpen'],
  })
  assert.equal(r1.installed, true)
  assert.equal(r1.reason, 'extended-preset')
  const installed1 = await readFile(join(extendedDir, 'emotions.json'), 'utf8')
  assert.equal(installed1, extendedTemplate)
  const parsed1 = parseEmotionConfig(JSON.parse(installed1))
  assert.ok((parsed1.pout.ParamBlush ?? 0) > 0.5)

  // 2) Renamed folder/model sharing extended signature params also gets extended preset
  const renamedDir = join(root, 'custom')
  await mkdir(renamedDir, { recursive: true })
  const r2 = await installModelEmotionMap({
    targetDir: renamedDir,
    modelFileName: 'avatar.model3.json',
    parameterIds: [...EXTENDED_SIGNATURE_PARAMS],
  })
  assert.equal(r2.installed, true)
  assert.equal(r2.reason, 'extended-preset')
  assert.equal(await readFile(join(renamedDir, 'emotions.json'), 'utf8'), extendedTemplate)

  // 3) Third-party standard model does not get extended mapping
  const stdDir = join(root, 'hiyori')
  await mkdir(stdDir, { recursive: true })
  const r3 = await installModelEmotionMap({
    targetDir: stdDir,
    modelFileName: 'hiyori.model3.json',
    parameterIds: ['ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthOpenY', 'ParamMouthForm'],
  })
  assert.equal(r3.installed, false)
  assert.equal(r3.reason, 'standard-default')

  // 4) Pre-existing emotions.json is preserved unless explicit override is supplied
  const customJson = JSON.stringify({ schemaVersion: 1, mode: 'merge', templates: { happy: { ParamBlush: 0.9 } } })
  await writeFile(join(extendedDir, 'emotions.json'), customJson)
  const r4 = await installModelEmotionMap({
    targetDir: extendedDir,
    modelFileName: '示例角色.model3.json',
    parameterIds: [...EXTENDED_SIGNATURE_PARAMS],
  })
  assert.equal(r4.installed, false)
  assert.equal(r4.preserved, true)
  assert.equal(r4.reason, 'existing')
  assert.equal(await readFile(join(extendedDir, 'emotions.json'), 'utf8'), customJson)

  const r5 = await installModelEmotionMap({
    targetDir: extendedDir,
    modelFileName: '示例角色.model3.json',
    parameterIds: [...EXTENDED_SIGNATURE_PARAMS],
    explicitEmotionMapPath: join(process.cwd(), 'configs', 'emotions.extended.example.json'),
  })
  assert.equal(r5.installed, true)
  assert.equal(r5.reason, 'explicit')
  assert.equal(await readFile(join(extendedDir, 'emotions.json'), 'utf8'), extendedTemplate)
})

const mockCoreScript = [
  'function _em_module(opts) {',
  '  globalThis.Live2DCubismCore = {',
  '    Version: { csmGetVersion: () => 500 },',
  '    Moc: { fromArrayBuffer: () => ({ _release() {} }) },',
  '    Model: {',
  '      fromMoc: () => ({',
  '        parameters: {',
  "          ids: ['ParamEyeLOpen', 'ParamBlush'],",
  '          minimumValues: [0, 0],',
  '          maximumValues: [1, 1],',
  '          defaultValues: [1, 0],',
  '        },',
  '        drawables: { count: 1, maskCounts: [0], masks: [[]] },',
  '        release() {},',
  '      }),',
  '    },',
  '  };',
  '  if (opts && opts.onRuntimeInitialized) opts.onRuntimeInitialized();',
  '}',
  '(function(){return (0,_em_module())})();',
].join('\n')

test('prepare-assets CLI rejects ambiguous options before writes and still accepts Core alone', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-assets-cli-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const core = join(rootDir, 'core.js')
  const mapping = join(rootDir, 'face.json')
  const output = join(rootDir, 'web/public')
  const manifest = join(output, 'assets-manifest.json')
  const previous = Buffer.from('{"model":"/models/keep/ok.model3.json"}\n')
  await mkdir(output, { recursive: true })
  await writeFile(core, mockCoreScript)
  await writeFile(mapping, '{"schemaVersion":1,"mode":"merge","templates":{"happy":{"ParamBlush":0.9}}}')
  await writeFile(manifest, previous)
  const prepare = (...args: string[]) => runPrepareAssets(['--core', core, ...args], { rootDir })
  for (const args of [['--model-dir'], ['--model-dir='], ['--model-dir', '  '], ['--emotion-map'],
    ['--emotion-map', mapping], ['--model-dir', '--emotion-map', mapping], ['--model-dri=avatar'],
    [`--core=${core}`], ['--license=x', '--license', 'y']]) {
    await assert.rejects(prepare(...args), /requires|Unknown option|cannot be repeated/)
    assert.deepEqual(await readFile(manifest), previous)
  }
  assert.deepEqual(await readdir(output), ['assets-manifest.json'])
  assert.equal((await prepare()).model, null)
  assert.equal(await readFile(join(output, 'live2dcubismcore.min.js'), 'utf8'), mockCoreScript)
})

test('model-only import does not execute, overwrite or copy an installed Core', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-model-only-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const source = join(rootDir, 'avatar')
  const installed = join(rootDir, 'dependencies/live2d')
  await mkdir(source)
  await mkdir(installed, { recursive: true })
  const core = join(installed, 'live2dcubismcore.min.js')
  const script = 'throw new Error("never run this in Node")'
  await writeFile(core, script)
  await writeFile(join(source, 'avatar.model3.json'), JSON.stringify({
    Version: 3, FileReferences: { Moc: 'avatar.moc3', Textures: ['tex.png'] },
  }))
  await writeFile(join(source, 'avatar.moc3'), 'model')
  await writeFile(join(source, 'tex.png'), 'texture')
  const result = await runPrepareAssets(['--model-dir', source], { rootDir })
  assert.equal(result.model, '/models/avatar/avatar.model3.json')
  assert.equal(result.coreSha256, null)
  assert.equal(await readFile(core, 'utf8'), script)
  await assert.rejects(stat(join(rootDir, 'web/public/live2dcubismcore.min.js')), { code: 'ENOENT' })
})

test('M15 prepare rejects overlapping trees and linked outputs before mutating the model or config', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-asset-boundary-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const core = join(rootDir, 'core.js')
  await writeFile(core, mockCoreScript)
  const target = join(rootDir, 'web/public/models/avatar')
  const source = join(rootDir, 'src/avatar')
  const config = join(rootDir, 'config.local.json')
  const json = JSON.stringify({ Version: 3, FileReferences: { Moc: 'avatar.moc3', Textures: ['tex.png'], Motions: { Idle: [] } } })
  for (const dir of [source, target]) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'avatar.model3.json'), json)
    await writeFile(join(dir, 'avatar.moc3'), 'model')
    await writeFile(join(dir, 'tex.png'), 'texture')
  }
  const prepare = (dir: string) => runPrepareAssets(['--core', core, '--model-dir', dir], { rootDir })
  await assert.rejects(prepare(target), /重叠/)
  await assert.rejects(prepare(join(rootDir, 'web')), /重叠/)
  const nested = join(target, 'avatar')
  await mkdir(nested)
  await assert.rejects(prepare(nested), /重叠/)
  assert.equal(await readFile(join(target, 'avatar.model3.json'), 'utf8'), json)
  await writeFile(config, '[]')
  await assert.rejects(prepare(source), /JSON 对象/)
  assert.equal(await readFile(config, 'utf8'), '[]')
  await writeFile(config, '{"port":1234}')
  const dest = join(target, 'shared')
  try {
    await link(config, dest)
    await assert.rejects(prepare(source), /链接/)
    await rm(dest)
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM' ||
        (error as NodeJS.ErrnoException).syscall !== 'link') throw error
    t.diagnostic('Windows denied fixture hardlink creation')
  }
  await assert.rejects(stat(join(rootDir, 'web/public/live2dcubismcore.min.js')), { code: 'ENOENT' })
  await prepare(source)
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), { port: 1234, modelUrl: '/models/avatar/avatar.model3.json' })
  assert.equal((await readdir(rootDir)).some(name => name.endsWith('.tmp')), false)
})

test('M15/M26 preparation validates references before publishing and round-trips escaped model names', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-import-rules-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const source = join(rootDir, 'src', 'avatar')
  const core = join(rootDir, 'core.js')
  const model = join(source, 'model#1%.model3.json')
  const cfg = join(rootDir, 'config.local.json')
  await mkdir(source, { recursive: true })
  await writeFile(core, mockCoreScript)
  await writeFile(cfg, '{"port":1234}')
  await writeFile(join(source, 'avatar.moc3'), 'model')
  await writeFile(join(source, 'tex 1.png'), 'texture')
  await writeFile(join(source, 'bad%2fpath.png'), 'texture')
  const refs = { Moc: 'avatar.moc3', Textures: ['tex%201.png'] }
  const prepare = () => runPrepareAssets(['--core', core, '--model-dir', source], { rootDir })
  for (const patch of [{ Textures: ['absent.png'] }, { Textures: ['bad%2fpath.png'] }, { Motions: null }, { Physics: '%2e%2e/bad' }]) {
    await writeFile(model, JSON.stringify({ Version: 3, FileReferences: { ...refs, ...patch } }))
    await assert.rejects(prepare())
    assert.equal(await readFile(cfg, 'utf8'), '{"port":1234}')
    await assert.rejects(stat(join(rootDir, 'web/public')), { code: 'ENOENT' })
  }
  // Pretty-printing the deployed JSON can push a valid-sized source over the runtime limit.
  const compact = JSON.stringify({ Version: 3, FileReferences: refs, note: 'x'.repeat(2 * 1024 * 1024 - 125) })
  assert.ok(Buffer.byteLength(compact) < 2 * 1024 * 1024)
  await writeFile(model, compact)
  await assert.rejects(prepare(), /model3.json 文件过大/)
  assert.equal(await readFile(cfg, 'utf8'), '{"port":1234}')
  await assert.rejects(stat(join(rootDir, 'web/public')), { code: 'ENOENT' })
  await writeFile(model, JSON.stringify({ Version: 3, FileReferences: refs }))
  await writeFile(cfg, '\uFEFF{"port":1234}')
  const manifest = await prepare()
  assert.equal(manifest.model, '/models/avatar/model%231%25.model3.json')
  const { modelUrl, port } = JSON.parse(await readFile(cfg, 'utf8'))
  assert.equal(port, 1234)
  assert.equal(modelUrl, manifest.model)
  assert.deepEqual(await validateModelAssets(modelUrl, [join(rootDir, 'web/public')]), { ok: true })

  // Exact filenames win over URL escapes when both exist. Only the deployed JSON is rewritten.
  await writeFile(join(source, 'tex%201.png'), 'literal')
  await writeFile(join(source, 'tex100%.png'), 'percent')
  await writeFile(join(source, 'face%20.json'), JSON.stringify({ schemaVersion: 1, templates: { happy: { ParamBlush: 0.9 } } }))
  const literal = { ...refs, Textures: ['tex%201.png', 'tex100%.png'], EmotionMap: 'face%20.json' }
  await writeFile(model, JSON.stringify({ Version: 3, FileReferences: literal }))
  const target = join(rootDir, 'web/public/models/avatar/model#1%.model3.json')
  for (let pass = 0; pass < 2; pass++) {
    assert.equal((await prepare()).emotionMap, '/models/avatar/face%2520.json')
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).FileReferences, {
      ...literal, Textures: ['tex%25201.png', 'tex100%25.png'], EmotionMap: 'face%2520.json',
    })
    assert.deepEqual(await validateModelAssets(modelUrl, [join(rootDir, 'web/public')]), { ok: true })
  }
  assert.deepEqual(JSON.parse(await readFile(model, 'utf8')).FileReferences, literal)
})

test('prepare retries config locks, reports cleanup errors and preserves edits made at directory swap', async t => {
  const rootDir = await fs.realpath(await mkdtemp(join(tmpdir(), 'vtuber-import-rename-')))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const source = join(rootDir, 'avatar')
  const core = join(rootDir, 'core.js')
  const config = join(rootDir, 'config.local.json')
  await mkdir(source)
  await writeFile(core, mockCoreScript)
  await writeFile(config, '{"port":1234}')
  await writeFile(join(source, 'a.moc3'), 'model')
  await writeFile(join(source, 'a.png'), 'texture')
  await writeFile(join(source, 'a.model3.json'), JSON.stringify({
    Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['a.png'] },
  }))
  const prepare = () => runPrepareAssets(['--core', core, '--model-dir', source], { rootDir })
  const errors = ['EBUSY', 'EPERM', 'EXDEV']
  const target = join(rootDir, 'web/public/models/avatar')
  let edit: (() => Promise<void>) | undefined
  const { rename, unlink } = fs
  const mockedRename = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[0] === target) await edit?.()
    const code = args[1] === config && errors.shift()
    if (code === 'EBUSY') {
      // A later successful deployment would otherwise be removed by the first writer's rollback.
      await assert.rejects(prepare(), /\.prepare-assets-lock/)
      await assert.rejects(runPrepareAssets(['--core', core], { rootDir }), /\.prepare-assets-lock/)
    }
    if (code) throw Object.assign(new Error(code), { code })
    await rename(...args)
  })
  const mockedUnlink = t.mock.method(fs, 'unlink', async (path: Parameters<typeof unlink>[0]) => {
    if (String(path).startsWith(config + '.')) throw new Error('cleanup failed')
    await unlink(path)
  })
  const diagnostic = t.mock.method(console, 'error', () => {})
  syncBuiltinESMExports()
  t.after(() => {
    mockedRename.mock.restore()
    mockedUnlink.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(prepare(), { code: 'EXDEV' })
  assert.equal(mockedRename.mock.calls.filter(c => c.arguments[1] === config).length, 3)
  assert.equal(diagnostic.mock.calls[0]?.arguments[0], 'config.temp_cleanup')
  assert.equal(await readFile(config, 'utf8'), '{"port":1234}')
  await assert.rejects(stat(target), { code: 'ENOENT' })
  await assert.rejects(stat(join(rootDir, 'web/public/assets-manifest.json')), { code: 'ENOENT' })
  assert.equal((await prepare()).model, '/models/avatar/a.model3.json')

  const extra = join(target, 'user-extra.json')
  for (const value of ['0.4', '0.9', null]) {
    edit = () => value === null ? unlink(extra) : writeFile(extra, value)
    await assert.rejects(prepare(), /模型目录已变化/)
    if (value === null) await assert.rejects(stat(extra), { code: 'ENOENT' })
    else assert.equal(await readFile(extra, 'utf8'), value)
  }
})

test('prepare leaves the previous model, reused custom map and metadata intact on failed replacement', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-import-replace-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const core = join(rootDir, 'core.js')
  const source = join(rootDir, 'src/avatar')
  const output = join(rootDir, 'web/public')
  const target = join(output, 'models/avatar')
  const map = join(target, 'z-old.json')
  const refs = { Moc: 'a.moc3', Textures: ['tex.png'] }
  const prepare = (...args: string[]) => runPrepareAssets(['--core', core, '--model-dir', source, ...args], { rootDir })
  await mkdir(source, { recursive: true })
  await writeFile(core, mockCoreScript)
  await writeFile(join(source, 'a.moc3'), 'old model')
  await writeFile(join(source, 'tex.png'), 'old texture')
  await writeFile(join(source, 'z-old.json'), '{"schemaVersion":1,"templates":{"happy":{"ParamBlush":0.9}}}')
  await writeFile(join(source, 'old.model3.json'), JSON.stringify({
    Version: 3, FileReferences: { ...refs, EmotionMap: 'z-old.json' },
  }))
  const old = await prepare()
  const snapshot = () => Promise.all([map, join(target, 'old.model3.json'), join(target, 'a.moc3'),
    join(target, 'tex.png'), join(output, 'assets-manifest.json'), join(output, 'live2dcubismcore.min.js'),
    join(rootDir, 'config.local.json')].map(path => readFile(path)))
  const before = await snapshot()
  await fs.unlink(join(source, 'old.model3.json'))
  await writeFile(core, mockCoreScript + '\n')
  await writeFile(join(source, 'a.moc3'), 'new model')
  await writeFile(join(source, 'tex.png'), 'new texture')
  await writeFile(join(source, 'z-old.json'), '{"Version":3,"UserData":[]}')
  await mkdir(join(target, 'occupied'))
  const attempt = async (EmotionMap: string) => {
    await writeFile(join(source, 'new.model3.json'), JSON.stringify({
      Version: 3, FileReferences: { ...refs, UserData: 'z-old.json', EmotionMap },
    }))
    await assert.rejects(prepare('--emotion-map', map))
    assert.deepEqual(await snapshot(), before)
    assert.deepEqual(await validateModelAssets(old.model, [output]), { ok: true })
    await assert.rejects(stat(join(target, 'new.model3.json')), { code: 'ENOENT' })
    assert.ok(!(await readdir(rootDir)).some(name => name.startsWith('.prepare-assets-')))
  }
  await attempt('occupied')
  if (process.platform === 'win32') {
    const locked = join(target, 'face.json')
    await writeFile(locked, 'read-only')
    await fs.chmod(locked, 0o444)
    try {
      await attempt('face.json')
    } finally {
      await fs.chmod(locked, 0o644)
    }
  }
})

test('prepare preserves distinct short filenames and required references when overriding a map', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-import-short-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const core = join(rootDir, 'core.js')
  const override = join(rootDir, 'override.json')
  const output = join(rootDir, 'web/public')
  await writeFile(core, mockCoreScript)
  await writeFile(override, '{"schemaVersion":1,"templates":{"happy":{"ParamBlush":0.9}}}')
  for (const id of ['model', 'userdata']) {
    const source = join(rootDir, 'src', id)
    const target = join(output, 'models', id)
    const name = id === 'model' ? 'custom鱼.model3.json' : 'new.model3.json'
    const EmotionMap = id === 'model' ? 'CUSTOM~1.JSO' : 'customEmotion123.json'
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'a.moc3'), 'model')
    await writeFile(join(source, 'tex.png'), 'texture')
    await writeFile(join(source, EmotionMap), 'replaced by explicit map')
    const extra: { UserData?: string } = {}
    if (id === 'userdata') {
      await writeFile(join(source, 'customUserData.json'), '{"Version":3,"UserData":[]}')
      extra.UserData = 'CUSTOM~2.JSO'
      const alias = await fs.realpath(join(source, extra.UserData)).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (alias !== await fs.realpath(join(source, 'customUserData.json'))) {
        t.diagnostic('Volume does not allocate 8.3 aliases for the UserData fixture')
        continue
      }
    }
    await writeFile(join(source, name), JSON.stringify({
      Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['tex.png'], EmotionMap, ...extra },
    }))
    const prepare = (map: string) => runPrepareAssets(['--core', core, '--model-dir', source, '--emotion-map', map], { rootDir })
    const manifest = await prepare(override)
    assert.deepEqual(await validateModelAssets(manifest.model, [output]), { ok: true })
    const installed = join(target, EmotionMap)
    assert.deepEqual(await readFile(installed), await readFile(override))
    if (extra.UserData) {
      assert.deepEqual(await readFile(join(target, extra.UserData)), await readFile(join(source, extra.UserData)))
      await writeFile(join(source, name), JSON.stringify({
        Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['tex.png'], EmotionMap, UserData: 'CUSTOM~1.JSO' },
      }))
      await assert.rejects(prepare(override), /模型资产路径冲突/)
      assert.deepEqual(await readFile(join(target, extra.UserData)), await readFile(join(source, extra.UserData)))
    } else {
      await fs.chmod(installed, 0o444)
      try {
        await prepare(installed)
        assert.deepEqual(await readFile(installed), await readFile(override))
      } finally {
        await fs.chmod(installed, 0o644)
      }
    }
  }
})

test('M15 prepare rejects a junction inside the deployment tree', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-asset-junction-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const source = join(rootDir, 'src/avatar')
  const target = join(rootDir, 'web/public/models/avatar')
  const core = join(rootDir, 'core.js')
  await writeFile(core, mockCoreScript)
  await mkdir(target, { recursive: true })
  await mkdir(source, { recursive: true })
  try {
    await symlink(source, join(target, 'textures'), 'junction')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    return t.skip('Windows denied fixture junction creation')
  }
  await assert.rejects(runPrepareAssets(['--core', core, '--model-dir', source], { rootDir }), /symlinks/)
  await assert.rejects(stat(join(rootDir, 'config.local.json')), { code: 'ENOENT' })
})

test('R2-Invalid-Emotion-Map: runPrepareAssets rejects invalid emotion maps before modifying assets or config.local.json', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-r2-invalid-emo-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const corePath = join(rootDir, 'live2dcubismcore.min.js')
  await writeFile(corePath, mockCoreScript)

  const initialLocal = JSON.stringify({ port: 8787, modelUrl: '/models/keep/ok.model3.json' }, null, 2)
  await writeFile(join(rootDir, 'config.local.json'), initialLocal)

  const modelSrc = join(rootDir, 'src-model', 'avatar')
  await mkdir(modelSrc, { recursive: true })
  await writeFile(join(modelSrc, 'avatar.moc3'), 'moc-bytes')
  await writeFile(join(modelSrc, 'tex.png'), 'png-bytes')
  await writeFile(
    join(modelSrc, 'avatar.model3.json'),
    JSON.stringify({ Version: 3, FileReferences: { Moc: 'avatar.moc3', Textures: ['tex.png'] } })
  )

  const badOverride = join(rootDir, 'bad-emotions.json')
  await writeFile(badOverride, JSON.stringify({ schemaVersion: 0, templates: {} }))

  await assert.rejects(
    () => runPrepareAssets(['--core', corePath, '--model-dir', modelSrc, '--emotion-map', badOverride], { rootDir }),
    /schemaVersion 必须为 1/u
  )
  assert.equal(await readFile(join(rootDir, 'config.local.json'), 'utf8'), initialLocal)
  await assert.rejects(() => stat(join(rootDir, 'web', 'public', 'models')))
  await assert.rejects(() => stat(join(rootDir, 'web', 'public', 'assets-manifest.json')))

  // Also reject invalid emotions.json inside the source model directory itself
  await writeFile(join(modelSrc, 'emotions.json'), JSON.stringify({ schemaVersion: 0, templates: {} }))
  await assert.rejects(
    () => runPrepareAssets(['--core', corePath, '--model-dir', modelSrc], { rootDir }),
    /schemaVersion 必须为 1/u
  )
  assert.equal(await readFile(join(rootDir, 'config.local.json'), 'utf8'), initialLocal)
  await assert.rejects(() => stat(join(rootDir, 'web', 'public', 'models')))
})

test('R2-Declared-EmotionMap-Override: --emotion-map updates declared FileReferences.EmotionMap so runtime sees override', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-r2-declared-emo-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const corePath = join(rootDir, 'live2dcubismcore.min.js')
  await writeFile(corePath, mockCoreScript)

  const modelSrc = join(rootDir, 'src-model', 'fish')
  await mkdir(join(modelSrc, 'presets'), { recursive: true })
  await writeFile(join(modelSrc, 'fish.moc3'), 'moc-bytes')
  await writeFile(join(modelSrc, 'tex.png'), 'png-bytes')
  await writeFile(
    join(modelSrc, 'presets', 'builtin.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )
  await writeFile(
    join(modelSrc, 'fish.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'fish.moc3', Textures: ['tex.png'], EmotionMap: 'presets/builtin.json' },
    })
  )

  const overridePath = join(rootDir, 'override=custom.json')
  await writeFile(
    overridePath,
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } })
  )

  const manifest = await runPrepareAssets(
    ['--core', corePath, '--model-dir', modelSrc, '--emotion-map', overridePath],
    { rootDir }
  )
  assert.equal(manifest.model, '/models/fish/fish.model3.json')
  assert.equal(manifest.emotionMap, '/models/fish/presets/builtin.json')

  const publicRoot = join(rootDir, 'web', 'public')
  assert.deepEqual(await validateModelAssets('/models/fish/fish.model3.json', [publicRoot]), { ok: true })

  // Resolve exact FileReferences.EmotionMap path just as Live2DHost.load() does
  const deployedModel = JSON.parse(await readFile(join(publicRoot, 'models', 'fish', 'fish.model3.json'), 'utf8'))
  const effectiveRel = deployedModel.FileReferences.EmotionMap ?? 'emotions.json'
  const effectiveConfig = parseEmotionConfig(
    JSON.parse(await readFile(join(publicRoot, 'models', 'fish', effectiveRel), 'utf8'))
  )
  assert.equal(effectiveConfig.happy.ParamBlush, 0.9)

  // Standalone installModelEmotionMap without modelJson option also detects EmotionMap from disk
  const secondOverride = join(rootDir, 'override2.json')
  await writeFile(
    secondOverride,
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.75 } } })
  )
  const standalone = await installModelEmotionMap({
    targetDir: join(publicRoot, 'models', 'fish'),
    modelFileName: 'fish.model3.json',
    explicitEmotionMapPath: secondOverride,
  })
  assert.equal(standalone.relativePath, 'presets/builtin.json')
  const updatedConfig = parseEmotionConfig(
    JSON.parse(await readFile(join(publicRoot, 'models', 'fish', 'presets', 'builtin.json'), 'utf8'))
  )
  assert.equal(updatedConfig.happy.ParamBlush, 0.75)
  const repeated = await runPrepareAssets(
    [`--core=${corePath}`, `--model-dir=${modelSrc}`, `--emotion-map=${overridePath}`], { rootDir }
  )
  assert.equal(repeated.model, manifest.model)
  assert.equal(repeated.emotionMap, manifest.emotionMap)
  assert.deepEqual(await readFile(join(publicRoot, 'models/fish', effectiveRel)), await readFile(overridePath))
})

test('R3-RePrepare-Preserves-Target-EmotionMap: re-running prepare-assets without --emotion-map keeps target custom emotion map intact', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-r3-reprepare-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const corePath = join(rootDir, 'live2dcubismcore.min.js')
  await writeFile(corePath, mockCoreScript)
  const publicRoot = join(rootDir, 'web', 'public')

  // Case A: source includes default emotions.json (0.1), target customized to 0.9
  const srcA = join(rootDir, 'src-a', 'modelA')
  if (process.platform === 'win32') {
    const existing = join(publicRoot, 'models', 'modela')
    await mkdir(existing, { recursive: true })
    await writeFile(join(existing, 'existing.txt'), 'existing')
  }
  await mkdir(srcA, { recursive: true })
  await writeFile(join(srcA, 'modelA.moc3'), 'moc-bytes')
  await writeFile(join(srcA, 'tex.png'), 'png-bytes')
  await writeFile(
    join(srcA, 'modelA.model3.json'),
    JSON.stringify({ Version: 3, FileReferences: { Moc: 'modelA.moc3', Textures: ['tex.png'] } })
  )
  await writeFile(
    join(srcA, 'emotions.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )

  await runPrepareAssets(['--core', corePath, '--model-dir', srcA], { rootDir })
  const targetEmotionA = join(publicRoot, 'models', 'modelA', 'emotions.json')
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmotionA, 'utf8'))).happy.ParamBlush, 0.1)

  await writeFile(
    targetEmotionA,
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } })
  )
  await runPrepareAssets(['--core', corePath, '--model-dir', srcA], { rootDir })
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmotionA, 'utf8'))).happy.ParamBlush, 0.9)
  const customA = await readFile(targetEmotionA)
  await runPrepareAssets(['--core', corePath, '--model-dir', srcA, '--emotion-map', targetEmotionA], { rootDir })
  assert.deepEqual(await readFile(targetEmotionA), customA)

  // Case B: source declares FileReferences.EmotionMap (0.1); overridden to 0.9 on Run 1, preserved on Run 2 without --emotion-map, updated by Run 3 with --emotion-map
  const srcB = join(rootDir, 'src-b', 'modelB')
  await mkdir(join(srcB, 'presets'), { recursive: true })
  await writeFile(join(srcB, 'modelB.moc3'), 'moc-bytes')
  await writeFile(join(srcB, 'tex.png'), 'png-bytes')
  await writeFile(
    join(srcB, 'presets', 'builtin.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )
  await writeFile(
    join(srcB, 'modelB.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelB.moc3', Textures: ['tex.png'], EmotionMap: 'presets/builtin.json' },
    })
  )

  const override09 = join(rootDir, 'override-09.json')
  await writeFile(override09, JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } }))
  await runPrepareAssets(['--core', corePath, '--model-dir', srcB, '--emotion-map', override09], { rootDir })
  const targetEmotionB = join(publicRoot, 'models', 'modelB', 'presets', 'builtin.json')
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmotionB, 'utf8'))).happy.ParamBlush, 0.9)

  const m2 = await runPrepareAssets(['--core', corePath, '--model-dir', srcB], { rootDir })
  assert.equal(m2.emotionMap, '/models/modelB/presets/builtin.json')
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmotionB, 'utf8'))).happy.ParamBlush, 0.9)
  await runPrepareAssets(['--core', corePath, '--model-dir', srcB, '--emotion-map', targetEmotionB], { rootDir })
  assert.deepEqual(await readFile(targetEmotionB), await readFile(override09))

  const override05 = join(rootDir, 'override-05.json')
  await writeFile(override05, JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.5 } } }))
  await runPrepareAssets(['--core', corePath, '--model-dir', srcB, '--emotion-map', override05], { rootDir })
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmotionB, 'utf8'))).happy.ParamBlush, 0.5)
})

test('R4-RePrepare-Source-Path-Change-Preserves-Old-Custom-Map: source switching EmotionMap path does not clobber deployed custom mapping', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-r4-path-change-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const corePath = join(rootDir, 'live2dcubismcore.min.js')
  await writeFile(corePath, mockCoreScript)
  const publicRoot = join(rootDir, 'web', 'public')

  // Case 1: Deployed model uses default emotions.json (0.9); new source adds EmotionMap: presets/next.json (0.2) + default emotions.json (0.1)
  const v1C = join(rootDir, 'v1', 'modelC')
  await mkdir(v1C, { recursive: true })
  await writeFile(join(v1C, 'modelC.moc3'), 'moc-bytes')
  await writeFile(join(v1C, 'tex.png'), 'png-bytes')
  await writeFile(
    join(v1C, 'modelC.model3.json'),
    JSON.stringify({ Version: 3, FileReferences: { Moc: 'modelC.moc3', Textures: ['tex.png'] } })
  )
  await runPrepareAssets(['--core', corePath, '--model-dir', v1C], { rootDir })

  const targetEmoC = join(publicRoot, 'models', 'modelC', 'emotions.json')
  await writeFile(
    targetEmoC,
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } })
  )

  const v2C = join(rootDir, 'v2', 'modelC')
  await mkdir(join(v2C, 'presets'), { recursive: true })
  await writeFile(join(v2C, 'modelC.moc3'), 'moc-bytes')
  await writeFile(join(v2C, 'tex.png'), 'png-bytes')
  await writeFile(
    join(v2C, 'presets', 'next.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.2 } } })
  )
  await writeFile(
    join(v2C, 'emotions.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )
  await writeFile(
    join(v2C, 'modelC.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelC.moc3', Textures: ['tex.png'], EmotionMap: 'presets/next.json' },
    })
  )

  const mC = await runPrepareAssets(['--core', corePath, '--model-dir', v2C], { rootDir })
  assert.equal(mC.emotionMap, '/models/modelC/emotions.json')
  assert.equal(parseEmotionConfig(JSON.parse(await readFile(targetEmoC, 'utf8'))).happy.ParamBlush, 0.9)
  assert.deepEqual(await validateModelAssets('/models/modelC/modelC.model3.json', [publicRoot]), { ok: true })
  const deployedC = JSON.parse(await readFile(join(publicRoot, 'models', 'modelC', 'modelC.model3.json'), 'utf8'))
  const effectiveRelC = deployedC.FileReferences.EmotionMap ?? 'emotions.json'
  assert.equal(effectiveRelC, 'emotions.json')
  assert.equal(
    parseEmotionConfig(JSON.parse(await readFile(join(publicRoot, 'models', 'modelC', effectiveRelC), 'utf8'))).happy.ParamBlush,
    0.9
  )

  // Case 2: Deployed model uses EmotionMap: presets/custom.json (0.9); new source changes to EmotionMap: presets/v2.json (0.2)
  const v1D = join(rootDir, 'v1', 'modelD')
  await mkdir(join(v1D, 'presets'), { recursive: true })
  await writeFile(join(v1D, 'modelD.moc3'), 'moc-bytes')
  await writeFile(join(v1D, 'tex.png'), 'png-bytes')
  await writeFile(
    join(v1D, 'presets', 'custom.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )
  await writeFile(
    join(v1D, 'modelD.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelD.moc3', Textures: ['tex.png'], EmotionMap: 'presets/custom.json' },
    })
  )
  const override09 = join(rootDir, 'override-r4-09.json')
  await writeFile(override09, JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } }))
  await runPrepareAssets(['--core', corePath, '--model-dir', v1D, '--emotion-map', override09], { rootDir })

  const v2D = join(rootDir, 'v2', 'modelD')
  await mkdir(join(v2D, 'presets'), { recursive: true })
  await writeFile(join(v2D, 'modelD.moc3'), 'moc-bytes')
  await writeFile(join(v2D, 'tex.png'), 'png-bytes')
  await writeFile(
    join(v2D, 'presets', 'v2.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.2 } } })
  )
  await writeFile(
    join(v2D, 'presets', 'custom.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.05 } } })
  )
  await writeFile(
    join(v2D, 'emotions.json'),
    JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.1 } } })
  )
  await writeFile(
    join(v2D, 'modelD.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelD.moc3', Textures: ['tex.png'], EmotionMap: 'presets/v2.json' },
    })
  )

  const mD = await runPrepareAssets(['--core', corePath, '--model-dir', v2D], { rootDir })
  assert.equal(mD.emotionMap, '/models/modelD/presets/custom.json')
  assert.deepEqual(await validateModelAssets('/models/modelD/modelD.model3.json', [publicRoot]), { ok: true })
  const deployedD = JSON.parse(await readFile(join(publicRoot, 'models', 'modelD', 'modelD.model3.json'), 'utf8'))
  const effectiveRelD = deployedD.FileReferences.EmotionMap ?? 'emotions.json'
  assert.equal(effectiveRelD, 'presets/custom.json')
  assert.equal(
    parseEmotionConfig(JSON.parse(await readFile(join(publicRoot, 'models', 'modelD', effectiveRelD), 'utf8'))).happy.ParamBlush,
    0.9
  )

  // The new package reuses the chosen file's old path for a required asset.
  const oldMap = join(publicRoot, 'models/modelD', effectiveRelD)
  const newMap = join(publicRoot, 'models/modelD/presets/v2.json')
  const refs = { Moc: 'modelD.moc3', Textures: ['tex.png'], UserData: effectiveRelD }
  const modelFile = join(v2D, 'modelD.model3.json')
  const prepare = () => runPrepareAssets(['--core', corePath, '--model-dir', v2D, '--emotion-map', oldMap], { rootDir })
  await writeFile(join(v2D, effectiveRelD), '{"Version":3,"UserData":[]}')
  await writeFile(modelFile, JSON.stringify({ Version: 3, FileReferences: { ...refs, EmotionMap: effectiveRelD } }))
  await assert.rejects(prepare(), /表情映射路径与模型资产冲突/)
  assert.deepEqual(await readFile(oldMap), await readFile(override09))
  await writeFile(modelFile, JSON.stringify({ Version: 3, FileReferences: { ...refs, EmotionMap: 'presets/v2.json' } }))
  assert.equal((await prepare()).emotionMap, '/models/modelD/presets/v2.json')
  assert.deepEqual(await readFile(newMap), await readFile(override09))
  assert.deepEqual(await readFile(oldMap), await readFile(join(v2D, effectiveRelD)))

  // Case 3: Explicit --emotion-map overrides cleanly to the new source's declared EmotionMap
  const override04 = join(rootDir, 'override-r4-04.json')
  await writeFile(override04, JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.4 } } }))
  const mDOverride = await runPrepareAssets(
    ['--core', corePath, '--model-dir', v2D, '--emotion-map', override04],
    { rootDir }
  )
  assert.equal(mDOverride.emotionMap, '/models/modelD/presets/v2.json')
  const deployedDAfter = JSON.parse(await readFile(join(publicRoot, 'models', 'modelD', 'modelD.model3.json'), 'utf8'))
  assert.equal(deployedDAfter.FileReferences.EmotionMap, 'presets/v2.json')
  assert.equal(
    parseEmotionConfig(JSON.parse(await readFile(join(publicRoot, 'models', 'modelD', 'presets', 'v2.json'), 'utf8'))).happy.ParamBlush,
    0.4
  )
})

test('R5-Repeated-Model-Rename-Preserves-Custom-EmotionMap: consecutive .model3.json renames keep active custom emotion map and clean stale model files', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'vtuber-r5-rename-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const corePath = join(rootDir, 'live2dcubismcore.min.js')
  await writeFile(corePath, mockCoreScript)
  const publicRoot = join(rootDir, 'web', 'public')

  const makeVersion = async (
    ver: string,
    modelFile: string,
    declaredMap: string,
    presets: Record<string, number>,
    defaultBlush: number
  ) => {
    const dir = join(rootDir, ver, 'modelE')
    await mkdir(join(dir, 'presets'), { recursive: true })
    await writeFile(join(dir, 'modelE.moc3'), 'moc-bytes')
    await writeFile(join(dir, 'tex.png'), 'png-bytes')
    for (const [rel, val] of Object.entries(presets)) {
      await writeFile(
        join(dir, rel),
        JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: val } } })
      )
    }
    await writeFile(
      join(dir, 'emotions.json'),
      JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: defaultBlush } } })
    )
    await writeFile(
      join(dir, modelFile),
      JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'modelE.moc3', Textures: ['tex.png'], EmotionMap: declaredMap },
      })
    )
    return dir
  }

  const v1 = await makeVersion('v1', 'first.model3.json', 'presets/custom.json', { 'presets/custom.json': 0.1 }, 0.35)
  const override09 = join(rootDir, 'override-09.json')
  await writeFile(override09, JSON.stringify({ schemaVersion: 1, mode: 'replace', templates: { happy: { ParamBlush: 0.9 } } }))
  await runPrepareAssets(['--core', corePath, '--model-dir', v1, '--emotion-map', override09], { rootDir })

  // Second release renames .model3.json and changes EmotionMap
  const v2 = await makeVersion(
    'v2',
    'second.model3.json',
    'presets/v2.json',
    { 'presets/custom.json': 0.1, 'presets/v2.json': 0.2 },
    0.35
  )
  const m2 = await runPrepareAssets(['--core', corePath, '--model-dir', v2], { rootDir })
  assert.equal(m2.model, '/models/modelE/second.model3.json')
  assert.equal(m2.emotionMap, '/models/modelE/presets/custom.json')

  // Third release renames .model3.json again
  const v3 = await makeVersion(
    'v3',
    'third.model3.json',
    'presets/v3.json',
    { 'presets/custom.json': 0.1, 'presets/v3.json': 0.25 },
    0.35
  )
  const m3 = await runPrepareAssets(['--core', corePath, '--model-dir', v3], { rootDir })
  assert.equal(m3.model, '/models/modelE/third.model3.json')
  assert.equal(m3.emotionMap, '/models/modelE/presets/custom.json')

  const modelDir = join(publicRoot, 'models', 'modelE')
  const rootModels = (await readdir(modelDir)).filter(name => name.endsWith('.model3.json'))
  assert.deepEqual(rootModels, ['third.model3.json'])
  const deployed3 = JSON.parse(await readFile(join(modelDir, 'third.model3.json'), 'utf8'))
  assert.equal(deployed3.FileReferences.EmotionMap, 'presets/custom.json')
  assert.equal(
    parseEmotionConfig(JSON.parse(await readFile(join(modelDir, 'presets', 'custom.json'), 'utf8'))).happy.ParamBlush,
    0.9
  )

  // Legacy dirty target having stale files (including a stray file matching the incoming name) still resolves active one from assets-manifest.json
  await writeFile(
    join(modelDir, 'stale.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelE.moc3', Textures: ['tex.png'], EmotionMap: 'emotions.json' },
    })
  )
  await writeFile(
    join(modelDir, 'fourth.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'modelE.moc3', Textures: ['tex.png'], EmotionMap: 'emotions.json' },
    })
  )
  const v4 = await makeVersion(
    'v4',
    'fourth.model3.json',
    'presets/v4.json',
    { 'presets/custom.json': 0.1, 'presets/v4.json': 0.28 },
    0.35
  )
  const m4 = await runPrepareAssets(['--core', corePath, '--model-dir', v4], { rootDir })
  assert.equal(m4.emotionMap, '/models/modelE/presets/custom.json')
  const deployed4 = JSON.parse(await readFile(join(modelDir, 'fourth.model3.json'), 'utf8'))
  assert.equal(deployed4.FileReferences.EmotionMap, 'presets/custom.json')
  assert.equal(
    parseEmotionConfig(JSON.parse(await readFile(join(modelDir, 'presets', 'custom.json'), 'utf8'))).happy.ParamBlush,
    0.9
  )
  assert.deepEqual((await readdir(modelDir)).filter(name => name.endsWith('.model3.json')), ['fourth.model3.json'])
})
