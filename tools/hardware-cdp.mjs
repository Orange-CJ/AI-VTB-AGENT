import { once } from 'node:events'
import WebSocket from 'ws'
const origin = 'http://127.0.0.1:8789'

export async function openPage(target) {
  const cdp = new WebSocket(target.webSocketDebuggerUrl)
  const pending = new Map()
  let id = 0
  let closedError = null
  const failAll = error => {
    closedError ??= error
    for (const [requestId, entry] of pending) {
      pending.delete(requestId)
      entry.reject(closedError)
    }
  }
  cdp.on('message', data => {
    const message = JSON.parse(data.toString())
    if (!pending.has(message.id)) return
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(new Error(message.error.message))
    else resolve(message.result)
  })
  await once(cdp, 'open', { signal: AbortSignal.timeout(5000) })
  cdp.on('error', error => failAll(error instanceof Error ? error : new Error(String(error))))
  cdp.on('close', () => failAll(new Error('CDP connection closed')))
  return {
    close: () => {
      failAll(new Error('CDP page closed'))
      if (cdp.readyState === WebSocket.OPEN || cdp.readyState === WebSocket.CONNECTING) cdp.close()
    },
    command: (method, params = {}) => {
      if (closedError !== null || cdp.readyState !== WebSocket.OPEN) {
        return Promise.reject(closedError ?? new Error('CDP connection not open'))
      }
      const requestId = ++id
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new Error('CDP timeout ' + method))
        }, 5000)
        pending.set(requestId, {
          resolve: value => { clearTimeout(timer); resolve(value) },
          reject: error => { clearTimeout(timer); reject(error) },
        })
        try {
          cdp.send(JSON.stringify({ id: requestId, method, params }))
        } catch (error) {
          clearTimeout(timer)
          pending.delete(requestId)
          reject(error)
        }
      })
    },
  }
}

export async function listPages(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(4000) })
  if (!response.ok) throw new Error('debug target list HTTP ' + response.status)
  return (await response.json()).filter(page => page.type === 'page' && page.url.startsWith(origin))
}

