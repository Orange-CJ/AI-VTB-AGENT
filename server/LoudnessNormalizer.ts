import type { AudioChunk, EmotionTag } from '../contracts/index'
import { ARTIFACT_RATE, CosyArtifactFilter } from './CosyArtifactFilter'

export const DEFAULT_TARGET_RMS_DBFS = -28.5
export const DEFAULT_EMOTION_GAIN_DB: Readonly<Record<EmotionTag, number>> = {
  neutral: 0,
  happy: 1,
  angry: 1.5,
  sad: -1.5,
  surprised: 0.5,
  pout: 0.5,
}

export interface LoudnessOptions {
  enabled?: boolean
  targetDbfs?: number
  gainOffsetDb?: number
  minGainDb?: number
  maxGainDb?: number
  ceilingDbfs?: number
  kneeWidthDb?: number
  maxWindowSec?: number
  maxWindowChunks?: number
  /**
   * Optional early-release window (seconds): buffers only `initialWindowSec`
   * before yielding initial chunks, then smoothly slews gain (RTF-independent) until
   * the gain converges after `maxWindowSec`, with a hard limit of twice that window.
   */
  initialWindowSec?: number
  /** Follow-up speech can wait for the full window until this performance.now() deadline. */
  releaseByMs?: number
  /** A short opener may start on a timer while the next sentence is still buffering. */
  preRollDeadlineMs?: number
  previousTailRms?: number
  /** Short attack for unexpectedly loud syllables after early release. */
  tameAccents?: boolean
  /** Shared only across consecutive segments of the same emotion. */
  pauseSmoother?: PauseSmoother
}

const ABS_GATE_ENERGY = 10 ** (-40 / 10)
const REL_GATE_RATIO = 0.1
const MAX_BOUNDARY_TRIM_DB = 4.5

export function measureTailSpeechRms(chunks: readonly Float32Array[], sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return 0
  const blockSamples = Math.max(1, Math.round(sampleRate * 0.02))
  let energy = 0,
    activeBlocks = 0,
    sum = 0,
    count = 0
  for (let chunkIndex = chunks.length - 1; chunkIndex >= 0 && activeBlocks < 25; chunkIndex--) {
    const samples = chunks[chunkIndex]
    for (let sampleIndex = samples.length - 1; sampleIndex >= 0 && activeBlocks < 25; sampleIndex--) {
      const sample = samples[sampleIndex]
      if (!Number.isFinite(sample)) continue
      sum += sample * sample
      if (++count !== blockSamples) continue
      const mean = sum / blockSamples
      if (mean > ABS_GATE_ENERGY) {
        energy += mean
        activeBlocks++
      }
      sum = 0
      count = 0
    }
  }
  return activeBlocks >= 5 ? Math.sqrt(energy / activeBlocks) : 0
}

function gatedRmsFromEnergies(energies: readonly number[]): { gatedRms: number; activeCount: number } {
  const stage1 = energies.filter(energy => energy > ABS_GATE_ENERGY)
  if (stage1.length === 0) return { gatedRms: 0, activeCount: 0 }

  let mean1 = 0
  for (const energy of stage1) mean1 += energy
  mean1 /= stage1.length

  const relGateEnergy = mean1 * REL_GATE_RATIO
  const stage2 = stage1.filter(energy => energy > relGateEnergy)
  let activeMean = mean1
  if (stage2.length > 0) {
    let sum2 = 0
    for (const energy of stage2) sum2 += energy
    activeMean = sum2 / stage2.length
  }

  return { gatedRms: Math.sqrt(activeMean), activeCount: stage1.length }
}

function softLimitSample(raw: number, gain: number, knee: number, span: number): number {
  if (!Number.isFinite(raw)) return 0
  const scaled = raw * gain
  const ax = Math.abs(scaled)
  if (ax <= knee) return scaled
  const limited = knee + span * Math.tanh((ax - knee) / span)
  return scaled < 0 ? -limited : limited
}

