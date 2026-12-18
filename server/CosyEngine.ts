import { createReadStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve, win32 } from 'node:path'
import type { AudioChunk, EmotionTag, Sentence } from '../contracts/index'
import { audioFormat, initial } from '../contracts/index'
import { Channel, type SentenceEngine, type SentenceFailure } from './types'
import { WorkerProcess } from './WorkerProcess'
import { ttsWorkerPath, type Config } from './config'
import { normalizeCosySpeechText } from './CosyTextNormalizer'
import type { Metrics } from './Metrics'

// cosyvoice-tts.cpp (81a67997) strip_emoji drops whole blocks after JS number
// expansion, including digits like ❶. Its other symbols already fold out of the filter.
const NATIVE_EMOJI_BLOCKS = /[\u2600-\u27BF\u2B00-\u2BFF\u{1F000}-\u{1FAFF}]/gu

// Symmetric 47-tap Kaiser-windowed half-band FIR (beta=8.5, 12 odd pairs).
// Passband: -0.09 dB @ 10 kHz; Stopband: >87 dB @ >=15 kHz; group delay: 11.5 samples (0.48 ms).
const HALF_BAND_TAPS = [
  -0.000126191255, 0.000554050602, -0.001588254302, 0.003685463889, -0.007479304434, 0.013823355639,
  -0.023903236158, 0.039563235686, -0.064308783145, 0.10688099906, -0.199333659976, 0.632232324394,
] as const
const HALF_BAND_HALF = HALF_BAND_TAPS.length
const HALF_BAND_LEN = HALF_BAND_HALF * 2
const UPSAMPLER_RING_SIZE = 32
const UPSAMPLER_RING_MASK = UPSAMPLER_RING_SIZE - 1
const EMPTY_FLOAT32 = new Float32Array(0)

/** Linear-phase 2x polyphase half-band FIR upsampler (24 kHz -> 48 kHz) with zero-allocation ring cursor. */
export class HalfBandUpsampler2x {
  private readonly ring = new Float64Array(UPSAMPLER_RING_SIZE)
  private writePos = 0
  private seen = 0

  reset(): void {
    this.ring.fill(0)
    this.writePos = 0
    this.seen = 0
  }

  private writeSampleAndCompute(value: number, out: Float32Array | null, outOffset: number): boolean {
    const newest = this.writePos
    this.ring[newest] = value
    this.writePos = (newest + 1) & UPSAMPLER_RING_MASK
    this.seen++
    if (this.seen <= HALF_BAND_HALF) return false
    if (out !== null) {
      const even = this.ring[(newest - HALF_BAND_HALF) & UPSAMPLER_RING_MASK]
      const oldest = newest - (HALF_BAND_LEN - 1)
      let odd = 0
      for (let k = 0; k < HALF_BAND_HALF; k++) {
        odd +=
          HALF_BAND_TAPS[k] *
          (this.ring[(oldest + k) & UPSAMPLER_RING_MASK] + this.ring[(newest - k) & UPSAMPLER_RING_MASK])
      }
      out[outOffset] = even
      out[outOffset + 1] = odd
    }
    return true
  }

  process(input: Float32Array): Float32Array {
    const n = input.length
    if (n === 0) return EMPTY_FLOAT32
    const warmup = this.seen < HALF_BAND_HALF ? Math.min(n, HALF_BAND_HALF - this.seen) : 0
    const outPairs = n - warmup
    if (outPairs <= 0) {
      for (let i = 0; i < n; i++) this.writeSampleAndCompute(input[i], null, 0)
      return EMPTY_FLOAT32
    }
    const out = new Float32Array(outPairs * 2)
    let outOffset = 0
    for (let i = 0; i < n; i++) {
      if (this.writeSampleAndCompute(input[i], out, outOffset)) outOffset += 2
    }
    return out
  }

  flush(): Float32Array {
    if (this.seen === 0) return EMPTY_FLOAT32
    const remaining = Math.min(this.seen, HALF_BAND_HALF)
    const pad = HALF_BAND_HALF - remaining
    for (let i = 0; i < pad; i++) this.writeSampleAndCompute(0, null, 0)
    const out = new Float32Array(remaining * 2)
    for (let i = 0; i < remaining; i++) this.writeSampleAndCompute(0, out, i * 2)
    this.reset()
    return out
  }
}

