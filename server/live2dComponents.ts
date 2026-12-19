import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { portableDataDir } from './config-source.mjs'
import { extractCubismCore, isCubismCore, MAX_CORE_BYTES } from './live2dSdk'
import { checkedFile } from './runtimeFiles.mjs'

// The published UMD contains both the adapter and the Cubism Web Framework.
// Pin the exact bytes from the previously locked npm release. Never load a remote script.
const ADAPTER_URL = 'https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.5.0-beta/dist/cubism4.min.js'
const ADAPTER_SHA256 = '3167dbb6baa75762be5bd8acec8d6f1e29f4b966041e9884976b178137095438'
const ADAPTER_BYTES = 145809
const MAX_ZIP_BYTES = 128 * 1024 * 1024
const files = { core: 'live2dcubismcore.min.js', adapter: 'cubism4.min.js' }
type Component = keyof typeof files

function validAdapter(bytes: Buffer): boolean {
  return bytes.length === ADAPTER_BYTES && createHash('sha256').update(bytes).digest('hex') === ADAPTER_SHA256
}

async function downloadAdapter(): Promise<Buffer> {
  const response = await fetch(ADAPTER_URL, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (!response.ok || !response.body) throw new Error('adapter HTTP ' + response.status)
  const bytes = Buffer.alloc(ADAPTER_BYTES)
  let offset = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.length > bytes.length) {
      await reader.cancel()
      throw new Error('adapter too large')
    }
    bytes.set(value, offset)
    offset += value.length
  }
  if (offset !== bytes.length || !validAdapter(bytes)) throw new Error('adapter integrity mismatch')
  return bytes
}

async function installed(part: Component): Promise<Buffer | null> {
  const root = resolve(portableDataDir ?? '.')
  // Keep the explicit --core/--ref import path working for existing installations.
  const paths = ['dependencies/live2d/' + files[part]]
  if (part === 'core') paths.push('web/public/' + files.core)
  for (const key of paths) {
    try {
      const path = await checkedFile(root, key)
      if ((await lstat(path)).size > (part === 'core' ? MAX_CORE_BYTES : ADAPTER_BYTES)) return null
      const bytes = await readFile(path)
      return (part === 'core' ? isCubismCore(bytes) : validAdapter(bytes)) ? bytes : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('live2d.read', part, String(error))
        return null
      }
    }
  }
  return null
}

export async function live2dStatus() {
  const [core, adapter] = await Promise.all([installed('core'), installed('adapter')])
  return { core: !!core, adapter: !!adapter }
}

async function install(part: Component, bytes: Buffer) {
  let directory = resolve(portableDataDir ?? '.')
  for (const name of ['dependencies', 'live2d']) {
    directory = join(directory, name)
    await mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(directory)).isDirectory()) throw new Error('invalid Live2D directory')
  }
  const next = join(directory, randomUUID() + '.tmp')
  try {
    await writeFile(next, bytes, { flag: 'wx', mode: 0o600 })
    await rename(next, join(directory, files[part]))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      await unlink(next).catch(cleanup => { if (cleanup.code !== 'ENOENT') console.error('live2d.cleanup', String(cleanup)) })
    throw error
  }
}

export class Live2DComponents {
  private busy = false

  async route(
    req: IncomingMessage, res: ServerResponse, path: string, authorized: boolean,
    read: (limit: number) => Promise<Buffer | null>,
  ) {
    const reply = (status: number, data: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    }
    if (path === '/live2d/status' && req.method === 'GET') return reply(200, await live2dStatus())
    if (req.method === 'GET' && (path === '/live2d/core.js' || path === '/live2d/adapter.js')) {
      const bytes = await installed(path === '/live2d/core.js' ? 'core' : 'adapter')
      if (!bytes) return reply(404, { error: '未安装组件或文件校验失败。' })
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cross-Origin-Resource-Policy': 'same-origin' }).end(bytes)
      return
    }
    if (path !== '/live2d/core' && path !== '/live2d/adapter') return reply(404, { error: '未知组件。' })
    if (req.method !== 'POST') return reply(405, { error: '请使用 POST 安装组件。' })
    if (!authorized) return reply(403, { error: '需要操作员权限。' })
    const part = path === '/live2d/core' ? 'core' : 'adapter'
    const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
    if (type !== (part === 'core' ? 'application/zip' : 'application/json'))
      return reply(415, { error: '安装请求格式不正确。' })
    if (this.busy) return reply(409, { error: '组件正在安装，请稍后重试。' })
    this.busy = true
    try {
      const limit = part === 'core' ? MAX_ZIP_BYTES : 256
      const body = Number(req.headers['content-length']) > limit ? null : await read(limit)
      if (!body) {
        res.setHeader('Connection', 'close')
        return reply(413, { error: '文件或请求超过大小限制。' })
      }
      let bytes: Buffer
      if (part === 'core') {
        try {
          bytes = extractCubismCore(body)
        } catch (error) {
          return reply(400, { error: (error as Error).message })
        }
      } else {
        let confirmed = false
        try { confirmed = JSON.parse(body.toString('utf8'))?.confirmed === true } catch { /* invalid confirmation */ }
        if (!confirmed) return reply(400, { error: '请先确认 Live2D 协议。' })
        try {
          bytes = await downloadAdapter()
        } catch (error) {
          console.warn('live2d.download', String(error))
          return reply(502, { error: '下载或校验失败，请检查 jsDelivr 连接后重试。' })
        }
      }
      await install(part, bytes)
      reply(200, await live2dStatus())
    } catch (error) {
      console.error('live2d.install', String(error))
      reply(500, { error: '安装失败，请检查本地目录权限和可用空间。' })
    } finally {
      this.busy = false
    }
  }
}