/**
 * Measure two-stage speech-gated RMS (20 ms blocks: -40 dBFS absolute gate, -10 dB relative gate)
 * and sample peak across chunks without concatenating buffers.
 */
export function measureGatedRms(
  chunks: readonly Float32Array[],
  sampleRate: number
): { gatedRms: number; peak: number } {
  const { gatedRms, peak } = measureWindow(chunks, sampleRate)
  return { gatedRms, peak }
}

function measureWindow(chunks: readonly Float32Array[], sampleRate: number) {
  const blockSamples = Math.max(1, Math.round(sampleRate * 0.02))
  const energies: number[] = []
  let peak = 0
  let sumSq = 0
  let count = 0

  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const sample = chunk[i]
      if (!Number.isFinite(sample)) continue
      const abs = Math.abs(sample)
      if (abs > peak) peak = abs
      sumSq += sample * sample
      count++
      if (count === blockSamples) {
        energies.push(sumSq / blockSamples)
        sumSq = 0
        count = 0
      }
    }
  }

  if (count >= (blockSamples >> 1)) {
    energies.push(sumSq / count)
  }

  return { gatedRms: gatedRmsFromEnergies(energies).gatedRms, peak, energies }
}

function targetAmplitude(options: LoudnessOptions): number {
  const db = (options.targetDbfs ?? DEFAULT_TARGET_RMS_DBFS) + (options.gainOffsetDb ?? 0)
  return 10 ** (Math.max(-42, Math.min(-10, db)) / 20)
}

/**
 * Compute a locked single-sentence linear gain from gated RMS and window peak.
 * Sub-gate silence resolves to unity gain (1) to avoid lifting floor noise.
 */
export function computeSentenceGain(
  gatedRms: number,
  windowPeak: number,
  options: LoudnessOptions = {}
): number {
  if (options.enabled === false || gatedRms <= 0 || !Number.isFinite(gatedRms)) return 1

  const targetRms = targetAmplitude(options)
  const minGain = 10 ** ((options.minGainDb ?? -12) / 20)
  const maxGain = 10 ** ((options.maxGainDb ?? 12) / 20)

  let gain = Math.max(minGain, Math.min(maxGain, targetRms / gatedRms))
  const ceiling = 10 ** ((options.ceilingDbfs ?? -1.0) / 20)
  if (windowPeak > 0 && Number.isFinite(windowPeak) && windowPeak * gain > ceiling) {
    gain = ceiling / windowPeak
  }
  return gain
}

/**
 * Apply linear gain and a C1-smooth hyperbolic soft-knee peak ceiling.
 * Returns the input buffer untouched when gain is unity and no sample crosses the knee.
 */
export function applyGainAndSoftClip(
  samples: Float32Array,
  gain: number,
  ceilingDbfs = -1.0,
  kneeWidthDb = 0.5
): Float32Array {
  if (samples.length === 0) return samples

  const ceiling = 10 ** (ceilingDbfs / 20)
  const knee = 10 ** ((ceilingDbfs - Math.max(0.05, kneeWidthDb)) / 20)
  const span = ceiling - knee

  if (gain === 1) {
    let exceedsKnee = false
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]
      if (!Number.isFinite(sample) || Math.abs(sample) > knee) {
        exceedsKnee = true
        break
      }
    }
    if (!exceedsKnee) return samples
  }

  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    out[i] = softLimitSample(samples[i], gain, knee, span)
  }
  return out
}

const CAUSAL_LOCK_ACTIVE_BLOCKS = 25
const MAX_SLEW_UP_DB_PER_SECOND = 8
const MAX_SLEW_DOWN_DB_PER_SECOND = 18

/**
 * Zero-buffering causal normalizer for `stream` mode: yields every chunk immediately without
 * holding back initial PCM. Measure 0.5–1 s of active speech, then finish slewing to the target.
 */
