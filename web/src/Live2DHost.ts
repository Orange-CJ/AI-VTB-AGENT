import * as PIXI from 'pixi.js'
import { decodeModelPath, parseModelReferences } from '../../contracts/modelAssets.mjs'
import { initial, parseEmotionConfig, timing, type EmotionTemplateMap } from '../../contracts/index'
import type { Bus, LocalEvents } from './bus'
import type { Calibration } from './calibration'
import type { FrameState, FrameStore } from './FrameState'
import { ParameterMixer, type CoreModel } from './ParameterMixer'
import { Live2DNotInstalled, loadLive2DRuntime } from './live2dRuntime'
import { Physiology } from './layers/Physiology'
import { Emotion } from './layers/Emotion'
import { GazeSpring } from './layers/GazeSpring'
import { Mouth } from './layers/Mouth'
import { Beat } from './layers/Beat'

const STAGE_REF_HEIGHT = 1080

interface PhysicsBinding { type: number; weight: number; reflect: boolean }
interface PhysicsRig {
  settings: {
    inputCount: number
    outputCount: number
    baseInputIndex: number
    baseOutputIndex: number
    normalizationAngle: { defalut: number; minimum: number; maximum: number }
  }[]
  inputs: (PhysicsBinding & { source: { id: string } })[]
  outputs: (PhysicsBinding & { destination: { id: string }; angleScale: number })[]
}

// Some rigs replace the standard head angles at 100% weight during physics.
// Drive the matching angle input so the head and its secondary motion agree.
function headAngleInputs(physics?: { _physicsRig: PhysicsRig }): Map<string, string> {
  const rig = physics?._physicsRig
  const inputs = new Map<string, string>()
  if (!rig) return inputs
  const angle = 2 // CubismPhysicsSource_Angle
  for (const part of rig.settings) {
    if (part.inputCount !== 1 || part.outputCount !== 1) continue
    const input = rig.inputs[part.baseInputIndex]
    const output = rig.outputs[part.baseOutputIndex]
    const from = input.source.id, to = output.destination.id
    if (!/^Angle[XYZ]$/u.test(from) || to !== 'Param' + from) continue
    const norm = part.normalizationAngle
    if (
      input.type !== angle || output.type !== angle || input.weight !== 100 || output.weight !== 100 ||
      input.reflect || output.reflect || !(output.angleScale > 0) ||
      norm.defalut !== 0 || norm.maximum <= 0 || norm.minimum !== -norm.maximum
    ) continue
    if (rig.outputs.some(o => o !== output && (o.destination.id === from || o.destination.id === to))) continue
    inputs.set(to, from)
  }
  return inputs
}

function normalizeTextureUrl(value: string): string {
  try {
    const baseHref = typeof location === 'object' && location?.origin ? location.origin : 'http://localhost'
    return new URL(value, baseHref).href
  } catch {
    return value
  }
}

function buildUrlSet(urls?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  if (!urls) return out
  for (const url of urls) {
    if (!url) continue
    out.add(url)
    out.add(normalizeTextureUrl(url))
  }
  return out
}

function matchesUrlSet(obj: any, urlSet: ReadonlySet<string>): boolean {
  if (!obj || urlSet.size === 0) return false
  const candidates: string[] = []
  if (Array.isArray(obj.textureCacheIds)) {
    for (const entry of obj.textureCacheIds) {
      if (typeof entry === 'string' && entry) candidates.push(entry)
    }
  }
  for (const candidate of [
    obj.cacheId,
    obj.resource?.url,
    obj.resource?.source?.src,
    obj.resource?.source?.currentSrc,
  ]) {
    if (typeof candidate === 'string' && candidate) candidates.push(candidate)
  }
  return candidates.some(url => urlSet.has(url) || urlSet.has(normalizeTextureUrl(url)))
}

