import type { ClientPayloads, StageSync } from '../../contracts/index'

type Write = ClientPayloads['STAGE_SYNC']
type Owner = { modelId: string; requestId: string }

// Only the most recent request for a field owns its preview. Older requests may
// still report an error, but cannot become owners again when a newer one settles.
export type StageEdits = {
  confirmed: StageSync
  queued?: Write
  viewport?: Owner
  calibration?: Owner
}

type EditEvent =
  | { type: 'edit'; modelId: string; requestId: string; patch: Omit<Write, 'requestId'> }
  | { type: 'preview'; modelId: string; requestId: string }
  | { type: 'flush' }
  | { type: 'snapshot'; sync: StageSync; fallback?: StageSync; echo?: string }
  | { type: 'settle'; requestId: string; ok: boolean; modelId: string }
  | { type: 'disconnect'; modelId: string }
  | { type: 'clear' }

type EditResult = {
  state: StageEdits
  send?: Write
  restore?: StageSync
}

export function transitionEdits(state: StageEdits, event: EditEvent): EditResult {
  switch (event.type) {
    case 'edit': {
      const { modelId, requestId, patch } = event
      const queued = { ...state.queued, ...patch, requestId }
      const owner = { modelId, requestId }
      return { state: {
        ...state, queued,
        viewport: queued.viewport ? owner : state.viewport,
        calibration: queued.calibration ? owner : state.calibration,
      } }
    }
    case 'preview':
      return { state: { ...state, viewport: { modelId: event.modelId, requestId: event.requestId } } }
    case 'flush':
      return { state: { ...state, queued: undefined }, send: state.queued }
    case 'snapshot': {
      const confirmed = { ...(event.fallback ?? state.confirmed), ...event.sync }
      const matched = event.sync.viewport && event.echo && event.echo === state.viewport?.requestId
      return { state: { ...state, confirmed, viewport: matched ? undefined : state.viewport } }
    }
    case 'clear':
      return { state: { confirmed: state.confirmed } }
    case 'disconnect':
    case 'settle': {
      const { confirmed, viewport, calibration } = state
      const owns = (owner?: Owner) => owner?.modelId === event.modelId &&
        (event.type === 'disconnect' || owner.requestId === event.requestId)
      const next = event.type === 'disconnect' ? { confirmed } : {
        ...state,
        viewport: owns(viewport) ? undefined : viewport,
        calibration: owns(calibration) ? undefined : calibration,
      }
      if ((event.type === 'settle' && event.ok) || (confirmed.modelUrl || 'default') !== event.modelId)
        return { state: next }
      const restore: StageSync = {}
      if (owns(viewport)) restore.viewport = confirmed.viewport
      if (owns(calibration)) restore.calibration = confirmed.calibration
      return { state: next, restore }
    }
  }
}

export type StageModels = {
  active: string
  generation: number
  pending: (StageSync & { modelUrl: string }) | null
}

export type LoadOutcome = 'loaded' | 'failed' | 'superseded'

// A second snapshot for a downloading model replaces fields, not the download.
export function requestModel(state: StageModels, sync: StageSync & { modelUrl: string }, preview: boolean): StageModels {
  const prior = state.pending
  if (prior?.modelUrl !== sync.modelUrl)
    return { ...state, generation: state.generation + 1, pending: sync }
  return {
    ...state,
    pending: {
      modelUrl: sync.modelUrl,
      viewport: preview ? prior.viewport : sync.viewport ?? prior.viewport,
      calibration: sync.calibration ?? prior.calibration,
    },
  }
}

export function loadOutcome(current: boolean, requested: string, ok: boolean, rendered: string): LoadOutcome {
  if (!current) return 'superseded'
  return ok && rendered === requested ? 'loaded' : 'failed'
}

export function finishModel(state: StageModels, active = state.active): StageModels {
  return { active, generation: state.generation + 1, pending: null }
}
