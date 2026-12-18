import { addAbortListener } from 'node:events'
import { audioFormat, initial, type AudioChunk, type EmotionTag, type Sentence } from '../contracts/index'
import { Channel, type SentenceEngine, type Submit } from './types'
import type { Config } from './config'
import type { ContentSafetyFilter } from './ContentSafety'
import {
  DEFAULT_EMOTION_GAIN_DB,
  DEFAULT_TARGET_RMS_DBFS,
  measureTailSpeechRms,
  normalizeAudioChunks,
  normalizeAudioChunksCausal,
  PauseSmoother,
  type LoudnessOptions,
} from './LoudnessNormalizer'
import { DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS, SentenceStream } from './SentenceStream'

// Allow one 100 ms device submission and one 20 ms callback before the preceding PCM runs out.
const FOLLOW_UP_LEAD_MS = 120

// The device needs the next group at the start of the last 20 ms callback.
// Reserve two more callbacks for variation in generation and IPC.
const DEVICE_CALLBACK_MS = 20
const FIRST_GROUP_JITTER_MS = 2 * DEVICE_CALLBACK_MS
const FIRST_GROUP_LEAD_MS = DEVICE_CALLBACK_MS + FIRST_GROUP_JITTER_MS
const START_HOLD_BUDGET_MS = 100
// Only spend this reserve when a short Cosy opener is still waiting for text.
const CONTINUATION_HOLD_MS = 260

// Cosy can stop at the first full stop and still report a successful job.
// Keep interjections together. A continuation filling half the 48-character
// budget in Han alone gets its own job, regardless of trailing punctuation.
function splitLongContinuation(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (const stop of text.matchAll(/(?:[。！？!?；;\n]+|(?<=\p{Script=Han})\.(?!\.))[”’」』）)】\]]*/gu)) {
    const cut = stop.index + stop[0].length
    const rest = text.slice(cut)
    if ((rest.match(/\p{Script=Han}/gu)?.length ?? 0) < initial.maxSentenceChars / 2) break
    const head = text.slice(start, cut)
    if ((head.match(/\p{Script=Han}/gu)?.length ?? 0) < 6) continue
    parts.push(head)
    start = cut
  }
  parts.push(text.slice(start))
  return parts
}

type PlaybackConfig = Pick<Config, 'ttsPlaybackMode' | 'ttsBufferMarginMs'> &
  Partial<Pick<Config, 'ttsLoudnessNormalize' | 'ttsTargetRmsDbfs' | 'ttsEmotionGainDb' | 'cosyFirstBufferSeconds'>>

export class TTSPipeline {
  synthesisStartedAt: number | null = null
  firstRawPcmAt: number | null = null
  private incomplete = false
  private speechTail = ''
  private readonly synthesized = new Map<number, string>()
  private readonly fatal = new AbortController()
  readonly failure = this.fatal.signal
  readonly playbackSignal: AbortSignal
  private readonly fail = (error: unknown) => {
    if (!this.signal.aborted) this.fatal.abort(error)
  }