function collectKeptTextures(keep?: any): { keepTextures: Set<any>; keepBaseTextures: Set<any> } {
  const keepTextures = new Set<any>(Array.isArray(keep?.textures) ? keep.textures : [])
  const keepBaseTextures = new Set<any>()
  for (const tex of keepTextures) {
    if (tex?.baseTexture) keepBaseTextures.add(tex.baseTexture)
  }
  return { keepTextures, keepBaseTextures }
}

/** Destroys a Live2DModel while preserving textures/baseTextures shared with an active or in-flight model. */
export function destroyLive2DModel(
  target: any,
  keep?: any,
  protectedTextureUrls?: ReadonlySet<string>
): void {
  if (!target || target === keep) return
  const { keepTextures, keepBaseTextures } = collectKeptTextures(keep)
  const protectedUrls = buildUrlSet(protectedTextureUrls)
  const seen = new Set<any>()
  if (Array.isArray(target.textures)) {
    for (const tex of target.textures) {
      if (!tex || seen.has(tex) || keepTextures.has(tex)) continue
      seen.add(tex)
      const texProtected = matchesUrlSet(tex, protectedUrls) || matchesUrlSet(tex.baseTexture, protectedUrls)
      if (texProtected) continue
      const destroyBase =
        !tex.baseTexture || (!keepBaseTextures.has(tex.baseTexture) && !matchesUrlSet(tex.baseTexture, protectedUrls))
      if (!tex.destroyed) tex.destroy(destroyBase)
    }
  }
  target.destroy({ children: true, texture: false, baseTexture: false })
}

/** Reclaims cached Pixi textures/baseTextures left orphaned after a failed model load. */
export function releaseOrphanedTextures(
  urls: ReadonlySet<string>,
  keep?: any,
  protectedTextureUrls?: ReadonlySet<string>,
  caches: {
    TextureCache?: Record<string, any>
    BaseTextureCache?: Record<string, any>
  } = PIXI.utils
): void {
  const targetUrls = buildUrlSet(urls)
  if (targetUrls.size === 0) return
  const { keepTextures, keepBaseTextures } = collectKeptTextures(keep)
  const protectedUrls = buildUrlSet(protectedTextureUrls)

  for (const [key, tex] of Object.entries(caches.TextureCache ?? {})) {
    if (!tex) continue
    const matchesTarget =
      targetUrls.has(key) ||
      targetUrls.has(normalizeTextureUrl(key)) ||
      matchesUrlSet(tex, targetUrls) ||
      matchesUrlSet(tex.baseTexture, targetUrls)
    if (!matchesTarget) continue
    if (
      keepTextures.has(tex) ||
      matchesUrlSet(tex, protectedUrls) ||
      matchesUrlSet(tex.baseTexture, protectedUrls)
    )
      continue
    const destroyBase =
      !tex.baseTexture || (!keepBaseTextures.has(tex.baseTexture) && !matchesUrlSet(tex.baseTexture, protectedUrls))
    if (!tex.destroyed) tex.destroy(destroyBase)
  }

  for (const [key, base] of Object.entries(caches.BaseTextureCache ?? {})) {
    if (!base) continue
    const matchesTarget =
      targetUrls.has(key) || targetUrls.has(normalizeTextureUrl(key)) || matchesUrlSet(base, targetUrls)
    if (!matchesTarget) continue
    if (keepBaseTextures.has(base) || matchesUrlSet(base, protectedUrls)) continue
    if (!base.destroyed) base.destroy()
  }
}

export interface Live2DModelFactory {
  fromSync(
    source: unknown,
    options: {
      autoUpdate: boolean
      autoFocus: boolean
      autoHitTest: boolean
      onLoad: () => void
      onError: (error: unknown) => void
    }
  ): any
}

export interface Live2DLoadSession {
  promise: Promise<any>
  markMounted: () => void
  dispose: () => void
}