export function buildCosyWorkerArgs(
  config: Pick<Config, 'ttsModel' | 'cosyPrompt'> &
    Partial<Pick<Config, 'cosyBackend' | 'cosyDiffusionSteps' | 'cosyThreads' | 'cosyChunkTokens'>>
): string[] {
  const args = [config.ttsModel, config.cosyPrompt]
  if (config.cosyBackend !== undefined) args.push('--backend', config.cosyBackend)
  if (config.cosyDiffusionSteps !== undefined) args.push('--diffusion-steps', String(config.cosyDiffusionSteps))
  if (config.cosyThreads !== undefined) args.push('--threads', String(config.cosyThreads))
  if (config.cosyChunkTokens !== undefined) args.push('--chunk-tokens', String(config.cosyChunkTokens))
  return args
}

export const MAX_COSY_PCM_SAMPLES = 2400

export interface CosyWorkerInfo {
  backend: string
  diffusionSteps: number
  threads: number
  chunkTokens: number
  executableSha256: string | null
  cosyLibrarySha256: string | null
  sourceSha256: string | null
  baseRevision: string | null
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(bytes)
  return hash.digest('hex')
}

function loadedModule(path: unknown, name: string): string | null {
  return typeof path === 'string' && /^[a-z]:[\\/]/iu.test(path) && win32.basename(path).toLowerCase() === name.toLowerCase()
    ? path : null
}

async function binaryHash(file: string | null): Promise<string | null> {
  if (file === null) return null
  try {
    return await sha256File(file)
  } catch (error) {
    console.error('tts.binary_hash', String(error))
    return null
  }
}

const initialCredits = 4 // Matches the native worker's initial PCM window.
type CosyTimeouts = { readyMs: number; progressMs: number; writeMs?: number; cancelMs?: number }

// One job owns the PCM window and its watchdog. Writes have their own deadline in WorkerProcess.
class SynthesisJob {
  // The FIR tail uses no native credit. Reserve its slot so end can always release stdout.
  readonly channel = new Channel<AudioChunk>(initialCredits + 1)
  samples = 0
  readonly startedAt = performance.now()
  readonly openingCallbacks: number[] = []
  incomplete: SentenceFailure | null = null
  error: Error | null = null
  private credits = initialCredits
  private timer: NodeJS.Timeout | null = null
  private phase: 'active' | 'complete' | 'discarded' = 'active'

  constructor(
    readonly sentence: Sentence,
    private readonly progressMs: number,
    private readonly timedOut: () => void,
    readonly onFatal?: (error: Error) => void
  ) {}

  get terminal(): boolean {
    return this.phase !== 'active'
  }
  get discarded(): boolean {
    return this.phase === 'discarded'
  }
  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }
  // Only a completed synth write, a 0 -> 1 credit grant, or PCM can start this clock.
  resume(): void {
    if (this.terminal || this.credits === 0 || this.timer !== null) return
    this.timer = setTimeout(this.timedOut, this.progressMs).unref()
  }
  acceptPcm(count: number): void {
    if (this.credits === 0) throw new Error('Cosy PCM exceeded credit window')
    this.samples += count
    if (--this.credits === 0) {
      this.stopTimer()
    } else if (this.timer !== null) {
      this.timer.refresh()
    } else {
      this.resume()
    }
  }
  async returnCredit(send: () => Promise<void>): Promise<void> {
    if (this.terminal) return
    // A reply can race the write callback. Reserve capacity before sending, but
    // do not charge a blocked write against inference time.
    const resume = this.credits++ === 0
    await send()
    if (resume) this.resume()
  }
  async complete(tail?: Float32Array): Promise<void> {
    // Native end is final even if the downstream consumer aborts while we enqueue the FIR tail.
    this.phase = 'complete'
    this.stopTimer()
    if (tail?.length) await this.channel.push({ samples: tail, sampleRate: audioFormat.sampleRate })
    this.channel.close()
  }
  discard(): void {
    this.phase = 'discarded'
    this.stopTimer()
    this.channel.close()
  }
}

