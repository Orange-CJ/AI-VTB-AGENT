import { initial } from '../../../contracts/index'
import type { Calibration } from '../calibration'
import type { FrameState } from '../FrameState'
import type { Layer, Offsets } from '../ParameterMixer'

type MicroEventKind = 'none' | 'tilt' | 'sigh'

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

export class Physiology implements Layer {
  readonly name = 'physiology'
  readonly priority = 0
  readonly blend = 'add' as const
  readonly parameters = [
    'ParamBreath',
    'ParamAngleX',
    'ParamAngleY',
    'ParamAngleZ',
    'ParamBodyAngleX',
    'ParamBodyAngleY',
    'ParamBodyAngleZ',
    'ParamEyeBallX',
    'ParamEyeBallY',
    'ParamBrowLY',
    'ParamBrowRY',
  ] as const

  private elapsed = 0
  private breathPhase = 0
  private swayPhase = 0
  private blink = -1
  private nextBlink = 0
  private inDoubleBlink = false
  private jumpX = 0
  private jumpY = 0
  private idleBlend = 1
  private thinkingBlend = 0
  private wasThinking = false
  private thinkSign = 1
  private eventKind: MicroEventKind = 'none'
  private eventElapsed = 0
  private eventDuration = 3
  private eventSign = 1
  private eventBlend = 0
  private nextEvent = 0
  private sighEyeDip = 0

  private readonly out: Record<string, number> = {
    ParamBreath: 0,
    ParamAngleX: 0,
    ParamAngleY: 0,
    ParamAngleZ: 0,
    ParamBodyAngleX: 0,
    ParamBodyAngleY: 0,
    ParamBodyAngleZ: 0,
    ParamEyeBallX: 0,
    ParamEyeBallY: 0,
    ParamBrowLY: 0,
    ParamBrowRY: 0,
  }

  constructor(
    private readonly cfg: Calibration,
    private readonly rng: () => number = Math.random
  ) {
    this.nextBlink = this.waitBlink()
    this.nextEvent = 10 + this.rng() * 10
  }

  private waitBlink(): number {
    const raw = -initial.blinkMeanSec * Math.log1p(-Math.min(0.999999, this.rng()))
    return clamp(raw, 1.4, 7.2)
  }

  step(dt: number): number {
    this.elapsed += dt
    if (this.blink < 0 && this.elapsed >= this.nextBlink) this.blink = this.elapsed
    let blinkGate = 1
    if (this.blink >= 0) {
      const age = this.elapsed - this.blink
      const closeSec = this.inDoubleBlink ? initial.blinkCloseSec * 0.9 : initial.blinkCloseSec
      const holdSec = this.inDoubleBlink ? initial.blinkHoldSec * 0.75 : initial.blinkHoldSec
      const openSec = this.inDoubleBlink ? initial.blinkOpenSec * 0.85 : initial.blinkOpenSec
      if (age < closeSec) {
        blinkGate = 1 - age / closeSec
      } else if (age < closeSec + holdSec) {
        blinkGate = 0
      } else if (age < closeSec + holdSec + openSec) {
        blinkGate = (age - closeSec - holdSec) / openSec
      } else {
        this.blink = -1
        if (!this.inDoubleBlink && this.rng() < 0.18) {
          this.inDoubleBlink = true
          this.nextBlink = this.elapsed + 0.11 + this.rng() * 0.08
        } else {
          this.inDoubleBlink = false
          this.nextBlink = this.elapsed + this.waitBlink()
        }
      }
    }
    return clamp(blinkGate * (1 - this.sighEyeDip), 0, 1)
  }

