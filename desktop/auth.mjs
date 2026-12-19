import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

/** @param {string} url @param {string} origin @param {string} blivechatOrigin */
export function controlExternalUrl(url, origin, blivechatOrigin) {
  if (url === blivechatOrigin || url === `${blivechatOrigin}/`) return `${blivechatOrigin}/`
  if (url === `${origin}/subtitle?preview=1`) return url
  if (url === 'https://www.live2d.com/zh-CHS/sdk/download/web/' ||
      url === 'https://www.live2d.com/eula/live2d-open-software-license-agreement_cn.html') return url
  return null
}

const SERVICE = 'local-live2d-vtuber'
const PROOF = /^[0-9a-f]{64}$/i

/** @typedef {Partial<Record<'desktop' | 'operator' | 'proof', string>>} HealthProofs */
/** @typedef {{ danmakuSource: string | null, proofs: HealthProofs } & (
 *   { status: 'down' | 'starting' | 'ready' } | { status: 'foreign', reason: string }
 * )} KernelHealth */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {typeof fetch} fetchFn
 * @param {string} origin
 * @param {{ nonce?: string, timeoutMs?: number }} [options]
 * @returns {Promise<KernelHealth>}
 */
export async function probeKernelHealth(fetchFn, origin, { nonce, timeoutMs = 800 } = {}) {
  const empty = { danmakuSource: null, proofs: {} }
  const query = nonce ? `?nonce=${encodeURIComponent(nonce)}` : ''
  let response
  try {
    response = await fetchFn(`${origin}/health${query}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return { status: 'down', ...empty }
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))
    return { status: 'foreign', reason: 'unexpected redirect', ...empty }
  /** @type {unknown} */
  let data
  try {
    data = await response.json()
  } catch {
    return { status: 'foreign', reason: 'invalid JSON', ...empty }
  }
  if (!isRecord(data) || data.service !== SERVICE)
    return { status: 'foreign', reason: 'unknown service', ...empty }
  if (response.status === 503 && data.status === 'starting' && data.ok === false)
    return { status: 'starting', ...empty }
  if (response.status !== 200 || typeof data.ok !== 'boolean' || !Array.isArray(data.faults))
    return { status: 'foreign', reason: 'invalid health response', ...empty }

  /** @type {HealthProofs} */
  const proofs = {}
  if (typeof data.proof === 'string' && PROOF.test(data.proof)) proofs.proof = data.proof
  if (isRecord(data.proofs)) {
    for (const key of /** @type {const} */ (['desktop', 'operator'])) {
      const proof = data.proofs[key]
      if (typeof proof === 'string' && PROOF.test(proof)) proofs[key] = proof
    }
  }
  return { status: 'ready', danmakuSource: typeof data.danmakuSource === 'string' ? data.danmakuSource : null, proofs }
}

/** @param {string} origin @returns {number | null} */
function resolveOriginPort(origin) {
  const url = URL.parse(origin)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  const raw = url.port || (url.protocol === 'https:' ? '443' : '80')
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

/**
 * @param {string} token
 * @param {string} nonce
 * @param {HealthProofs} proofs
 * @param {number | string} port
 */
export function verifyHealthProof(token, nonce, proofs, port) {
  const boundPort = Number(port)
  if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) return false
  const expected = createHmac('sha256', token).update(`v1:127.0.0.1:${boundPort}:${nonce}`).digest()
  return Object.values(proofs).some(proof => {
    if (!PROOF.test(proof)) return false
    const actual = Buffer.from(proof, 'hex')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  })
}

/**
 * @param {{
 *   fetchFn: typeof fetch, origin: string, tokenFiles: readonly string[],
 *   readToken: (file: string) => Promise<string>, isKernelExited: () => boolean,
 *   deadlineMs?: number, randomNonce?: () => string
 * }} options
 */
export async function exchangeVerifiedSession({
  fetchFn, origin, tokenFiles, readToken, isKernelExited,
  deadlineMs = 2000, randomNonce = () => randomBytes(16).toString('hex'),
}) {
  const port = resolveOriginPort(origin)
  if (port === null) throw new Error('无效的内核地址。')
  const files = [...new Set(tokenFiles)]
  const deadline = performance.now() + deadlineMs
  const remaining = () => Math.ceil(deadline - performance.now())
  while (!isKernelExited() && remaining() > 0) {
    const nonce = randomNonce()
    const timeoutMs = Math.min(800, remaining())
    if (timeoutMs <= 0) break
    const probe = await probeKernelHealth(fetchFn, origin, { nonce, timeoutMs })
    if (probe.status === 'foreign') throw new Error(`端口 ${port} 已被其他服务占用，无法连接 CueTori 内核。`)
    if (probe.status === 'ready') {
      for (const file of files) {
        if (isKernelExited() || remaining() <= 0) break
        let token
        try {
          token = (await readToken(file)).trim()
        } catch {
          continue
        }
        if (!token || !verifyHealthProof(token, nonce, probe.proofs, port)) continue
        const timeoutMs = remaining()
        if (isKernelExited() || timeoutMs <= 0) break
        try {
          const response = await fetchFn(`${origin}/session`, {
            method: 'POST',
            body: token,
            credentials: 'omit',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          })
          if (response.status !== 200) continue
          const data = await response.json()
          if (isRecord(data) && typeof data.sessionToken === 'string' && data.sessionToken.trim())
            return data.sessionToken.trim()
        } catch {
          continue
        }
      }
    }
    const retryMs = remaining()
    if (!isKernelExited() && retryMs > 0) await delay(Math.min(100, retryMs))
  }
  if (isKernelExited()) throw new Error('内核在建立操作员会话前已退出。')
  throw new Error('无法验证内核身份或建立操作员会话，请检查运行目录中的口令文件。')
}

/**
 * @param {{ controlWebContentsId: number, port: number, getSessionToken: () => string | null }} options
 * @returns {(details: { webContentsId?: number, url: string, requestHeaders: Record<string, string> },
 *   callback: (response: { requestHeaders?: Record<string, string> }) => void) => void}
 */
export function createOperatorHeaderFilter({ controlWebContentsId, port, getSessionToken }) {
  const origin = new URL(`http://127.0.0.1:${port}`).origin
  const wsOrigin = origin.replace(/^http:/, 'ws:')
  return (details, callback) => {
    if (details.webContentsId !== controlWebContentsId) return callback({})
    const url = URL.parse(details.url)
    if (!url) return callback({})
    const allowedPath =
      (url.protocol === 'ws:' && url.origin === wsOrigin && url.pathname === '/ws') ||
      (url.protocol === 'http:' && url.origin === origin && ['/demo', '/metrics', '/plugins', '/plugins/admin', '/live2d/adapter', '/live2d/core'].includes(url.pathname))
    if (!allowedPath) return callback({})
    const token = getSessionToken()
    if (token === null) return callback({})
    const requestHeaders = { ...details.requestHeaders }
    for (const header of Object.keys(requestHeaders)) {
      if (header.toLowerCase() === 'authorization') delete requestHeaders[header]
    }
    requestHeaders.Authorization = `Bearer ${token}`
    callback({ requestHeaders })
  }
}
