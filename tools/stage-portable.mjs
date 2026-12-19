// Stage one component at a time. Never append to a previous installation.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkedFile, runtimeFiles, runtimeSources, supportFiles } from '../server/runtimeFiles.mjs'

const [component, destination, source, inventory] = process.argv.slice(2)
if (!['desktop', 'cosy', 'python'].includes(component) || !destination || !source ||
    (component === 'python') !== !!inventory || process.argv.length > 6)
  throw Error('stage-portable.mjs desktop|cosy|python OUT INPUT [PYTHON_INVENTORY]')
const root = await realpath(new URL('..', import.meta.url))
const input = await realpath(source)
const out = resolve(destination)
const top = join(out, 'CueTori')
const app = join(top, 'resources/app')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trimEnd()
const revision = git('rev-parse', 'HEAD')
if (relative(root, git('rev-parse', '--show-toplevel')) || git('status', '--porcelain', '--untracked-files=no'))
  throw Error('Build from a clean public Git checkout')
await mkdir(out)
const target = await realpath(out)
for (const base of [root, input]) {
  const rel = relative(base, target)
  if (!isAbsolute(rel) && !rel.startsWith('..')) throw Error('Use an output directory outside the sources')
}
await mkdir(app, { recursive: true })
// runtimeFiles yields files only. Match private directory names at any depth.
const denied = /(?:^|\/)(?:\.env[^/]*|config\.local\.json|runtime|recordings|desktop-profile|\.git|__pycache__|operator-token|desktop-token|live2dcubismcore[^/]*\.js|cubism4(?:\.min)?\.js|(?:cudart|cublas(?:Lt)?|nvcuda)[^/]*\.dll)(?:\/|$)|\.(?:gguf|onnx|moc3|model3\.json|wav|flac|mp[34]|pdb|pem|key|log|jsonl|pyc)$/iu
function checkPath(key) {
  if (denied.test(key)) throw Error('Refusing to package: ' + key)
}

async function copy(base, key, dest) {
  checkPath(key)
  const file = await checkedFile(base, key)
  await mkdir(dirname(dest), { recursive: true })
  await copyFile(file, dest, constants.COPYFILE_EXCL)
}

