// @ts-check
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Use slash-separated keys even on Windows. Only the native DLL directory is flat.
 * @param {string} path
 * @param {string} name
 * @param {RegExp} [include]
 * @param {boolean} [recursive]
 * @returns {AsyncGenerator<{key: string, file: string}>}
 */
export async function* runtimeFiles(path, name, include, recursive = true) {
  const dir = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!dir) return
  if (!dir.isDirectory()) throw new Error('拒绝核验目录链接或非目录 ' + name)
  for (const item of await readdir(path, { withFileTypes: true })) {
    const key = name + '/' + item.name
    const file = join(path, item.name)
    if (recursive && item.isDirectory()) {
      yield* runtimeFiles(file, key, include)
      continue
    }
    if (recursive && item.isSymbolicLink()) throw new Error('拒绝核验链接 ' + key)
    if (include && !include.test(item.name)) continue
    if (!item.isFile()) throw new Error('拒绝核验链接或非普通文件 ' + key)
    yield { key, file }
  }
}

export const sourceDirectories = ['contracts', 'server', 'desktop']

// Copy only the shipped plugin definitions, scripts and seed data. Plugin
// installs may contain private settings, caches and independently acquired models.
export const supportFiles = [
  'package.json', 'tsconfig.json',
  'workers/device.py', 'workers/bili.py', 'workers/blivechat.py', 'workers/plugin-job.py',
  'tools/accept.mjs', 'tools/run-acceptance.ts', 'tools/speak.ts',
  'plugins/meme-wiki/plugin.json', 'plugins/meme-wiki/index.mjs', 'plugins/meme-wiki/lookup.mjs', 'plugins/meme-wiki/entries.json',
  'plugins/voice-input/plugin.json', 'plugins/voice-input/index.py', 'plugins/voice-input/sensevoice.py', 'plugins/voice-input/requirements.txt',
  'plugins/vision-input/plugin.json', 'plugins/vision-input/index.py', 'plugins/vision-input/model.py', 'plugins/vision-input/windows.py',
]

/** Check each parent too. A regular file can sit behind a junction.
 * @param {string} root
 * @param {string} key
 */
export async function checkedFile(root, key) {
  const parts = key.split('/')
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const info = await lstat(path)
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())
      throw new Error('拒绝核验链接或非普通路径 ' + key)
  }
  return path
}

/** @param {string} root */
export async function* runtimeSources(root) {
  for (const name of sourceDirectories)
    yield* runtimeFiles(join(root, name), name, /\.(ts|mjs)$/u)
}
