import type { AudioChunk, Sentence } from '../contracts/index'
import type { DeviceSink } from './DeviceSink'
import type { TTSPipeline } from './TTSPipeline'

export type PlaybackDevice = Pick<DeviceSink, 'ready' | 'pid' | 'filler' | 'cutoff'> & {
  submit(chunk: AudioChunk, sentence: Sentence, signal: AbortSignal, onFirstWrite?: () => void): Promise<boolean | void>
  end(id: string): Promise<boolean | void>
}

/** One device stream per turn. Captions, reply credits and preview ACKs belong to the caller. */
export class PlaybackSession {
  private stopping: Promise<void> | null = null
  private cutoffAt = Infinity
  private readonly starts = new Map<number, number>()
  firstPcm: number | null = null
  firstAccepted: number | null = null
  firstPlayout: number | null = null
  ended = false

  constructor(
    private readonly id: string,
    private readonly device: PlaybackDevice,
    private readonly onStopped?: () => void,
  ) {}

  get stopped(): boolean { return this.stopping !== null }

  cutoff(): Promise<void> {
    if (!this.stopping) this.cutoffAt = performance.now()
    return this.stopping ??= this.device.cutoff(this.id).then(this.onStopped)
  }

  played(ts: number, index?: number): void {
    const now = performance.now()
    this.firstAccepted ??= now
    // Device timestamps include the DAC delay and the frame's offset in the output buffer.
    const at = now + (ts - Date.now())
    this.firstPlayout ??= at
    if (index !== undefined && !this.starts.has(index)) this.starts.set(index, at)
  }

  confirmedText(pipeline: TTSPipeline): string {
    // A submit or a scheduled start does not prove the sentence finished. A later
    // sentence crossing the device clock confirms its predecessors, ended confirms the tail.
    if (this.ended) return pipeline.synthesizedBefore(Infinity)
    let before = 0
    const until = Math.min(this.cutoffAt, performance.now())
    for (const [index, at] of this.starts) if (at <= until) before = Math.max(before, index)
    return pipeline.synthesizedBefore(before)
  }

  private accepted = () => { this.firstAccepted ??= performance.now() }

  async pump(
    pipeline: TTSPipeline,
    input: AsyncIterable<Sentence>,
    pendingCutoff: () => Promise<void> | null,
    onFirstPcm?: (at: number) => void,
  ): Promise<boolean> {
    for await (const chunk of pipeline.run(input)) {
      const pending = pendingCutoff()
      if (pending) await pending
      pipeline.failure.throwIfAborted()
      if (pipeline.playbackSignal.aborted || this.stopped) break
      if (!chunk.samples.length) continue
      if (this.firstPcm === null) {
        this.firstPcm = performance.now()
        onFirstPcm?.(this.firstPcm)
      }
      const accepted = await this.device.submit(chunk, chunk.sentence, pipeline.playbackSignal, this.accepted)
      pipeline.failure.throwIfAborted()
      if (pipeline.playbackSignal.aborted || this.stopped) break
      if (accepted === false || !this.device.ready) return false
      this.accepted()
    }
    return true
  }

  async finish(pipeline: TTSPipeline): Promise<boolean> {
    this.ended = !this.stopped && this.firstPcm !== null && !pipeline.playbackSignal.aborted &&
      (await this.device.end(this.id)) !== false
    // Callers must check for a cutoff again in the same tick that publishes the result.
    return this.ended && !this.stopped && !pipeline.playbackSignal.aborted && !pipeline.hasSentenceFailure && this.device.ready
  }
}