/** Coordinates a single Live2DModel.fromSync lifecycle so Cubism core and Pixi textures are released at most once. */
export function startLive2DModelLoad(
  factory: Live2DModelFactory,
  data: unknown,
  signal: AbortSignal,
  textureUrls: ReadonlySet<string>,
  getKeepModel: () => any,
  getProtectedUrls: () => ReadonlySet<string> | undefined,
  isStale: () => boolean
): Live2DLoadSession {
  let candidate: any = null
  let modelReady = false
  let mounted = false
  let disposed = false
  let cancelled = false
  let settled = false

  const dispose = (): void => {
    if (mounted) return
    cancelled = true
    const keep = getKeepModel()
    const protectedUrls = getProtectedUrls()
    if (candidate !== null && modelReady && !disposed) {
      disposed = true
      destroyLive2DModel(candidate, keep, protectedUrls)
    }
    releaseOrphanedTextures(textureUrls, keep, protectedUrls)
  }

  let onAbort = (): void => {
    dispose()
  }

  const promise = new Promise<any>((resolve, reject) => {
    const finishResolve = (value: any): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const finishReject = (error: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    }
    onAbort = (): void => {
      dispose()
      finishReject(new Error('model loading timed out'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      candidate = factory.fromSync(data, {
        autoUpdate: false,
        autoFocus: false,
        autoHitTest: false,
        onLoad: () => {
          if (cancelled || signal.aborted || isStale()) {
            dispose()
            finishReject(new Error('model loading superseded'))
            return
          }
          finishResolve(candidate)
        },
        onError: error => {
          dispose()
          finishReject(error)
        },
      })
      if (candidate?.internalModel) {
        modelReady = true
      } else {
        candidate?.once?.('modelLoaded', () => {
          modelReady = true
          if (cancelled || signal.aborted || isStale()) dispose()
        })
      }
      if (cancelled || signal.aborted || isStale()) dispose()
    } catch (error) {
      dispose()
      finishReject(error)
    }
  })
  // Prevent unhandled rejection when dispose/abort happens before or without awaiting promise.
  promise.catch(() => {})

  return {
    promise,
    markMounted: () => {
      mounted = true
    },
    dispose,
  }
}

/** pixi-live2d 的运行时资源边界。内部 mixer 只接一次绑定完成的 Core。 */
export class Live2DHost {
  private app: PIXI.Application
  private model: any = null
  private activeUrl = ''
  private loadingUrl = ''
  private loadingAbort: AbortController | null = null
  private loadingPromise: Promise<boolean> | null = null
  private inFlightTextureUrls = new Map<number, ReadonlySet<string>>()
  private generation = 0
  private unhook: (() => void) | null = null
  private placeholder: PIXI.Text
  private resize: ResizeObserver
  private resizeStage: () => void
  private pan = { panX: 0, panY: 0, zoom: 1 }
  private unbindPointer: (() => void) | null = null
  private readonly unbindModel: () => void
  private readonly unbindViewport: () => void
  private readonly unbindPreview: () => void
  private previewActive = false
  private schedulePreview: (() => void) | null = null
  private dragging = false
  private deferredViewport: LocalEvents['viewport'] | null = null
  private selfUpdatingViewport = false
  private contextGeneration = 0
  private pendingContextRestore = false
  private readonly onContextLost = (event: Event): void => {
    event.preventDefault()
    this.bus.emit('resource_error', { code: 'model_load', message: 'WebGL 上下文丢失，正在等待恢复' })
  }
  private readonly onContextRestored = (): void => {
    this.handleContextRestored()
  }
  private handleContextRestored(): void {
    this.contextGeneration++
    if (this.loadingUrl) {
      this.pendingContextRestore = true
      return
    }
    this.pendingContextRestore = false
    if (this.activeUrl) void this.load(this.activeUrl)
  }
  constructor(
    private readonly element: HTMLElement,
    private readonly bus: Bus,
    private readonly frames: FrameStore,
    private readonly cfg: Calibration,
    private readonly diagnostics = false,
    private readonly desktop = false,
    private readonly onRendered = () => {},
    private readonly interactive = false
  ) {
    this.app = new PIXI.Application({
      resizeTo: element,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: desktop ? devicePixelRatio : 1,
    })
    this.app.ticker.maxFPS = 30
    const canvas = this.app.view as HTMLCanvasElement
    element.appendChild(canvas)
    canvas.addEventListener('webglcontextlost', this.onContextLost)
    canvas.addEventListener('webglcontextrestored', this.onContextRestored)
    let resizeTimer = 0
    this.resizeStage = () => {
      if (this.desktop) this.app.renderer.resolution = devicePixelRatio
      this.app.resize()
      this.place()
      if (this.previewActive) {
        clearTimeout(resizeTimer)
        resizeTimer = window.setTimeout(() => {
          if (this.previewActive) this.schedulePreview?.()
        }, 180)
      }
    }
    this.resize = new ResizeObserver(this.resizeStage)
    this.resize.observe(element)
    window.addEventListener('resize', this.resizeStage)
    this.placeholder = new PIXI.Text('等待 Live2D 模型', {
      fontFamily: 'sans-serif',
      fill: 0xc5d8e8,
      fontSize: 18,
    })
    this.placeholder.anchor.set(0.5)
    this.app.stage.addChild(this.placeholder)
    this.app.ticker.add(() => {
      if (this.model === null) this.frames.advancePlayback(performance.now())
      this.placeholder.position.set(this.app.screen.width / 2, this.app.screen.height / 2)
    })
    this.unbindModel = bus.on('load_model', e => {
      if (e.url === this.activeUrl && this.model !== null) {
        this.cancelPendingLoadIfNot(e.url)
        return
      }
      void this.load(e.url)
    })
    this.unbindViewport = bus.on('viewport', e => this.receiveViewport(e))
    // Copy an occasional framing reference before WebGL clears the back buffer.
    // Never create another Cubism instance or read pixels on every frame.
    let armed = false
    const capture = () => {
      armed = false
      if (!this.model || !canvas.height || !canvas.width) return
      const preview = document.createElement('canvas')
      const scale = Math.min(1, 768 / Math.max(canvas.width, canvas.height))
      preview.width = Math.max(1, Math.round(canvas.width * scale))
      preview.height = Math.max(1, Math.round(canvas.height * scale))
      const ctx = preview.getContext('2d')
      if (!ctx) return
      ctx.drawImage(canvas, 0, 0, preview.width, preview.height)
      this.bus.emit('stage_preview', {
        width: canvas.width, height: canvas.height,
        modelId: this.activeUrl,
        viewport: { ...this.pan },
        image: preview.toDataURL('image/webp', 0.92),
      })
    }
    const armCapture = () => {
      if (armed || !this.model) return
      armed = true
      this.app.renderer.once('postrender', capture)
    }
    this.schedulePreview = armCapture
    const offReq = bus.on('preview_request', () => {
      this.previewActive = true
      armCapture()
    })
    const offStop = bus.on('preview_stop', () => {
      this.previewActive = false
      clearTimeout(resizeTimer)
      if (armed) {
        armed = false
        this.app.renderer.off('postrender', capture)
      }
    })
    this.unbindPreview = () => {
      this.previewActive = false
      this.schedulePreview = null
      clearTimeout(resizeTimer)
      offReq()
      offStop()
      this.app.renderer.off('postrender', capture)
    }
    if (this.interactive) this.enablePointerControls(canvas)
  }
  private receiveViewport(e: LocalEvents['viewport']): void {
    if (this.selfUpdatingViewport || (e.modelId !== undefined && this.activeUrl !== '' && e.modelId !== this.activeUrl)) return
    if (this.dragging) {
      // A failed save may roll back while the pointer is still captured.
      this.deferredViewport = e
      return
    }
    this.pan = { panX: e.panX, panY: e.panY, zoom: e.zoom }
    this.place()
  }
  private enablePointerControls(canvas: HTMLCanvasElement): void {
    canvas.style.cursor = 'grab'
    canvas.style.touchAction = 'none'
    let pointerId = -1
    let startX = 0
    let startY = 0
    let originPanX = 0
    let originPanY = 0
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
    const commit = (panX: number, panY: number, zoom: number) => {
      this.deferredViewport = null
      this.pan = {
        panX: Math.round(clamp(panX, -2000, 2000)),
        panY: Math.round(clamp(panY, -2000, 2000)),
        zoom: Math.round(clamp(zoom, 0.1, 5) * 100) / 100,
      }
      this.place()
      this.selfUpdatingViewport = true
      try {
        this.bus.emit('viewport', { ...this.pan, ...(this.activeUrl ? { modelId: this.activeUrl } : {}) })
      } finally {
        this.selfUpdatingViewport = false
      }
    }
    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || this.model === null) return
      this.dragging = true
      this.deferredViewport = null
      pointerId = event.pointerId
      startX = event.clientX
      startY = event.clientY
      originPanX = this.pan.panX
      originPanY = this.pan.panY
      canvas.setPointerCapture(pointerId)
      canvas.style.cursor = 'grabbing'
    }
    const onMove = (event: PointerEvent) => {
      if (!this.dragging || event.pointerId !== pointerId) return
      const factor = STAGE_REF_HEIGHT / Math.max(this.app.screen.height, 1)
      commit(
        originPanX + (event.clientX - startX) * factor,
        originPanY + (event.clientY - startY) * factor,
        this.pan.zoom
      )
    }
    const onUp = (event: PointerEvent) => {
      if (!this.dragging || event.pointerId !== pointerId) return
      this.dragging = false
      if (this.deferredViewport) {
        this.receiveViewport(this.deferredViewport)
        this.deferredViewport = null
      }
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
      canvas.style.cursor = 'grab'
    }
    const onWheel = (event: WheelEvent) => {
      if (this.model === null) return
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const factor = STAGE_REF_HEIGHT / Math.max(rect.height, 1)
      const mx = (event.clientX - rect.left - rect.width / 2) * factor
      const my = (event.clientY - rect.top - rect.height / 2) * factor
      const prevZoom = this.pan.zoom
      const nextZoom = clamp(prevZoom * Math.exp(-event.deltaY * 0.0012), 0.1, 5)
      const ratio = nextZoom / prevZoom
      commit(mx - (mx - this.pan.panX) * ratio, my - (my - this.pan.panY) * ratio, nextZoom)
    }
    const onDoubleClick = () => {
      if (this.model === null) return
      commit(0, 0, 1)
    }
    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
    canvas.addEventListener('lostpointercapture', onUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('dblclick', onDoubleClick)
    this.unbindPointer = () => {
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      canvas.removeEventListener('lostpointercapture', onUp)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDoubleClick)
    }
  }
  private place(model = this.model): void {
    if (model === null) return
    const scale =
      Math.min(
        this.app.screen.width / model.internalModel.width,
        this.app.screen.height / model.internalModel.height
      ) *
      0.86 *
      this.pan.zoom
    const panScale = this.app.screen.height / STAGE_REF_HEIGHT
    model.scale.set(scale)
    model.anchor.set(0.5, 0.5)
    model.position.set(
      this.app.screen.width / 2 + this.pan.panX * panScale,
      this.app.screen.height / 2 + this.pan.panY * panScale
    )
  }
  get currentModelUrl(): string {
    return this.activeUrl
  }
  cancelPendingLoadIfNot(keepUrl: string): void {
    if (this.loadingUrl && this.loadingUrl !== keepUrl) {
      this.generation++
      this.loadingUrl = ''
      this.loadingPromise = null
      this.inFlightTextureUrls?.clear()
      this.loadingAbort?.abort()
      this.loadingAbort = null
    }
  }
  private getModelFactory(): Promise<Live2DModelFactory> {
    return loadLive2DRuntime()
  }
  async load(path: string): Promise<boolean> {
    if (this.loadingUrl === path && this.loadingPromise) return this.loadingPromise
    const generation = ++this.generation
    if (this.model === null) this.placeholder.visible = true
    let timedOutGeneration: number | null = null
    const abort = new AbortController(),
      timer = setTimeout(() => {
        abort.abort()
        if (generation === this.generation) timedOutGeneration = ++this.generation
      }, timing.modelLoadMs)
    this.loadingAbort?.abort()
    this.loadingAbort = abort
    this.loadingUrl = path
    let resolveTask!: (ok: boolean) => void
    const task = new Promise<boolean>(resolve => {
      resolveTask = resolve
    })
    this.loadingPromise = task
    let outcome = false
    let loaded: any = null
    let textureUrls: Set<string> | null = null
    let loadSession: Live2DLoadSession | null = null
    const getProtectedTextureUrls = (): ReadonlySet<string> | undefined =>
      this.generation === generation ? undefined : this.inFlightTextureUrls?.get(this.generation)
    try {
      if (decodeModelPath(path) === null) throw new Error('模型必须由 /models/ 中完整本地目录加载')
      const url = new URL(path, location.origin)
      const response = await fetch(url, { signal: abort.signal })
      if (!response.ok) throw new Error(`model HTTP ${response.status}`)
      const data = await response.json()
      parseModelReferences(data)
      const base = new URL('.', url)
      data.FileReferences.Motions = {}
      data.url = url.href
      const explicitEmotionMap =
        typeof data.FileReferences.EmotionMap === 'string' ? data.FileReferences.EmotionMap : null
      let customEmotions: EmotionTemplateMap | undefined
      const emotionResponse = await fetch(new URL(explicitEmotionMap ?? 'emotions.json', base), {
        signal: abort.signal,
      })
      if (emotionResponse.ok) {
        customEmotions = parseEmotionConfig(await emotionResponse.json())
      } else if (explicitEmotionMap !== null || emotionResponse.status !== 404) {
        throw new Error(`emotions HTTP ${emotionResponse.status}`)
      }
      textureUrls = new Set<string>(
        data.FileReferences.Textures.map((asset: string) => new URL(asset, base).href)
      )
      this.inFlightTextureUrls ??= new Map()
      this.inFlightTextureUrls.set(generation, textureUrls)
      const Live2DModel = await this.getModelFactory()
      if (timedOutGeneration === this.generation) throw new Error('model loading timed out')
      if (abort.signal.aborted || generation !== this.generation) return false
      loadSession = startLive2DModelLoad(
        Live2DModel,
        data,
        abort.signal,
        textureUrls,
        () => this.model,
        getProtectedTextureUrls,
        () => generation !== this.generation
      )
      loaded = await loadSession.promise
      if (generation !== this.generation) {
        loadSession.dispose()
        return false
      }
      // 记录模型自带的 exp3，语音表情由上面的 Emotion 层驱动。
      const expressions = data.FileReferences.Expressions ?? []
      if (expressions.length)
        console.debug(
          'model.expressions_available',
          expressions.map((e: { Name: string }) => e.Name)
        )
      this.mountModel(loaded, path, generation, customEmotions, getProtectedTextureUrls)
      loadSession.markMounted()
      this.placeholder.visible = false
      outcome = true
      return true
    } catch (error) {
      if (loadSession !== null) {
        loadSession.dispose()
      } else if (loaded !== null) {
        destroyLive2DModel(loaded, this.model, getProtectedTextureUrls())
      } else if (textureUrls !== null) {
        releaseOrphanedTextures(textureUrls, this.model, getProtectedTextureUrls())
      }
      if (generation !== this.generation && timedOutGeneration !== this.generation) return false
      const missing = error instanceof Live2DNotInstalled
      if (!missing) console.error('model.load', path, error)
      if (this.model === null) {
        this.placeholder.text = missing ? 'Live2D 组件未安装' : 'Live2D 资源不可用'
        this.placeholder.visible = true
      }
      this.bus.emit('resource_error', {
        code: 'model_load',
        message: error instanceof Error ? error.message : String(error),
      })
      return false
    } finally {
      clearTimeout(timer)
      this.inFlightTextureUrls?.delete(generation)
      if (this.loadingAbort === abort) {
        this.loadingAbort = null
        this.loadingUrl = ''
        this.loadingPromise = null
      }
      resolveTask(outcome)
      // The new model binds its textures to the current context on its first render.
      if (
        !outcome &&
        this.model !== null &&
        this.pendingContextRestore &&
        !this.loadingUrl &&
        this.activeUrl
      ) {
        this.pendingContextRestore = false
        void this.load(this.activeUrl)
      }
    }
  }
  private mountModel(
    loaded: any,
    path: string,
    generation: number,
    customEmotions: EmotionTemplateMap | undefined,
    getProtectedTextureUrls: () => ReadonlySet<string> | undefined
  ): void {
    const internal = loaded.internalModel,
      core = internal.coreModel.getModel() as CoreModel
    // Cubism's shared atlas supports at most 36 clipping contexts. Complex
    // models need per-drawable masks; otherwise mouth/face/body textures leak.
    const clippingManager = internal.renderer?._clippingManager
    const maskCount = clippingManager?._clippingContextListForMask?.length ?? 0
    if (typeof internal.renderer?.useHighPrecisionMask === 'function')
      internal.renderer.useHighPrecisionMask(maskCount > 36)
    const gl = (this.app.renderer as PIXI.Renderer).gl
    const masks = {
      contexts: maskCount,
      highPrecision:
        typeof internal.renderer?.isUsingHighPrecisionMask === 'function'
          ? internal.renderer.isUsingHighPrecisionMask()
          : false,
      bufferSize: clippingManager?._clippingMaskBufferSize ?? 0,
      webgl: String(gl.getParameter(gl.VERSION)),
    }
    if ('breath' in internal) internal.breath = undefined
    if ('eyeBlink' in internal) internal.eyeBlink = undefined
    internal.motionManager.stopAllMotions()
    internal.motionManager.groups.idle = '__controlled_empty__'
    const physiology = new Physiology(this.cfg),
      emotion = new Emotion(this.cfg, customEmotions)
    const index = (id: string) => core.parameters.ids.indexOf(id)
    const open = index('ParamMouthOpenY'),
      form = index('ParamMouthForm')
    const faceBindings = [
      'ParamAngleX',
      'ParamAngleY',
      'ParamAngleZ',
      'ParamEyeBallX',
      'ParamEyeBallY',
      'ParamBrowLY',
      'ParamBrowRY',
      'ParamMouthOpenY',
      'ParamMouthForm',
      'JawOpen',
      'Mouthpucker',
      'MouthFunnel',
      'MouthPuckerWiden',
      'MouthPressLipOpen',
      'ParamEyeLOpen',
      'ParamEyeROpen',
      'ParamEyeLSmile',
      'ParamEyeRSmile',
      'ParamCheek',
      'LipPhysics1',
      'LipPhysics2',
      'LipPhysics3',
    ]
      .map(id => ({ id, index: index(id) }))
      .filter(binding => binding.index >= 0)
    const layers = [
      physiology,
      emotion,
      new GazeSpring(this.cfg, emotion),
      new Mouth(this.cfg, emotion, {
        open: open < 0 ? 0 : core.parameters.defaultValues[open],
        form: form < 0 ? 0 : core.parameters.defaultValues[form],
      }),
      new Beat(this.cfg),
    ]
    const mixer = new ParameterMixer(layers, core, headAngleInputs(internal.physics))
    if (mixer.missing.length) console.debug('model.missing_parameters', mixer.missing)
    let now = 0,
      elapsed = 0,
      previous = 0,
      observed = 0,
      frame = 0,
      renderedArmed = false
    let state: FrameState | null = null
    const afterMotion = () => {
      now = performance.now()
      elapsed = previous === 0 ? 0 : now - previous
      const dt = Math.min(elapsed / 1000, initial.maxDtSec)
      previous = now
      state = this.frames.frame(now, dt, physiology.step(dt))
      mixer.tick(core, state)
    }
    const onPostrender = () => {
      if (this.model === loaded) this.onRendered()
    }
    const beforeModel = () => {
      if (!renderedArmed) {
        renderedArmed = true
        this.app.renderer.once('postrender', onPostrender)
      }
      frame++
      if (this.diagnostics && state !== null && now - observed >= 100) {
        observed = now
        this.bus.emit('render_sample', {
          at: Date.now(),
          frame,
          rms: state.audio.rms,
          speech: state.speech,
          mouthOpen: open < 0 ? 0 : core.parameters.values[open],
          mouthForm: form < 0 ? 0 : core.parameters.values[form],
          model: path,
          canvasWidth: this.app.view.width,
          canvasHeight: this.app.view.height,
          envelopeQueued: this.frames.envelope.queued,
          envelopeActive: this.frames.envelope.active,
          face: Object.fromEntries(
            faceBindings.map(binding => [binding.id, core.parameters.values[binding.index]])
          ),
          masks,
          resolution: this.app.renderer.resolution,
          logicalWidth: this.app.screen.width,
          logicalHeight: this.app.screen.height,
          devicePixelRatio,
          fps: elapsed === 0 ? 0 : 1000 / elapsed,
        })
      }
    }
    loaded.update(0)
    this.place(loaded)
    this.app.stage.addChild(loaded)
    loaded.automator.ticker = this.app.ticker
    loaded.automator.autoUpdate = true

    this.dragging = false
    if (this.unhook !== null) {
      this.unhook()
      this.unhook = null
    }
    if (this.model !== null) {
      destroyLive2DModel(this.model, loaded, getProtectedTextureUrls())
    }
    internal.on('afterMotionUpdate', afterMotion)
    internal.on('beforeModelUpdate', beforeModel)
    this.unhook = () => {
      internal.off('afterMotionUpdate', afterMotion)
      internal.off('beforeModelUpdate', beforeModel)
      this.app.renderer.off('postrender', onPostrender)
    }
    this.model = loaded
    this.activeUrl = path
    this.pendingContextRestore = false
    if (this.previewActive) this.schedulePreview?.()
  }
  unload(): void {
    this.generation++
    this.dragging = false
    this.activeUrl = ''
    this.loadingUrl = ''
    this.loadingPromise = null
    this.inFlightTextureUrls?.clear()
    this.loadingAbort?.abort()
    this.loadingAbort = null
    if (this.unhook !== null) {
      this.unhook()
      this.unhook = null
    }
    if (this.model !== null) {
      destroyLive2DModel(this.model)
      this.model = null
    }
    this.placeholder.text = '等待 Live2D 模型'
    this.placeholder.visible = true
  }
  destroy(): void {
    this.unbindModel()
    this.unbindViewport()
    this.unbindPreview()
    const canvas = this.app.view as HTMLCanvasElement
    canvas.removeEventListener('webglcontextlost', this.onContextLost)
    canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    window.removeEventListener('resize', this.resizeStage)
    this.resize.disconnect()
    if (this.unbindPointer !== null) this.unbindPointer()
    this.generation++
    this.activeUrl = ''
    this.loadingUrl = ''
    this.loadingPromise = null
    this.inFlightTextureUrls?.clear()
    this.loadingAbort?.abort()
    this.loadingAbort = null
    if (this.unhook !== null) this.unhook()
    // Application destroys its ticker before stage children; Live2D must detach first.
    if (this.model !== null) {
      destroyLive2DModel(this.model)
      this.model = null
    }
    this.app.destroy(true, { children: true, texture: true, baseTexture: true })
  }
}
