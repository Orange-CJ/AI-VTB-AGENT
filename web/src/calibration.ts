import { initial, type StageCalibration, type ViewportState } from '../../contracts/index'
export type Calibration = StageCalibration
export const defaultCalibration = (modelId: string): Calibration => ({
  schemaVersion: 1,
  modelId,
  head: { ...initial.head },
  lid: { ...initial.lid },
  noiseFloor: initial.noiseFloor,
  attackSec: initial.attackSec,
  releaseSec: initial.releaseSec,
  breathPeriodSec: initial.breathPeriodSec,
  vorGain: initial.vorGain,
  vorMax: initial.vorMax,
  beatSlope: initial.beatSlope,
  beatImpulse: initial.beatImpulse,
  beatRearmSec: initial.beatRearmSec,
  emotionWeight: 1,
  idleEnergy: initial.idleEnergy,
  gaze: structuredClone(initial.gaze) as Calibration['gaze'],
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isFiniteInRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max

function parseSpring(value: unknown): { k: number; d: number; m: number } | null {
  if (
    !isRecord(value) ||
    !isFiniteInRange(value.k, 1, 2000) ||
    !isFiniteInRange(value.d, 0.1, 500) ||
    !isFiniteInRange(value.m, 0.1, 100)
  ) {
    return null
  }
  return { k: value.k, d: value.d, m: value.m }
}

/** Validate untrusted calibration JSON using the same bounds as the kernel WS boundary. */
export function parseCalibrationData(value: unknown, expectedModelId?: string): Calibration | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.modelId !== 'string' || value.modelId.length > 512) {
    return null
  }
  if (expectedModelId !== undefined && value.modelId !== expectedModelId) {
    return null
  }
  const head = parseSpring(value.head)
  const lid = parseSpring(value.lid)
  if (head === null || lid === null) return null
  if (
    !isFiniteInRange(value.noiseFloor, 0, 1) ||
    !isFiniteInRange(value.attackSec, 0.001, 1) ||
    !isFiniteInRange(value.releaseSec, 0.001, 2) ||
    !isFiniteInRange(value.breathPeriodSec, 0.5, 30) ||
    !isFiniteInRange(value.vorGain, 0, 1) ||
    !isFiniteInRange(value.vorMax, 0, 2) ||
    !isFiniteInRange(value.beatSlope, 0, 100) ||
    !isFiniteInRange(value.beatImpulse, 0, 100) ||
    !isFiniteInRange(value.beatRearmSec, 0.01, 10) ||
    !isFiniteInRange(value.emotionWeight, 0, 2)
  ) {
    return null
  }
  const idleEnergy = value.idleEnergy === undefined ? initial.idleEnergy : value.idleEnergy
  if (!isFiniteInRange(idleEnergy, 0, 1.5)) return null
  if (!isRecord(value.gaze)) return null
  const gaze = {} as Calibration['gaze']
  for (const key of ['camera', 'danmaku_box', 'secondary_monitor', 'idle'] as const) {
    const pair = value.gaze[key]
    if (!Array.isArray(pair) || pair.length !== 2 || !isFiniteInRange(pair[0], -1, 1) || !isFiniteInRange(pair[1], -1, 1)) {
      return null
    }
    gaze[key] = [pair[0], pair[1]]
  }
  return {
    schemaVersion: 1,
    modelId: value.modelId,
    head,
    lid,
    noiseFloor: value.noiseFloor,
    attackSec: value.attackSec,
    releaseSec: value.releaseSec,
    breathPeriodSec: value.breathPeriodSec,
    vorGain: value.vorGain,
    vorMax: value.vorMax,
    beatSlope: value.beatSlope,
    beatImpulse: value.beatImpulse,
    beatRearmSec: value.beatRearmSec,
    emotionWeight: value.emotionWeight,
    idleEnergy,
    gaze,
  }
}

export function loadStoredCalibration(
  modelId: string,
  storage?: Pick<Storage, 'getItem'> | null
): Calibration | null {
  try {
    const source = storage === undefined ? globalThis.localStorage : storage
    const raw = source?.getItem(`calibration:${modelId}`) ?? null
    if (raw === null) return null
    const parsed = parseCalibrationData(JSON.parse(raw), modelId)
    if (parsed === null) console.debug('calibration.storage', 'invalid stored calibration')
    return parsed
  } catch (error) {
    console.debug('calibration.storage', error)
    return null
  }
}

export function saveStoredCalibration(cfg: Calibration, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage
    target?.setItem(`calibration:${cfg.modelId}`, JSON.stringify(cfg))
  } catch (error) {
    console.debug('calibration.storage', error)
  }
}

/** Mutates target calibration in-place so live animation layers keep valid head/lid/gaze object references. */
export function assignCalibration(
  target: Calibration,
  source: Calibration,
  modelId = source.modelId
): Calibration {
  target.schemaVersion = 1
  target.modelId = modelId
  Object.assign(target.head, source.head)
  Object.assign(target.lid, source.lid)
  target.noiseFloor = source.noiseFloor
  target.attackSec = source.attackSec
  target.releaseSec = source.releaseSec
  target.breathPeriodSec = source.breathPeriodSec
  target.vorGain = source.vorGain
  target.vorMax = source.vorMax
  target.beatSlope = source.beatSlope
  target.beatImpulse = source.beatImpulse
  target.beatRearmSec = source.beatRearmSec
  target.emotionWeight = source.emotionWeight
  target.idleEnergy = source.idleEnergy
  for (const key of ['camera', 'danmaku_box', 'secondary_monitor', 'idle'] as const) {
    target.gaze[key] = [source.gaze[key][0], source.gaze[key][1]]
  }
  return target
}

export function parseViewportData(value: unknown): ViewportState | null {
  if (
    !isRecord(value) ||
    !isFiniteInRange(value.panX, -2000, 2000) ||
    !isFiniteInRange(value.panY, -2000, 2000) ||
    !isFiniteInRange(value.zoom, 0.1, 5)
  ) {
    return null
  }
  return { panX: value.panX, panY: value.panY, zoom: value.zoom }
}

export function loadStoredViewport(
  modelId: string,
  storage?: Pick<Storage, 'getItem'> | null
): ViewportState | null {
  try {
    const source = storage === undefined ? globalThis.localStorage : storage
    const raw = source?.getItem(`viewport:${modelId}`) ?? null
    if (raw === null) return null
    const parsed = parseViewportData(JSON.parse(raw))
    if (parsed === null) console.debug('viewport.storage', 'invalid stored viewport')
    return parsed
  } catch (error) {
    console.debug('viewport.storage', error)
    return null
  }
}

export function saveStoredViewport(
  modelId: string,
  viewport: ViewportState,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  if (!modelId) return
  const valid = parseViewportData(viewport)
  if (valid === null) return
  try {
    const target = storage === undefined ? globalThis.localStorage : storage
    target?.setItem(`viewport:${modelId}`, JSON.stringify(valid))
  } catch (error) {
    console.debug('viewport.storage', error)
  }
}
