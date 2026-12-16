import { isViewportRequestId, timing, type StageCalibration, type StageSync, type ViewportState } from '../../contracts/index'
import { decodeModelPath } from '../../contracts/modelAssets.mjs'
import { finishModel, loadOutcome, requestModel, transitionEdits, type LoadOutcome, type StageEdits, type StageModels } from './stageState'
import type { Bus, StageModel } from './bus'
import type { BypassClient } from './BypassClient'
import {
  assignCalibration,
  defaultCalibration,
  loadStoredCalibration,
  loadStoredViewport,
  parseCalibrationData,
  parseViewportData,
  saveStoredCalibration,
  saveStoredViewport,
  type Calibration,
} from './calibration'
import type { PanelContext } from './panels/shared'

export interface StageHostHandle {
  readonly currentModelUrl: string
  load(url: string): Promise<boolean>
  unload(): void
  cancelPendingLoadIfNot?(keepUrl: string): void
}

export interface StageControllerDeps {
  bus: Bus
  client: Pick<BypassClient, 'send'>
  calibration: Calibration
  ctx: PanelContext
  host: StageHostHandle | null
  operator: boolean
  sandbox: boolean
  desktop: boolean
  controlOnly: boolean
  demo: boolean
  revealStage: () => void
  channelName?: string
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}

export interface StageController {
  readonly hasStageSnapshot: boolean
  readonly activeModelUrl: string
  close(): void
}

function pureViewport(vp: ViewportState): ViewportState {
  return { panX: vp.panX, panY: vp.panY, zoom: vp.zoom }
}

const STAGE_SYNC_ACK_MS = 3000
const STAGE_SYNC_DELAY_MS = 80

/**
 * Coordinates stage/operator model switches, desktop dual-window BroadcastChannel sync,
 * two-phase remote loads, stale-gesture rejection, and epoch-guarded rollback.
 */