  update(st: FrameState): Offsets {
    const energy = clamp(this.cfg.idleEnergy ?? 1, 0, 1.5)
    const moodSpeed = clamp(0.92 + 0.22 * st.emotion.arousal + 0.06 * st.emotion.valence, 0.84, 1.18)
    const moodAmp = clamp(0.88 + 0.24 * st.emotion.arousal + 0.08 * Math.max(0, st.emotion.valence), 0.75, 1.22)

    this.breathPhase += (2 * Math.PI * st.dt) / Math.max(1.5, this.cfg.breathPeriodSec)
    this.swayPhase += st.dt * moodSpeed

    const idleTarget = st.speech ? 0.32 : 1
    this.idleBlend += (idleTarget - this.idleBlend) * -Math.expm1(-st.dt / 0.45)

    const activeThinking = st.thinking && !st.speech
    if (activeThinking && !this.wasThinking) {
      this.thinkSign = this.rng() < 0.5 ? -1 : 1
    }
    this.wasThinking = activeThinking
    this.thinkingBlend += ((activeThinking ? 1 : 0) - this.thinkingBlend) * -Math.expm1(-st.dt / 0.35)

    // Micro-saccade subtle eye tremor
    if (this.rng() < -Math.expm1(-st.dt / initial.eyeJumpMeanSec)) {
      const scale = 0.4 + 0.6 * Math.min(1.2, energy)
      this.jumpX = (this.rng() * 2 - 1) * initial.eyeJumpAmp * scale
      this.jumpY = (this.rng() * 2 - 1) * initial.eyeJumpAmp * 0.55 * scale
    }
    const jumpDecay = Math.exp(-st.dt / 0.09)
    this.jumpX *= jumpDecay
    this.jumpY *= jumpDecay

    // Occasional gentle idle micro-events (curious tilt / soft sigh)
    const allowMicroEvent = !st.speech && !activeThinking && energy > 0.05
    if (this.eventKind === 'none' && allowMicroEvent && this.elapsed >= this.nextEvent) {
      this.eventKind = this.rng() < 0.55 ? 'tilt' : 'sigh'
      this.eventElapsed = 0
      this.eventDuration = this.eventKind === 'tilt' ? 3.2 + this.rng() * 0.9 : 2.8 + this.rng() * 0.6
      this.eventSign = this.rng() < 0.5 ? -1 : 1
    }
    let eventEnv = 0
    if (this.eventKind !== 'none') {
      this.eventElapsed += st.dt
      const progress = this.eventElapsed / this.eventDuration
      if (progress >= 1) {
        this.eventKind = 'none'
        this.nextEvent = this.elapsed + 14 + this.rng() * 12
      } else {
        const s = Math.sin(Math.PI * progress)
        eventEnv = s * s
      }
    }
    const eventGateTarget = this.eventKind !== 'none' && allowMicroEvent ? 1 : 0
    this.eventBlend += (eventGateTarget - this.eventBlend) * -Math.expm1(-st.dt / 0.22)
    const ev = eventEnv * this.eventBlend

    const sway = energy * moodAmp * this.idleBlend
    const p = this.swayPhase

    let breathBoost = 0
    let eventAngleZ = 0
    let eventAngleY = 0
    let eventBodyZ = 0
    let eventBodyY = 0
    let browOffset = 0
    let targetSighDip = 0

    if (this.eventKind === 'tilt' && ev > 0.0001) {
      const amp = Math.min(1.3, energy)
      eventAngleZ = ev * this.eventSign * 4.2 * amp
      eventBodyZ = ev * this.eventSign * 0.9 * amp
      eventAngleY = ev * 1.1 * amp
      browOffset += ev * 0.07 * amp
    } else if (this.eventKind === 'sigh' && ev > 0.0001) {
      const amp = Math.min(1.25, energy)
      breathBoost = ev * 0.24 * amp
      eventAngleY = -ev * 1.6 * amp
      eventBodyY = -ev * 1.1 * amp
      targetSighDip = ev * 0.22 * Math.min(1, energy)
    }
    this.sighEyeDip += (targetSighDip - this.sighEyeDip) * -Math.expm1(-st.dt / 0.14)

    const thinkScale = energy > 0 ? Math.min(1.25, 0.5 + 0.5 * energy) : 0
    const think = this.thinkingBlend * thinkScale
    const thinkAngleZ = think * this.thinkSign * 5.2
    const thinkBodyZ = think * this.thinkSign * 1.3
    browOffset += think * 0.06

    const breath = clamp((1 - Math.cos(this.breathPhase)) / 2 + breathBoost, 0, 1)
    const breathCentered = breath - 0.5

    // Irrational-ratio multi-sine waves for serene, non-repeating everyday idle sway
    const bodyZ = (1.55 * Math.sin(p * 0.53) + 0.65 * Math.sin(p * 0.87 + 1.4)) * sway
    const bodyX = (1.25 * Math.sin(p * 0.37 + 0.8) + 0.5 * Math.sin(p * 0.71 + 2.3)) * sway
    const bodyY = (breathCentered * 1.35 + 0.35 * Math.sin(p * 0.41 + 0.5)) * sway

    const headZ = (1.35 * Math.sin(p * 0.53 - 0.45) + 0.85 * Math.sin(p * 0.31 + 1.9)) * sway
    const headY = (breathCentered * 1.05 + 0.55 * Math.sin(p * 0.47 + 0.6)) * sway
    const headX = (0.85 * Math.sin(p * 0.29 + 1.2) + 0.35 * Math.sin(p * 0.67 + 2.7)) * sway

    this.out.ParamBreath = breath
    this.out.ParamAngleX = headX
    this.out.ParamAngleY = headY + eventAngleY
    this.out.ParamAngleZ = headZ + eventAngleZ + thinkAngleZ
    this.out.ParamBodyAngleX = bodyX
    this.out.ParamBodyAngleY = bodyY + eventBodyY
    this.out.ParamBodyAngleZ = bodyZ + eventBodyZ + thinkBodyZ
    this.out.ParamEyeBallX = this.jumpX
    this.out.ParamEyeBallY = this.jumpY
    this.out.ParamBrowLY = browOffset
    this.out.ParamBrowRY = browOffset
    return this.out as Offsets
  }
}
