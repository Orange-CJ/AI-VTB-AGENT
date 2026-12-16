// Timing/attack-release adapted from REF envelope.js (Apache-2.0); see THIRD_PARTY.md.
import { initial } from '../../contracts/index'
import type { VisemeId } from '../../contracts/index'
export class EnvelopePlayer {
  private frames: { at: number; value: number; high: number }[] = []
  private visemes: { at: number; value: VisemeId }[] = []
  private smooth = 0
  private target = 0
  private smoothHigh = 0
  private targetHigh = 0
  private lastAt = -Infinity
  active = false
  get queued(): number {
    return this.frames.length
  }
  constructor(private readonly cfg: { attackSec: number; releaseSec: number }) {}
  push(
    frames: number[],
    hopMs: number,
    ts: number,
    sentAt: number,
    frameTimes: number[] | undefined,
    high?: number[]
  ): void {
    const now = performance.now()
    this.active = true
    for (let i = 0; i < frames.length; i++) {
      const at =
        now + (frameTimes === undefined ? ts + i * hopMs : frameTimes[i]) - sentAt + initial.envelopeBufferMs
      if (at >= now - 1500) this.frames.push({ at, value: frames[i], high: high?.[i] ?? 0 })
    }
    this.frames = this.frames.slice(-2048)
  }
  pushVisemes(frames: [number, VisemeId][], sentAt: number): void {
    const now = performance.now()
    this.visemes.push(...frames.map(([at, value]) => ({ at: now + at - sentAt, value })))
    this.visemes = this.visemes.slice(-150)
  }
  value(now: number, dt: number): { rms: number; viseme: VisemeId | undefined; low: number; high: number } {
    while (this.frames.length && this.frames[0].at <= now) {
      const frame = this.frames.shift()!
      this.target = frame.value
      this.targetHigh = frame.high
      this.lastAt = frame.at
    }
    if (now - this.lastAt > 220) {
      this.target = 0
      this.targetHigh = 0
    }
    const tau = this.target > this.smooth ? this.cfg.attackSec : this.cfg.releaseSec
    this.smooth += (this.target - this.smooth) * -Math.expm1(-dt / tau)
    this.smoothHigh += (this.targetHigh - this.smoothHigh) * -Math.expm1(-dt / 0.045)
    if (this.frames.length === 0 && now - this.lastAt > 250 && this.smooth < 0.001) {
      this.smooth = 0
      this.smoothHigh = 0
      this.targetHigh = 0
      this.active = false
    }
    while (this.visemes.length && this.visemes[0].at + 50 < now) this.visemes.shift()
    const current = this.visemes.find(v => v.at <= now && v.at + 20 > now)
    return { rms: this.smooth, viseme: current === undefined ? undefined : current.value, low: 0, high: this.smoothHigh }
  }
  reset(): void {
    this.frames = []
    this.visemes = []
    this.smooth = 0
    this.target = 0
    this.smoothHigh = 0
    this.targetHigh = 0
    this.lastAt = -Infinity
    this.active = false
  }
}
