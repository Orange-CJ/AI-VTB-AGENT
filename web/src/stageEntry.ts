import type { Bus } from './bus'
import type { Calibration } from './calibration'
import type { FrameStore } from './FrameState'
import { Live2DHost } from './Live2DHost'

export function createLive2DStageHost(
  stage: HTMLElement,
  bus: Bus,
  frames: FrameStore,
  calibration: Calibration,
  demo: boolean,
  desktop: boolean,
  onRendered: () => void,
  interactive: boolean
): Live2DHost {
  return new Live2DHost(stage, bus, frames, calibration, demo, desktop, onRendered, interactive)
}
