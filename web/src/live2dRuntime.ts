import * as PIXI from 'pixi.js'
import { timing } from '../../contracts/index'
import type { Live2DModelFactory } from './Live2DHost'

export class Live2DNotInstalled extends Error {}

function loadScript(path: '/live2d/core.js' | '/live2d/adapter.js', signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const script = document.createElement('script')
    const finish = (error?: unknown) => {
      signal.removeEventListener('abort', abort)
      script.remove()
      if (error) reject(error)
      else resolve()
    }
    const abort = () => finish(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    script.src = path
    script.onload = () => finish()
    script.onerror = () => finish(new Error(`无法加载 ${path}，请检查 Live2D 组件`))
    document.head.appendChild(script)
  })
}

async function initialize(): Promise<Live2DModelFactory> {
  const signal = AbortSignal.timeout(timing.modelLoadMs)
  const response = await fetch('/live2d/status', { cache: 'no-store', signal })
  if (!response.ok) throw new Error(`无法检查 Live2D 组件，HTTP ${response.status}`)
  const status = await response.json()
  if (status.core !== true || status.adapter !== true) {
    throw new Live2DNotInstalled('请在控制台「皮套」中安装 Live2D 组件')
  }

  // The UMD adapter adds PIXI.live2d. A module namespace is read-only, so
  // expose a writable object sharing the stage's Pixi constructors and caches.
  const runtime = window as Window & {
    Live2DCubismCore?: unknown
    PIXI?: typeof PIXI & { live2d?: { Live2DModel?: Live2DModelFactory } }
  }
  if (!runtime.Live2DCubismCore) await loadScript('/live2d/core.js', signal)
  if (!runtime.Live2DCubismCore) throw new Error('Cubism Core 加载失败，请重新导入 Web SDK')
  runtime.PIXI = { ...PIXI }
  // The pinned UMD reads process.env.NODE_ENV once for its assertions. The
  // old Vite import inlined it. Never expose a real Node process to the page.
  const shim = { env: { NODE_ENV: 'production' } }
  if (!('process' in runtime)) Object.assign(runtime, { process: shim })
  try {
    await loadScript('/live2d/adapter.js', signal)
  } finally {
    if (Reflect.get(runtime, 'process') === shim) Reflect.deleteProperty(runtime, 'process')
  }
  const model = runtime.PIXI.live2d?.Live2DModel
  if (typeof model?.fromSync !== 'function') throw new Error('Live2D 适配器加载失败')
  return model
}

// Model switches can overlap. Bootstrap once per page, but allow retry after installation.
let factory: Promise<Live2DModelFactory> | undefined

export function loadLive2DRuntime(): Promise<Live2DModelFactory> {
  return factory ??= initialize().catch(error => {
    factory = undefined
    throw error
  })
}
