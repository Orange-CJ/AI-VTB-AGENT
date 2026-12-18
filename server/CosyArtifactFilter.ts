// One 48 kHz mono sentence. Decisions use only completed 10 ms windows,
// so neither the worker's packet size nor the playback deadline changes.
export const ARTIFACT_RATE = 48000
const FRAME = ARTIFACT_RATE / 100
const DECIMATION = 4
const HISTORY = 3 * FRAME / DECIMATION

export class CosyArtifactFilter {
  private readonly history = new Float64Array(HISTORY)
  private cursor = 0
  private samples = 0
  private sum = 0
  private previous = 0
  private power = 0
  private differencePower = 0
  private originalPower = 0
  private hissFrames = 0
  private strongFrames = 0
  private sibilant = false
  private mix = 0
  private stableFrames = 0
  private armedFrames = 0
  private unstableFrames = 0
  private lowestCandidate = 0
  private highestCandidate = 0
  private holdFrames = 0
  private tailGain = 1

  // Normalized autocorrelation over the last 30 ms at 12 kHz (120–800 Hz).
  private periodicity() {
    let correlation = 0, frequency = 0
    for (let lag = 15; lag <= 100; lag++) {
      let left = 0, right = 0, cross = 0
      let i = this.cursor, j = (i + lag) % HISTORY
      for (let n = lag; n < HISTORY; n++) {
        const a = this.history[i], b = this.history[j]
        left += a * a
        right += b * b
        cross += a * b
        if (++i === HISTORY) i = 0
        if (++j === HISTORY) j = 0
      }
      const score = cross / Math.sqrt(left * right + 1e-24)
      if (score > correlation + 0.018) {
        correlation = score
        frequency = ARTIFACT_RATE / DECIMATION / lag
      }
    }
    return { correlation, frequency }
  }

  private detect() {
    const level = 10 * Math.log10(this.power / FRAME + 1e-20)
    const slope = Math.sqrt(this.differencePower / (this.power + 1e-20))
    const boost = 10 * Math.log10((this.power + 1e-20) / (this.originalPower + 1e-20))
    this.power = this.differencePower = this.originalPower = 0

    // Only undo a sustained sibilant boost introduced by pause smoothing.
    this.hissFrames = slope > 0.68 && level > -32 && boost > 2 ? this.hissFrames + 1 : 0
    this.strongFrames = this.hissFrames && level > -28 ? this.strongFrames + 1 : 0
    this.sibilant = this.hissFrames >= 3 && (this.sibilant || this.strongFrames >= 2)

    if (this.samples < 3 * FRAME) return
    if (this.holdFrames > 0) this.holdFrames--
    if (this.armedFrames > 0) this.armedFrames--
    if (level < -36 || slope > 0.42) {
      this.stableFrames = this.unstableFrames = 0
      return
    }
    // A high note alone is fine. Require stable voicing followed within
    // 80 ms by at least 30 ms of loud, irregular vibration.
    const { correlation, frequency } = this.periodicity()
    this.stableFrames = correlation > 0.88 && frequency < 445 ? this.stableFrames + 1 : 0
    if (this.stableFrames >= 5) this.armedFrames = 8
    if (!this.armedFrames || !frequency || correlation >= 0.65 || level <= -25) {
      this.unstableFrames = 0
      return
    }
    // A smooth rising vowel can also lose correlation. During weak correlation
    // use the spread of the candidate frequencies, not their absolute pitch.
    if (this.unstableFrames === 0) this.lowestCandidate = this.highestCandidate = frequency
    this.lowestCandidate = Math.min(this.lowestCandidate, frequency)
    this.highestCandidate = Math.max(this.highestCandidate, frequency)
    if (++this.unstableFrames >= 3 && this.highestCandidate > this.lowestCandidate * 1.25) this.holdFrames = 12
  }

  process(smoothed: Float32Array, original: Float32Array): Float32Array {
    let output = smoothed
    for (let i = 0; i < smoothed.length; i++) {
      const input = smoothed[i], base = original[i]
      this.mix += ((this.sibilant ? 0.9 : 0) - this.mix) * (this.sibilant ? 0.007 : 0.009)
      if (this.mix < 1e-5) this.mix = 0
      this.tailGain += ((this.holdFrames ? 0.5 : 1) - this.tailGain) * (this.holdFrames ? 0.004 : 0.0008)
      if (this.tailGain > 0.99999) this.tailGain = 1
      if (this.mix || this.tailGain !== 1) {
        if (output === smoothed) output = smoothed.slice()
        output[i] = (input + this.mix * (base - input)) * this.tailGain
      }
      this.power += input * input
      this.originalPower += base * base
      this.differencePower += (input - this.previous) ** 2
      this.previous = input
      this.sum += input
      if (++this.samples % DECIMATION === 0) {
        this.history[this.cursor] = this.sum / DECIMATION
        this.sum = 0
        if (++this.cursor === HISTORY) this.cursor = 0
      }
      if (this.samples % FRAME === 0) this.detect()
    }
    return output
  }
}