  constructor(
    private readonly engine: SentenceEngine,
    private readonly signal: AbortSignal,
    private readonly emit: Submit,
    private readonly playback: PlaybackConfig,
    private readonly observe: (event: Record<string, unknown>) => void = () => {},
    private readonly firstBufferSec = engine.firstBufferSec ?? 0,
    private readonly speechSafety?: { filter: ContentSafetyFilter; onBlock: () => void }
  ) {
    // Stop producers and device waits on failure without cancelling the caption stream.
    this.playbackSignal = AbortSignal.any([signal, this.failure])
  }
  get hasSentenceFailure(): boolean {
    return this.incomplete
  }
  // These are the final, re-segmented sentence indices sent to the device.
  synthesizedBefore(index: number): string {
    let text = ''
    for (const [i, sentence] of this.synthesized) if (i < index) text += sentence
    return text
  }
  private resolveInitialOpenSec(estimatedFirstSec: number): number {
    const steadySec = this.firstBufferSec
    if (steadySec <= 0) return 0
    const marginSec = this.playback.ttsBufferMarginMs / 1000
    const fastTarget = Math.min(
      steadySec,
      Math.max(0.16, this.playback.cosyFirstBufferSeconds ?? this.engine.initialFirstBufferSec ?? Math.min(0.5, steadySec))
    )
    const rtf = this.engine.productionRtf * 1.05
    if (rtf <= 1.0) return fastTarget + marginSec
    // Keep the full estimated production deficit for slow workers. steadySec
    // caps pre-roll, it is not a lower bound on a short opener's duration.
    const deficitSec = (rtf - 1) * estimatedFirstSec
    return Math.min(steadySec, Math.max(fastTarget, deficitSec)) + marginSec
  }
  private firstGroupWaitMs(generated: number, estimatedSec: number): number {
    const groupSec = this.engine.firstGroupSec ?? 0
    if (this.firstRawPcmAt === null || generated >= Math.round(groupSec * audioFormat.sampleRate)) return 0
    const durationMs = groupSec * 1000
    const current = this.engine.firstGroupTiming
    // On the first turn we have no interval yet. The next group may already be
    // slower than real time even when the first group finished just in time.
    const startupMs = current ? current.generationMs + FIRST_GROUP_LEAD_MS : 0
    const previousMs = this.engine.firstGroupIntervalMs ?? Math.max(durationMs, startupMs)
    const projectedMs = current?.projectedIntervalMs ?? previousMs
    const slowing = projectedMs > previousMs + FIRST_GROUP_JITTER_MS
    const expectedMs = slowing ? projectedMs : previousMs
    // A scaled interval is less reliable across different texts. Protect the
    // prediction error separately from the usual generation and IPC jitter.
    const nearRealtime = current && current.generationMs > durationMs - FIRST_GROUP_JITTER_MS
    const uncertain = slowing || (nearRealtime && previousMs > durationMs)
    const leadMs = FIRST_GROUP_LEAD_MS + (uncertain ? FIRST_GROUP_JITTER_MS : 0)
    const budgetMs = START_HOLD_BUDGET_MS + (nearRealtime ? FIRST_GROUP_JITTER_MS : 0)
    let holdMs = Math.min(budgetMs, expectedMs + leadMs - durationMs)
    if (current && current.generationMs > durationMs) {
      // First-group startup is not a steady RTF. Extrapolate only the overrun
      // beyond the normal hold budget. Allow one extra lead without a prior.
      const uncertaintyMs = current.projectedIntervalMs === undefined ? FIRST_GROUP_LEAD_MS : 0
      const overrunMs = current.generationMs - durationMs + uncertaintyMs
      const deficitMs = Math.max(0, overrunMs - START_HOLD_BUDGET_MS) * estimatedSec / groupSec
      const slowHoldMs = Math.max(expectedMs - durationMs, overrunMs, deficitMs) + FIRST_GROUP_LEAD_MS
      holdMs = Math.max(holdMs, slowHoldMs)
    }
    return Math.ceil(this.firstRawPcmAt + holdMs - performance.now())
  }
  private loudnessOptions(
    emotion: EmotionTag,
    maxWindowSec: number,
    maxWindowChunks = 48,
    initialWindowSec?: number
  ): LoudnessOptions {
    const emotionOffset = this.playback.ttsEmotionGainDb?.[emotion] ?? DEFAULT_EMOTION_GAIN_DB[emotion]
    return {
      enabled: this.playback.ttsLoudnessNormalize ?? true,
      targetDbfs: this.playback.ttsTargetRmsDbfs ?? DEFAULT_TARGET_RMS_DBFS,
      gainOffsetDb: emotionOffset + (this.engine.gainDb?.(emotion) ?? 0),
      ...(this.playback.ttsPlaybackMode === 'adaptive' ? { minGainDb: -18, tameAccents: true } : {}),
      maxWindowSec,
      maxWindowChunks,
      ...(initialWindowSec !== undefined ? { initialWindowSec } : {}),
    }
  }
  private firstLoudnessReleaseSec(): number {
    return Math.max(0.24, Math.min(0.8, this.playback.cosyFirstBufferSeconds ?? this.engine.initialFirstBufferSec ?? 0.5))
  }
  private async *synthesize(sentence: Sentence, signal: AbortSignal): AsyncGenerator<AudioChunk> {
    let failed = false
    let samples = 0
    // Only the engine knows the final spoken form after all splits and merges.
    // A job with zero PCM leaves the previous audible tail adjacent to the next job.
    let nextTail = this.speechTail
    const safety = this.speechSafety
    const allowSpeech = safety && ((spoken: string) => {
      const checked = safety.filter.splitSafePrefix(this.speechTail + spoken, false)
      if (checked.matched !== null) {
        safety.onBlock()
        return false
      }
      nextTail = checked.hold
      return true
    })
    this.synthesisStartedAt ??= performance.now()
    for await (const chunk of this.engine.synthesize(sentence, signal, () => { failed = true }, this.fail, allowSpeech)) {
      if (chunk.samples.length) this.firstRawPcmAt ??= performance.now()
      samples += chunk.samples.length
      yield chunk
    }
    if (signal.aborted) return
    if (samples > 0) this.speechTail = nextTail
    if (failed || samples === 0) this.incomplete = true
    else this.synthesized.set(sentence.index, sentence.text)
  }
  private async *adaptive(sentence: Sentence): AsyncGenerator<AudioChunk> {
    if (this.signal.aborted) return
    // A sentence has a finite text-derived budget. Collect independently of device credit
    // so the pre-start speed estimate measures synthesis rather than playback backpressure.
    const chars = Array.from(sentence.text).filter(char => /[\p{L}\p{N}]/u.test(char)).length
    const estimatedSec = Math.max(1, chars * 0.24)
    const budgetSec = Math.max(4, estimatedSec * 2)
    const queue = new Channel<AudioChunk>(Math.ceil(budgetSec * 50))
    const local = new AbortController()
    const cancel = () => {
      local.abort()
      queue.close()
      release()
    }
    let release!: () => void
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    let generatedSec = 0,
      firstAt = 0,
      opened = false
    const cancellation = addAbortListener(this.playbackSignal, cancel)
    const producer = (async () => {
      try {
        for await (const chunk of this.synthesize(sentence, local.signal)) {
          if (local.signal.aborted) break
          const now = performance.now()
          if (firstAt === 0) firstAt = now
          generatedSec += chunk.samples.length / audioFormat.sampleRate
          if (!opened && queue.length >= queue.maxCapacity) {
            opened = true
            this.observe({
              type: 'buffer_open',
              id: sentence.id,
              generatedSec,
              estimatedSec,
              reason: 'queue-full',
              marginMs: this.playback.ttsBufferMarginMs,
            })
            release()
          }
          await queue.push(chunk)
          const firstGroupSec = this.engine.firstGroupSec ?? 0.16
          const minOpenSec =
            sentence.index === 0
              ? Math.min(0.8, Math.max(0.24, this.playback.cosyFirstBufferSeconds ?? 0.45))
              : 0.8
          if (!opened && generatedSec >= minOpenSec && generatedSec > firstGroupSec + 0.02) {
            const currentRtf = (now - firstAt) / 1000 / (generatedSec - firstGroupSec)
            const rtf = Math.max(1, this.engine.productionRtf * 1.05, currentRtf * 1.05)
            const remainingSec = Math.max(0, estimatedSec - generatedSec)
            const requiredSec =
              Math.max(minOpenSec, (rtf - 1) * remainingSec) + this.playback.ttsBufferMarginMs / 1000
            if (generatedSec >= requiredSec || generatedSec >= budgetSec - 0.02) {
              opened = true
              this.observe({
                type: 'buffer_open',
                id: sentence.id,
                generatedSec,
                estimatedSec,
                currentRtf,
                historyRtf: this.engine.productionRtf,
                rtf,
                requiredSec,
                marginMs: this.playback.ttsBufferMarginMs,
              })
              release()
            }
          }
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        queue.close()
        release()
      }
    })()
    try {
      await ready
      const { signal, failure } = this
      const drainQueue = async function* (): AsyncGenerator<AudioChunk> {
        for await (const chunk of queue) {
          if (signal.aborted) return
          failure.throwIfAborted()
          yield chunk
        }
      }
      const initialReleaseSec = sentence.index === 0 ? this.firstLoudnessReleaseSec() : undefined
      for await (const chunk of normalizeAudioChunks(
        drainQueue(),
        this.loudnessOptions(sentence.emotion, 1.2, 48, initialReleaseSec)
      )) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        yield chunk
      }
      await producer
      this.failure.throwIfAborted()
    } finally {
      local.abort()
      queue.close()
      await producer
      cancellation[Symbol.dispose]()
    }
  }
  private async *segmented(
    sentences: AsyncIterable<Sentence>
  ): AsyncGenerator<AudioChunk & { sentence: Sentence }> {
    if (this.signal.aborted) return
    type Item =
      | { type: 'start'; sentence: Sentence }
      | { type: 'end'; sentence: Sentence; samples: number; genMs: number }
      | { type: 'pcm'; sentence: Sentence; chunk: AudioChunk }
    const queue = new Channel<Item>(160)
    // A fresh Cosy worker has no measured callback interval. Keep an extra
    // group in reserve for the first short clause, including after a restart.
    const cold = this.engine.coldStart === true
    const local = new AbortController()
    const intakeCapacity = 4
    const pending: Sentence[] = []
    let intakeDone = false
    let intakeReadable = () => {}
    let intakeWritable = () => {}
    let stopReading = () => {}
    let release!: () => void
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    let opened = false,
      playoutEndMs = 0,
      inputWaitUntil: number | undefined,
      generated = 0,
      index = 0,
      id = '',
      openTargetSec = this.resolveInitialOpenSec(1.5),
      timer: ReturnType<typeof setTimeout> | null = null
    let previousTailRms = 0
    let pauseSmoother: PauseSmoother | undefined
    let previousEmotion: EmotionTag | undefined
    const open = (reason: string) => {
      if (opened) return
      opened = true
      // Earliest continuous playout. Device startup and backpressure can only add headroom.
      playoutEndMs = performance.now() + generated * 1000 / audioFormat.sampleRate
      if (timer !== null) clearTimeout(timer)
      this.observe({
        type: 'buffer_open',
        id,
        index: 0,
        generatedSec: generated / audioFormat.sampleRate,
        requiredSec: openTargetSec,
        reason,
      })
      release()
    }
    const pushItem = async (item: Item): Promise<void> => {
      if (!opened && queue.length >= queue.maxCapacity) open('queue-full')
      await queue.push(item)
    }
    const cancel = () => {
      local.abort()
      stopReading()
      intakeReadable()
      intakeWritable()
      queue.close()
      if (timer !== null) clearTimeout(timer)
      release()
    }
    const cancellation = addAbortListener(this.playbackSignal, cancel)
    const intake = (async () => {
      let iterator: AsyncIterator<Sentence> | undefined
      try {
        iterator = sentences[Symbol.asyncIterator]()
        while (!local.signal.aborted) {
          if (pending.length === intakeCapacity) {
            await new Promise<void>(resolve => { intakeWritable = resolve })
            intakeWritable = () => {}
          }
          if (local.signal.aborted) break

          const stopped = new Promise<undefined>(resolve => { stopReading = () => resolve(undefined) })
          const nextPromise = iterator.next()
          nextPromise.catch(() => {})
          const result = await Promise.race([nextPromise, stopped])
          stopReading = () => {}
          if (local.signal.aborted || result === undefined) break
          if (result.done) {
            iterator = undefined
            break
          }
          pending.push(result.value)
          intakeReadable()
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        intakeDone = true
        intakeReadable()
        // Async generators can defer return() until a stalled next() settles.
        const unfinished = iterator
        if (unfinished) void Promise.resolve().then(() => unfinished.return?.()).catch(() => {})
      }
    })()
    const synthesizePart = async (part: Sentence) => {
      const sentence = { ...part, index: index++ }
      const openingChars = sentence.index === 0 ? Array.from(part.text).length : 0
      const estimatedSec = sentence.index === 0 ? Math.max(1.2, openingChars * 0.22) : 0
      if (sentence.index === 0) openTargetSec = Math.max(cold ? 1.2 : 0, this.resolveInitialOpenSec(estimatedSec))
      const started = performance.now()
      let samples = 0
      let tailSamples = 0
      let tailSampleRate: number = audioFormat.sampleRate
      const tail: Float32Array[] = []
      await pushItem({ type: 'start', sentence })
      if (local.signal.aborted) return
      const windowSec = Math.min(3.5, Math.max(1.2, this.firstBufferSec || 1.5))
      if (!pauseSmoother || previousEmotion !== sentence.emotion) pauseSmoother = new PauseSmoother()
      let initialReleaseSec = this.firstLoudnessReleaseSec()
      if (!opened && sentence.index > 0) {
        initialReleaseSec = Math.max(0.24, Math.min(initialReleaseSec, openTargetSec - generated / audioFormat.sampleRate))
      }
      for await (const chunk of normalizeAudioChunks(
        this.synthesize(sentence, local.signal),
        {
          ...this.loudnessOptions(sentence.emotion, windowSec, 64, initialReleaseSec),
          releaseByMs: opened ? playoutEndMs - FOLLOW_UP_LEAD_MS : undefined,
          preRollDeadlineMs: opened ? undefined : inputWaitUntil,
          previousTailRms: previousEmotion === sentence.emotion ? previousTailRms : 0,
          pauseSmoother,
        }
      )) {
        if (local.signal.aborted) return
        samples += chunk.samples.length
        generated += chunk.samples.length
        if (opened) {
          playoutEndMs = Math.max(playoutEndMs, performance.now()) + chunk.samples.length * 1000 / audioFormat.sampleRate
        }
        if (chunk.sampleRate > 0) tailSampleRate = chunk.sampleRate
        tail.push(chunk.samples)
        tailSamples += chunk.samples.length
        while (tail.length > 1 && tailSamples - tail[0].length >= tailSampleRate) tailSamples -= tail.shift()!.length
        await pushItem({ type: 'pcm', sentence, chunk })
        if (!opened) {
          // Keep returning credits during a timed hold. Only fall back to the
          // configured sample buffer if even one extra group cannot cover the deficit.
          let waitMs = sentence.index === 0 ? this.firstGroupWaitMs(generated, estimatedSec) : 0
          if (sentence.index === 0 && !intakeDone && !pending.length && openingChars <= 12 &&
              this.firstRawPcmAt !== null && generated < (this.engine.firstGroupSec ?? 0) * audioFormat.sampleRate) {
            waitMs = Math.max(waitMs, Math.ceil(this.firstRawPcmAt + CONTINUATION_HOLD_MS - performance.now()))
          }
          const limitMs = START_HOLD_BUDGET_MS + (this.engine.firstGroupSec ?? 0) * 1000
          if (waitMs > limitMs) {
            const targetSec = Math.min(this.firstBufferSec, waitMs / 1000) + this.playback.ttsBufferMarginMs / 1000
            openTargetSec = Math.max(openTargetSec, targetSec)
          }
          if (generated < openTargetSec * audioFormat.sampleRate) continue
          if (waitMs > 0) timer ??= setTimeout(() => open('target'), Math.min(waitMs, limitMs))
          else open('target')
        }
      }
      previousTailRms = measureTailSpeechRms(tail, tailSampleRate)
      previousEmotion = sentence.emotion
      await pushItem({ type: 'end', sentence, samples, genMs: performance.now() - started })
      if (!opened && timer === null && samples > 0) {
        const waitMs = cold ? 850 : 500
        inputWaitUntil = performance.now() + waitMs
        timer = setTimeout(() => open('input-wait'), waitMs)
      }
    }
    const synthesize = async (part: Sentence) => {
      // Split after coalescing, including direct previews and re-segmented long inputs.
      for (const text of splitLongContinuation(part.text)) {
        if (local.signal.aborted) break
        await synthesizePart({ ...part, text })
      }
    }
    const producer = (async () => {
      try {
        while (!local.signal.aborted) {
          if (pending.length === 0 && !intakeDone) {
            await new Promise<void>(resolve => { intakeReadable = resolve })
            intakeReadable = () => {}
          }
          if (local.signal.aborted || pending.length === 0) break

          const input = pending.shift()!
          id = input.id
          let text = input.text
          if (index > 0 && input.index > 0) {
            while (pending.length > 0) {
              const next = pending[0]
              if (next.index === 0 || next.id !== input.id || next.emotion !== input.emotion) break
              const combined = text + next.text
              if (Array.from(combined).length > 48) break
              pending.shift()
              text = combined
            }
          }
          intakeWritable()
          if (Array.from(text).length <= 48) {
            await synthesize({ ...input, text })
            continue
          }
          const splitter = new SentenceStream(input.id, input.emotion, initial.minSentenceChars, 48, true,
            input.index === 0 ? {
              firstClauseWeakCut: true,
              firstClauseWeakMinChars: DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS,
            } : {}
          )
          const stop = () => splitter.cancel()
          local.signal.addEventListener('abort', stop, { once: true })
          const write = (async () => {
            await splitter.append(text)
            await splitter.end()
          })()
          let previous: Sentence | null = null
          try {
            for await (const part of splitter) {
              if (local.signal.aborted) break
              const firstImmediateClause = index === 0 && !opened && previous !== null && Array.from(previous.text).length >= 6
              if (
                previous !== null &&
                !firstImmediateClause &&
                previous.emotion === part.emotion &&
                Array.from(part.text).length < 12 &&
                Array.from(previous.text + part.text).length <= 48
              )
                previous.text += part.text
              else {
                if (previous !== null) await synthesize(previous)
                previous = part
              }
            }
            await write
            if (previous !== null && !local.signal.aborted) await synthesize(previous)
          } finally {
            splitter.cancel()
            local.signal.removeEventListener('abort', stop)
          }
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        queue.close()
        if (timer !== null) clearTimeout(timer)
        if (!local.signal.aborted && !opened && generated > 0) open('complete')
        else release()
      }
    })()
    try {
      await ready
      for await (const item of queue) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        const sentence = item.sentence
        if (item.type === 'start')
          this.emit({
            type: 'segment_start',
            id: sentence.id,
            index: sentence.index,
            emotion: sentence.emotion,
            requestedEmotion: sentence.emotion,
            content: sentence.text,
            text: sentence.text,
            fallback: false,
            latencyMs: 0,
          })
        else if (item.type === 'end')
          this.emit({
            type: 'sentence_end',
            id: sentence.id,
            index: sentence.index,
            sentenceIndex: sentence.index,
            emotion: sentence.emotion,
            text: sentence.text,
            language: 'zh',
            chars: Array.from(sentence.text).length,
            audioSec: item.samples / audioFormat.sampleRate,
            genMs: item.genMs,
          })
        else yield { ...item.chunk, sentence }
      }
      await producer
      this.failure.throwIfAborted()
    } finally {
      cancel()
      cancellation[Symbol.dispose]()
      await Promise.all([producer, intake])
    }
  }
  async *run(sentences: AsyncIterable<Sentence>): AsyncGenerator<AudioChunk & { sentence: Sentence }> {
    if (this.engine.segmentText && this.playback.ttsPlaybackMode === 'adaptive') {
      yield* this.segmented(sentences)
      return
    }
    for await (const sentence of sentences) {
      if (this.signal.aborted) return
      this.failure.throwIfAborted()
      this.emit({
        type: 'segment_start',
        id: sentence.id,
        index: sentence.index,
        emotion: sentence.emotion,
        requestedEmotion: sentence.emotion,
        content: sentence.text,
        text: sentence.text,
        fallback: false,
        latencyMs: 0,
      })
      let samples = 0
      const started = performance.now()
      const buffered: AudioChunk[] = []
      const source =
        this.playback.ttsPlaybackMode === 'adaptive'
          ? this.adaptive(sentence)
          : this.playback.ttsPlaybackMode === 'stream'
            ? normalizeAudioChunksCausal(
                this.synthesize(sentence, this.playbackSignal),
                this.loudnessOptions(sentence.emotion, 0, 1)
              )
            : this.synthesize(sentence, this.playbackSignal)
      for await (const chunk of source) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        samples += chunk.samples.length
        if (this.playback.ttsPlaybackMode === 'sentence') buffered.push(chunk)
        else yield { ...chunk, sentence }
      }
      if (this.signal.aborted) return
      this.failure.throwIfAborted()
      if (buffered.length > 0) {
        const fromBuffered = async function* (): AsyncGenerator<AudioChunk> {
          for (const chunk of buffered) yield chunk
        }
        for await (const chunk of normalizeAudioChunks(
          fromBuffered(),
          this.loudnessOptions(sentence.emotion, Infinity, Infinity)
        )) {
          if (this.signal.aborted) return
          this.failure.throwIfAborted()
          yield { ...chunk, sentence }
        }
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
      }
      this.emit({
        type: 'sentence_end',
        id: sentence.id,
        index: sentence.index,
        sentenceIndex: sentence.index,
        emotion: sentence.emotion,
        text: sentence.text,
        language: 'zh',
        chars: Array.from(sentence.text).length,
        audioSec: samples / audioFormat.sampleRate,
        genMs: performance.now() - started,
      })
    }
  }
}