export async function* normalizeAudioChunksCausal(
  source: AsyncIterable<AudioChunk>,
  options: LoudnessOptions = {}
): AsyncGenerator<AudioChunk> {
  if (options.enabled === false) {
    yield* source
    return
  }

  const ceilingDbfs = options.ceilingDbfs ?? -1.0
  const kneeWidthDb = options.kneeWidthDb ?? 0.5
  const ceiling = 10 ** (ceilingDbfs / 20)
  const knee = 10 ** ((ceilingDbfs - Math.max(0.05, kneeWidthDb)) / 20)
  const span = ceiling - knee

  const energies: number[] = []
  let sumSq = 0
  let count = 0
  let cumulativePeak = 0
  let currentGain: number | null = null
  let emittedPriorAudio = false
  let frozenTarget: number | null = null

  for await (const chunk of source) {
    if (chunk.samples.length === 0) {
      yield chunk
      continue
    }

    const blockSamples = Math.max(1, Math.round(chunk.sampleRate * 0.02))
    let startGain: number = currentGain ?? 1
    let endGain: number = startGain

    let rawTarget: number | null = frozenTarget
    if (rawTarget === null) {
      for (let i = 0; i < chunk.samples.length; i++) {
        const sample = chunk.samples[i]
        if (!Number.isFinite(sample)) continue
        const abs = Math.abs(sample)
        if (abs > cumulativePeak) cumulativePeak = abs
        sumSq += sample * sample
        count++
        if (count === blockSamples) {
          energies.push(sumSq / blockSamples)
          sumSq = 0
          count = 0
        }
      }

      const candidateBlocks = count >= (blockSamples >> 1) ? [...energies, sumSq / count] : energies
      const { gatedRms } = gatedRmsFromEnergies(candidateBlocks)
      if (gatedRms > 0) rawTarget = computeSentenceGain(gatedRms, cumulativePeak, options)
    }
    if (rawTarget !== null && currentGain !== rawTarget) {
      if (currentGain === null) {
        if (!emittedPriorAudio) startGain = rawTarget
        endGain = rawTarget
      } else {
        const dt = chunk.samples.length / chunk.sampleRate
        endGain = Math.max(
          startGain * 10 ** ((-MAX_SLEW_DOWN_DB_PER_SECOND * dt) / 20),
          Math.min(startGain * 10 ** ((MAX_SLEW_UP_DB_PER_SECOND * dt) / 20), rawTarget)
        )
      }
      currentGain = endGain
    }
    if (rawTarget !== null && frozenTarget === null) {
      const { activeCount } = gatedRmsFromEnergies(energies)
      if (activeCount >= CAUSAL_LOCK_ACTIVE_BLOCKS * 2 ||
          (activeCount >= CAUSAL_LOCK_ACTIVE_BLOCKS && endGain === rawTarget)) {
        frozenTarget = rawTarget
      }
    }

    emittedPriorAudio = true
    if (startGain === endGain) {
      yield {
        ...chunk,
        samples: applyGainAndSoftClip(chunk.samples, endGain, ceilingDbfs, kneeWidthDb),
      }
      continue
    }

    const out = new Float32Array(chunk.samples.length)
    const invLen = 1 / chunk.samples.length
    for (let i = 0; i < chunk.samples.length; i++) {
      const gain = startGain + (endGain - startGain) * ((i + 1) * invLen)
      out[i] = softLimitSample(chunk.samples[i], gain, knee, span)
    }
    yield { ...chunk, samples: out }
  }
}

