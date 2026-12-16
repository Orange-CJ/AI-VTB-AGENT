import {
  emotionTags,
  parseEmotionConfig,
  STANDARD_EMOTION_TEMPLATES,
  type EmotionTag,
  type EmotionTemplateMap,
} from '../../../contracts/index'
import type { Calibration } from '../calibration'
import type { FrameState } from '../FrameState'
import type { Layer, Offsets } from '../ParameterMixer'

export { parseEmotionConfig, STANDARD_EMOTION_TEMPLATES, type EmotionTemplateMap }

const CORE_EMOTION_PARAMS = ['ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthForm'] as const

export class Emotion implements Layer {
  readonly name = 'emotion'
  readonly priority = 10
  readonly blend = 'add' as const
  readonly parameters: readonly string[]
  private readonly current: Record<string, number>

  constructor(
    private readonly cfg: Calibration,
    private readonly templates: EmotionTemplateMap = STANDARD_EMOTION_TEMPLATES
  ) {
    const paramSet = new Set<string>(CORE_EMOTION_PARAMS)
    for (const tag of emotionTags) {
      for (const key of Object.keys(templates[tag])) paramSet.add(key)
    }
    this.parameters = [...paramSet]
    this.current = Object.fromEntries(this.parameters.map(id => [id, 0]))
  }

  eyeTargets(): [number, number] {
    return [this.current.ParamEyeLOpen ?? 0, this.current.ParamEyeROpen ?? 0]
  }
  get mouthForm(): number {
    return this.current.ParamMouthForm ?? 0
  }
  update(st: FrameState): Offsets {
    const activation = Math.min(1, Math.abs(st.emotion.valence) + st.emotion.arousal)
    const amplitude = (0.7 + 0.3 * activation) * this.cfg.emotionWeight
    const target = this.templates[st.emotion.tag] ?? STANDARD_EMOTION_TEMPLATES.neutral
    const alpha = -Math.expm1(-st.dt / 0.12)
    for (let i = 0; i < this.parameters.length; i++) {
      const key = this.parameters[i]!
      const desired = (target[key] ?? 0) * amplitude
      const prev = this.current[key] ?? 0
      this.current[key] = prev + (desired - prev) * alpha
    }
    return this.current
  }
}
