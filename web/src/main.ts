import './style.css'
import { Bus } from './bus'
import { BypassClient } from './BypassClient'
import { FrameStore } from './FrameState'
import {
  defaultCalibration,
  loadStoredCalibration,
  parseCalibrationData,
  parseViewportData,
} from './calibration'
import type { OperatorStores } from './operatorEntry'
import type { PanelContext } from './panels/shared'
import { SubtitleStore } from './state/subtitleStore'
import { createStageController, type StageController, type StageHostHandle } from './stageController'

const params = new URLSearchParams(location.search)
const mode = params.get('mode')
const pageMode: 'subtitle' | 'obs' | 'sandbox' | 'operator' | 'stage' =
  mode === 'subtitle' || location.pathname === '/subtitle' ? 'subtitle'
    : mode === 'obs' ? 'obs'
    : mode === 'sandbox' ? 'sandbox'
    : mode === 'operator' || location.pathname === '/operator' ? 'operator'
    : 'stage'
document.title = 'CueTori · ' + {
  subtitle: '字幕', obs: 'OBS 舞台', sandbox: '沙盒', operator: '控制台', stage: 'Live2D 舞台',
}[pageMode]
const subtitleOnly = pageMode === 'subtitle'
const obs = pageMode === 'obs'
const sandbox = pageMode === 'sandbox'
const operator = pageMode === 'operator'
const desktop = params.get('desktop') === '1'
const controlOnly = desktop && operator
const demo = params.get('demo') === '1'
const hold = obs && params.get('hold') === '1'
const previewSubtitle = params.get('preview') === '1'
// Pure OBS stage defaults to avatar-only; opt-in with &subtitle=1. Browser stage shows subtitle unless &subtitle=0.
const showEmbeddedSubtitle = !controlOnly && (obs ? params.get('subtitle') === '1' : params.get('subtitle') !== '0')
// Pure OBS browser source stays non-interactive; browser & Electron desktop stage allow direct mouse drag/wheel zoom.
const interactiveStage = !obs || desktop

const root = document.getElementById('app')!
const bus = new Bus()
const client = new BypassClient(bus, operator, obs && !desktop)
const stageConfigAbort = new AbortController()

let disposed = false
let cleanupUi: (() => void) | null = null
let stores: OperatorStores | null = null
let subtitleStore: SubtitleStore | null = null
let stageController: StageController | null = null
let host: (StageHostHandle & { destroy(): void }) | null = null
let expressionFrame: number | null = null

function cleanup(): void {
  if (disposed) return
  disposed = true
  stageConfigAbort.abort()
  if (expressionFrame !== null) cancelAnimationFrame(expressionFrame)
  if (cleanupUi !== null) cleanupUi()
  if (stores !== null) stores.dispose()
  if (subtitleStore !== null) subtitleStore.dispose()
  if (stageController !== null) stageController.close()
  client.close()
  if (host !== null) host.destroy()
}

window.addEventListener('beforeunload', cleanup)

function revealStage(): void {
  if (hold) root.style.visibility = 'visible'
}

function reportStartupError(error: unknown): void {
  if (disposed) return
  console.error('CueTori startup failed', error)
  revealStage()
  bus.emit('resource_error', { code: 'model_load', message: String(error) })
  cleanup()
}

async function loadStageConfig(controller: StageController): Promise<void> {
  try {
    const response = await fetch('/stage-config', { signal: stageConfigAbort.signal })
    if (disposed) return
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const config = await response.json()
    if (disposed) return
    // HTTP supplies only the initial snapshot. WS owns live state once it has arrived.
    if (controller.hasStageSnapshot || controller.activeModelUrl) return
    if (typeof config.modelUrl !== 'string') throw new Error('stage config invalid')
    const stored = parseCalibrationData(config.calibration)
    const storedViewport = parseViewportData(config.viewport)
    bus.emit('stage_sync', {
      modelUrl: config.modelUrl,
      ...(storedViewport !== null ? { viewport: storedViewport } : {}),
      ...(stored !== null ? { calibration: stored } : {}),
    })
  } catch (error) {
    if (disposed || (error instanceof DOMException && error.name === 'AbortError')) return
    if (!controller.hasStageSnapshot && !controller.activeModelUrl) {
      bus.emit('resource_error', { code: 'model_load', message: String(error) })
    }
  }
}

