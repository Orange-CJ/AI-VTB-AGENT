import type { Calibration } from '../calibration'
import type { FrameState } from '../FrameState'
import type { Layer, Offsets } from '../ParameterMixer'
import { Spring } from './GazeSpring'
export class Beat implements Layer {
  readonly name = 'beat'
  readonly priority = 40
  readonly blend = 'add' as const
  readonly parameters = ['ParamAngleY'] as const
  private spring: Spring
  private previous = 0
  private armed = true
  private last = -Infinity
  constructor(private readonly cfg: Calibration) {
    this.spring = new Spring(cfg.head)
  }
  update(st: FrameState): Offsets {
    const slope = st.dt ? (st.audio.rms - this.previous) / st.dt : 0
    if (slope < this.cfg.beatSlope * 0.5) this.armed = true
    if (
      st.speech &&
      this.armed &&
      slope >= this.cfg.beatSlope &&
      st.time - this.last >= this.cfg.beatRearmSec
    ) {
      this.spring.v += this.cfg.beatImpulse
      this.last = st.time
      this.armed = false
    }
    this.previous = st.audio.rms
    return { ParamAngleY: this.spring.step(0, st.dt) } as Offsets
  }
}
