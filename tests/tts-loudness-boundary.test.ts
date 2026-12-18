import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { audioFormat, type AudioChunk, type EmotionTag, type Sentence } from '../contracts/index'
import {
  computeSentenceGain,
  measureTailSpeechRms,
  normalizeAudioChunks,
} from '../server/LoudnessNormalizer'
import { TTSPipeline } from '../server/TTSPipeline'
import { CosyArtifactFilter } from '../server/CosyArtifactFilter'
import type { SentenceEngine, Submit } from '../server/types'

const sampleRate = audioFormat.sampleRate

test('Cosy backs off sustained boosted hiss without dulling unboosted consonants', () => {
  const raw = Float32Array.from({ length: 4800 }, (_, i) => i % 2 ? -0.04 : 0.04)
  const boosted = raw.map(x => x * 2)
  assert.equal(new CosyArtifactFilter().process(raw, raw), raw)
  const result = new CosyArtifactFilter().process(boosted, raw)
  assert.deepEqual(result.subarray(0, 1440), boosted.subarray(0, 1440))
  for (const i of [4798, 4799]) {
    assert.equal(Math.sign(result[i]), Math.sign(raw[i]))
    near(Math.abs(result[i]), 0.044)
  }
})

test('Cosy attenuates an irregular voiced tail but leaves steady pitch intact across packets', () => {
  const tone = Float32Array.from({ length: 14400 }, (_, i) => 0.21 * Math.sin(i * Math.PI * 440 / sampleRate))
  assert.equal(new CosyArtifactFilter().process(tone, tone), tone)
  let seed = 1, start = 0, end = 0
  for (let i = 5280; i < tone.length; i++) {
    if (i % 12 === 0) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      start = end
      end = seed / 2147483648 - 1
    }
    tone[i] = 0.24 * (start + (end - start) * (i % 12) / 12)
  }
  const result = new CosyArtifactFilter().process(tone, tone)
  assert.deepEqual(result.subarray(0, 5280), tone.subarray(0, 5280))
  assert.ok(result.some((v, i) => Math.abs(v) < Math.abs(tone[i]) * 0.75))
  const streaming = new CosyArtifactFilter()
  for (let i = 0; i < tone.length; i += 701) {
    const packet = tone.subarray(i, i + 701)
    assert.deepEqual(streaming.process(packet, packet), result.subarray(i, i + 701))
  }
})
const earlyWindow = { initialWindowSec: 0.5 }
const decibels = (gain: number) => 20 * Math.log10(gain)
const fromDb = (db: number) => 10 ** (db / 20)

