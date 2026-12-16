import type { Calibration } from '../calibration'
import type { FrameState } from '../FrameState'
import type { Layer, Offsets } from '../ParameterMixer'
import type { Emotion } from './Emotion'
export class Mouth implements Layer {
  readonly name = 'mouth'
  readonly priority = 30
  readonly blend = 'override' as const
  readonly parameters = ['ParamMouthOpenY', 'ParamMouthForm', 'JawOpen'] as const
  constructor(
    private readonly cfg: Calibration,
    private readonly emotion: Emotion,
    private readonly defaults: { open: number; form: number }
  ) {}
  update(st: FrameState): Offsets {
    const above = Math.max(0, st.audio.rms - this.cfg.noiseFloor)
    const level = above > 0 ? above / (above + 0.018) : 0
    const pose = {
      a: { open: 1, form: 0 },
      i: { open: 0.65, form: 0.8 },
      u: { open: 0.5, form: -0.65 },
      mbp: { open: 0, form: 0 },
      closed: { open: 0, form: 0 },
    }
    const viseme = st.audio.viseme,
      scale = viseme === 'a' || viseme === 'i' || viseme === 'u' ? 0.65 + 0.35 * pose[viseme].open : 1
    const open = st.speech && viseme !== 'mbp' ? Math.min(1, level * scale) : 0
    if (!st.speech) {
      return { ParamMouthOpenY: -this.defaults.open }
    }
    const out: Offsets = {
      ParamMouthOpenY: open - this.defaults.open,
      JawOpen: open * 0.45,
    }
    if (viseme !== undefined || st.audio.high > this.cfg.noiseFloor) {
      const rawAcoustic = Math.max(-0.45, Math.min(0.5, (st.audio.high - 0.27) * 1.35))
      const form = viseme === undefined ? rawAcoustic * level : pose[viseme].form
      const corners = this.emotion.mouthForm * (1 - Math.abs(form))
      out.ParamMouthForm = form + corners
    }
    return out
  }
}
