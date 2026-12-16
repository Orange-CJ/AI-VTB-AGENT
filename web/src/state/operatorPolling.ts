import type { PanelContext } from '../panels/shared'

export type ReadStatus = 'loading' | 'offline' | 'denied' | 'failed' | 'invalid'

export type OperatorContext = Pick<PanelContext, 'bus' | 'connected'> & {
  client: Pick<PanelContext['client'], 'operator' | 'authHeaders'>
}

export function watchOperatorResource<T>(
  ctx: OperatorContext, url: string, valid: (data: unknown) => data is T,
  publish: (state: T | ReadStatus, postError?: number) => void,
  initialActive = true,
) {
  let online = ctx.connected
  let active = initialActive
  let writing = false
  let denied = false
  let request: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  function stop() {
    clearTimeout(timer)
    request?.abort()
    request = null
    writing = false
  }

  async function refresh(body?: object) {
    // Electron injects the control window's credentials in the main process.
    const headers = ctx.client.authHeaders()
    const controller = new AbortController()
    request = controller
    writing = body !== undefined
    // A late response from a cancelled or timed-out request cannot update a later session.
    function finish(state: T | ReadStatus, status = 0) {
      if (request !== controller) return
      clearTimeout(timer)
      request = null
      writing = false
      denied = state === 'denied'
      if (active && !denied && !document.hidden) timer = setTimeout(refresh, 2000)
      publish(state, body !== undefined && state === 'failed' ? status : undefined)
    }
    timer = setTimeout(() => {
      controller.abort()
      finish('failed')
    }, writing ? 10000 : 6000)
    try {
      const options: RequestInit = body === undefined ? { headers } : {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }
      const response = await fetch(url, {
        ...options, cache: 'no-store', redirect: 'error', signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (!response.ok) return finish(response.status === 401 || response.status === 403 ? 'denied' : 'failed', response.status)
      const data: unknown = await response.json()
      finish(valid(data) ? data : 'invalid')
    } catch {
      finish('failed')
    }
  }

  function restart() {
    stop()
    if (!online) return publish('offline')
    if (!active || document.hidden || denied) return
    publish('loading')
    void refresh()
  }
  function onVisibilityChange() {
    // A command may already be running on the server. Keep its response and deadline.
    if (!writing) restart()
  }
  function setActive(next: boolean) {
    if (active === next) return
    active = next
    onVisibilityChange()
  }
  // A command replaces the current GET, never the connection/visibility subscriptions.
  // The response is the new snapshot. Only the next scheduled GET may supersede it.
  function post(body: object): boolean {
    if (!active || !online || denied || writing || document.hidden) return false
    stop()
    void refresh(body)
    return true
  }
  if (!ctx.client.operator) return { dispose() {}, setActive() {}, post: () => false }
  const unsubscribe = ctx.bus.on('connection', event => {
    online = event.connected && event.operator
    denied = false
    restart()
  })
  document.addEventListener('visibilitychange', onVisibilityChange)
  restart()
  function dispose() {
    online = false
    unsubscribe()
    document.removeEventListener('visibilitychange', onVisibilityChange)
    stop()
  }
  return { dispose, post, setActive }
}