async function desktop() {
  const pkg = await json(join(root, 'package.json'))
  const archive = 'electron-v' + pkg.devDependencies.electron + '-win32-x64.zip'
  const hashes = await json(join(root, 'node_modules/electron/checksums.json'))
  if (sha(await readFile(input)) !== hashes[archive]) throw Error('Invalid Electron archive: ' + archive)
  const seven = process.env.SEVEN_ZIP || join(process.env.ProgramFiles, '7-Zip/7z.exe')
  execFileSync(seven, ['x', '-bd', '-bso0', '-o' + top, input, 'electron.exe', 'LICENSE', 'LICENSES.chromium.html',
    'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'ffmpeg.dll',
    'icudtl.dat', 'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version', 'vk_swiftshader_icd.json',
    'vk_swiftshader.dll', 'vulkan-1.dll', 'locales/en-US.pak', 'locales/zh-CN.pak', 'locales/zh-TW.pak'], { windowsHide: true })
  await rename(join(top, 'electron.exe'), join(top, 'CueTori.exe'))
  const tracked = new Set(git('-c', 'core.quotepath=false', 'ls-files', '-z').split('\0'))
  const check = key => { if (!tracked.has(key)) throw Error('Untracked build input: ' + key) }
  for await (const { key } of runtimeSources(root)) check(key)
  for await (const { key } of runtimeFiles(join(root, 'web/src'), 'web/src')) check(key)
  for (const key of supportFiles) check(key)
  execFileSync(process.execPath, [join(root, 'tools/stage-sources.mjs'), app], { windowsHide: true })
  const extra = ['tools/prepare-assets.mjs', 'configs/emotions.extended.example.json', 'LICENSE', 'NOTICE',
    'LICENSES/Apache-2.0.txt', 'LICENSES/blivedm-MIT.txt', 'LICENSES/cosyvoice.cpp-MIT.txt', 'LICENSES/Web-Licenses.txt']
  for (const key of extra) {
    check(key)
    await copy(root, key, join(app, key))
  }
  // Keep bundled licenses local. Build inputs and source guides live in the public repository.
  const notice = 'THIRD_PARTY.md'
  check(notice)
  const text = await readFile(await checkedFile(root, notice), 'utf8')
  const sourceLinks = /\]\((workers\/patches\/|workers\/blivedm-compat\/[^)]+|docs\/[^)]+|package-lock\.json)\)/gu
  const portableText = text.replace(sourceLinks, (_, path) => {
    const kind = path.endsWith('/') ? 'tree' : 'blob'
    return `](https://github.com/Orange-CJ/CueTori/${kind}/${revision}/${path})`
  })
  await writeFile(join(app, notice), portableText, { flag: 'wx' })
  await copy(root, 'docs/PORTABLE.zh-CN.md', join(top, 'README.zh-CN.md'))
  await copy(root, 'tools/Import-Model.cmd', join(top, 'Import-Model.cmd'))
  await mkdir(join(top, 'data'))
  const example = await json(join(root, 'config.example.json'))
  for (const key of ['ttsModel', 'cosyPrompt']) example[key] = '../../data/' + example[key]
  await writeFile(join(top, 'data/config.example.json'), JSON.stringify(example, null, 2) + '\n', { flag: 'wx' })
  const manifest = { name: pkg.name, productName: pkg.productName, type: 'module', version: '0.0.0-local.' + revision.slice(0, 12),
    main: 'desktop/main.mjs', private: true, revision }
  await writeFile(join(app, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  const lock = await json(join(root, 'package-lock.json'))
  for (const name of ['ws', 'tsx', 'esbuild', '@esbuild/win32-x64', 'get-tsconfig', 'resolve-pkg-maps']) {
    const dir = 'node_modules/' + name
    const installed = await json(join(root, dir, 'package.json'))
    if (installed.version !== lock.packages[dir].version) throw Error('Unexpected dependency: ' + name)
    for await (const { key } of runtimeFiles(join(root, dir), dir)) {
      if (!/\.(?:[cm]?js|[cm]?ts|md|json)$/u.test(key) && !key.endsWith('/LICENSE') &&
          key !== 'node_modules/@esbuild/win32-x64/esbuild.exe' && key !== 'node_modules/esbuild/bin/esbuild')
        throw Error('Unexpected dependency file: ' + key)
      await copy(root, key, join(app, key))
    }
  }
  const web = join(root, 'web')
  process.chdir(web)
  for (const name of Object.keys(process.env)) if (/^VITE_/i.test(name)) delete process.env[name]
  const vite = createRequire(join(web, 'package.json')).resolve('vite')
  const { build } = await import(pathToFileURL(vite).href)
  await build({ root: web, publicDir: false, envDir: false, logLevel: 'error',
    build: { outDir: join(app, 'web/dist'), copyPublicDir: false, emptyOutDir: false } })
  await checkedFile(app, 'web/dist/index.html')
}

if (component === 'desktop') await desktop()
if (component === 'cosy') {
  for (const name of ['cosy-worker.exe', 'cosyvoice.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-cuda.dll'])
    await copy(input, 'bin/' + name, join(app, 'build/cosy-native/bin', name))
  for (const name of ['Apache-2.0.txt', 'cosyvoice.cpp-MIT.txt', 'GGML-MIT.txt', 'PCRE2-LICENCE.md', 'YaRN-and-nlohmann-json.txt'])
    await copy(input, 'licenses/' + name, join(app, 'LICENSES/cosy', name))
}
if (component === 'python') {
  const files = await json(inventory)
  if (!files['.venv/Scripts/python.exe'] || !files['.venv/Scripts/python312.zip']) throw Error('Missing embedded Python')
  for (const [key, expected] of Object.entries(files)) {
    if (!/^\.venv\/(?:Scripts|Lib)\//u.test(key) || /[\\:\x00-\x1f]/u.test(key) ||
        key.split('/').some(p => !p || /[. ]$/u.test(p))) throw Error('Invalid Python path: ' + key)
    await copy(input, key, join(app, key))
    if (sha(await readFile(join(app, key))) !== expected.sha256) throw Error('Python inventory mismatch: ' + key)
  }
}

const personal = [process.env.USERPROFILE, root].filter(Boolean)
  .flatMap(p => [p, p.replaceAll('\\', '/'), p.replaceAll('\\', '\\\\')])
  .flatMap(p => ['utf8', 'utf16le'].map(enc => Buffer.from(p, enc)))
const lines = []
for await (const { key, file } of runtimeFiles(top, 'CueTori')) {
  checkPath(key)
  const bytes = await readFile(file)
  if (key.startsWith('CueTori/resources/app/web/dist/') && key.endsWith('.js') &&
      ['CubismMotionQueueEntry', 'CubismFramework', 'csmGetVersion'].some(marker => bytes.includes(marker)))
    throw Error('Unexpected bundled Cubism code: ' + key)
  if (personal.some(p => bytes.includes(p))) throw Error('Refusing to package: ' + key)
  lines.push(sha(bytes) + '  ' + key.slice('CueTori/'.length))
}
await writeFile(join(top, component + '.sha256'), lines.sort().join('\n') + '\n', { flag: 'wx' })
console.log(JSON.stringify({ component, revision, count: lines.length, directory: top }))
