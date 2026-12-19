import type { IncomingMessage, ServerResponse } from 'node:http'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { resolve, extname, posix, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { modelAssetRoots, portableWeb, resolveModelFile } from './modelAssets'
import { portableDataDir } from './config-source.mjs'

export async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, dev = false): Promise<void> {
  return serveStaticWithCanonicalPath(req, res, pathname, realpath, dev)
}

/** Test-only hook allowing canonical path resolution when OS symlink/junction creation is denied. */
export async function serveStaticWithCanonicalPath(
  req: IncomingMessage, res: ServerResponse, pathname: string,
  canonicalPath: (path: string) => Promise<string>, dev = false
): Promise<void> {
  const distDir = resolve('web/dist')
  const path = resolve(
    distDir,
    '.' + (pathname === '/' || pathname === '/operator' || pathname === '/subtitle' ? '/index.html' : pathname)
  )
  if (path !== distDir && !path.startsWith(distDir + sep)) {
    res.writeHead(403)
    res.end()
    return
  }
  try {
    const normalized = (dev || portableWeb) && posix.normalize(pathname)
    let root, actual
    if (normalized && normalized.startsWith('/models/')) {
      const file = await resolveModelFile(normalized, modelAssetRoots(dev), canonicalPath)
      if (!file) {
        res.writeHead(404).end()
        return
      }
      root = file.root
      actual = file.actual
    } else if (portableWeb && portableDataDir && pathname === '/live2dcubismcore.min.js') {
      // The user supplies Core separately. Never expose the rest of the writable data directory.
      root = resolve(await canonicalPath(portableDataDir), 'web/public')
      const core = resolve(portableWeb, 'live2dcubismcore.min.js')
      actual = await canonicalPath(core)
      if (actual !== resolve(root, 'live2dcubismcore.min.js')) {
        res.writeHead(404).end()
        return
      }
    } else {
      [root, actual] = await Promise.all([canonicalPath(distDir), canonicalPath(path)])
    }
    if (!actual.startsWith(root + sep)) {
      res.writeHead(404)
      res.end()
      return
    }
    const relative = actual.slice(root.length + 1).replace(/\\/g, '/')
    if (/^external(?:\/|$)/i.test(relative)) {
      res.writeHead(404)
      res.end()
      return
    }
    // Reject non-regular files after opening without blocking on a FIFO.
    const file = await open(actual, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat({ bigint: true })
      if (!info.isFile()) {
        res.writeHead(404)
        res.end()
        return
      }
      if (relative.startsWith('models/') || relative.startsWith('assets/')) {
        const tag = `"${info.ino}-${info.size}-${info.mtimeNs}-${info.ctimeNs}"`
        res.setHeader('Cache-Control', 'private, no-cache')
        res.setHeader('ETag', `W/${tag}`)
        const validators = req.headers['if-none-match']?.split(',') ?? []
        const matches = validators.some(value => {
          const validator = value.trim()
          return validator === '*' || validator.replace(/^W\//u, '') === tag
        })
        if (matches) {
          res.writeHead(304)
          res.end()
          return
        }
      }
      const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.json': 'application/json',
        '.png': 'image/png',
        '.svg': 'image/svg+xml',
        '.wasm': 'application/wasm',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.moc3': 'application/octet-stream',
      }
      res.setHeader('Content-Type', mime[extname(actual).toLowerCase()] ?? 'application/octet-stream')
      res.setHeader('Content-Length', info.size.toString())
      await pipeline(file.createReadStream(), res)
    } finally {
      await file.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ERR_STREAM_PREMATURE_CLOSE' && res.destroyed) return
    if (code !== 'ENOENT' && code !== 'EISDIR' && code !== 'ENOTDIR' &&
        code !== 'EINVAL' && code !== 'ENAMETOOLONG' && code !== 'ELOOP') throw error
    res.writeHead(404)
    res.end('先执行 npm run build；开发使用 http://127.0.0.1:5173')
  }
}