// A follow-up may contain a quiet clause, a pause, then a much louder clause.
// The normal -40 dB gate can skip most of the onset. Only use a lower floor
// after confirming speech on both sides, using the already buffered 20 ms blocks.
function quietOpening(energies: readonly number[], gain: number, target: number) {
  let pause = 0
  for (let i = 0; i < energies.length; i++) {
    if (energies[i] < 10 ** (-55 / 10)) { pause++; continue }
    const end = i - pause
    pause = 0
    if (i - end < 5 || end < 12) continue
    const head = energies.slice(0, end)
    const tail = gatedRmsFromEnergies(energies.slice(i, i + 25))
    if (tail.activeCount < 5 || gatedRmsFromEnergies(head).activeCount < 5) continue
    const voiced = head.filter(e => e > 1e-5)
    if (voiced.length < 10) continue
    const rms = Math.sqrt(voiced.reduce((a, b) => a + b, 0) / voiced.length)
    const reference = Math.min(target, tail.gatedRms * gain)
    const deficit = 20 * Math.log10(reference / (rms * gain))
    if (deficit >= 8) return { end, resume: i, boostDb: Math.min(12, deficit) }
  }
}

// Compare voiced 20 ms blocks on either side of a pause. No lookahead or
// extra queue: a returning accent releases the boost inside its own block.
export class PauseSmoother {
  private readonly voiced: number[] = []
  private quiet = 0
  private reference = 0
  private gain = 1

  process(pcm: Float32Array, raw: AudioChunk, target: number, maxGain: number, knee: number, span: number) {
    const block = Math.max(1, Math.round(raw.sampleRate * 0.02))
    const upper = target * 10 ** (3 / 20)
    let out = pcm
    for (let start = 0; start < pcm.length; start += block) {
      const end = Math.min(start + block, pcm.length)
      let energy = 0, peak = 0
      for (let i = start; i < end; i++) {
        energy += pcm[i] * pcm[i]
        peak = Math.max(peak, Math.abs(pcm[i]))
      }
      energy /= end - start
      const n = this.voiced.length
      if (end - start >= block / 2) {
        if (energy < 1e-5) {
          // Require 120 ms of silence and 200 ms of prior speech. Forget long idle gaps.
          if (++this.quiet === 6) {
            this.reference = n >= 10 ? Math.min(upper, gatedRmsFromEnergies(this.voiced).gatedRms) : 0
            this.voiced.length = 0
          }
          if (this.quiet >= 50) this.reference = 0
        } else {
          this.quiet = 0
          if (energy > ABS_GATE_ENERGY) {
            if (n === 15) {
              this.voiced.shift()
              this.reference = 0
            }
            this.voiced.push(energy)
          }
        }
      }
      // Correct only the first 300 ms of voiced audio. Keep at least 2 dB of contrast.
      let next = 1
      if (this.reference && this.voiced.length >= 2 && energy > ABS_GATE_ENERGY) {
        const rms = gatedRmsFromEnergies(this.voiced).gatedRms
        const deficit = 20 * Math.log10(this.reference / rms)
        if (deficit > 3) next = Math.max(1, Math.min(10 ** (Math.min(MAX_BOUNDARY_TRIM_DB, deficit - 2) / 20),
          upper / Math.sqrt(energy), knee / peak))
      }
      if (next === 1 && this.gain === 1) continue
      if (out === pcm) out = pcm.slice()
      const ramp = Math.max(1, Math.min(end - start, Math.round(block * (next < this.gain ? 0.15 : 0.5))))
      for (let i = start; i < end; i++) {
        const gain = this.gain + (next - this.gain) * Math.min(1, (i - start + 1) / ramp)
        // A falling ramp can still exceed the next block's peak budget.
        const boosted = softLimitSample(pcm[i], gain, knee, span)
        const limit = Math.abs(raw.samples[i]) * maxGain
        out[i] = Math.sign(pcm[i]) * Math.max(Math.abs(pcm[i]), Math.min(limit, Math.abs(boosted)))
      }
      this.gain = next
    }
    return out
  }
}

/**
 * Normalize an AsyncIterable of AudioChunks per sentence by buffering an initial analysis window,
 * then yielding chunks 1-for-1 with a locked or smoothly adapting gain and optional boundary trim.
 */
