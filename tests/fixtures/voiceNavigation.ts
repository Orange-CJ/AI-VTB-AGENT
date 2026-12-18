import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { Bus } from '../../web/src/bus'
import { StatusBar } from '../../web/src/components/StatusBar'
import { PluginsPanel } from '../../web/src/panels/PluginsPanel'
import type { PanelContext } from '../../web/src/panels/shared'
import { TelemetryStore } from '../../web/src/state/telemetryStore'

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 120; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(label)
}

async function voiceTest() {
  const bus = new Bus()
  const client = { operator: true, connected: true, authHeaders: () => ({}) } as PanelContext['client']
  const ctx = { bus, client, connected: true } as PanelContext
  const store = new TelemetryStore(bus, 'neutral', client)
  const root = createRoot(document.body.appendChild(document.createElement('main')))
  const render = (active: boolean) => root.render(createElement('div', null,
    createElement(StatusBar, { bus, store, dark: false, onTheme() {} }), createElement(PluginsPanel, { ctx, active })))
  const button = (label: string) => Array.from(document.querySelectorAll('button'))
    .find(b => !b.disabled && b.textContent?.trim() === label)
  const click = async (label: string) => {
    await until(() => !!button(label), label)
    button(label)!.click()
  }
  const plugin = { id: 'voice-input', builtin: true, enabled: true, state: 'ready', granted: ['admin.provide'],
    pid: 1, restarts: 0, events: [] }
  const calls: string[] = []
  let session = ''
  let muted = false
  let refresh: Promise<void> | undefined
  window.fetch = async (url, options) => {
    if (url === '/plugins') return Response.json({ config: 'test', busy: null, errors: [], plugins: [plugin] })
    const { action, payload } = JSON.parse(String(options?.body))
    calls.push(action)
    if (action === 'status') await refresh
    if (action === 'begin') session = payload.session
    if (action !== 'status' && session !== payload.session) throw new Error('wrong session')
    if (action === 'cancel') session = ''
    return Response.json({ ok: true, data: { state: session ? 'capturing' : 'ready', muted,
      devices: [{ index: 0, name: 'test mic' }], message: '', preview: 'test preview', senseVoiceError: '' } })
  }

  render(true)
  await click('麦克风与对话')
  const mic = () => document.querySelector<HTMLSelectElement>('[aria-label="输入麦克风"]')
  await until(() => mic()?.options.length === 2, 'no devices')
  mic()!.value = '0'
  mic()!.dispatchEvent(new Event('change', { bubbles: true }))
  await click('仅监听')
  await click('开始监听')
  const header = () => document.querySelector('header #studio-listen-status')?.textContent ?? ''
  await until(() => header().includes('语音监听中'), 'missing listening indicator')
  const original = session
  await click('← 返回插件列表')
  await until(() => !!button('麦克风与对话'), 'plugin list')
  render(false)
  muted = true
  await until(() => header().includes('回放避让中'), 'background heartbeat or playback state lost')
  if (document.querySelector('header')?.textContent?.includes('test preview')) throw new Error('transcript in header')
  if (!original || session !== original || calls.includes('cancel')) throw new Error('listening was replaced')
  document.querySelector<HTMLButtonElement>('header #studio-listen-status button')!.click()
  await until(() => !session && !document.querySelector('#studio-listen-status button'), 'stop failed')

  let release!: () => void
  refresh = new Promise(resolve => { release = resolve })
  render(true)
  await click('麦克风与对话')
  await until(() => !!mic(), 'detail did not reopen')
  if (mic()!.options.length !== 1 || document.body.textContent?.includes('test preview')) throw new Error('stale status')
  release()
  muted = false
  await click('按键对话')
  await until(() => !!button('按住说话'), 'device choice lost')
  button('按住说话')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, code: 'Space' }))
  await until(() => !!session, 'press failed')
  render(false)
  await until(() => !session, 'press not cancelled')
  if (calls.filter(a => a === 'cancel').length !== 2 || calls.includes('finish')) throw new Error('wrong release')
  root.unmount()
  store.dispose()
}

Object.assign(window, { voiceTest })