export function createStageController(deps: StageControllerDeps): StageController {
  const { bus, client, calibration, ctx, host, operator, sandbox, desktop, controlOnly, demo, revealStage } = deps
  const readStorage = deps.storage === undefined ? undefined : (deps.storage as Pick<Storage, 'getItem'> | null)
  const writeStorage = deps.storage === undefined ? undefined : (deps.storage as Pick<Storage, 'setItem'> | null)

  let models: StageModels = { active: '', generation: 0, pending: null }
  let modelDownload = Promise.resolve()
  let closed = false
  const pendingModelUrl = () => models.pending?.modelUrl ?? ''
  let desktopTrialId: string | undefined
  let rollbackRequestId: string | undefined
  let applyingRemote = false
  let hasStageSnapshot = false
  let remoteEpoch = 0
  // The stage owns this revision. A -> C -> A must invalidate an old trial even though the URL matches.
  let stageRevision: { modelUrl: string; epoch: number } | undefined
  let edits: StageEdits = { confirmed: {} }
  let forwardedViewportId: string | undefined
  const newViewportId = () => `viewport:${crypto.randomUUID()}`
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  const receipts = new Map<string, ReturnType<typeof setTimeout>>()
  let desktopTimer: ReturnType<typeof setTimeout> | undefined
  const clearDesktopViewport = () => {
    globalThis.clearTimeout(desktopTimer)
    edits = transitionEdits(edits, { type: 'clear' }).state
  }
  const restoreDesktopViewport = () => {
    const target = pendingModelUrl() || currentModelId()
    const result = transitionEdits(edits, { type: 'disconnect', modelId: target })
    edits = result.state
    globalThis.clearTimeout(desktopTimer)
    if (!result.restore?.viewport) return
    if (models.pending) {
      models = { ...models, pending: { ...models.pending, viewport: result.restore.viewport } }
    } else {
      applyFields(result.restore)
    }
  }
  const trackDesktopViewport = (requestId: string) => {
    edits = transitionEdits(edits, { type: 'preview', requestId, modelId: pendingModelUrl() || currentModelId() }).state
    globalThis.clearTimeout(desktopTimer)
    desktopTimer = globalThis.setTimeout(restoreDesktopViewport, STAGE_SYNC_DELAY_MS + STAGE_SYNC_ACK_MS)
  }
  const clearPendingStageSync = (discardReceipts = false) => {
    clearDesktopViewport()
    globalThis.clearTimeout(syncTimer)
    if (discardReceipts) {
      for (const timer of receipts.values()) globalThis.clearTimeout(timer)
      receipts.clear()
    }
  }
  type LoadResult = { outcome: LoadOutcome; message: string }
  let desktopLoad: ((url: string, requestId?: string, rollbackOf?: string) => Promise<LoadResult>) | undefined
  const cleanups: (() => void)[] = []
  const switchWaiters = new Set<() => void>()
  const on: Bus['on'] = (type, handler) => {
    const off = bus.on(type, handler)
    cleanups.push(off)
    return off
  }
  let desktopChannel: BroadcastChannel | null = null
  // The controller can receive a desktop report before the operator UI finishes mounting.
  const reportStageModel = (value: StageModel | null) => {
    ctx.stageModel = value
    bus.emit('stage_model', value)
    if (!controlOnly) desktopChannel?.postMessage({ type: 'stage_model', value })
  }

  const defaultViewport = (): ViewportState => ({ panX: 0, panY: 0, zoom: 1 })
  const currentModelId = () => models.active || calibration.modelId || 'default'

  const selectCalibration = (modelId: string, incoming?: StageCalibration) => {
    if (incoming?.modelId === modelId) {
      assignCalibration(calibration, incoming)
    } else if (calibration.modelId !== modelId) {
      assignCalibration(calibration, loadStoredCalibration(modelId, readStorage) ?? defaultCalibration(modelId))
    }
  }

  const selectViewport = (modelId: string): ViewportState =>
    loadStoredViewport(modelId, readStorage) ?? defaultViewport()

  const presentModel = (url: string, state: StageSync = {}, source: 'switch' | 'download' | 'event' = 'switch') => {
    // Downloads clear the previous model's edits at start. New previews may already belong to this model.
    if (source !== 'download') clearPendingStageSync()
    models = finishModel(models, url)
    applyingRemote = true
    try {
      const id = url || 'default'
      selectCalibration(id, state.calibration)
      const vp = state.viewport ? pureViewport(state.viewport) : selectViewport(id)
      ctx.stageState = { modelUrl: url, viewport: vp, calibration: structuredClone(calibration) }
      bus.emit('viewport', { ...vp, modelId: id })
      if (source !== 'event' && url) bus.emit('load_model', { url })
      if (source !== 'event' && host && host.currentModelUrl === url) reportStageModel({ renderedUrl: url })
    } finally {
      applyingRemote = false
    }
  }

  const loadHost = async (renderer: StageHostHandle, url: string): Promise<LoadResult> => {
    // A trial on this host would abort the download owned by the current snapshot.
    if (models.pending) return { outcome: 'failed', message: '舞台正在同步模型，请稍后重试' }
    const generation = models.generation
    let message = ''
    const off = bus.on('resource_error', e => {
      if (e.code === 'model_load') message = e.message
    })
    try {
      if (!url) renderer.unload()
      const ok = !url || await renderer.load(url)
      const outcome = loadOutcome(!closed && generation === models.generation, url, ok, renderer.currentModelUrl)
      return { outcome, message: message || (outcome === 'superseded' ? '模型加载已被新请求取代' : '模型加载失败') }
    } finally {
      off()
    }
  }
  const requestLoad = (url: string, requestId?: string, rollbackOf?: string) =>
    host ? loadHost(host, url) : desktopLoad?.(url, requestId, rollbackOf)
  const cancelDesktopLoad = (requestId: string | undefined, modelId: string) => {
    if (controlOnly && requestId) {
      desktopChannel?.postMessage({ type: 'cancel_pending_except', requestId, modelId })
    }
  }

  const applyStageSync = (sync: StageSync, initialSnapshot = false) => {
    const currentPendingUrl = pendingModelUrl()
    // A reconnect can explicitly restore an empty stage. An omitted URL is a field patch.
    if (sync.modelUrl === '' && (models.active || currentPendingUrl)) {
      host?.unload()
      cancelDesktopLoad(desktopTrialId, '')
      cancelDesktopLoad(rollbackRequestId, '')
      presentModel('', sync)
      revealStage()
      return
    }
    const effectiveModelUrl = sync.modelUrl ?? currentPendingUrl
    const modelChanged = Boolean(effectiveModelUrl && effectiveModelUrl !== models.active)

    // A retry or return to the mounted model invalidates the last download failure.
    if (host && effectiveModelUrl && ctx.stageModel?.failedUrl) {
      reportStageModel({ renderedUrl: host.currentModelUrl })
    }
    if (host && modelChanged) {
      const next = requestModel(models, { ...sync, modelUrl: effectiveModelUrl }, !!edits.viewport)
      const start = next.generation !== models.generation
      models = next
      if (!start) return
      clearPendingStageSync()
      const generation = models.generation
      modelDownload = host.load(effectiveModelUrl).then(ok => {
        const outcome = loadOutcome(!closed && models.generation === generation, effectiveModelUrl, ok, host.currentModelUrl)
        if (outcome === 'superseded') return
        if (outcome === 'failed' || !models.pending) {
          models = { ...models, pending: null }
          reportStageModel({ renderedUrl: host.currentModelUrl, failedUrl: effectiveModelUrl })
          return
        }
        presentModel(effectiveModelUrl, models.pending, 'download')
      })
      return
    }

    if (modelChanged || currentPendingUrl !== '' || rollbackRequestId) {
      models = finishModel(models)
      if (host !== null && models.active) {
        host.cancelPendingLoadIfNot?.(models.active)
      }
      cancelDesktopLoad(rollbackRequestId, effectiveModelUrl || models.active)
    }
    if (modelChanged) {
      cancelDesktopLoad(desktopTrialId, effectiveModelUrl)
      presentModel(effectiveModelUrl, sync)
      return
    }
    if (currentPendingUrl) clearPendingStageSync()
    // The server broadcasts stage_sync before acknowledging the originating request.
    // Suppress only the fields currently pending/in-flight locally so concurrent edits on
    // another operator console to different fields (e.g. calibration vs viewport) still apply.
    const suppressViewport = !initialSnapshot && edits.viewport !== undefined
    const suppressCalibration = operator && !initialSnapshot && edits.calibration
    const effectiveSync: StageSync = { ...sync }
    if (suppressViewport) delete effectiveSync.viewport
    if (suppressCalibration) delete effectiveSync.calibration
    if (
      operator &&
      !initialSnapshot &&
      effectiveSync.viewport === undefined &&
      effectiveSync.calibration === undefined
    ) {
      return
    }
    applyFields(effectiveSync)
  }

  // Restoring a field cannot invalidate a model rollback or cancel a renderer download.
  const applyFields = (effectiveSync: StageSync) => {
    ctx.stageState = { ...ctx.stageState, ...effectiveSync }
    applyingRemote = true
    try {
      const targetModelId = (effectiveSync.modelUrl || models.active) || 'default'
      selectCalibration(targetModelId, effectiveSync.calibration)
      if (effectiveSync.calibration) bus.emit('calibration', calibration)
      if (effectiveSync.viewport !== undefined) {
        const cleanVp = pureViewport(effectiveSync.viewport)
        bus.emit('viewport', { ...cleanVp, modelId: targetModelId })
      }
      if (!models.active) revealStage()
    } finally {
      applyingRemote = false
    }
  }

  on('stage_sync', ({ viewportRequestId, ...sync }) => {
    const initialSnapshot = !hasStageSnapshot
    hasStageSnapshot = true
    remoteEpoch++
    const { modelUrl } = sync
    const id = (modelUrl ?? edits.confirmed.modelUrl ?? currentModelId()) || 'default'
    const changed = modelUrl !== undefined && modelUrl !== edits.confirmed.modelUrl
    if (desktopChannel && !controlOnly && changed) {
      stageRevision = { modelUrl, epoch: (stageRevision?.epoch ?? 0) + 1 }
      desktopChannel.postMessage({ type: 'stage_revision', ...stageRevision })
    }
    const fallback = changed ? {
      viewport: sync.viewport ?? selectViewport(id),
      calibration: sync.calibration ?? loadStoredCalibration(id, readStorage) ?? defaultCalibration(id),
    } : undefined
    const result = transitionEdits(edits, { type: 'snapshot', sync, fallback, echo: operator ? undefined : viewportRequestId })
    if (edits.viewport && !result.state.viewport) globalThis.clearTimeout(desktopTimer)
    edits = result.state
    // A stage_sync is authoritative even when a newer local preview masks it.
    // Download completion and panel gestures must never persist that preview.
    if (sync.viewport) saveStoredViewport(id, sync.viewport, writeStorage)
    if (sync.calibration?.modelId === id) saveStoredCalibration(sync.calibration, writeStorage)
    applyStageSync(sync, initialSnapshot)
  })
  const localOnly = () => sandbox || (operator ? !ctx.connected : !desktop)
  on('calibration', value => {
    if (!applyingRemote && localOnly()) saveStoredCalibration(value, writeStorage)
  })
  on('viewport', viewport => {
    const cleanVp = pureViewport(viewport)
    const gestureModelId = viewport.modelId || (host !== null && host.currentModelUrl ? host.currentModelUrl : currentModelId())
    if (!applyingRemote && localOnly()) {
      saveStoredViewport(gestureModelId, cleanVp, writeStorage)
    }
    if (
      gestureModelId === currentModelId() &&
      (pendingModelUrl() === '' || gestureModelId === pendingModelUrl())
    ) {
      ctx.stageState = { ...ctx.stageState, viewport: cleanVp }
    }
  })
  on('load_model', ({ url }) => {
    if (url !== models.active) presentModel(url, {}, 'event')
  })

  const publishModelFields = (loadId: string | undefined) => {
    if (!controlOnly || !models.active) return
    desktopChannel?.postMessage({ type: 'calibration', loadId, modelId: models.active, value: calibration })
    desktopChannel?.postMessage({ type: 'viewport', loadId, modelId: models.active, value: ctx.stageState.viewport })
  }

  const rollbackModelSwitch = async (
    generation: number,
    previous: Required<StageSync>,
    epoch: number,
    trialId: string | undefined
  ): Promise<LoadOutcome> => {
    const current = () => !closed && remoteEpoch === epoch && models.generation === generation
    if (!current()) {
      // An old-model echo may have reached the stage before the trial mounted and
      // the operator afterwards. Undo only the rejected trial that is still on screen.
      if (!closed) cancelDesktopLoad(trialId, models.active)
      return 'superseded'
    }
    const requestId = crypto.randomUUID()
    rollbackRequestId = requestId
    try {
      const result = await requestLoad(previous.modelUrl, requestId, trialId)
      if (!current()) {
        // A desktop rollback is reconciled by its own request ID, never an unscoped load.
        const keep = pendingModelUrl() || models.active
        if (host && !closed && keep && result?.outcome === 'loaded' && keep !== previous.modelUrl) {
          if (host.currentModelUrl !== keep) void host.load(keep)
        }
        return 'superseded'
      }
      if (result?.outcome === 'superseded' && controlOnly) {
        // The stage may have restored the model on reconnect. Follow it locally,
        // without publishing our old fields over its newer snapshot.
        const rendered = ctx.stageModel?.renderedUrl
        if (rendered === previous.modelUrl || (rendered === '' && !stageRevision)) presentModel(previous.modelUrl, previous)
        return 'superseded'
      }
      if (result && result.outcome !== 'loaded') return result.outcome
      presentModel(previous.modelUrl, previous)
      publishModelFields(requestId)
      return 'loaded'
    } finally {
      if (rollbackRequestId === requestId) rollbackRequestId = undefined
    }
  }

  ctx.switchModel = async url => {
    if (decodeModelPath(url) === null) {
      return { ok: false, message: '模型路径必须为 /models/.../*.model3.json' }
    }
    if (operator && !sandbox && !ctx.connected) {
      return { ok: false, message: '未连接内核，无法切换皮套' }
    }

    const trialId = controlOnly ? crypto.randomUUID() : undefined
    const load = requestLoad(url, trialId)
    if (load) {
      const generation = models.generation
      const result = await load
      if (closed || models.generation !== generation) return { ok: false, message: '模型加载已被新请求取代' }
      if (result.outcome !== 'loaded') {
        return { ok: false, message: result.message, loadFailed: result.outcome === 'failed' }
      }
    }

    // The old model may have received a newer snapshot or a rejected write during the download.
    const prevModelUrl = models.active
    const { confirmed } = edits
    const sameModel = (confirmed.modelUrl || 'default') === currentModelId()
    const prevCalibration = structuredClone(
      sameModel && edits.calibration && confirmed.calibration ? confirmed.calibration : calibration
    )
    const prevViewport = (sameModel && edits.viewport ? confirmed.viewport : ctx.stageState.viewport) ?? defaultViewport()
    const previous = { modelUrl: prevModelUrl, calibration: prevCalibration, viewport: prevViewport }
    presentModel(url)
    publishModelFields(trialId)

    if (operator && !sandbox) {
      const requestId = crypto.randomUUID()
      const epochAtSend = remoteEpoch
      const loadSeqAtSend = models.generation
      type SwitchResult = { ok: boolean; message: string }
      let timedOut = false
      let lateAck: SwitchResult | undefined
      let resolveAck!: (result: SwitchResult) => void
      const ack = new Promise<SwitchResult>(resolve => { resolveAck = resolve })
      const timer = globalThis.setTimeout(() => {
        timedOut = true
        resolveAck({ ok: false, message: '模型同步确认超时' })
      }, STAGE_SYNC_ACK_MS)
      const unsubscribeAck = bus.on('ack', e => {
        if (e.requestId !== requestId) return
        if (e.ok) remoteEpoch++
        unsubscribeAck()
        globalThis.clearTimeout(timer)
        const result = { ok: e.ok, message: e.ok ? '内核已保存模型设置' : e.message }
        if (!timedOut) {
          resolveAck(result)
          return
        }
        lateAck = result
        if (e.ok && models.generation === loadSeqAtSend && models.active === url) {
          host?.cancelPendingLoadIfNot?.(url)
          cancelDesktopLoad(rollbackRequestId, url)
        }
      })
      const cancel = () => {
        unsubscribeAck()
        globalThis.clearTimeout(timer)
        resolveAck({ ok: false, message: closed ? '控制台已关闭' : '内核连接已断开' })
      }
      switchWaiters.add(cancel)
      try {
        client.send({
          type: 'STAGE_SYNC',
          requestId,
          modelUrl: url,
          calibration: structuredClone(calibration),
          viewport: ctx.stageState.viewport ?? defaultViewport(),
          viewportModelId: url,
        })
        const ackResult = await ack
        if (!ackResult.ok) {
          const rollback = await rollbackModelSwitch(loadSeqAtSend, previous, epochAtSend, trialId)
          if (rollback === 'failed') {
            return { ok: false, message: `${ackResult.message}。原模型恢复失败，请检查模型资源后重新同步。` }
          }
          if (lateAck !== undefined && (!lateAck.ok || rollback === 'superseded')) return lateAck
        }
        return ackResult
      } finally {
        switchWaiters.delete(cancel)
        globalThis.clearTimeout(timer)
        unsubscribeAck()
      }
    }

    return { ok: true, message: '模型已在本地加载' }
  }

  if (operator) {
    const restoreFields = (restore?: StageSync, requestId?: string) => {
      if (!restore?.viewport && !restore?.calibration) return
      const modelId = currentModelId()
      if (restore.viewport)
        desktopChannel?.postMessage({ type: 'viewport', rejectedId: requestId, modelId, value: restore.viewport })
      if (restore.calibration)
        desktopChannel?.postMessage({ type: 'calibration', modelId, value: restore.calibration })
      applyFields(restore)
    }
    const settleStageSync = (requestId: string, ok: boolean, message: string) => {
      const timer = receipts.get(requestId)
      if (timer === undefined) return
      globalThis.clearTimeout(timer)
      receipts.delete(requestId)
      const result = transitionEdits(edits, { type: 'settle', modelId: currentModelId(), requestId, ok })
      edits = result.state
      if (!ok) bus.emit('resource_error', { code: 'config_io', message })
      restoreFields(result.restore, requestId)
    }
    on('ack', ({ requestId, ok, message }) => settleStageSync(requestId, ok, message))
    on('connection', ({ connected }) => {
      if (connected) return
      for (const cancel of switchWaiters) cancel()
      const { restore } = transitionEdits(edits, { type: 'disconnect', modelId: currentModelId() })
      const requestId = edits.viewport?.requestId
      clearPendingStageSync(true)
      restoreFields(restore, requestId)
    })
    const queueStageSync = (patch: StageSync & { viewportModelId?: string }) => {
      if (applyingRemote) return
      const { viewportModelId: _vm, ...statePatch } = patch
      ctx.stageState = { ...ctx.stageState, ...statePatch }
      if (!ctx.connected || sandbox) return
      const requestId = controlOnly && patch.viewport
        ? forwardedViewportId ?? newViewportId()
        : edits.queued?.requestId ?? crypto.randomUUID()
      edits = transitionEdits(edits, { type: 'edit', patch, requestId, modelId: currentModelId() }).state
      globalThis.clearTimeout(syncTimer)
      syncTimer = globalThis.setTimeout(() => {
        const result = transitionEdits(edits, { type: 'flush' })
        edits = result.state
        if (!result.send) return
        const id = result.send.requestId
        receipts.set(id, globalThis.setTimeout(() => settleStageSync(id, false, '舞台同步确认超时'), STAGE_SYNC_ACK_MS))
        client.send({ type: 'STAGE_SYNC', ...result.send })
      }, STAGE_SYNC_DELAY_MS)
    }
    on('viewport', viewport => {
      const gestureModelId = viewport.modelId || (host !== null && host.currentModelUrl ? host.currentModelUrl : currentModelId())
      if (
        gestureModelId !== currentModelId() ||
        (pendingModelUrl() !== '' && gestureModelId !== pendingModelUrl())
      ) {
        return
      }
      queueStageSync({ viewport: pureViewport(viewport), viewportModelId: gestureModelId })
    })
    on('calibration', value => queueStageSync({ calibration: structuredClone(value) }))
  }

  if (desktop) {
    const channel = new BroadcastChannel(deps.channelName ?? 'live2d-desktop')
    desktopChannel = channel
    if (controlOnly) {
      on('preview_request', () => channel.postMessage({ type: 'preview_request' }))
      on('preview_stop', () => channel.postMessage({ type: 'preview_stop' }))
      const pendingLoads = new Map<string, (rendered: string | null, ok: boolean, message: string, superseded?: boolean) => void>()
      const isReportedUrl = (value: unknown): value is string =>
        typeof value === 'string' && (value === '' || decodeModelPath(value) !== null)
      desktopLoad = (url, requestId = crypto.randomUUID(), rollbackOf) => new Promise(resolve => {
        if (requestId !== rollbackRequestId) desktopTrialId = requestId
        let timer = globalThis.setTimeout(() => {
          // Lost reply: ask the renderer to settle this load and report what is on screen.
          channel.postMessage({ type: 'inspect_model', requestId })
          timer = globalThis.setTimeout(() => {
            pendingLoads.get(requestId)?.(null, false, '桌面舞台未响应，无法确认当前模型')
          }, 1500)
        }, url ? timing.modelLoadMs + 1000 : 1500)
        pendingLoads.set(requestId, (rendered, ok, message, superseded) => {
          globalThis.clearTimeout(timer)
          pendingLoads.delete(requestId)
          if (desktopTrialId === requestId) desktopTrialId = undefined
          const outcome = loadOutcome(!closed && !superseded, url, ok && rendered !== null, rendered ?? '')
          // A lost reply can be reconciled by inspect_model, or remain unconfirmed.
          if (!closed && rendered === null) reportStageModel(null)
          else if (!closed && rendered !== null && rendered !== ctx.stageModel?.renderedUrl)
            reportStageModel({ renderedUrl: rendered })
          resolve({ outcome, message })
        })
        const baseModelUrl = edits.confirmed.modelUrl ?? ''
        // An operator can switch again immediately after a successful ACK, before the
        // stage's corresponding model change has made its way back over the channel.
        const baseEpoch = stageRevision && stageRevision.epoch + Number(stageRevision.modelUrl !== baseModelUrl)
        channel.postMessage({ type: 'try_load_model', requestId, url, baseModelUrl, baseEpoch, rollbackOf })
      })
      cleanups.push(() => {
        for (const finish of pendingLoads.values()) finish(null, false, '控制台已关闭')
      })
      on('viewport', value => {
        if (forwardedViewportId === undefined && !applyingRemote) {
          channel.postMessage({
            type: 'viewport',
            requestId: edits.viewport?.requestId,
            modelId: value.modelId ?? currentModelId(),
            value: pureViewport(value),
          })
        }
      })
      on('calibration', value => {
        if (!applyingRemote) channel.postMessage({ type: 'calibration', modelId: value.modelId, value })
      })
      on('load_model', value => {
        if (!applyingRemote) {
          channel.postMessage({ type: 'load_model', value })
          channel.postMessage({ type: 'calibration', modelId: calibration.modelId, value: calibration })
        }
      })
      channel.onmessage = event => {
        const msg = event.data
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'ready') {
          stageRevision = undefined
          reportStageModel(null)
          // A new stage has no trial to roll back. Let it bootstrap from the kernel while a write is pending.
          if (switchWaiters.size) return
          if (models.active) channel.postMessage({ type: 'load_model', value: { url: models.active } })
          const viewport = ctx.stageState.viewport ?? loadStoredViewport(calibration.modelId, readStorage)
          if (viewport !== undefined && viewport !== null) {
            channel.postMessage({ type: 'viewport', requestId: edits.viewport?.requestId, modelId: currentModelId(), value: viewport })
          }
          channel.postMessage({ type: 'calibration', modelId: calibration.modelId, value: calibration })
        } else if (msg.type === 'stage_revision') {
          if (isReportedUrl(msg.modelUrl) && Number.isSafeInteger(msg.epoch))
            stageRevision = { modelUrl: msg.modelUrl, epoch: msg.epoch }
        } else if (msg.type === 'stage_model') {
          if (msg.value === null) return reportStageModel(null)
          const { renderedUrl, failedUrl } = msg.value ?? {}
          if (!isReportedUrl(renderedUrl)) return
          if (failedUrl !== undefined && (typeof failedUrl !== 'string' || decodeModelPath(failedUrl) === null)) return
          reportStageModel(failedUrl === undefined ? { renderedUrl } : { renderedUrl, failedUrl })
        } else if (msg.type === 'load_model_result') {
          if (isReportedUrl(msg.renderedUrl)) {
            pendingLoads.get(msg.requestId)?.(
              msg.renderedUrl, msg.ok === true, String(msg.message || '模型加载失败'), msg.superseded === true
            )
          }
        } else if (msg.type === 'viewport_from_stage') {
          const vp = parseViewportData(msg.value)
          if (vp === null) return
          const sourceModelId = typeof msg.modelId === 'string' ? msg.modelId : ''
          if (!sourceModelId || sourceModelId !== currentModelId()) {
            if (sourceModelId && localOnly()) saveStoredViewport(sourceModelId, vp, writeStorage)
            return
          }
          forwardedViewportId = isViewportRequestId(msg.requestId) ? msg.requestId : newViewportId()
          try {
            bus.emit('viewport', { ...vp, modelId: sourceModelId })
          } finally {
            forwardedViewportId = undefined
          }
        } else if (msg.type === 'stage_preview') {
          const { image, modelId, viewport, width, height } = msg.value ?? {}
          if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 65536)) return
          const vp = parseViewportData(viewport)
          if (vp && modelId === currentModelId() && typeof image === 'string' && image.startsWith('data:image/webp;base64,')) {
            bus.emit('stage_preview', { image, modelId, viewport: vp, width, height })
          }
        } else if (msg.type === 'render_sample') {
          bus.emit('render_sample', msg.value)
        }
      }
      channel.postMessage({ type: 'request_stage_model' })
    } else {
      let fromControl = false
      let trial: { id: string; generation: number; mountedEpoch?: number } | undefined
      const currentTrial = (id: string) => {
        if (!trial || trial.id !== id || trial.generation !== models.generation ||
            (trial.mountedEpoch !== undefined && trial.mountedEpoch !== remoteEpoch)) return
        return trial
      }
      const reportModel = (requestId: string, ok: boolean, message: string, superseded = false) => {
        channel.postMessage({ type: 'load_model_result', requestId, ok, message, superseded, renderedUrl: host?.currentModelUrl ?? '' })
      }
      on('connection', ({ connected }) => {
        if (!connected) restoreDesktopViewport()
      })
      on('stage_preview', value => channel.postMessage({ type: 'stage_preview', value }))
      channel.onmessage = event => {
        const msg = event.data
        if (!msg || typeof msg !== 'object') return
        // A newer snapshot can arrive between a trial or rollback reply and its fields.
        if (msg.loadId !== undefined && currentTrial(msg.loadId)?.mountedEpoch === undefined) return
        if (msg.type === 'request_stage_model') {
          if (stageRevision) channel.postMessage({ type: 'stage_revision', ...stageRevision })
          channel.postMessage({ type: 'stage_model', value: ctx.stageModel ?? null })
        } else if (msg.type === 'preview_request') {
          bus.emit('preview_request', undefined)
        } else if (msg.type === 'preview_stop') {
          bus.emit('preview_stop', undefined)
        } else if (msg.type === 'viewport') {
          const vp = parseViewportData(msg.value)
          if (vp === null || (msg.rejectedId !== undefined && msg.rejectedId !== edits.viewport?.requestId)) return
          if (typeof msg.modelId === 'string' && msg.modelId !== (pendingModelUrl() || currentModelId())) return
          if (msg.rejectedId !== undefined) clearDesktopViewport()
          else if (isViewportRequestId(msg.requestId)) trackDesktopViewport(msg.requestId)
          if (models.pending !== null && msg.modelId === pendingModelUrl()) {
            models = { ...models, pending: { ...models.pending, viewport: vp } }
            return
          }
          fromControl = true
          try {
            bus.emit('viewport', { ...vp, modelId: typeof msg.modelId === 'string' ? msg.modelId : currentModelId() })
          } finally {
            fromControl = false
          }
        } else if (msg.type === 'calibration') {
          const parsed = parseCalibrationData(msg.value, typeof msg.modelId === 'string' ? msg.modelId : currentModelId())
          if (
            parsed !== null &&
            models.pending !== null &&
            typeof msg.modelId === 'string' &&
            msg.modelId === pendingModelUrl()
          ) {
            models = { ...models, pending: { ...models.pending, calibration: parsed } }
            return
          }
          if (
            typeof msg.modelId === 'string' &&
            msg.modelId !== currentModelId() &&
            !(models.active === '' && calibration.modelId === 'default')
          ) {
            return
          }
          if (parsed !== null) assignCalibration(calibration, parsed)
        } else if (msg.type === 'load_model') {
          const targetUrl = String(msg.value?.url ?? '')
          if (targetUrl && targetUrl !== models.active && targetUrl !== pendingModelUrl()) {
            applyStageSync({ modelUrl: targetUrl })
          }
        } else if (msg.type === 'cancel_pending_except') {
          const keepUrl = msg.modelId
          // The two sockets and BroadcastChannel can deliver snapshots in different orders.
          // A trial may already be mounted when cancellation crosses its reply.
          const owned = currentTrial(msg.requestId)
          if (!owned) return
          if (typeof keepUrl === 'string' && host !== null && !models.pending) {
            if (models.active === keepUrl && owned.mountedEpoch === undefined) {
              models = finishModel(models)
              host.cancelPendingLoadIfNot?.(keepUrl)
            } else if (host.currentModelUrl !== keepUrl) {
              applyStageSync(edits.confirmed.modelUrl === keepUrl ? edits.confirmed : { modelUrl: keepUrl })
            }
          }
        } else if (msg.type === 'try_load_model' && host !== null) {
          const targetUrl = String(msg.url ?? '')
          const requestId = String(msg.requestId ?? '')
          const reportSuperseded = () => {
            const report = () => {
              if (closed) return
              if (ctx.stageModel?.failedUrl === targetUrl) reportModel(requestId, false, '模型加载失败')
              else reportModel(requestId, false, '模型加载已被新请求取代', true)
            }
            if (models.pending?.modelUrl === targetUrl) void modelDownload.then(report)
            else report()
          }
          // A rollback inherits the original trial's ownership, even if the stage
          // has already returned to its old URL before the operator sees the change.
          if (msg.rollbackOf !== undefined && currentTrial(msg.rollbackOf)?.mountedEpoch === undefined) {
            reportSuperseded()
            return
          }
          // The stage may already have received a newer model before the trial or rollback even starts.
          if ((edits.confirmed.modelUrl !== undefined && msg.baseModelUrl !== edits.confirmed.modelUrl) ||
              (msg.baseEpoch !== undefined && msg.baseEpoch !== stageRevision?.epoch)) {
            reportModel(requestId, false, '舞台正在同步模型，请稍后重试')
            return
          }
          if (trial && trial.mountedEpoch === undefined) reportModel(trial.id, false, '模型加载已被新请求取代')
          const attempt = { id: requestId, generation: models.generation }
          trial = attempt
          void loadHost(host, targetUrl).then(result => {
            if (closed || trial !== attempt) return
            trial = undefined
            // A reconnect may have joined this download after the rollback started.
            if (msg.rollbackOf !== undefined && result.outcome === 'superseded') return reportSuperseded()
            if (result.outcome === 'loaded') {
              presentModel(targetUrl)
              trial = { id: requestId, generation: models.generation, mountedEpoch: remoteEpoch }
            }
            reportModel(requestId, result.outcome === 'loaded', result.message)
          })
        } else if (msg.type === 'inspect_model' && host !== null) {
          if (trial && trial.id === msg.requestId && trial.mountedEpoch === undefined) {
            trial = undefined
            if (!models.pending) host.cancelPendingLoadIfNot?.(host.currentModelUrl)
          }
          reportModel(msg.requestId, true, '桌面舞台加载超时')
        }
      }
      on('viewport', value => {
        if (!fromControl && !applyingRemote) {
          const gestureModelId = value.modelId || host?.currentModelUrl || currentModelId()
          const requestId = newViewportId()
          if (gestureModelId === currentModelId() && models.pending === null) trackDesktopViewport(requestId)
          channel.postMessage({ type: 'viewport_from_stage', requestId, modelId: gestureModelId, value: pureViewport(value) })
        }
      })
      if (demo) on('render_sample', value => channel.postMessage({ type: 'render_sample', value }))
      channel.postMessage({ type: 'ready' })
      cleanups.push(() => channel.postMessage({ type: 'stage_model', value: null }))
    }
  }

  return {
    get hasStageSnapshot() {
      return hasStageSnapshot
    },
    get activeModelUrl() {
      return models.active
    },
    close() {
      if (closed) return
      closed = true
      clearPendingStageSync(true)
      for (const cancel of switchWaiters) cancel()
      for (const off of cleanups.splice(0)) off()
      ctx.switchModel = undefined
      desktopChannel?.close()
    },
  }
}
