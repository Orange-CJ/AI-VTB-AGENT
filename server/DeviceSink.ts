import { endianness } from 'node:os'
import { audioFormat, initial } from '../contracts/index'
import type { AudioChunk, EmotionTag, Sentence } from '../contracts/index'
import type { Config } from './config'
import type { Metrics } from './Metrics'
import type { Submit } from './types'
import { WorkerProcess } from './WorkerProcess'

const nativeLittleEndian = endianness() === 'LE'
const MAX_DEVICE_SUBMIT_SAMPLES = 4800

export class DeviceSink {
  private worker: WorkerProcess | null = null
  private finalizingWorker: WorkerProcess | null = null
  private credit = 0
  private capacity = 0
  private waiters: (() => void)[] = []
  private cutoffs = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  private ends = new Map<string, { resolve: (ok: boolean) => void; progressAt: number }>()
  private turnWorkers = new Map<string, WorkerProcess>()
  private submitted = new Map<string, number>()
  private sentenceEmotions = new Map<string, EmotionTag>()
  private startedTurns = new Set<string>()
  private turnLastEmotion = new Map<string, EmotionTag>()
  private revoked = new Set<string>()
  private stopped = false
  private restarting = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private closingWorkers = new Set<Promise<void>>()
  private failures = 0
  private launchCount = 0
  private lastCreditAt = 0
  private readonly stallMs: number
  private readonly readyMs: number
  private readyTimer: NodeJS.Timeout | undefined
  private readonly cutoffMs: number
  private readonly workerArgs: readonly string[] | null
  private readonly onWorkerReady?: (pid: number, launchCount: number) => void
  private readonly onSameEmotionStart?: (id: string, index: number, ts: number) => void
  ready = false
  fillerReady = false
  get pid(): number {
    return this.worker?.child?.pid ?? 0
  }
  get bufferedMs(): number | null {
    // The worker grants its full capacity at startup and returns credits as samples leave the queue.
    return this.ready && this.capacity ? Math.round(1000 * (this.capacity - this.credit) / audioFormat.sampleRate) : null
  }
  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly emit: Submit,
    private readonly observe: (event: Record<string, unknown>) => void = () => {},
    private readonly renderTap: string | null = null,
    timeouts: {
      stallMs?: number
      readyMs?: number
      cutoffMs?: number
      workerArgs?: readonly string[]
      onWorkerReady?: (pid: number, launchCount: number) => void
      onSameEmotionStart?: (id: string, index: number, ts: number) => void
    } = {}
  ) {
    this.stallMs = timeouts.stallMs ?? 8000
    this.readyMs = timeouts.readyMs ?? 30_000
    this.cutoffMs = timeouts.cutoffMs ?? 2500
    this.workerArgs = timeouts.workerArgs ?? null
    this.onWorkerReady = timeouts.onWorkerReady
    this.onSameEmotionStart = timeouts.onSameEmotionStart
  }
  start(): void {
    this.metrics.faults.add('device_down')
    const launch = ++this.launchCount
    const tapPath = this.renderTap === null ? null : launch === 1 ? this.renderTap : `${this.renderTap}-${launch}`
    const worker: WorkerProcess = new WorkerProcess(
      this.config.python,
      this.workerArgs
        ? [...this.workerArgs]
        : [
            'workers/device.py',
            JSON.stringify({
              device: this.config.device,
              fillers: this.config.fillerFiles,
              fadeMs: initial.fillerFadeMs,
              interruptFadeMs: initial.interruptFadeMs,
              renderTap: tapPath,
            }),
          ],
      (raw): Promise<void> => this.receive(worker, raw),
      reason => this.stall(worker, reason)
    )
    this.worker = worker
    worker.start()
    this.readyTimer = setTimeout(() => this.stall(worker, 'device ready timeout'), this.readyMs)
    this.readyTimer.unref()
  }
  private async receive(source: WorkerProcess, raw: unknown): Promise<void> {
    const e = raw as Record<string, unknown>
    if (source !== this.worker) {
      if (source === this.finalizingWorker && e?.type === 'tap_end') {
        this.finalizingWorker = null
        this.observe(e)
      }
      return
    }
    if (e === null || typeof e !== 'object' || typeof e.type !== 'string')
      throw new Error('invalid device frame')
    if (e.type === 'tap_end') return
    this.observe(e.type === 'ready' ? { ...e, devicePid: this.pid, launchCount: this.launchCount } : e)
    if (e.type === 'ready') {
      clearTimeout(this.readyTimer)
      this.ready = true
      this.failures = 0
      this.lastCreditAt = performance.now()
      this.fillerReady = e.fillers === true
      this.metrics.faults.delete('device_down')
      this.onWorkerReady?.(this.pid, this.launchCount)
    } else if (e.type === 'capacity') {
      if (typeof e.samples !== 'number' || !Number.isSafeInteger(e.samples) || e.samples < 0 || e.samples > 11520)
        throw new Error('invalid device credit')
      if (e.samples > 0) this.queueProgress()
      this.credit += e.samples
      this.capacity = Math.max(this.capacity, this.credit)
      this.waiters.splice(0).forEach(r => r())
    } else if (e.type === 'envelope') {
      if (
        typeof e.id !== 'string' ||
        (e.filler !== undefined && typeof e.filler !== 'boolean') ||
        !Array.isArray(e.frames) ||
        e.frames.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) ||
        typeof e.ts !== 'number' || !Number.isFinite(e.ts) ||
        typeof e.latencyMs !== 'number' || !Number.isFinite(e.latencyMs)
      )
        throw new Error('invalid device envelope')
      if (
        e.high !== undefined &&
        (!Array.isArray(e.high) ||
          e.high.length !== e.frames.length ||
          e.high.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1))
      )
        throw new Error('invalid device envelope high')
      if (!this.revoked.has(e.id))
        this.emit({
          type: 'envelope',
          id: e.id,
          ...(e.filler ? { filler: true } : {}),
          frames: e.frames as number[],
          ...(Array.isArray(e.high) ? { high: e.high as number[] } : {}),
          ts: e.ts,
          hopMs: 20,
          latencyMs: e.latencyMs,
          frameTimes: (e.frames as number[]).map((_, i) => Number(e.ts) + i * 20),
        })
    } else if (e.type === 'played') {
      if (typeof e.id !== 'string' || typeof e.ts !== 'number' || !Number.isFinite(e.ts) ||
          typeof e.latencyMs !== 'number' || !Number.isFinite(e.latencyMs))
        throw new Error('invalid played frame')
      if (e.index !== undefined && (typeof e.index !== 'number' || !Number.isInteger(e.index) || e.index < 0))
        throw new Error('invalid played index')
      const end = this.ends.get(e.id)
      if (end !== undefined) end.progressAt = performance.now()
      const index = typeof e.index === 'number' ? e.index : undefined
      const emotion = this.sentenceEmotions.get(`${e.id}#${index ?? 0}`)
      const firstForTurn = !this.startedTurns.has(e.id)
      const submitted = this.submitted.get(e.id)
      this.submitted.delete(e.id)
      if (!this.revoked.has(e.id) && firstForTurn && submitted !== undefined) {
        this.metrics.sample('pcmToAudible', performance.now() - submitted + e.latencyMs)
      }
      const emotionChanged = emotion !== undefined && emotion !== this.turnLastEmotion.get(e.id)
      if (!this.revoked.has(e.id) && (firstForTurn || emotionChanged)) {
        this.startedTurns.add(e.id)
        if (this.startedTurns.size > 128) this.startedTurns.delete(this.startedTurns.values().next().value!)
        if (emotion !== undefined) {
          this.turnLastEmotion.set(e.id, emotion)
          if (this.turnLastEmotion.size > 128)
            this.turnLastEmotion.delete(this.turnLastEmotion.keys().next().value!)
        }
        this.emit({
          type: 'playback_start',
          id: e.id,
          ts: e.ts,
          latencyMs: e.latencyMs,
          ...(index !== undefined ? { index } : {}),
          ...(emotion !== undefined ? { emotion } : {}),
        })
      } else if (!this.revoked.has(e.id) && index !== undefined && emotion !== undefined) {
        // A repeated emotion has no new stage transition, but still advances speech history.
        this.onSameEmotionStart?.(e.id, index, e.ts)
      }
    } else if (e.type === 'cutoff_done') {
      this.queueProgress()
      const id = String(e.id)
      const cutoff = this.cutoffs.get(id)
      if (cutoff !== undefined) {
        this.cutoffs.delete(id)
        cutoff.resolve()
      }
      const end = this.ends.get(id)
      if (end !== undefined) {
        this.ends.delete(id)
        end.resolve(false)
      }
    } else if (e.type === 'ended') {
      if (typeof e.id !== 'string' || typeof e.ts !== 'number' || !Number.isFinite(e.ts))
        throw new Error('invalid device end frame')
      this.submitted.delete(e.id)
      this.clearTurnTracking(e.id)
      const end = this.ends.get(e.id)
      if (end !== undefined) {
        this.ends.delete(e.id)
        end.resolve(true)
      }
      if (!this.revoked.has(e.id)) this.emit({ type: 'speech_end', id: e.id, ts: e.ts })
    } else if (e.type === 'underrun' && e.active === true) this.metrics.count('audio.underrun')
    else if (e.type === 'error') {
      console.error(JSON.stringify(e))
      this.stall(source, String(e.message ?? 'device error'))
    }
  }
  private queueProgress(): void {
    this.lastCreditAt = performance.now()
    for (const end of this.ends.values()) end.progressAt = this.lastCreditAt
  }
  private watchProgress(worker: WorkerProcess, progressAt: () => number, reason: string): () => void {
    const check = () => {
      const remaining = this.stallMs - (performance.now() - progressAt())
      if (remaining <= 0) this.stall(worker, reason)
      else timer = setTimeout(check, Math.ceil(remaining)).unref()
    }
    let timer = setTimeout(check, this.stallMs).unref()
    return () => clearTimeout(timer)
  }
  private resetState(): void {
    this.ready = false
    this.fillerReady = false
    this.credit = 0
    this.capacity = 0
    this.waiters.splice(0).forEach(r => r())
    this.cutoffs.forEach(cutoff => cutoff.resolve())
    this.cutoffs.clear()
    this.ends.forEach(end => end.resolve(false))
    this.ends.clear()
    this.sentenceEmotions.clear()
    this.startedTurns.clear()
    this.turnLastEmotion.clear()
    this.submitted.clear()
  }
  private clearTurnTracking(id: string): void {
    this.startedTurns.delete(id)
    this.turnLastEmotion.delete(id)
    const prefix = `${id}#`
    for (const key of this.sentenceEmotions.keys()) {
      if (key.startsWith(prefix)) this.sentenceEmotions.delete(key)
    }
  }
  private detach(reason: string): void {
    clearTimeout(this.readyTimer)
    this.worker = null
    console.error(JSON.stringify({ type: 'device.exit', reason }))
    this.metrics.faults.add('device_down')
    this.resetState()
  }
  private scheduleRestart(): void {
    if (this.stopped || this.restarting) return
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.restarting = true
    this.restartTimer = setTimeout(
      () => {
        this.restartTimer = null
        this.restarting = false
        if (!this.stopped && this.worker === null && this.closingWorkers.size === 0) this.start()
      },
      Math.min(initial.reconnectCapMs, initial.reconnectBaseMs * 2 ** this.failures++)
    )
    this.restartTimer.unref()
  }
  private stall(source: WorkerProcess | null, reason: string): void {
    if (source !== null && source !== this.worker) return
    const current = this.worker
    if (current === null) return
    this.detach(reason)
    const closing = current.close().finally(() => {
      this.closingWorkers.delete(closing)
    })
    this.closingWorkers.add(closing)
    void closing.then(() => {
      this.scheduleRestart()
    })
  }
  filler(id: string): boolean {
    if (!this.ready || !this.fillerReady || this.worker === null) return false
    const worker = this.worker
    void worker.send({ type: 'filler', id }).catch(error => this.stall(worker, String(error)))
    this.emit({ type: 'FILLER_TRIGGER', id, clip: 'preloaded' })
    return true
  }
  async submit(chunk: AudioChunk, sentence: Sentence, signal: AbortSignal, onFirstWrite?: () => void): Promise<boolean> {
    if (!this.ready || signal.aborted || this.worker === null || this.revoked.has(sentence.id)) return false
    if (chunk.samples.length === 0) return true
    const existingOwner = this.turnWorkers.get(sentence.id)
    if (existingOwner !== undefined && existingOwner !== this.worker) return false
    const worker = this.worker
    if (existingOwner === undefined) {
      this.turnWorkers.set(sentence.id, worker)
      if (this.turnWorkers.size > 128) this.turnWorkers.delete(this.turnWorkers.keys().next().value!)
    }
    const wake = () => this.waiters.splice(0).forEach(r => r())
    signal.addEventListener('abort', wake, { once: true })
    let offset = 0
    try {
      while (offset < chunk.samples.length) {
        if (this.credit <= 0) {
          const waitStarted = performance.now()
          const unwatch = this.watchProgress(
            worker, () => Math.max(waitStarted, this.lastCreditAt), 'device credit stalled'
          )
          try {
            while (this.ready && this.worker === worker && !signal.aborted && !this.revoked.has(sentence.id) && this.credit <= 0)
              await new Promise<void>(r => this.waiters.push(r))
          } finally {
            unwatch()
          }
        }
        if (!this.ready || signal.aborted || this.worker !== worker || this.revoked.has(sentence.id)) return false
        const take = Math.min(chunk.samples.length - offset, this.credit, MAX_DEVICE_SUBMIT_SAMPLES)
        const slice =
          offset === 0 && take === chunk.samples.length
            ? chunk.samples
            : chunk.samples.subarray(offset, offset + take)
        this.credit -= take
        offset += take
        if (!this.submitted.has(sentence.id) && !this.startedTurns.has(sentence.id)) {
          this.submitted.set(sentence.id, performance.now())
          this.observe({ type: 'first_submit', id: sentence.id, index: sentence.index })
          if (this.submitted.size > 128) this.submitted.delete(this.submitted.keys().next().value!)
        }
        const sentenceKey = `${sentence.id}#${sentence.index}`
        if (!this.sentenceEmotions.has(sentenceKey)) {
          this.sentenceEmotions.set(sentenceKey, sentence.emotion)
          if (this.sentenceEmotions.size > 256)
            this.sentenceEmotions.delete(this.sentenceEmotions.keys().next().value!)
        }
        const { buffer, byteOffset, byteLength } = slice
        const view = Buffer.from(buffer, byteOffset, byteLength)
        const data = nativeLittleEndian ? view : Buffer.from(view).swap32()
        const writeTimer = setTimeout(() => this.stall(worker, 'device write stalled'), this.stallMs).unref()
        try {
          await worker.send({
            type: 'submit',
            id: sentence.id,
            index: sentence.index,
            data: data.toString('base64'),
            sampleCount: slice.length,
            sampleRate: audioFormat.sampleRate,
          })
        } catch (error) {
          this.stall(worker, String(error))
          return false
        } finally {
          clearTimeout(writeTimer)
        }
        if (offset === take) onFirstWrite?.()
        if (!this.ready || this.worker !== worker || signal.aborted || this.revoked.has(sentence.id)) return false
      }
      return this.ready && this.worker === worker && !signal.aborted && !this.revoked.has(sentence.id)
    } finally {
      signal.removeEventListener('abort', wake)
    }
  }
  async cutoff(id: string): Promise<void> {
    const previous = this.cutoffs.get(id)
    if (previous) return previous.promise
    this.revoked.add(id)
    this.waiters.splice(0).forEach(wake => wake())
    this.submitted.delete(id)
    this.clearTurnTracking(id)
    if (this.revoked.size > 128) this.revoked.delete(this.revoked.values().next().value!)
    if (!this.ready || this.worker === null) return
    const worker = this.worker
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    const cutoff = { promise, resolve }
    this.cutoffs.set(id, cutoff)
    const timer = setTimeout(() => {
      if (this.cutoffs.get(id) === cutoff) this.stall(worker, 'device cutoff timeout')
    }, this.cutoffMs)
    timer.unref()
    try {
      await worker.send({ type: 'cutoff', id })
      await cutoff.promise
    } catch (error) {
      this.stall(worker, String(error))
    } finally {
      clearTimeout(timer)
    }
  }
  async end(id: string): Promise<boolean> {
    const owner = this.turnWorkers.get(id)
    this.turnWorkers.delete(id)
    if (!this.ready || this.worker === null || this.revoked.has(id)) return false
    if (owner !== undefined && owner !== this.worker) return false
    const worker = this.worker
    const previous = this.ends.get(id)
    if (previous !== undefined) previous.resolve(false)
    let resolve!: (ok: boolean) => void
    const done = new Promise<boolean>(r => { resolve = r })
    const pending = { resolve, progressAt: performance.now() }
    this.ends.set(id, pending)
    const unwatch = this.watchProgress(worker, () => pending.progressAt, 'device end timeout')
    try {
      await worker.send({ type: 'end', id })
      const ok = await done
      return ok && !this.revoked.has(id)
    } catch (error) {
      this.stall(worker, String(error))
      return false
    } finally {
      unwatch()
      if (this.ends.get(id) === pending) this.ends.delete(id)
    }
  }
  async close(): Promise<void> {
    clearTimeout(this.readyTimer)
    this.stopped = true
    this.restarting = false
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const current = this.worker
    this.worker = null
    this.resetState()
    if (current !== null) {
      this.finalizingWorker = current
      const closing = Promise.all([current.close(), current.stdoutDrained]).then(() => {
        this.finalizingWorker = null
        this.closingWorkers.delete(closing)
      })
      this.closingWorkers.add(closing)
    }
    await Promise.all([...this.closingWorkers])
  }
}
