import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { sha256File, type CosyWorkerInfo } from './CosyEngine'
import { sanitizeChildEnv } from './types'

const bin = 'build/cosy-native/bin'
export const cosyLibraries = ['cosyvoice.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-cuda.dll'] as const
const native = ['cosy-worker.exe', ...cosyLibraries]
const standalone = ['build/process-loopback.exe', 'workers/device.py', 'workers/bili.py', 'workers/blivechat.py', 'workers/plugin-job.py']
const required = [...native.map(name => bin + '/' + name), ...standalone, 'web/dist/index.html',
  'desktop/main.mjs', 'server/main.ts', 'contracts/index.ts']
const digest = /^[0-9a-f]{64}$/u

// Enumerate the installed tree. Never resolve a filename supplied by a manifest.
async function inventory(root: string, executable: string) {
  if (!/[\\/]/u.test(executable) || basename(executable).toLowerCase() !== native[0])
    throw new Error('清单核验需要明确指定 cosy-worker.exe 路径')
  const workerDir = dirname(resolve(root, executable))
  const files = new Map<string, string>()
  async function visit(folder: string, name: string, include?: RegExp) {
    const path = resolve(root, folder)
    const dir = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!dir) return
    if (!dir.isDirectory()) throw new Error('拒绝核验目录链接或非目录 ' + name)
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (include && !include.test(item.name)) continue
      const key = name + '/' + item.name
      const file = join(path, item.name)
      if (item.isFile()) files.set(key, await sha256File(file))
      else if (item.isDirectory() && !include) await visit(file, key)
      else throw new Error('拒绝核验链接或非普通文件 ' + key)
    }
  }
  await visit(workerDir, bin, /(?:^cosy-worker\.exe|\.dll)$/iu)
  await visit('web/dist', 'web/dist')
  for (const dir of ['contracts', 'server', 'desktop']) await visit(dir, dir, /\.(ts|mjs)$/u)
  for (const name of standalone) {
    const file = resolve(root, name)
    try {
      if (!(await lstat(file)).isFile()) throw new Error('拒绝核验非普通文件 ' + name)
      files.set(name, await sha256File(file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

export async function snapshotRuntime(out: string, root = process.cwd()) {
  const files = await inventory(root, bin + '/' + native[0])
  const missing = required.filter(name => !(name in files))
  if (missing.length) throw new Error('缺少运行文件 ' + missing.join(', '))
  const content = JSON.stringify({ version: 1, files }, null, 2) + '\n'
  await writeFile(out, content, { flag: 'wx' })
  return { sha256: createHash('sha256').update(content).digest('hex'), count: Object.keys(files).length }
}

export async function verifyRuntime(manifest: string, executable: string, root = process.cwd()) {
  const bytes = await readFile(manifest)
  const { version, files } = JSON.parse(bytes.toString('utf8')) ?? {}
  if (version !== 1 || !files || typeof files !== 'object' || Array.isArray(files) ||
    !required.every(name => Object.hasOwn(files, name)) ||
    !Object.values(files).every(value => typeof value === 'string' && digest.test(value)))
    throw new Error('运行清单格式错误或缺少必要项')
  const actual = await inventory(root, executable)
  const missing = Object.keys(files).filter(name => !Object.hasOwn(actual, name))
  const changed = Object.keys(files).filter(name => Object.hasOwn(actual, name) && actual[name] !== files[name])
  const extra = Object.keys(actual).filter(name => !Object.hasOwn(files, name))
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'), count: Object.keys(actual).length,
    matched: !(missing.length || changed.length || extra.length), missing, changed, extra,
    nativeSha256: Object.fromEntries(native.map(name => [name, files[bin + '/' + name] as string])),
  }
}

// Check the loader's choices after GPU initialization, before the first test event.
export async function verifyLoadedWorker(expected: Awaited<ReturnType<typeof verifyRuntime>>, executable: string,
  pid: number, info: Readonly<CosyWorkerInfo> | null, signal: AbortSignal) {
  if ((info?.executableSha256 && info.executableSha256 !== expected.nativeSha256[native[0]]) ||
    (info?.cosyLibrarySha256 && info.cosyLibrarySha256 !== expected.nativeSha256['cosyvoice.dll']))
    throw new Error('实际 worker 或 cosyvoice.dll 摘要与清单不符')
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0)
    throw new Error('需要 Windows 进程 ID 核验加载模块')
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Process -Id ' + pid + ').Modules.FileName'],
  { windowsHide: true, timeout: 10000, env: sanitizeChildEnv(), signal })
  const paths = stdout.trim().split(/\r?\n/u)
  const folder = dirname(resolve(executable))
  for (const name of native) {
    const loaded = paths.filter(path => basename(path).toLowerCase() === name)
    if (loaded.length !== 1 || loaded[0].toLowerCase() !== join(folder, name).toLowerCase())
      throw new Error('进程未从候选目录加载 ' + name)
    // Old workers don't report module paths. Verify every actual file, including GGML.
    if (await sha256File(loaded[0]) !== expected.nativeSha256[name])
      throw new Error('进程加载的文件与清单摘要不符 ' + name)
  }
  return native
}