export async function* normalizeAudioChunks(
  source: AsyncIterable<AudioChunk>,
  options: LoudnessOptions = {}
): AsyncGenerator<AudioChunk> {
  if (options.enabled === false) {
    yield* source
    return
  }

  const ceilingDbfs = options.ceilingDbfs ?? -1.0
  const kneeWidthDb = options.kneeWidthDb ?? 0.5
  const maxWindowSec = options.maxWindowSec ?? 3.0
  const maxWindowChunks = options.maxWindowChunks ?? 48
  const releaseByMs = Number.isFinite(options.releaseByMs) ? options.releaseByMs : undefined
  const deadlineMs = releaseByMs ?? options.preRollDeadlineMs
  const earlyReleaseSec =
    options.initialWindowSec !== undefined &&
    Number.isFinite(options.initialWindowSec) &&
    options.initialWindowSec > 0 &&
    options.initialWindowSec < maxWindowSec
      ? options.initialWindowSec
      : undefined

  const ceiling = 10 ** (ceilingDbfs / 20)
  const knee = 10 ** ((ceilingDbfs - Math.max(0.05, kneeWidthDb)) / 20)
  const span = ceiling - knee
  const minGain = 10 ** ((options.minGainDb ?? -12) / 20)
  const maxGain = 10 ** ((options.maxGainDb ?? 12) / 20)

  const pending: AudioChunk[] = []
  let pendingSamples = 0
  let windowSampleRate = 48000
  let lockedGain: number | null = null
  let emittedSamples = 0
  let partialUntil = 0
  let trimDb = 0
  let trimHoldSamples = 0
  let trimFadeSamples = 1

  const trimAt = (sample: number) =>
    10 ** ((trimDb * Math.max(0, Math.min(1, 1 - (sample - trimHoldSamples) / trimFadeSamples))) / 20)
  const trimmedGain = (gain: number, trim: number) =>
    trim === 1 ? gain : Math.max(Math.min(minGain, gain), Math.min(maxGain, gain * trim))

  // Pause history can span same-emotion segments. The artifact detector cannot.
  const artifacts = options.pauseSmoother ? new CosyArtifactFilter() : undefined
  const smooth = (chunk: AudioChunk, samples: Float32Array) => {
    // A deadline can release a prefix too short to justify any gain increase.
    const limit = emittedSamples - samples.length < partialUntil ? 1 : maxGain
    const smoothed = options.pauseSmoother?.process(samples, chunk, targetRms, limit, knee, span) ?? samples
    return { ...chunk, samples: artifacts && chunk.sampleRate === ARTIFACT_RATE ? artifacts.process(smoothed, samples) : smoothed }
  }
  const renderChunk = (chunk: AudioChunk, startGain: number, endGain: number, rampSamples = chunk.samples.length): AudioChunk => {
    const startSample = emittedSamples
    emittedSamples += chunk.samples.length
    const startTrim = trimDb === 0 ? 1 : trimAt(startSample)
    const endTrim = trimDb === 0 ? 1 : trimAt(emittedSamples)
    if (startGain === endGain && startTrim === endTrim) {
      const gain = trimmedGain(endGain, endTrim)
      return smooth(chunk, applyGainAndSoftClip(chunk.samples, gain, ceilingDbfs, kneeWidthDb))
    }
    const out = new Float32Array(chunk.samples.length)
    const invLen = 1 / rampSamples
    for (let i = 0; i < chunk.samples.length; i++) {
      const gain = i >= rampSamples ? endGain : startGain + (endGain - startGain) * ((i + 1) * invLen)
      const trim = startTrim === endTrim ? startTrim : trimAt(startSample + i + 1)
      out[i] = softLimitSample(chunk.samples[i], trimmedGain(gain, trim), knee, span)
    }
    return smooth(chunk, out)
  }

  function* emitWindow(gain: number, peak: number, energies: readonly number[], holdSamples: number): Generator<AudioChunk> {
    const previousTail = options.previousTailRms ?? 0
    if (Number.isFinite(previousTail) && previousTail > 0) {
      const head = energies
        .filter(energy => energy > ABS_GATE_ENERGY)
        .map(energy => energy * gain * gain)
        .filter(energy => energy > ABS_GATE_ENERGY)
        .slice(0, 25)
      if (head.length >= 5) {
        const headRms = Math.sqrt(head.reduce((sum, energy) => sum + energy, 0) / head.length)
        const differenceDb = 20 * Math.log10(previousTail / headRms)
        // An early deadline limits positive gain below. Match a quiet follow-up
        // more closely only when we still have the minimum analysis window.
        const earlyBoost = options.tameAccents && releaseByMs !== undefined && lockedGain === null &&
          !partialUntil && differenceDb > 0 && gain > 1
        const toleranceDb = earlyBoost ? 1 : 2
        trimDb = Math.sign(differenceDb) * Math.min(MAX_BOUNDARY_TRIM_DB, Math.max(0, Math.abs(differenceDb) - toleranceDb))
        if (trimDb > 0 && partialUntil > 0) trimDb = 0
        if (trimDb > 0) trimDb = Math.min(trimDb, Math.max(0, 20 * Math.log10(knee / (peak * gain))))
        trimHoldSamples = holdSamples
        trimFadeSamples = Math.max(1, Math.round(windowSampleRate * 1.2))
      }
      if (options.tameAccents && partialUntil === 0) {
        const opening = quietOpening(energies, gain, targetRms)
        if (opening) {
          // Prefer the isolated onset here. The gated cross-sentence estimate can
          // skip it and measure the loud clause after the pause instead. Never
          // stack both boosts or carry the opening boost into the next accent.
          const block = Math.max(1, Math.round(windowSampleRate * 0.02))
          trimDb = opening.boostDb
          trimHoldSamples = opening.end * block
          trimFadeSamples = (opening.resume - opening.end) * block
        }
      }
    }
    for (const item of pending) yield renderChunk(item, gain, gain)
    pending.length = 0
  }

  // A weak opening can precede a much louder stressed syllable. Inspect only
  // already-arrived PCM, engaging when predicted output exceeds target by >6 dB
  // and pulling it back to +4 dB above the sentence target.
  const targetRms = targetAmplitude(options)
  const accentLimit = targetRms * 10 ** (4 / 20)
  const accentTrigger = targetRms * 10 ** (6 / 20)
  let releasedInitial = false
  let hasMeasuredSpeech = false
  let currentGain = 1
  let frozenTarget: number | null = null
  const energies: number[] = []
  let sumSq = 0
  let count = 0
  let cumulativePeak = 0
  let totalSamples = 0

  const ingestSamples = (samples: Float32Array, blockSamples: number) => {
    totalSamples += samples.length
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]
      if (!Number.isFinite(sample)) continue
      const abs = Math.abs(sample)
      if (abs > cumulativePeak) cumulativePeak = abs
      sumSq += sample * sample
      count++
      if (count === blockSamples) {
        energies.push(sumSq / blockSamples)
        sumSq = 0
        count = 0
      }
    }
  }

  const preferFullWindow = earlyReleaseSec === undefined || releaseByMs !== undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let deadline: Promise<undefined> | undefined
  function* releaseInitialWindow(lock = preferFullWindow): Generator<AudioChunk> {
    if (releasedInitial || pending.length === 0) return
    clearTimeout(timer)
    deadline = undefined
    releasedInitial = true
    const holdSamples = preferFullWindow ? Math.min(pendingSamples, Math.round(windowSampleRate * 0.5)) : pendingSamples
    if (lock) {
      const window = measureWindow(pending.map(item => item.samples), windowSampleRate)
      lockedGain = computeSentenceGain(window.gatedRms, window.peak, options)
      yield* emitWindow(lockedGain, window.peak, window.energies, holdSamples)
      return
    }
    const blockSamples = Math.max(1, Math.round(windowSampleRate * 0.02))
    for (const chunk of pending) ingestSamples(chunk.samples, blockSamples)
    const candidateBlocks = count >= (blockSamples >> 1) ? [...energies, sumSq / count] : energies
    const { gatedRms } = gatedRmsFromEnergies(candidateBlocks)
    hasMeasuredSpeech = gatedRms > 0
    currentGain = computeSentenceGain(gatedRms, cumulativePeak, options)
    const initialSamples = Math.round((earlyReleaseSec ?? 0) * windowSampleRate)
    if (flushingDuringRead && pendingSamples < initialSamples) {
      // A deadline released less than the minimum analysis window. Neither the
      // onset nor a louder previous tail justifies boosting this short prefix.
      partialUntil = initialSamples
      currentGain = Math.min(1, currentGain)
    } else if (releaseByMs !== undefined && currentGain > 1) {
      // A quiet onset can overstate the boost needed by the whole sentence. Apply
      // only the observed fraction of positive dB, then let the normal slew catch up.
      const fraction = Math.min(1, pendingSamples / (windowSampleRate * maxWindowSec))
      currentGain = Math.max(currentGain ** fraction, currentGain * 10 ** (-MAX_BOUNDARY_TRIM_DB / 20))
    }
    yield* emitWindow(currentGain, cumulativePeak, candidateBlocks, holdSamples)
  }

  const iterator = source[Symbol.asyncIterator]()
  let finished = false
  let flushingDuringRead = false
  try {
    while (true) {
      // A native callback can be hundreds of ms away. Flush on the clock and reuse
      // the outstanding read so the next PCM block is never lost or read twice.
      const next = iterator.next()
      if (deadline && (await Promise.race([next, deadline])) === undefined) {
        flushingDuringRead = true
        yield* releaseInitialWindow(false)
        flushingDuringRead = false
      }
      const result = await next
      if (result.done) {
        finished = true
        break
      }
      const chunk = result.value
      if (lockedGain !== null) {
        yield renderChunk(chunk, lockedGain, lockedGain)
        continue
      }

      if (chunk.sampleRate > 0) windowSampleRate = chunk.sampleRate
      const blockSamples = Math.max(1, Math.round(windowSampleRate * 0.02))
      const maxTotalSamples = Number.isFinite(maxWindowSec)
        ? Math.max(1, Math.round(maxWindowSec * windowSampleRate))
        : Infinity

      if (!releasedInitial) {
        pending.push(chunk)
        pendingSamples += chunk.samples.length
        if (pendingSamples >= maxTotalSamples || pending.length >= maxWindowChunks) {
          yield* releaseInitialWindow()
        } else if (earlyReleaseSec !== undefined) {
          const now = performance.now()
          if ((releaseByMs === undefined || releaseByMs <= now) &&
              pendingSamples >= Math.max(1, Math.round(earlyReleaseSec * windowSampleRate))) {
            yield* releaseInitialWindow(false)
          } else if (deadlineMs !== undefined && pendingSamples > 0) {
            // Arm on the first PCM. Even an overdue window can collect immediately available chunks this tick.
            deadline ??= new Promise<undefined>(resolve => {
              timer = setTimeout(() => resolve(undefined), Math.max(0, deadlineMs - now))
            })
          }
        }
        continue
      }

      if (chunk.samples.length === 0) {
        yield chunk
        continue
      }

      ingestSamples(chunk.samples, blockSamples)
      const candidateBlocks = count >= (blockSamples >> 1) ? [...energies, sumSq / count] : energies
      const { gatedRms } = gatedRmsFromEnergies(candidateBlocks)
      const firstSpeech = !hasMeasuredSpeech && gatedRms > 0
      if (firstSpeech) {
        hasMeasuredSpeech = true
        // Give speech after a silent opening its own convergence window.
        totalSamples = chunk.samples.length
      }
      if (options.tameAccents && emittedSamples < partialUntil) {
        // The next chunk is already available. Avoid carrying a weak onset's
        // gain through the first 20 ms of a strong syllable.
        const { gatedRms: chunkRms, peak } = measureGatedRms([chunk.samples], windowSampleRate)
        if (chunkRms * currentGain > accentTrigger) {
          currentGain = Math.min(currentGain, computeSentenceGain(chunkRms, peak, options))
        }
      }
      const startGain = currentGain
      const measuredTarget = gatedRms > 0 ? computeSentenceGain(gatedRms, cumulativePeak, options) : startGain
      if (hasMeasuredSpeech && frozenTarget === null && totalSamples >= maxTotalSamples * 2) {
        frozenTarget = measuredTarget
      }
      const rawTarget = frozenTarget ?? measuredTarget
      const dt = chunk.samples.length / windowSampleRate
      const maxDownStep = Math.max(0.4, Math.min(3.0, dt * MAX_SLEW_DOWN_DB_PER_SECOND))
      const maxUpStep = Math.max(0.25, Math.min(1.5, dt * MAX_SLEW_UP_DB_PER_SECOND))
      const normalGain = Math.max(
        firstSpeech ? 0 : startGain * 10 ** (-maxDownStep / 20),
        Math.min(startGain * 10 ** (maxUpStep / 20), rawTarget)
      )
      // A weak onset can leave positive gain on the very first loud block.
      // Check that block too while amplifying, before the 100 ms average catches up.
      const recent = options.tameAccents && frozenTarget === null
        ? gatedRmsFromEnergies(candidateBlocks.slice(-5)).gatedRms
        : 0
      // Include the largest remaining boundary boost, without undoing negative trim.
      const boost = trimDb > 0 ? trimAt(emittedSamples) : 1
      const accentRms = recent > 0 && normalGain > 1
        ? Math.max(recent, Math.sqrt(candidateBlocks.at(-1)!)) : recent
      const endGain = accentRms > 0 && accentRms * trimmedGain(normalGain, boost) > accentTrigger
        ? Math.min(normalGain, Math.max(minGain, accentLimit / accentRms / boost))
        : normalGain
      const accentDucked = endGain < normalGain
      const ramp = accentDucked
        ? Math.min(chunk.samples.length, blockSamples)
        : chunk.samples.length
      currentGain = endGain
      if (hasMeasuredSpeech && !accentDucked && (
        (totalSamples >= maxTotalSamples && Math.abs(endGain - rawTarget) <= 1e-4) ||
        (frozenTarget !== null && Math.abs(endGain - frozenTarget) <= 1e-4)
      )) {
        lockedGain = endGain
      }

      yield renderChunk(chunk, startGain, endGain, ramp)
    }
  } catch (error) {
    yield* releaseInitialWindow()
    throw error
  } finally {
    clearTimeout(timer)
    if (flushingDuringRead) {
      // Async generators queue return() behind the still-pending next().
      void Promise.resolve(iterator.return?.()).catch(error => console.error('tts.source_close', String(error)))
    } else if (!finished) await iterator.return?.()
  }

  yield* releaseInitialWindow()
}

/** Normalize a full PCM sample buffer synchronously using the same sentence-gated loudness rule. */
export function normalizePcmSamples(
  samples: Float32Array,
  sampleRate: number,
  options: LoudnessOptions = {}
): Float32Array {
  if (options.enabled === false || samples.length === 0) return samples
  const { gatedRms, peak } = measureGatedRms([samples], sampleRate)
  const gain = computeSentenceGain(gatedRms, peak, options)
  return applyGainAndSoftClip(samples, gain, options.ceilingDbfs ?? -1.0, options.kneeWidthDb ?? 0.5)
}
