import type { GazeTarget } from '../../../contracts/index'
import type { Calibration } from '../calibration'
import type { FrameState } from '../FrameState'
import type { Layer, Offsets } from '../ParameterMixer'
import type { Emotion } from './Emotion'

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

export class Spring {
  x = 0
  v = 0
  constructor(private readonly cfg: { k: number; d: number; m: number }) {}
  step(target: number, dt: number): number {
    // Keep both the restoring force and damping stable at the calibration limits.
    const rate = Math.max(120, this.cfg.d / this.cfg.m, Math.sqrt(this.cfg.k / this.cfg.m))
    const steps = Math.max(1, Math.ceil(dt * rate)),
      h = dt / steps
    for (let i = 0; i < steps; i++) {
      this.v += ((this.cfg.k * (target - this.x) - this.cfg.d * this.v) / this.cfg.m) * h
      this.x += this.v * h
    }
    return this.x
  }
}

export class GazeSpring implements Layer {
  readonly name = 'gaze'
  readonly priority = 20
  readonly blend = 'add' as const
  readonly parameters = [
    'ParamAngleX',
    'ParamAngleY',
    'ParamBodyAngleX',
    'ParamBodyAngleY',
    'ParamEyeBallX',
    'ParamEyeBallY',
    'ParamEyeLOpen',
    'ParamEyeROpen',
  ] as const

  private yaw: Spring
  private pitch: Spring
  private leftLid: Spring
  private rightLid: Spring
  private eyeX = 0
  private eyeY = 0
  private elapsed = 0
  private nextWander = 0
  private wanderX = 0
  private wanderY = 0
  private wanderBlend = 0
  private thinkBlend = 0
  private wasThinking = false
  private thinkDir = 1
  private lastTarget: GazeTarget | null = null

  private readonly out: Record<string, number> = {
    ParamAngleX: 0,
    ParamAngleY: 0,
    ParamBodyAngleX: 0,
    ParamBodyAngleY: 0,
    ParamEyeBallX: 0,
    ParamEyeBallY: 0,
    ParamEyeLOpen: 0,
    ParamEyeROpen: 0,
  }

  constructor(
    private readonly cfg: Calibration,
    private readonly emotion: Emotion,
    private readonly rng: () => number = Math.random
  ) {
    this.yaw = new Spring(cfg.head)
    this.pitch = new Spring(cfg.head)
    this.leftLid = new Spring(cfg.lid)
    this.rightLid = new Spring(cfg.lid)
    this.nextWander = 1.8 + this.rng() * 2.2
  }

  private pickWanderPoint(): void {
    const r = this.rng()
    if (r < 0.45) {
      // Gentle eye contact around center
      this.wanderX = (this.rng() * 2 - 1) * 0.14
      this.wanderY = (this.rng() * 2 - 1) * 0.08
    } else if (r < 0.78) {
      // Soft sideways glance (e.g., casually peeking at chat/surroundings)
      const sign = this.rng() < 0.5 ? -1 : 1
      this.wanderX = sign * (0.24 + this.rng() * 0.18)
      this.wanderY = -0.1 + this.rng() * 0.16
    } else {
      // Calm upward or downward soft drift
      const vSign = this.rng() < 0.55 ? 1 : -1
      this.wanderX = (this.rng() * 2 - 1) * 0.22
      this.wanderY = vSign * (0.1 + this.rng() * 0.1)
    }
  }

  update(st: FrameState): Offsets {
    this.elapsed += st.dt
    const energy = clamp(this.cfg.idleEnergy ?? 1, 0, 1.5)
    const activeThinking = st.thinking && !st.speech

    if (this.lastTarget !== null && this.lastTarget !== st.gaze_target) {
      this.wanderX = 0
      this.wanderY = 0
      this.nextWander = this.elapsed + 2.4 + this.rng() * 2.5
    }
    this.lastTarget = st.gaze_target

    if (activeThinking && !this.wasThinking) {
      this.thinkDir = this.rng() < 0.5 ? -1 : 1
    }
    this.wasThinking = activeThinking

    const canWander = !st.speech && !activeThinking && energy > 0.05
    if (canWander && this.elapsed >= this.nextWander) {
      this.pickWanderPoint()
      const pace = clamp(1.08 - 0.22 * st.emotion.arousal, 0.82, 1.15)
      this.nextWander = this.elapsed + (2.8 + this.rng() * 3.4) * pace
    }

    this.wanderBlend += ((canWander ? 1 : 0) - this.wanderBlend) * -Math.expm1(-st.dt / 0.28)
    this.thinkBlend += ((activeThinking ? 1 : 0) - this.thinkBlend) * -Math.expm1(-st.dt / 0.3)

    const [baseX, baseY] = this.cfg.gaze[st.gaze_target]
    const wanderScale = this.wanderBlend * Math.min(1.3, energy)
    const thinkScale = this.thinkBlend * (energy > 0 ? Math.min(1.2, 0.55 + 0.45 * energy) : 0)

    const targetX = clamp(baseX + this.wanderX * wanderScale + 0.28 * this.thinkDir * thinkScale, -0.85, 0.85)
    const targetY = clamp(baseY + this.wanderY * wanderScale + 0.26 * thinkScale, -0.75, 0.75)

    // Smooth human saccade (faster than head spring so eyes naturally lead head movement)
    const eyeAlpha = -Math.expm1(-st.dt / 0.065)
    this.eyeX += (targetX - this.eyeX) * eyeAlpha
    this.eyeY += (targetY - this.eyeY) * eyeAlpha

    const yaw = this.yaw.step(targetX * 20, st.dt)
    const pitch = this.pitch.step(targetY * 12, st.dt)
    const compensation = clamp(-this.yaw.v * this.cfg.vorGain, -this.cfg.vorMax, this.cfg.vorMax)
    const [left, right] = this.emotion.eyeTargets()

    this.out.ParamAngleX = yaw
    this.out.ParamAngleY = pitch
    this.out.ParamBodyAngleX = yaw * 0.18
    this.out.ParamBodyAngleY = pitch * 0.12
    this.out.ParamEyeBallX = clamp(this.eyeX + compensation, -1, 1)
    this.out.ParamEyeBallY = clamp(this.eyeY, -1, 1)
    this.out.ParamEyeLOpen = this.leftLid.step(left, st.dt) - left
    this.out.ParamEyeROpen = this.rightLid.step(right, st.dt) - right
    return this.out as Offsets
  }
}