export class CosyEngine implements SentenceEngine {
  private worker: WorkerProcess | null = null
  private starting: Promise<void> | null = null
  private startAbort: AbortController | null = null
  private verificationStream: ReturnType<typeof createReadStream> | null = null
  private active: SynthesisJob | null = null
  private cancelling: { id: string; index: number; settled: AbortController; timer: NodeJS.Timeout } | null = null
  private readonly upsampler = new HalfBandUpsampler2x()
  private readonly pcmScratch = new Float32Array(MAX_COSY_PCM_SAMPLES)
  private readyTimer: NodeJS.Timeout | null = null
  private stopped = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private closingWorkers = new Set<Promise<void>>()
  private failures = 0
  private launches = 0
  get restarts(): number { return Math.max(0, this.launches - 1) }
  private verifiedModel: string | null = null
  private _workerInfo: Readonly<CosyWorkerInfo> | null = null
  ready = false
  // Hold background GPU work through native cancellation, including worker recovery.
  onGpuBusy?: (busy: boolean) => void
  get workerInfo(): Readonly<CosyWorkerInfo> | null {
    return this._workerInfo
  }
  productionRtf = 1
  firstGroupSec = 0
  private lastOpening?: { firstMs: number; intervalMs: number }
  private cold = true
  get coldStart(): boolean { return this.cold }
  get firstGroupIntervalMs(): number | undefined {
    return this.lastOpening?.intervalMs
  }
  get firstGroupTiming(): SentenceEngine['firstGroupTiming'] {
    const last = this.lastOpening
    const job = this.active
    if (job?.openingCallbacks.length !== 1) return undefined
    // A load spike can slow this turn before the next callback is observable.
    const generationMs = job.openingCallbacks[0] - job.startedAt
    const projectedIntervalMs = last && last.firstMs > 0 ? last.intervalMs * (generationMs / last.firstMs) : undefined
    return { generationMs, projectedIntervalMs }
  }
  readonly segmentText = true
  get firstBufferSec(): number {
    return this.config.cosyBufferSeconds
  }
  get initialFirstBufferSec(): number {
    return this.config.cosyFirstBufferSeconds
  }
  voice: string
  get pid(): number {
    return this.worker?.child?.pid ?? 0
  }
  private referenceFor(emotion: EmotionTag) {
    const voice = this.config.cosyVoices?.find(entry => entry.id === this.voice)
    return voice?.emotions?.[emotion] ?? voice
  }
  gainDb(emotion: EmotionTag): number {
    return this.referenceFor(emotion)?.gainDb ?? 0
  }
  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly observe: (event: Record<string, unknown>) => void = () => {},
    private readonly timeouts: CosyTimeouts = { readyMs: 120_000, progressMs: 15_000 }
  ) {
    this.voice = config.voiceId
  }
  async start(): Promise<void> {
    if (this.stopped || this.worker !== null) return
    if (this.starting !== null) return this.starting
    const abort = new AbortController()
    this.startAbort = abort
    const task = (async () => {
      this.metrics.faults.add('tts_exit')
      const verificationStarted = performance.now()
      const fingerprint = await this.modelFingerprint()
      if (abort.signal.aborted) return
      const cached = fingerprint === this.verifiedModel
      if (!cached) {
        const hash = createHash('sha256')
        const stream = createReadStream(this.config.ttsModel, { highWaterMark: 1024 * 1024 })
        this.verificationStream = stream
        try {
          for await (const bytes of stream) {
            if (abort.signal.aborted) return
            hash.update(bytes)
          }
        } catch (error) {
          if (abort.signal.aborted) return
          throw error
        } finally {
          if (this.verificationStream === stream) this.verificationStream = null
        }
        if (abort.signal.aborted) return
        if (hash.digest('hex') !== this.config.ttsSha256) throw new Error('GGUF SHA-256 mismatch')
        if (await this.modelFingerprint() !== fingerprint) throw new Error('GGUF changed during verification')
        this.verifiedModel = fingerprint
      }
      this.observe({ type: 'model_verified', cached, elapsedMs: performance.now() - verificationStarted })
      while (this.closingWorkers.size > 0) {
        await Promise.all([...this.closingWorkers])
      }
      const env: Record<string, string> = { PATH: ttsWorkerPath(this.config, resolve('build/cosy-native/bin')) }
      // Keep CUDA's compiled kernels across worker restarts even with a read-only user profile.
      if (/^cuda/i.test(this.config.cosyBackend ?? 'CUDA0') &&
          process.env.CUDA_CACHE_PATH === undefined && process.env.CUDA_CACHE_DISABLE !== '1') {
        const cache = resolve('.cache/cosy-cuda')
        try {
          await mkdir(cache, { recursive: true, mode: 0o700 })
          env.CUDA_CACHE_PATH = cache
        } catch {
          // A read-only install can still use the driver's default cache.
        }
      }
      if (this.stopped || abort.signal.aborted || this.worker !== null) return
      const worker: WorkerProcess = new WorkerProcess(
        this.config.ttsExecutable,
        buildCosyWorkerArgs(this.config),
        (raw): Promise<void> => (this.worker === worker ? this.receive(worker, raw) : Promise.resolve()),
        reason => {
          this.exited(worker, reason)
        },
        env,
        { writeTimeoutMs: this.timeouts.writeMs ?? 2500, maxFrameBytes: 1048576 }
      )
      worker.start()
      this.launches++
      this.worker = worker
      this.readyTimer = setTimeout(() => this.exited(worker, 'Cosy ready timeout'), this.timeouts.readyMs)
      this.readyTimer.unref()
    })().finally(() => {
      if (this.starting === task) this.starting = null
      if (this.startAbort === abort) this.startAbort = null
    })
    this.starting = task
    return task
  }
  private async modelFingerprint(): Promise<string> {
    const file = await stat(this.config.ttsModel, { bigint: true })
    return [resolve(this.config.ttsModel), this.config.ttsSha256,
      file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('|')
  }
  private clearReadyTimer(): void {
    if (this.readyTimer !== null) clearTimeout(this.readyTimer)
    this.readyTimer = null
  }
  private async sendCommand(worker: WorkerProcess, message: object): Promise<void> {
    try {
      await worker.send(message)
    } catch (error) {
      // exited closes this worker's channel and preserves the failure on the active job.
      this.exited(worker, String(error))
    }
  }
  private async returnCredit(worker: WorkerProcess, job: SynthesisJob): Promise<void> {
    const { id, index } = job.sentence
    await job.returnCredit(() => this.sendCommand(worker, { type: 'credit', id, index }))
  }
  private async receive(worker: WorkerProcess, raw: unknown): Promise<void> {
    const e = raw as Record<string, unknown>
    if (e === null || typeof e !== 'object' || typeof e.type !== 'string')
      throw new Error('invalid Cosy frame')
    if (e.type === 'ready') {
      if (e.sampleRate !== 24000 || e.channels !== 1) throw new Error('Cosy must output 24 kHz mono')
      const { executablePath, cosyLibraryPath, ...ready } = e
      // Never guess which copy of a bare command PATH resolved.
      const command = this.config.ttsExecutable
      const executable = /[\\/]/u.test(command) ? command
        : loadedModule(executablePath, /\.exe$/iu.test(command) ? command : command + '.exe')
      const [executableSha256, cosyLibrarySha256] = await Promise.all([
        binaryHash(executable),
        binaryHash(loadedModule(cosyLibraryPath, 'cosyvoice.dll')),
      ])
      if (this.stopped || this.worker !== worker) return
      const build = {
        executableSha256,
        cosyLibrarySha256,
        sourceSha256: typeof e.sourceSha256 === 'string' && /^[a-f0-9]{64}$/u.test(e.sourceSha256) ? e.sourceSha256 : null,
        baseRevision: typeof e.baseRevision === 'string' && /^[a-f0-9]{40}$/u.test(e.baseRevision) ? e.baseRevision : null,
      }
      this.observe({ ...ready, ...build })
      this.lastOpening = undefined
      this.cold = true
      this._workerInfo =
        typeof e.backend === 'string' &&
        Number.isInteger(e.diffusionSteps) &&
        Number.isInteger(e.threads) &&
        Number.isInteger(e.chunkTokens)
          ? Object.freeze({
              backend: e.backend,
              diffusionSteps: Number(e.diffusionSteps),
              threads: Number(e.threads),
              chunkTokens: Number(e.chunkTokens),
              ...build,
            })
          : null
      if (this._workerInfo !== null) {
        console.error(JSON.stringify({ type: 'tts.ready', ...this._workerInfo }))
      }
      this.clearReadyTimer()
      this.ready = true
      this.onGpuBusy?.(false)
      this.failures = 0
      this.metrics.faults.delete('tts_exit')
      this.metrics.clearFaultSource('config_io', 'tts_start')
      return
    }
    this.observe(e)
    const pending = this.cancelling
    if (pending && e.id === pending.id && e.index === pending.index && (e.type === 'end' || e.type === 'error')) {
      this.settleCancellation()
      return
    }
    const job = this.active
    if (job === null || job.terminal || e.id !== job.sentence.id || e.index !== job.sentence.index) return
    if (e.type === 'callback') {
      if (!Number.isInteger(e.samples) || Number(e.samples) <= 0) throw new Error('invalid Cosy callback')
      if (this.firstGroupSec === 0) this.firstGroupSec = Number(e.samples) / 24000
      // A third callback confirms the second group wasn't a shortened final group.
      const times = job.openingCallbacks
      if (job.sentence.index === 0 && times.length < 3) {
        times.push(performance.now())
        if (times.length === 3) {
          this.lastOpening = { firstMs: times[0] - job.startedAt, intervalMs: times[1] - times[0] }
        }
      }
      return
    }
    if (e.type === 'pcm') {
      if (
        typeof e.data !== 'string' ||
        !Number.isInteger(e.sampleCount) ||
        Number(e.sampleCount) <= 0 ||
        Number(e.sampleCount) > this.pcmScratch.length
      )
        throw new Error('invalid Cosy PCM frame')
      const bytes = Buffer.from(e.data, 'base64')
      const count = Number(e.sampleCount)
      if (bytes.length !== count * 4) throw new Error('Cosy PCM length mismatch')
      for (let i = 0; i < count; i++) {
        const value = bytes.readFloatLE(i * 4)
        if (!Number.isFinite(value)) throw new Error('nonfinite Cosy PCM')
        this.pcmScratch[i] = value
      }
      job.acceptPcm(count)
      this.cold = false
      const out = this.upsampler.process(this.pcmScratch.subarray(0, count))
      if (out.length) await job.channel.push({ samples: out, sampleRate: audioFormat.sampleRate })
      else await this.returnCredit(worker, job)
    } else if (e.type === 'end' || e.type === 'error') {
      this.onGpuBusy?.(false)
      let tail: Float32Array | undefined
      if (e.type === 'error') {
        job.incomplete = job.samples ? 'partial' : 'failed'
        this.metrics.faults.add('tts_sentence')
        this.metrics.count('tts_sentence')
        console.error(
          JSON.stringify({ type: 'tts.sentence_error', id: e.id, index: e.index, message: String(e.message ?? '') })
        )
      } else if (e.cancelled === true) {
        job.incomplete = job.samples ? 'partial' : 'skipped'
      } else {
        if (
          typeof e.activeGenerationMs !== 'number' ||
          !Number.isFinite(e.activeGenerationMs) ||
          e.activeGenerationMs < 0 ||
          e.samples !== job.samples ||
          job.samples === 0
        ) {
          job.incomplete = job.samples ? 'partial' : 'skipped'
          this.metrics.faults.add('tts_sentence')
          this.metrics.count('tts_sentence')
          console.error(JSON.stringify({
            type: 'tts.invalid_end', id: e.id, index: e.index, received: job.samples, reported: e.samples,
          }))
        } else {
          tail = this.upsampler.flush()
          const han = job.sentence.text.match(/\p{Script=Han}/gu)?.length ?? 0
          const audioMs = job.samples / 24
          // A matching sample count only proves transport integrity. Flag implausibly
          // short Mandarin output without replaying an already audible prefix.
          if (han >= 12 && audioMs < han * 80) {
            job.incomplete = 'partial'
            this.metrics.faults.add('tts_sentence')
            this.metrics.count('tts_sentence')
            this.metrics.count('tts.short_audio')
            console.error(JSON.stringify({ type: 'tts.short_audio', id: e.id, index: e.index, han, audioMs }))
          } else {
            this.productionRtf = e.activeGenerationMs / audioMs
          }
        }
      }
      await job.complete(tail)
    }
  }
  private scheduleRestart(): void {
    if (this.stopped || this.worker || this.restartTimer) return
    this.restartTimer = setTimeout(
      () => {
        this.restartTimer = null
        if (!this.stopped && this.worker === null && this.closingWorkers.size === 0) {
          void this.start().catch(error => this.exited(null, String(error)))
        }
      },
      Math.min(initial.reconnectCapMs, initial.reconnectBaseMs * 2 ** this.failures++)
    )
    this.restartTimer.unref()
  }
  private settleCancellation(): void {
    const pending = this.cancelling
    if (!pending) return
    this.cancelling = null
    if (this.ready) this.onGpuBusy?.(false)
    clearTimeout(pending.timer)
    pending.settled.abort()
  }
  private cancelJob(worker: WorkerProcess, job: SynthesisJob): void {
    if (this.active !== job) return
    this.active = null
    if (job.terminal) return
    job.discard()
    const { id, index } = job.sentence
    // A successful stdin write does not mean that native inference has stopped.
    // Return control to the cancelled caller now, but hold the next synth until end/error.
    this.cancelling = {
      id, index, settled: new AbortController(),
      timer: setTimeout(() => this.exited(worker, 'Cosy cancellation timeout'), this.timeouts.cancelMs ?? 15_000).unref(),
    }
    void this.sendCommand(worker, { type: 'cancel', id, index })
  }
  private retire(worker: WorkerProcess): Promise<void> {
    this.worker = null
    this.ready = false
    this.onGpuBusy?.(true)
    this._workerInfo = null
    this.clearReadyTimer()
    this.settleCancellation()
    const closing = worker.close().finally(() => { this.closingWorkers.delete(closing) })
    this.closingWorkers.add(closing)
    return closing
  }
  private exited(source: WorkerProcess | null, reason: string): void {
    if (source !== this.worker || this.stopped) return
    console.error(JSON.stringify({ type: 'tts.exit', reason }))
    this.metrics.faults.add('tts_exit')
    const job = this.active
    this.active = null
    if (source !== null) void this.retire(source).then(() => this.scheduleRestart())
    else this.scheduleRestart()
    if (job) {
      job.error = new Error(reason)
      job.discard()
      job.onFatal?.(job.error)
    }
  }
  async *synthesize(
    sentence: Sentence,
    signal: AbortSignal,
    onFailure?: (result: SentenceFailure) => void,
    onFatal?: (error: Error) => void,
    allowSpeech?: (spoken: string) => boolean
  ): AsyncGenerator<AudioChunk> {
    const worker = this.worker
    if (!worker || !this.ready || signal.aborted) return
    if (this.cancelling) {
      const wait = AbortSignal.any([signal, this.cancelling.settled.signal])
      await new Promise<void>(resolve => wait.addEventListener('abort', () => resolve(), { once: true }))
      if (signal.aborted) return
      if (worker !== this.worker) throw new Error('Cosy worker retired during cancellation')
    }
    if (this.active !== null) throw new Error('Cosy worker busy')
    const spoken = { ...sentence, text: normalizeCosySpeechText(sentence.text) }
    if (allowSpeech && !allowSpeech(spoken.text.replace(NATIVE_EMOJI_BLOCKS, ''))) return
    const reference = this.referenceFor(sentence.emotion)
    const command = {
      type: 'synth',
      ...spoken,
      ...(reference && { promptPath: reference.prompt, instruction: reference.instruction }),
    }
    // The native parser cannot return an id/index for these frames. Reject them
    // before arming the progress timer so one bad sentence cannot retire the worker.
    if (Object.values(command).some(value => typeof value === 'string' && /\p{Surrogate}/u.test(value)) ||
        Buffer.byteLength(JSON.stringify(command)) > 65536) {
      this.metrics.faults.add('tts_sentence')
      this.metrics.count('tts_sentence')
      console.error(JSON.stringify({ type: 'tts.sentence_error', id: spoken.id, index: spoken.index, message: 'invalid Unicode or oversized Cosy command' }))
      onFailure?.('failed')
      return
    }
    const job = new SynthesisJob(spoken, this.timeouts.progressMs, () => {
      if (this.active === job) this.exited(worker, 'Cosy synthesis progress timeout')
    }, onFatal)
    this.active = job
    this.upsampler.reset()
    this.firstGroupSec = 0
    const cancel = () => this.cancelJob(worker, job)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.onGpuBusy?.(true)
      await this.sendCommand(worker, command)
      job.resume()
      for await (const chunk of job.channel) {
        if (signal.aborted || job.discarded) break
        yield chunk
        await this.returnCredit(worker, job)
      }
      if (signal.aborted) return
      if (job.error !== null) throw job.error
      if (job.incomplete !== null) onFailure?.(job.incomplete)
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }
  async close(): Promise<void> {
    this.stopped = true
    this.startAbort?.abort()
    this.verificationStream?.destroy()
    this.verificationStream = null
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.active !== null) {
      const job = this.active
      job.incomplete ??= job.samples ? 'partial' : 'failed'
      job.discard()
      this.active = null
    }
    if (this.worker) void this.retire(this.worker)
    await this.starting?.catch(() => {})
    await Promise.all([...this.closingWorkers])
  }
}