if (subtitleOnly) {
  const bootSubtitle = async () => {
    const { mountSubtitle } = await import('./subtitleEntry')
    if (disposed) return
    subtitleStore = new SubtitleStore(bus)
    cleanupUi = mountSubtitle(root, {
      store: subtitleStore,
      standalone: true,
      desktop,
      preview: previewSubtitle,
    })
    void client.start()
  }
  void bootSubtitle().catch(reportStartupError)
} else {
  const stage = document.createElement('div')
  stage.className = 'stage'
  root.appendChild(stage)

  const uiMount = document.createElement('div')
  uiMount.className = controlOnly ? 'w-full h-full' : 'studio-root'
  root.appendChild(uiMount)

  if (hold) root.style.visibility = 'hidden'
  document.body.classList.toggle('operator', operator || sandbox)
  document.body.classList.toggle('desktop-control', controlOnly)
  try {
    document.body.classList.toggle('studio-dark', !obs && localStorage.getItem('studio-theme') === 'dark')
  } catch { /* storage unavailable */ }

  const calibration = loadStoredCalibration('default') ?? defaultCalibration('default')
  const frames = new FrameStore(bus, calibration)
  const onStageRendered = () => {
    revealStage()
    if (obs && !desktop) void fetch('/stage-ready', { method: 'POST' }).catch(() => {})
  }

  const startExpressionClock = () => {
    const tickExpression = (now: number) => {
      frames.advancePlayback(now)
      expressionFrame = requestAnimationFrame(tickExpression)
    }
    expressionFrame = requestAnimationFrame(tickExpression)
  }

  if (hold) {
    bus.on('resource_error', e => {
      if (e.code === 'model_load') revealStage()
    })
  }

  const ctx: PanelContext = {
    bus,
    client,
    cfg: calibration,
    frames,
    confirmed: null,
    stageState: {},
    connected: false,
  }
  bus.on('settings', event => {
    ctx.confirmed = event
  })
  bus.on('connection', event => {
    ctx.connected = event.connected
    if (!event.connected) ctx.confirmed = null
  })

  const boot = async () => {
    if (controlOnly) {
      startExpressionClock()
    } else {
      const { createLive2DStageHost } = await import('./stageEntry')
      if (disposed) return
      try {
        host = createLive2DStageHost(
          stage,
          bus,
          frames,
          calibration,
          demo,
          desktop,
          onStageRendered,
          interactiveStage
        )
      } catch (error) {
        // Rendering is optional. Still reject model trials so a headless
        // operator cannot commit a model that never rendered.
        console.warn('Live2D renderer unavailable', error)
        startExpressionClock()
        host = {
          currentModelUrl: '',
          async load() {
            bus.emit('resource_error', { code: 'model_load', message: '舞台初始化失败，请检查 WebGL 支持' })
            return false
          },
          unload() {},
          destroy() {},
        }
      }
    }

    const controller = createStageController({
      bus,
      client,
      calibration,
      ctx,
      host,
      operator,
      sandbox,
      desktop,
      controlOnly,
      demo,
      revealStage,
    })
    stageController = controller

    if (obs) {
      if (showEmbeddedSubtitle) {
        const { mountSubtitle } = await import('./subtitleEntry')
        if (disposed) return
        subtitleStore = new SubtitleStore(bus)
        cleanupUi = mountSubtitle(uiMount, {
          store: subtitleStore,
          standalone: false,
          desktop: false,
          preview: previewSubtitle,
        })
      }
    } else {
      const [{ createOperatorStores, mountOperatorApp }, memoryModule] = await Promise.all([
        import('./operatorEntry'),
        operator ? import('./state/memoryStore') : null,
      ])
      if (disposed) return
      const memory = memoryModule === null ? null : new memoryModule.MemoryStore(ctx)
      stores = createOperatorStores(ctx, operator, showEmbeddedSubtitle, memory)
      cleanupUi = mountOperatorApp(uiMount, {
        bus,
        client,
        ctx,
        stores,
        operator,
        sandbox,
        desktopControl: controlOnly,
        demo,
      })
    }

    void loadStageConfig(controller)
    if (!sandbox) void client.start()
  }

  void boot().catch(reportStartupError)
}