function near(actual: number, expected: number, tolerance = 1e-5): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`)
}

function block(amplitude: number, rate: number = sampleRate): AudioChunk {
  const samples = Float32Array.from({ length: Math.round(rate * 0.02) }, (_, i) => i % 2 ? -amplitude : amplitude)
  // Exercise custom engine rates through the PCM path that normally receives 48 kHz.
  return { samples, sampleRate: rate as AudioChunk['sampleRate'] }
}

function blocks(count: number, amplitude: number, rate: number = sampleRate): AudioChunk[] {
  return Array.from({ length: count }, () => block(amplitude, rate))
}

async function* stream<T>(items: readonly T[]): AsyncGenerator<T> {
  yield* items
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of source) items.push(item)
  return items
}

function sentence(index: number, emotion: EmotionTag = 'neutral'): Sentence {
  return { id: 'loudness-test', index, emotion, text: '这一段使用固定样本用于验证分段响度路径的连续处理。' }
}

function runSegments(
  audio: readonly AudioChunk[][],
  emotions: readonly EmotionTag[],
  enabled = true,
) {
  const engine: SentenceEngine = {
    segmentText: true,
    productionRtf: 0.8,
    firstBufferSec: 5,
    async *synthesize(part) { yield* audio[part.index] },
  }
  const pipeline = new TTSPipeline(engine, new AbortController().signal, () => {}, {
    ttsPlaybackMode: 'adaptive',
    ttsBufferMarginMs: 0,
    ttsLoudnessNormalize: enabled,
    cosyFirstBufferSeconds: 0.5,
  })
  return collect(pipeline.run(stream(emotions.map((emotion, index) => sentence(index, emotion)))))
}

test('48 kHz segmented playback produces deterministic loudness PCM', async () => {
  const audio = [
    [...blocks(10, 0.015625), ...blocks(24, 0.03125)],
    [...blocks(25, 0.046875), ...blocks(65, 0.0625)],
    [...blocks(25, 0.03125), ...blocks(65, 0.046875)],
  ]
  const emotions = ['happy', 'happy', 'happy'] as const
  const chunks = await runSegments(audio, emotions)
  assert.equal(chunks.length, audio.flat().length)
  assert.ok(chunks.every(({ samples }) => samples.every(sample => Math.abs(sample) < 0.07)))
  assert.deepEqual(await runSegments(audio, emotions), chunks)
  const pcm = createHash('sha256')
  for (const { samples } of chunks) pcm.update(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))
  assert.equal(pcm.digest('hex'), '0ed610f56ac97f1661d466bd58743b25a66b5c503dbb46efd83d3f300e4ccaf4')
})

test('the -40 dBFS gate keeps a -46 dBFS inhale from getting a +12 dB boost', async () => {
  const breath = fromDb(-46)
  const speech = fromDb(-24)
  const input = [...blocks(25, breath), ...blocks(60, speech)]
  for (const options of [earlyWindow, {}]) {
    const output = await collect(normalizeAudioChunks(stream(input), options))
    assert.ok(output.slice(0, 25).every(({ samples }) => samples.every(sample => Math.abs(sample) <= Math.fround(breath))))
    assert.ok(output.slice(25).every(({ samples }) => samples.every(sample => Math.abs(sample) <= Math.fround(speech))))
    near(decibels(output.at(-1)!.samples[0]), -28.5)
  }
})

test('early release keeps adapting past 0.6 s and slews down as speech gets louder', async () => {
  const quiet = fromDb(-33)
  const loud = fromDb(-24)
  const input = [...blocks(30, quiet), ...blocks(20, 0), ...blocks(120, loud)]
  const output = await collect(normalizeAudioChunks(stream(input), earlyWindow))
  const gainDb = (index: number, sample: number) =>
    decibels(output[index].samples.at(sample)! / input[index].samples.at(sample)!)
  near(gainDb(29, -1), 4.5)
  for (let index = 50; index < 150; index++) {
    const priorGainDb = index === 50 ? gainDb(29, -1) : gainDb(index - 1, -1)
    const nextGainDb = gainDb(index, -1)
    assert.ok(nextGainDb <= priorGainDb + 1e-5 && nextGainDb >= priorGainDb - 0.40001)
    assert.ok(Math.abs(gainDb(index, 0) - priorGainDb) < 0.001)
  }
  assert.ok(decibels(Math.abs(output[149].samples.at(-1)!)) < -27)
  assert.deepEqual(output[150].samples, output.at(-1)!.samples)
})

test('early and full windows apply ±4.5 dB boundary trim and fade it over 1.2 s', async () => {
  const input = blocks(90, 0.04)
  for (const maxWindowSec of [0.5, 1.2]) {
    const options = maxWindowSec === 0.5 ? earlyWindow : { maxWindowSec, maxWindowChunks: 64 }
    const untrimmed = await collect(normalizeAudioChunks(stream(input), options))
    for (const [previousTailRms, limit] of [[0.14, 4.5], [0.006, -4.5]]) {
      let pulled = 0
      async function* counted() {
        for (const chunk of input) {
          pulled++
          yield chunk
        }
      }
      const source = normalizeAudioChunks(counted(), { ...options, previousTailRms })
      const first = await source.next()
      assert.ok(!first.done)
      assert.equal(pulled, maxWindowSec * 50)
      const output = [first.value, ...await collect(source)]
      const trimDb = (chunk: number, index: number) =>
        decibels(output[chunk].samples.at(index)! / untrimmed[chunk].samples.at(index)!)
      near(trimDb(0, 0), limit)
      near(trimDb(24, -1), limit)
      near(trimDb(54, -1), limit / 2)
      near(trimDb(84, -1), 0)
      assert.deepEqual(output.slice(85), untrimmed.slice(85))
    }
  }
})

test('the 2 dB boundary dead zone preserves PCM and trims only the excess', async () => {
  const input = blocks(40, 0.04)
  for (const options of [earlyWindow, {}]) {
    const untrimmed = await collect(normalizeAudioChunks(stream(input), options))
    const headRms = untrimmed[0].samples[0]
    for (const difference of [-3, -1.9, 1.9, 3]) {
      const output = await collect(normalizeAudioChunks(stream(input), {
        ...options, previousTailRms: headRms * fromDb(difference),
      }))
      if (Math.abs(difference) < 2) assert.deepEqual(output, untrimmed)
      else near(decibels(output[0].samples[0] / headRms), Math.sign(difference))
    }
  }
})

test('boundary trim stays within configured total gain limits throughout hold and fade', async () => {
  for (const { amplitude, previousTailRms, options, expectedDb } of [
    { amplitude: 0.012, previousTailRms: 0.14, options: { maxGainDb: 6 }, expectedDb: 6 },
    { amplitude: 0.15, previousTailRms: 0.005, options: { minGainDb: -6 }, expectedDb: -6 },
  ]) {
    const input = blocks(90, amplitude)
    const normalized = await collect(normalizeAudioChunks(stream(input), { ...earlyWindow, ...options, previousTailRms }))
    const expected = Math.fround(input[0].samples[0] * fromDb(expectedDb))
    assert.equal(normalized.length, input.length)
    for (const { samples } of normalized) assert.ok(samples.every(sample => Math.abs(sample) === expected))
  }
})

test('negative trim preserves an initial gain already below minGainDb because of the peak ceiling', async () => {
  const input = blocks(24, 0.04)
  input[0].samples[20] = 2
  const options = { ...earlyWindow, minGainDb: -6, ceilingDbfs: -7 }
  const baseGain = computeSentenceGain(0.04, 2, options)
  assert.ok(decibels(baseGain) < options.minGainDb)
  const limited = await collect(normalizeAudioChunks(stream(input), options))
  const trimmed = await collect(normalizeAudioChunks(stream(input), { ...options, previousTailRms: 0.001 }))
  assert.deepEqual(trimmed, limited)
  near(trimmed[0].samples[0], input[0].samples[0] * baseGain)
  assert.ok(trimmed[0].samples[20] <= fromDb(options.ceilingDbfs))
})

test('short EOF and upstream failure flush only the same boundary-corrected prefix', async () => {
  const input = blocks(25, 0.04)
  const options = { ...earlyWindow, previousTailRms: 0.14 }
  const timed = await collect(normalizeAudioChunks(stream(input), options))
  const prefix = input.slice(0, 24)
  const short = await collect(normalizeAudioChunks(stream(prefix), options))
  assert.deepEqual(short, timed.slice(0, 24))
  const untrimmed = await collect(normalizeAudioChunks(stream(prefix), earlyWindow))
  near(decibels(short[0].samples[0] / untrimmed[0].samples[0]), 4.5)

  const failure = new Error('upstream synthesis failed')
  async function* faulty() {
    yield* prefix
    throw failure
  }
  const output: AudioChunk[] = []
  await assert.rejects(async () => {
    for await (const chunk of normalizeAudioChunks(faulty(), options)) output.push(chunk)
  }, error => error === failure)
  assert.deepEqual(output, short)
})

test('tail RMS ignores non-finite samples and rejects invalid sample rates', () => {
  const clean = blocks(6, 0.125).map(item => item.samples)
  const mixed = clean.flatMap(samples => [samples, Float32Array.of(Number.NaN, Infinity, -Infinity)])
  assert.equal(measureTailSpeechRms(mixed, sampleRate), 0.125)
  for (const rate of [0, -100, Number.NaN, Infinity]) assert.equal(measureTailSpeechRms(mixed, rate), 0)
  assert.equal(measureTailSpeechRms([Float32Array.of(0.125, 0.125, 0.125, 0.125, 0.125)], 1), 0.125)
})

test('non-finite previous tails are ignored and very low rates still have a finite trim ramp', async () => {
  const input = blocks(30, 0.04)
  for (const options of [earlyWindow, {}]) {
    const expected = await collect(normalizeAudioChunks(stream(input), options))
    for (const previousTailRms of [0, Number.NaN, Infinity]) {
      const actual = await collect(normalizeAudioChunks(stream(input), { ...options, previousTailRms }))
      assert.deepEqual(actual, expected)
      assert.ok(actual.every(chunk => chunk.samples.every(Number.isFinite)))
    }
  }
  const veryLowRate = {
    samples: Float32Array.from({ length: 8 }, () => 0.04),
    sampleRate: 0.1 as AudioChunk['sampleRate'],
  }
  const lowRate = await collect(normalizeAudioChunks(stream([veryLowRate, veryLowRate]), {
    ...earlyWindow, previousTailRms: 0.14,
  }))
  assert.equal(lowRate.length, 2)
  assert.ok(lowRate.every(chunk => chunk.samples.every(Number.isFinite)))
})

test('segmented and adaptive playback skip synthesis for an already aborted signal', async () => {
  for (const segmentText of [true, false]) {
    const engine: SentenceEngine = {
      segmentText,
      productionRtf: 1,
      async *synthesize() { assert.fail('an aborted segment must not start synthesis') },
    }
    const pipeline = new TTSPipeline(engine, AbortSignal.abort(), () => {}, {
      ttsPlaybackMode: 'adaptive',
      ttsBufferMarginMs: 0,
    })
    assert.deepEqual(await collect(pipeline.run(stream([sentence(0)]))), [])
  }
})

test('adaptive playback skips synthesis when the signal is aborted at segment_start', async () => {
  const abort = new AbortController()
  const engine: SentenceEngine = {
    productionRtf: 1,
    async *synthesize() { assert.fail('cancellation before adaptive synthesis must skip the engine') },
  }
  const emit: Submit = event => { if (event.type === 'segment_start') abort.abort() }
  const pipeline = new TTSPipeline(engine, abort.signal, emit, {
    ttsPlaybackMode: 'adaptive',
    ttsBufferMarginMs: 0,
  })
  assert.deepEqual(await collect(pipeline.run(stream([sentence(0)]))), [])
})

test('stream and sentence surface fatal exits at EOF and between sentences without starting another synth', async () => {
  for (const ttsPlaybackMode of ['stream', 'sentence'] as const) {
    for (const between of [false, true]) {
      const caller = new AbortController()
      const events: string[] = []
      const exit = new Error('engine exit')
      let fail!: () => void
      const pipeline = new TTSPipeline({
        productionRtf: 1,
        async *synthesize(part, signal, _onFailure, onFatal) {
          assert.equal(part.index, 0)
          fail = () => {
            onFatal!(exit)
            assert.equal(signal.reason, exit)
          }
          yield block(0.04)
          if (!between) fail()
        },
      }, caller.signal, event => events.push(event.type), { ttsPlaybackMode, ttsBufferMarginMs: 0 })
      async function* input() {
        yield sentence(0)
        if (between) fail()
        yield sentence(1)
      }
      const output = pipeline.run(input())
      if (between || ttsPlaybackMode === 'stream') assert.equal((await output.next()).done, false)
      await assert.rejects(output.next(), error => error === exit)
      assert.deepEqual(events, between ? ['segment_start', 'sentence_end'] : ['segment_start'])
      assert.equal(caller.signal.aborted, false)
    }
  }
})

test('sentence rechecks fatal exits after each buffered block, with user cancellation taking priority', async () => {
  for (const [count, cancel] of [[2, false], [1, false], [2, true]] as const) {
    const caller = new AbortController()
    const events: string[] = []
    const exit = new Error('engine exit')
    let fail!: (error: Error) => void
    const pipeline = new TTSPipeline({
      productionRtf: 1,
      async *synthesize(_part, _signal, _onFailure, onFatal) {
        fail = onFatal!
        yield* blocks(count, 0.04)
      },
    }, caller.signal, event => events.push(event.type), { ttsPlaybackMode: 'sentence', ttsBufferMarginMs: 0 })
    const output = pipeline.run(stream([sentence(0)]))
    assert.equal((await output.next()).done, false)
    fail(exit)
    if (cancel) {
      caller.abort()
      assert.equal((await output.next()).done, true)
    } else await assert.rejects(output.next(), error => error === exit)
    assert.deepEqual(events, ['segment_start'])
  }
})

test('segmented playback releases index 0 at 0.5 s and buffers index 1 through the full chunk window', async () => {
  const received = [0, 0]
  const pipeline = new TTSPipeline({
    segmentText: true,
    productionRtf: 0.8,
    firstBufferSec: 3,
    async *synthesize(part) {
      for (let count = 1; count <= 65; count++) {
        yield block(0.04)
        if ([25, 63, 64].includes(count)) {
          await new Promise<void>(resolve => setImmediate(resolve))
          assert.equal(received[part.index], part.index === 0 || count === 64 ? count : 0)
        }
      }
    },
  }, new AbortController().signal, () => {}, {
    ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, cosyFirstBufferSeconds: 0.5,
  })
  for await (const chunk of pipeline.run(stream([sentence(0), sentence(1)]))) received[chunk.sentence.index]++
  assert.deepEqual(received, [65, 65])
})

for (const [first, next] of [[36, 36], [36, 20], [15, 10]]) test(
  `follow-up releases through a stalled read exactly once (${first} + ${next} blocks)`, { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stalled!: () => void, resume!: () => void
  const waiting = new Promise<void>(resolve => { stalled = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const pipeline = new TTSPipeline({
    segmentText: true, productionRtf: 0.8, firstBufferSec: 5,
    async *synthesize(part) {
      yield* blocks(part.index === 0 ? first : next, 0.04)
      if (part.index === 1) {
        stalled()
        await gate
        yield block(0.02)
      }
    },
  }, new AbortController().signal, () => {}, { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0 })
  const received: number[] = []
  const drain = (async () => {
    for await (const chunk of pipeline.run(stream([sentence(0), sentence(1)]))) received.push(chunk.sentence.index)
  })()
  await waiting
  await new Promise<void>(resolve => setImmediate(resolve))
  try {
    assert.deepEqual(received, first < 25 ? [] : Array(first).fill(0))
    t.mock.timers.tick(620)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(received, [...Array(first).fill(0), ...Array(next).fill(1)])
  } finally {
    resume()
    await drain
  }
  assert.deepEqual(received, [...Array(first).fill(0), ...Array(next + 1).fill(1)])
})

for (const first of [15, 30]) test('a partial follow-up window cannot amplify the next accent after ' + first + ' blocks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const pipeline = new TTSPipeline({
    segmentText: true, productionRtf: 0.8, firstBufferSec: 5,
    async *synthesize(part) {
      if (!part.index) return yield* blocks(first, fromDb(-19))
      yield* blocks(5, fromDb(-39))
      await gate
      yield* blocks(25, fromDb(-12))
    },
  }, new AbortController().signal, () => {}, { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0 })
  const output: Float32Array[] = []
  const drain = (async () => {
    for await (const chunk of pipeline.run(stream([sentence(0), sentence(1)]))) {
      if (chunk.sentence.index === 1) output.push(chunk.samples)
    }
  })()
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    t.mock.timers.tick(620)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(output.length, 5)
  } finally {
    resume()
    await drain
  }
  assert.equal(output.length, 30)
  assert.ok(output.slice(5).every(samples => samples.every(x => Math.abs(x) <= fromDb(-24.49))))
  assert.ok(output.slice(0, 5).every(samples => samples.every(x => Math.abs(x) <= Math.fround(fromDb(-39)))))
})

test('breaking during a deadline flush schedules upstream close without waiting on the blocked read', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  let closed = false
  async function* source() {
    try {
      yield* blocks(25, 0.04)
      await gate
      yield block(0.03)
    } finally {
      closed = true
    }
  }
  const output = normalizeAudioChunks(source(), { ...earlyWindow, releaseByMs: performance.now() + 500 })
  let exited = false
  const consume = (async () => {
    for await (const _ of output) break
    exited = true
  })()
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    t.mock.timers.tick(510)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(exited, true)
    assert.equal(closed, false)
  } finally {
    resume()
    await consume
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(closed, true)
})

test('non-finite release deadlines preserve the ordinary early window', async () => {
  const input = [...blocks(25, 0.012), ...blocks(25, 0.05)]
  const expected = await collect(normalizeAudioChunks(stream(input), earlyWindow))
  for (const releaseByMs of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(await collect(normalizeAudioChunks(stream(input), { ...earlyWindow, releaseByMs })), expected)
  }
})

test('overdue follow-up limits onset boost, preserves attenuation and leaves a completed window unchanged', async () => {
  const opts = { ...earlyWindow, maxWindowSec: 2, releaseByMs: 0 }
  for (const [db, gain] of [[-32.5, 1], [-39.9, 6.9], [-20, -8.5]]) {
    const input = blocks(25, fromDb(db))
    const output = await collect(normalizeAudioChunks(stream(input), opts))
    near(decibels(output[0].samples[0] / input[0].samples[0]), gain)
  }
  const audio = [...blocks(25, 0.012), ...blocks(85, 0.06)]
  const full = { maxWindowSec: 2, maxWindowChunks: 128, previousTailRms: 0.035 }
  assert.deepEqual(
    await collect(normalizeAudioChunks(stream(audio), { ...full, ...earlyWindow, releaseByMs: performance.now() + 5000 })),
    await collect(normalizeAudioChunks(stream(audio), full))
  )
})

test('segmented playback uses the previous tail for the same emotion, resets it on change, and passes raw PCM when disabled', async () => {
  const audio = [blocks(30, 0.012), blocks(30, 0.04), blocks(30, 0.04)]
  audio[0][0].samples[0] = 0.82 // A transient limits gain and leaves the voiced tail below target.
  const emotions = ['neutral', 'neutral', 'happy'] as const
  const normalized = await runSegments(audio, emotions)
  const [standalone] = await runSegments([audio[1]], ['neutral'])
  const corrected = normalized.find(chunk => chunk.sentence.index === 1)!
  near(decibels(corrected.samples[0] / standalone.samples[0]), -4.5)

  const changed = normalized.filter(chunk => chunk.sentence.index === 2).map(chunk => chunk.samples)
  const standaloneChanged = (await runSegments([audio[2]], ['happy'])).map(chunk => chunk.samples)
  assert.deepEqual(changed, standaloneChanged)

  const passthrough = await runSegments(audio, emotions, false)
  const original = audio.flat()
  assert.equal(passthrough.length, original.length)
  passthrough.forEach((chunk, index) => assert.equal(chunk.samples, original[index].samples))
})

test('segmented playback measures and limits the tail at the actual chunk rate', async () => {
  const rate = 24000
  const voicedTail = [...blocks(51, 0, rate), ...blocks(6, 0.012, rate)]
  voicedTail[0].samples[0] = 0.82
  const next = blocks(25, 0.04, rate)
  const [standalone] = await runSegments([next], ['neutral'])
  const output = await runSegments([voicedTail, next], ['neutral', 'neutral'])
  const corrected = output.find(chunk => chunk.sentence.index === 1)!
  near(decibels(corrected.samples[0] / standalone.samples[0]), -4.5)

  const silence = blocks(50, 0, rate)
  silence.at(-1)!.sampleRate = 0 as AudioChunk['sampleRate']
  const afterSilence = await runSegments([[...voicedTail, ...silence], next], ['neutral', 'neutral'])
  assert.deepEqual(afterSilence.find(chunk => chunk.sentence.index === 1)!.samples, standalone.samples)
})

test('accent detection and ducking include the fading positive boundary trim', async () => {
  const options = { ...earlyWindow, maxWindowSec: 3.5, releaseByMs: 0, previousTailRms: 0.14, minGainDb: -18, tameAccents: true }
  for (const db of [-25, -15]) {
    const accent = { sampleRate: audioFormat.sampleRate, samples: new Float32Array(sampleRate / 10).fill(fromDb(db)) }
    const input = [...blocks(25, fromDb(-32)), accent]
    const output = await collect(normalizeAudioChunks(stream(input), options))
    near(decibels(Math.abs(output[24].samples.at(-1)!)), -27)
    // 20 ms attack, during which the +4.5 dB correction fades by 0.075 dB.
    near(decibels(output[25].samples[sampleRate / 50 - 1]), -24.575)
    near(decibels(output[25].samples.at(-1)!), -24.875)
  }
})

test('buffered follow-up levels a quiet clause across a pause without boosting silence or the next clause', async () => {
  const weak = [...blocks(15, fromDb(-44)), ...blocks(15, fromDb(-35))]
  const rest = [...blocks(8, 0), ...blocks(25, fromDb(-24))]
  const options = { tameAccents: true, previousTailRms: fromDb(-28.5), maxWindowSec: 2, maxWindowChunks: 100 }
  const run = (input: AudioChunk[]) => collect(normalizeAudioChunks(stream(input), options))
  const output = await run([...weak, ...rest])
  assert.equal(output.length, weak.length + rest.length)
  assert.ok(decibels(output[0].samples[0]) > -36)
  assert.ok(output.slice(weak.length, weak.length + 8).every(c => c.samples.every(v => v === 0)))
  const baseline = await collect(normalizeAudioChunks(stream([...weak, ...rest]), { ...options, previousTailRms: 0 }))
  assert.deepEqual(output.slice(weak.length + 8), baseline.slice(weak.length + 8))
  const noise = blocks(30, fromDb(-48))
  const untreated = await run([...noise, ...rest])
  assert.ok(decibels(untreated[0].samples[0]) < -48)
})

test('adaptive speech lifts a weak restart after a pause without flattening the next accent', async () => {
  const regular = blocks(20, fromDb(-28.5))
  const pause = blocks(8, 0)
  const weak = blocks(15, fromDb(-35))
  const accent = blocks(5, fromDb(-22))
  const input = [...regular, ...pause, ...weak, ...accent]
  const baseline = await collect(normalizeAudioChunks(stream(input), {
    ...earlyWindow, maxWindowSec: 3.5, minGainDb: -18, tameAccents: true,
  }))
  const output = await runSegments([input], ['neutral'])
  assert.equal(output.length, input.length)
  assert.deepEqual(output.slice(0, 28).map(c => c.samples), input.slice(0, 28).map(c => c.samples))
  const lift = decibels(output[36].samples[0] / baseline[36].samples[0])
  assert.ok(lift > 3 && lift <= 4.5)
  assert.deepEqual(output[43].samples.slice(sampleRate * 0.003), baseline[43].samples.slice(sampleRate * 0.003))
  assert.deepEqual(output.slice(44).map(c => c.samples), baseline.slice(44).map(c => c.samples))
  const unchanged = await runSegments([input], ['neutral'], false)
  assert.deepEqual(unchanged.map(c => c.samples), input.map(c => c.samples))
})

test('a boosted weak opening reacts to the first 20 ms of a loud syllable', async () => {
  const input = [...blocks(25, fromDb(-35)), block(fromDb(-25))]
  const output = await collect(normalizeAudioChunks(stream(input), { ...earlyWindow, tameAccents: true }))
  near(decibels(Math.abs(output[24].samples.at(-1)!)), -28.5)
  near(decibels(Math.abs(output[25].samples.at(-1)!)), -24.5)
})

test('adaptive accent control catches late strong syllables without delaying or boosting quiet speech', async () => {
  const quiet = block(fromDb(-24))
  const loud = { ...quiet, samples: new Float32Array(sampleRate / 10).fill(fromDb(-9)) }
  const input = [...blocks(25, fromDb(-24)), loud, loud, ...blocks(10, 0)]
  const baseline = await collect(normalizeAudioChunks(stream(input), earlyWindow))
  const output = await runSegments([input], ['neutral'])
  assert.equal(output.length, input.length)
  const pcm = (items: readonly AudioChunk[]) => items.map(c => c.samples)
  assert.deepEqual(pcm(output.slice(0, 25)), pcm(baseline.slice(0, 25)))
  const attack = output[25].samples
  near(decibels(attack[0] / loud.samples[0]), -4.5, 0.01)
  near(decibels(attack[sampleRate / 50]), -24.5)
  assert.ok(decibels(attack.at(-1)!) < decibels(baseline[25].samples.at(-1)!) - 8)
  assert.ok(output.slice(27).every(chunk => chunk.samples.every(s => s === 0)))
  assert.deepEqual(pcm(await runSegments([input], ['neutral'], false)), pcm(input))
})
