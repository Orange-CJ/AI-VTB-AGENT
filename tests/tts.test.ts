import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { AudioChunk, Sentence } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'
import { CosyEngine, HalfBandUpsampler2x } from '../server/CosyEngine'
import {
  DEFAULT_EMOTION_GAIN_DB,
  DEFAULT_TARGET_RMS_DBFS,
  applyGainAndSoftClip,
  computeSentenceGain,
  measureGatedRms,
  normalizeAudioChunks,
  normalizeAudioChunksCausal,
  normalizePcmSamples,
} from '../server/LoudnessNormalizer'
import { trimAndEncodeWav } from '../tools/generate-fillers'
import type { SentenceEngine } from '../server/types'
import { makeDummyConfig } from './fixtures'

test('TTSPipeline segmented & adaptive do not deadlock when tiny chunks saturate queue', async () => {
  const makeTinyEngine = (segmentText: boolean, totalChunks: number): SentenceEngine => ({
    productionRtf: 1.5,
    segmentText,
    firstBufferSec: 5,
    async *synthesize(_sentence: Sentence, signal: AbortSignal): AsyncGenerator<AudioChunk> {
      for (let i = 0; i < totalChunks; i++) {
        if (signal.aborted) return
        yield { samples: new Float32Array(48), sampleRate: 48000 }
      }
    },
  })

  for (const [segmentText, chunks] of [
    [true, 220],
    [false, 260],
  ] as const) {
    const ac = new AbortController()
    const reasons: string[] = []
    const pipeline = new TTSPipeline(
      makeTinyEngine(segmentText, chunks),
      ac.signal,
      () => {},
      { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0 },
      e => {
        if (e.type === 'buffer_open' && typeof e.reason === 'string') reasons.push(e.reason)
      }
    )
    const input = async function* (): AsyncGenerator<Sentence> {
      yield { id: `test-${segmentText}`, index: 0, text: '测试超小分片不死锁。', emotion: 'neutral' }
    }
    let received = 0
    for await (const _chunk of pipeline.run(input())) received++
    assert.equal(received, chunks)
    assert.ok(reasons.includes('queue-full'))
  }
})

const segmentedPlayback = {
  ttsPlaybackMode: 'adaptive',
  ttsBufferMarginMs: 0,
  ttsLoudnessNormalize: false,
} as const

test('short adaptive openers do not inherit a five-second duration from the buffer cap', async () => {
  const targets: number[] = []
  for (const text of ['橙子，听得到我说话吗？', '这是一个用来验证慢速合成时仍会自动加大安全缓冲的较长句子。']) {
    const pipeline = new TTSPipeline({
      segmentText: true,
      productionRtf: 1.14,
      firstBufferSec: 5,
      async *synthesize() {
        for (let i = 0; i < 20; i++) yield { samples: new Float32Array(4800), sampleRate: 48000 }
      },
    }, new AbortController().signal, () => {}, { ...segmentedPlayback, ttsBufferMarginMs: 70 }, event => {
      if (event.type === 'buffer_open') targets.push(Number(event.requiredSec))
    })
    async function* input(): AsyncGenerator<Sentence> {
      yield { id: 'warm', index: 0, emotion: 'neutral', text }
    }
    let length = 0
    for await (const chunk of pipeline.run(input())) length += chunk.samples.length
    assert.equal(length, 96000)
  }
  assert.equal(targets.length, 2)
  assert.ok(Math.abs(targets[0] - 0.57) < 1e-6)
  assert.ok(targets[1] > 1)
})

test('TTSPipeline does not report a completed buffer when aborted before opening', async () => {
  const abort = new AbortController()
  const observed: Record<string, unknown>[] = []
  const pipeline = new TTSPipeline({
    segmentText: true,
    productionRtf: 1,
    firstBufferSec: 1,
    async *synthesize() {
      yield { samples: new Float32Array(2400), sampleRate: 48000 }
      abort.abort()
    },
  }, abort.signal, () => {}, segmentedPlayback, event => observed.push(event))
  async function* input(): AsyncGenerator<Sentence> {
    yield { id: 'abort', index: 0, text: '先说第一句话。', emotion: 'neutral' }
  }
  for await (const _chunk of pipeline.run(input())) assert.fail('aborted buffer emitted PCM')
  assert.equal(observed.some(event => event.type === 'buffer_open'), false)
})

test('adaptive synthesis separates a long Mandarin continuation without dropping text or splitting an interjection', async () => {
  const head = '这是本地验收的语音。'
  const rest = '今天的海风吹过蓝色风筝，录音里可以听见这段完整的话。'
  for (const expected of [
    [head, rest], ['“' + head + '”', rest], [head.slice(0, -1) + '.', rest.slice(0, -1)],
    ['先说第一句吧。', '再说第二句吧。', rest], ['先说第一句吧。', '好呀！' + rest],
    ['好呀！' + rest], ['现在版本是3.14，' + rest], ['这是本地验收的语音...' + rest],
  ]) {
    const calls: Sentence[] = []
    const input = { id: 'speech', index: 0, text: expected.join(''), emotion: 'happy' as const }
    const pipeline = new TTSPipeline({
      segmentText: true, productionRtf: 0.7,
      async *synthesize(sentence) {
        calls.push(sentence)
        yield { samples: new Float32Array(4800), sampleRate: 48000 }
      },
    }, new AbortController().signal, () => {}, segmentedPlayback)
    for await (const _ of pipeline.run((async function* () { yield input })())) {}
    assert.deepEqual(calls, expected.map((text, index) => ({ ...input, index, text })))
  }
})

test('TTSPipeline splits a 70-character direct input at its sentence boundary', async () => {
  const paragraphs = [
    '今天演示面板先读一段稍微长一点的文字，用来看看语音在句号附近怎么分段。',
    '接下来我们继续读第二句话，听一下后半段有没有丢字或者重复播放的情况呢。',
  ]
  const text = paragraphs.join('')
  assert.equal(Array.from(text).length, 70)
  const calls: string[] = []
  const pipeline = new TTSPipeline({
    segmentText: true,
    productionRtf: 0.3,
    async *synthesize(sentence) {
      calls.push(sentence.text)
      yield { samples: new Float32Array(2400), sampleRate: 48000 }
    },
  }, new AbortController().signal, () => {}, segmentedPlayback)
  async function* input(): AsyncGenerator<Sentence> {
    yield { id: 'demo', index: 0, text, emotion: 'neutral' }
  }
  for await (const _chunk of pipeline.run(input())) {
    // Drain PCM.
  }
  assert.deepEqual(calls, paragraphs)
})

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { promise, open }
}

test('short adaptive opener reserves time only for a missing continuation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => 1000)
  const continuation = gate(), pulled = gate()
  const pipeline = new TTSPipeline({
    segmentText: true, productionRtf: 0.8, firstBufferSec: 5, firstGroupSec: 0.72, firstGroupIntervalMs: 400,
    async *synthesize() {
      yield { samples: new Float32Array(34536), sampleRate: 48000 }
      pulled.open()
    },
  }, new AbortController().signal, () => {}, segmentedPlayback)
  async function* input(): AsyncGenerator<Sentence> {
    yield { id: 'slow', index: 0, emotion: 'neutral', text: '我只看到这一帧，' }
    await continuation.promise
    yield { id: 'slow', index: 1, emotion: 'neutral', text: '刚才变了啥还真说不准。' }
  }
  const heard: number[] = []
  const drain = (async () => {
    for await (const chunk of pipeline.run(input())) heard.push(chunk.sentence.index)
  })()
  await pulled.promise
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(259)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(heard, [])
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(heard, [0])
  continuation.open()
  await drain
  assert.deepEqual(heard, [0, 1])
})

test('adaptive start keeps pulling the first Cosy group while protecting its last device callback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => 1000)
  for (const [interval, hold, projected, generationMs] of [
    [undefined, 60], [710, 50], [600, 0], [950, 100],
    [undefined, 60, undefined, 660], [undefined, 80, undefined, 680], [undefined, 140, undefined, 710],
    [635, 85, 705, 647], [680, 140, 778, 714],
    [625, 100, 750], [625, 100, 820], [625, 0, 665], [625, 46, 666], [625, 77, 697],
    [743, 83, 778], [730, 70, 610],
    [750, 130, 777, 697], [750, 90, 777, 680], [720, 140, 777, 697], [750, 130, 777, 721],
    [undefined, 192, undefined, 792], [800, 140, 780, 730], [710, null, 960, 1200],
    [745, 176, 836, 801], [800, 445, 960, 1000],
  ] as const) {
    const pulled = gate()
    const next = gate()
    const pipeline = new TTSPipeline({
      segmentText: true, productionRtf: 0.8, firstBufferSec: 5, firstGroupSec: 0.72, firstGroupIntervalMs: interval,
      firstGroupTiming: { generationMs: generationMs ?? 600, projectedIntervalMs: projected },
      async *synthesize() {
        // 17,280 native samples, minus 12 held by the 2x FIR until the next group.
        for (const n of [4776, 4800, 4800, 4800, 4800, 4800, 4800, 960])
          yield { samples: new Float32Array(n), sampleRate: 48000 }
        pulled.open()
        await next.promise
        yield { samples: new Float32Array(4800), sampleRate: 48000 }
      },
    }, new AbortController().signal, () => {}, segmentedPlayback)
    async function* input(): AsyncGenerator<Sentence> {
      yield { id: 'onset', index: 0, emotion: 'neutral', text: '先说第一句话。' }
    }
    let samples = 0
    const drain = (async () => {
      for await (const chunk of pipeline.run(input())) samples += chunk.samples.length
    })()
    await pulled.promise
    if (hold === null) {
      // An overloaded worker falls back to sample pre-roll. Expiring the usual
      // timer must not release the first group, but a short completed job must.
      t.mock.timers.tick(5000)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(samples, 0)
    } else if (hold > 0) {
      t.mock.timers.tick(hold - 1)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(samples, 0)
      t.mock.timers.tick(1)
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(samples, hold === null ? 0 : 34536)
    next.open()
    await drain
    assert.equal(samples, 39336)
  }
})

test('TTSPipeline coalesces buffered sentences within the same turn, emotion, and 48-character limit', { timeout: 2000 }, async t => {
  const opener: Sentence = { id: 'turn', index: 0, emotion: 'neutral', text: '先说第一句话。' }
  const short: Sentence = { ...opener, index: 1, text: '接着聊这个。' }
  const tail: Sentence = { ...opener, index: 2, text: '然后说下一件事。' }
  const long = { ...short, text: '甲'.repeat(22) + '🙂。' }
  const longTail = { ...tail, text: '乙'.repeat(23) + '。' }

  for (const [name, second, third, merge] of [
    ['buffered short sentences', short, tail, true],
    ['exactly 48 code points', long, longTail, true],
    ['different emotions', short, { ...tail, emotion: 'happy' }, false],
    ['different turns', short, { ...tail, id: 'another-turn' }, false],
    ['more than 48 code points', { ...long, text: '甲' + long.text }, longTail, false],
  ] as const) {
    await t.test(name, async () => {
      const firstStarted = gate()
      const finishFirst = gate()
      const laterQueued = gate()
      const calls: Sentence[] = []
      const events: Array<[string, number, string]> = []
      const openReasons: unknown[] = []
      const pipeline = new TTSPipeline(
        {
          segmentText: true,
          productionRtf: 0.3,
          firstBufferSec: 0.5,
          async *synthesize(sentence) {
            calls.push(sentence)
            if (sentence.index === 0) firstStarted.open()
            yield { samples: new Float32Array(24000), sampleRate: 48000 }
            if (sentence.index === 0) await finishFirst.promise
          },
        },
        new AbortController().signal,
        event => {
          if (event.type === 'segment_start' || event.type === 'sentence_end')
            events.push([event.type, event.index, event.text])
        },
        segmentedPlayback,
        event => { if (event.type === 'buffer_open') openReasons.push(event.reason) }
      )
      async function* input(): AsyncGenerator<Sentence> {
        yield opener
        await firstStarted.promise
        yield second
        yield third
        laterQueued.open()
      }
      const output = pipeline.run(input())
      const first = await output.next()
      try {
        assert.ok(!first.done)
        assert.deepEqual(first.value.sentence, opener)
        assert.deepEqual(calls, [opener])
        assert.deepEqual(openReasons, ['target'])
        await laterQueued.promise
      } finally {
        finishFirst.open()
      }
      for await (const _chunk of output) {
        // Drain PCM and playback events.
      }
      const expected = merge ? [opener, { ...second, text: second.text + third.text }] : [opener, second, third]
      assert.deepEqual(calls, expected)
      assert.deepEqual(events, expected.flatMap(({ index, text }) => [
        ['segment_start', index, text],
        ['sentence_end', index, text],
      ]))
    })
  }
})

test('TTSPipeline starts the next sentence while a future sentence is still pending', { timeout: 2000 }, async () => {
  const secondStarted = gate()
  const allowThird = gate()
  const calls: string[] = []
  const texts = ['先说第一句话。', '接着聊这个。', '然后说下一件事。']
  const pipeline = new TTSPipeline(
    {
      segmentText: true,
      productionRtf: 0.3,
      async *synthesize(sentence) {
        calls.push(sentence.text)
        if (sentence.index === 1) secondStarted.open()
        yield { samples: new Float32Array(2400), sampleRate: 48000 }
      },
    },
    new AbortController().signal,
    () => {},
    segmentedPlayback
  )
  async function* input(): AsyncGenerator<Sentence> {
    for (const [index, text] of texts.entries()) {
      if (index === 2) await allowThird.promise
      yield { id: 'turn', index, emotion: 'neutral', text }
    }
  }
  const consume = (async () => {
    for await (const _chunk of pipeline.run(input())) {
      // Drain PCM.
    }
  })()
  await secondStarted.promise
  assert.deepEqual(calls, texts.slice(0, 2))
  allowThird.open()
  await consume
  assert.deepEqual(calls, texts)
})

test('TTSPipeline closes stalled intake on abort or early return', { timeout: 2000 }, async () => {
  for (const stop of ['abort', 'return'] as const) {
    const abort = new AbortController()
    const stalled = gate()
    let closed = 0
    const input: AsyncIterable<Sentence> = {
      [Symbol.asyncIterator]() {
        let first = true
        return {
          async next() {
            if (stop === 'return' && first) {
              first = false
              return { done: false, value: { id: 'turn', index: 0, emotion: 'neutral', text: '先说第一句话。' } }
            }
            stalled.open()
            return new Promise<IteratorResult<Sentence>>(() => {})
          },
          async return() {
            closed++
            if (stop === 'abort') return new Promise<IteratorResult<Sentence>>(() => {})
            throw new Error('upstream return failed')
          },
        }
      },
    }
    const pipeline = new TTSPipeline(
      {
        segmentText: true,
        productionRtf: 0.3,
        async *synthesize() {
          assert.equal(stop, 'return')
          yield { samples: new Float32Array(2400), sampleRate: 48000 }
        },
      },
      abort.signal,
      () => {},
      segmentedPlayback
    )
    const output = pipeline.run(input)
    const first = output.next()
    await stalled.promise
    if (stop === 'abort') {
      abort.abort()
      assert.equal((await first).done, true)
    } else {
      assert.equal((await first).done, false)
      assert.equal((await output.return(undefined)).done, true)
    }
    assert.equal(closed, 1)
  }
})

test('TTSPipeline propagates an intake failure', async () => {
  const failure = new Error('upstream next failed')
  async function* input(): AsyncGenerator<Sentence> {
    throw failure
  }
  const pipeline = new TTSPipeline(
    {
      segmentText: true,
      productionRtf: 0.3,
      async *synthesize() { assert.fail('synthesis started after intake failed') },
    },
    new AbortController().signal,
    () => {},
    segmentedPlayback
  )
  await assert.rejects(pipeline.run(input()).next(), error => error === failure)
})

test('HalfBandUpsampler2x preserves exact 2x length, unity DC gain, and >80 dB image rejection', () => {
  // 1. Exact 2x length for short (<12 samples) and multi-chunk inputs
  for (const len of [1, 5, 12, 13, 100, 2400]) {
    const up = new HalfBandUpsampler2x()
    const src = new Float32Array(len).fill(1.0)
    const a = up.process(src)
    const b = up.flush()
    assert.equal(a.length + b.length, len * 2, `length mismatch for input=${len}`)
  }

  // 2. Unity DC gain in steady state
  {
    const up = new HalfBandUpsampler2x()
    const src = new Float32Array(256).fill(0.75)
    const out = up.process(src)
    for (let i = 64; i < out.length; i++) {
      assert.ok(Math.abs(out[i] - 0.75) < 1e-6, `DC mismatch at ${i}: ${out[i]}`)
    }
  }

  // 3. Passband preservation (4 kHz) & stopband image rejection (20 kHz = 24k - 4k image)
  {
    const up = new HalfBandUpsampler2x()
    const N = 2048
    const f0 = 4000
    const src = new Float32Array(N)
    for (let n = 0; n < N; n++) src[n] = Math.sin((2 * Math.PI * f0 * n) / 24000)
    const full = new Float32Array(N * 2)
    const body = up.process(src)
    const tail = up.flush()
    full.set(body, 0)
    full.set(tail, body.length)

    // Measure DFT magnitude at fundamental (4 kHz) vs mirrored image (20 kHz) over steady interior
    const start = 256,
      winLen = 2048
    const dftMag = (freqHz: number): number => {
      let re = 0,
        im = 0
      for (let k = 0; k < winLen; k++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (winLen - 1)) // Hann window
        const s = full[start + k] * w
        const phase = (2 * Math.PI * freqHz * k) / 48000
        re += s * Math.cos(phase)
        im -= s * Math.sin(phase)
      }
      return Math.hypot(re, im)
    }
    const signalMag = dftMag(4000)
    const imageMag = dftMag(20000)
    const rejectionDb = 20 * Math.log10(signalMag / Math.max(imageMag, 1e-12))
    assert.ok(rejectionDb > 80, `Expected >80 dB image rejection at 20 kHz, got ${rejectionDb.toFixed(1)} dB`)
  }
})

test('trimAndEncodeWav trims silence and outputs valid 48 kHz mono PCM16 WAV', () => {
  // 0.2s silence + 0.1s tone + 0.2s silence = 0.5s (24000 samples)
  const src = new Float32Array(24000)
  for (let i = 9600; i < 14400; i++) src[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000)
  const wav = trimAndEncodeWav(src, 48000)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(20), 1) // PCM
  assert.equal(wav.readUInt16LE(22), 1) // mono
  assert.equal(wav.readUInt32LE(24), 48000) // 48 kHz
  assert.equal(wav.readUInt16LE(34), 16) // 16-bit
  const sampleCount = wav.readUInt32LE(40) / 2
  // Trimmed to ~0.1s tone + 2 * 0.02s padding = ~6720 samples (much shorter than 24000)
  assert.ok(sampleCount >= 4800 && sampleCount <= 7200, `Unexpected trimmed length: ${sampleCount}`)
  // Edge fade guarantees first sample is 0 (no click)
  assert.equal(wav.readInt16LE(44), 0)
})

test('CosyEngine skips single-sentence error (tts_sentence) and continues synthesizing next sentence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cosy-skip-'))
  const scriptPath = join(dir, 'fake-cosy.mjs')
  const scriptSource = [
    "import { createInterface } from 'node:readline'",
    "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1 }))",
    'const rl = createInterface({ input: process.stdin })',
    'for await (const line of rl) {',
    '  const msg = JSON.parse(line)',
    "  if (msg.type === 'synth') {",
    '    if (msg.index === 0) {',
    "      console.log(JSON.stringify({ type: 'error', id: msg.id, index: msg.index, message: 'bad sentence' }))",
    '    } else {',
    '      const pcm = Buffer.alloc(16 * 4)',
    '      for (let i = 0; i < 16; i++) pcm.writeFloatLE(0.25, i * 4)',
    "      console.log(JSON.stringify({ type: 'pcm', id: msg.id, index: msg.index, sampleCount: 16, data: pcm.toString('base64') }))",
    "      console.log(JSON.stringify({ type: 'end', id: msg.id, index: msg.index, samples: 16, activeGenerationMs: 10 }))",
    '    }',
    '  }',
    '}',
  ].join('\n')
  await writeFile(scriptPath, scriptSource, 'utf8')
  const sha = createHash('sha256').update(scriptSource, 'utf8').digest('hex')

  const metrics = new Metrics()
  const engine = new CosyEngine(
    makeDummyConfig({ ttsExecutable: process.execPath, ttsModel: scriptPath, ttsSha256: sha }),
    metrics
  )
  try {
    await engine.start()
    const deadline = Date.now() + 3000
    while (!engine.ready && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.equal(engine.ready, true)

    const ac = new AbortController()
    // Invalid native JSON must fail this sentence without ever dispatching it.
    const pid = engine.pid
    for (const text of ['孤\ud800', '\udfff', '字'.repeat(22000)]) {
      const failures: string[] = []
      const malformed = { id: 'turn-1', index: 2, text, emotion: 'neutral' as const }
      for await (const _ of engine.synthesize(malformed, ac.signal, kind => failures.push(kind))) {
        assert.fail('invalid native command reached the worker')
      }
      assert.deepEqual(failures, ['failed'])
      assert.ok(engine.ready && engine.pid === pid)
    }
    const pipeline = new TTSPipeline(engine, ac.signal, () => {}, {
      ttsPlaybackMode: 'adaptive',
      ttsBufferMarginMs: 0,
    })
    const input = async function* (): AsyncGenerator<Sentence> {
      yield { id: 'turn-1', index: 0, text: '第一句会失败需要跳过。', emotion: 'neutral' }
      yield { id: 'turn-1', index: 1, text: '第二句𠀀正常输出。', emotion: 'neutral' }
    }
    const receivedIndices: number[] = []
    for await (const chunk of pipeline.run(input())) {
      receivedIndices.push(chunk.sentence.index)
    }
    assert.ok(metrics.faults.has('tts_sentence'), 'Expected tts_sentence fault recorded')
    assert.equal(metrics.counters.get('tts_sentence'), 4)
    assert.ok(receivedIndices.includes(1), `Expected sentence 1 PCM after skipping sentence 0, got ${receivedIndices}`)
  } finally {
    await engine.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CosyEngine caches unchanged model across restart and rejects same-size replacement with restored mtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cosy-cache-'))
  const model = join(dir, 'model.mjs')
  const source = "console.log(JSON.stringify({type:'ready',sampleRate:24000,channels:1}));process.stdin.resume()\n"
  await writeFile(model, source)
  const originalTime = new Date('2026-01-01T00:00:00Z')
  await utimes(model, originalTime, originalTime)
  const config = makeDummyConfig({ ttsModel: model, ttsSha256: createHash('sha256').update(source).digest('hex') })
  const verified: Record<string, unknown>[] = []
  const engine = new CosyEngine(config, new Metrics(), e => { if (e.type === 'model_verified') verified.push(e) })
  const waitReady = async (count: number) => {
    const until = Date.now() + 4000
    while ((verified.length < count || !engine.ready) && Date.now() < until) await new Promise(r => setTimeout(r, 20))
    assert.equal(verified.length, count)
    assert.equal(engine.ready, true)
  }
  try {
    await engine.start()
    await waitReady(1)
    assert.equal(verified[0].cached, false)
    ;(engine as any).worker.child.kill()
    await waitReady(2)
    assert.equal(verified[1].cached, true)
    await engine.close()
    // Restart the closed worker with the same engine's verification cache.
    ;(engine as any).stopped = false
    const metadata = await stat(model)
    const originalMtimeNs = (await stat(model, { bigint: true })).mtimeNs
    await writeFile(model, source.replace('resume()', 'pause( )'))
    await utimes(model, metadata.atime, metadata.mtime)
    assert.equal((await stat(model)).size, metadata.size)
    assert.equal((await stat(model, { bigint: true })).mtimeNs, originalMtimeNs)
    await assert.rejects(engine.start(), /SHA-256 mismatch/)
  } finally {
    await engine.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CosyEngine serializes worker close (>450ms) before restart without prototype patching', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cosy-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lifecycleLog = join(dir, 'lifecycle.log')
  const countFile = join(dir, 'count.txt')
  const workerScript = join(dir, 'fake-worker.mjs')
  const source = [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
    'const logPath = process.env.LIFECYCLE_LOG',
    'const countPath = process.env.COUNT_FILE',
    'const n = existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) + 1 : 1',
    'writeFileSync(countPath, String(n))',
    'appendFileSync(logPath, `start:${process.pid}:${Date.now()}\\n`)',
    "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1 }))",
    'if (n === 1) {',
    "  console.log('not-json')",
    "  process.stdin.on('end', () => {",
    '    setTimeout(() => {',
    '      appendFileSync(logPath, `exit:${process.pid}:${Date.now()}\\n`)',
    '      process.exit(0)',
    '    }, 450)',
    '  })',
    '}',
    'process.stdin.resume()',
  ].join('\n')
  await writeFile(workerScript, source, 'utf8')
  const sha = createHash('sha256').update(source).digest('hex')

  const prevLog = process.env.LIFECYCLE_LOG
  const prevCount = process.env.COUNT_FILE
  process.env.LIFECYCLE_LOG = lifecycleLog
  process.env.COUNT_FILE = countFile
  t.after(() => {
    if (prevLog === undefined) delete process.env.LIFECYCLE_LOG
    else process.env.LIFECYCLE_LOG = prevLog
    if (prevCount === undefined) delete process.env.COUNT_FILE
    else process.env.COUNT_FILE = prevCount
  })

  const engine = new CosyEngine(
    makeDummyConfig({ ttsModel: workerScript, ttsSha256: sha, ttsExecutable: process.execPath }),
    new Metrics()
  )
  t.after(() => engine.close())

  await engine.start()
  const waitLines = async (count: number) => {
    const until = Date.now() + 4000
    while (Date.now() < until) {
      try {
        const lines = (await readFile(lifecycleLog, 'utf8')).trim().split('\n').filter(Boolean)
        if (lines.length >= count) return lines
      } catch {}
      await new Promise(r => setTimeout(r, 20))
    }
    throw new Error('timeout waiting for lifecycle lines')
  }
  const lines = await waitLines(3)
  await engine.close()

  const [s1, e1, s2] = lines.map(line => {
    const [kind, pid, ts] = line.split(':')
    return { kind, pid, ts: Number(ts) }
  })
  assert.equal(s1.kind, 'start')
  assert.equal(e1.kind, 'exit')
  assert.equal(s1.pid, e1.pid)
  assert.equal(s2.kind, 'start')
  assert.notEqual(s2.pid, s1.pid)
  assert.ok(e1.ts - s1.ts >= 400, `Expected slow exit >=400ms, got ${e1.ts - s1.ts}ms`)
  assert.ok(s2.ts >= e1.ts + 200, `Expected restart after exit + backoff, got ${s2.ts - e1.ts}ms`)
})

test('CosyEngine coalesces concurrent start() calls and cancels armed restart timer on close()', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cosy-coalesce-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lifecycleLog = join(dir, 'lifecycle.log')
  const workerScript = join(dir, 'worker.mjs')
  const source = [
    "import { appendFileSync } from 'node:fs'",
    'const logPath = process.env.LIFECYCLE_LOG',
    'appendFileSync(logPath, `start:${process.pid}\\n`)',
    "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1 }))",
    "if (process.env.EXIT_AFTER_READY === '1') {",
    '  setTimeout(() => {',
    '    appendFileSync(logPath, `exit:${process.pid}\\n`)',
    '    process.exit(1)',
    '  }, 30)',
    '}',
    'process.stdin.resume()',
  ].join('\n')
  await writeFile(workerScript, source, 'utf8')
  const sha = createHash('sha256').update(source).digest('hex')

  const prevLog = process.env.LIFECYCLE_LOG
  const prevExit = process.env.EXIT_AFTER_READY
  process.env.LIFECYCLE_LOG = lifecycleLog
  delete process.env.EXIT_AFTER_READY
  t.after(() => {
    if (prevLog === undefined) delete process.env.LIFECYCLE_LOG
    else process.env.LIFECYCLE_LOG = prevLog
    if (prevExit === undefined) delete process.env.EXIT_AFTER_READY
    else process.env.EXIT_AFTER_READY = prevExit
  })

  // 1. Concurrent start() spawns exactly one worker and close() leaves zero alive.
  const engine1 = new CosyEngine(
    makeDummyConfig({ ttsModel: workerScript, ttsSha256: sha, ttsExecutable: process.execPath }),
    new Metrics()
  )
  await Promise.all([engine1.start(), engine1.start()])
  const untilReady = Date.now() + 3000
  while (!engine1.ready && Date.now() < untilReady) await new Promise(r => setTimeout(r, 20))
  assert.equal(engine1.ready, true)
  const spawnedLines = (await readFile(lifecycleLog, 'utf8')).trim().split('\n')
  assert.equal(spawnedLines.length, 1)
  const pid = Number(spawnedLines[0].split(':')[1])
  await engine1.close()
  assert.throws(() => process.kill(pid, 0), /ESRCH|EPERM/u)

  // 2. close() after worker exits cancels the armed 250ms restart timer.
  await writeFile(lifecycleLog, '')
  process.env.EXIT_AFTER_READY = '1'
  const engine2 = new CosyEngine(
    makeDummyConfig({ ttsModel: workerScript, ttsSha256: sha, ttsExecutable: process.execPath }),
    new Metrics()
  )
  await engine2.start()
  const untilExited = Date.now() + 3000
  while (Date.now() < untilExited) {
    const lines = (await readFile(lifecycleLog, 'utf8')).trim().split('\n').filter(Boolean)
    if (lines.length >= 2) break
    await new Promise(r => setTimeout(r, 15))
  }
  await new Promise(r => setTimeout(r, 60))
  await engine2.close()
  await new Promise(r => setTimeout(r, 400))
  const finalLines = (await readFile(lifecycleLog, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(finalLines.length, 2, `Expected no restart after close(), got ${finalLines}`)
})

test('CosyEngine manual start() waits for closingWorkers exit barrier before spawning replacement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cosy-manual-barrier-'))
  const lifecycleLog = join(dir, 'lifecycle.log')
  const countFile = join(dir, 'count.txt')
  const workerScript = join(dir, 'slow-exit-worker.mjs')
  const source = [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
    'const logPath = process.env.LIFECYCLE_LOG',
    'const countPath = process.env.COUNT_FILE',
    'const n = existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) + 1 : 1',
    'writeFileSync(countPath, String(n))',
    'appendFileSync(logPath, `start:${process.pid}:${Date.now()}\\n`)',
    "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1 }))",
    'if (n === 1) {',
    "  console.log('not-json')",
    "  process.stdin.on('end', () => {",
    '    setTimeout(() => {',
    '      appendFileSync(logPath, `exit:${process.pid}:${Date.now()}\\n`)',
    '      process.exit(0)',
    '    }, 500)',
    '  })',
    '}',
    'process.stdin.resume()',
  ].join('\n')
  await writeFile(workerScript, source, 'utf8')
  const sha = createHash('sha256').update(source).digest('hex')

  const prevLog = process.env.LIFECYCLE_LOG
  const prevCount = process.env.COUNT_FILE
  process.env.LIFECYCLE_LOG = lifecycleLog
  process.env.COUNT_FILE = countFile
  const engine = new CosyEngine(
    makeDummyConfig({ ttsModel: workerScript, ttsSha256: sha, ttsExecutable: process.execPath }),
    new Metrics()
  )
  t.after(async () => {
    await engine.close()
    if (prevLog === undefined) delete process.env.LIFECYCLE_LOG
    else process.env.LIFECYCLE_LOG = prevLog
    if (prevCount === undefined) delete process.env.COUNT_FILE
    else process.env.COUNT_FILE = prevCount
    await rm(dir, { recursive: true, force: true })
  })
  await engine.start()

  const untilClosing = Date.now() + 3000
  while (((engine as any).worker !== null || (engine as any).closingWorkers.size !== 1) && Date.now() < untilClosing) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal((engine as any).worker, null)
  assert.equal((engine as any).closingWorkers.size, 1)

  // Call start() manually right while worker 1 is still shutting down
  await engine.start()
  const untilSecondReady = Date.now() + 3000
  while (!engine.ready && Date.now() < untilSecondReady) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(engine.ready, true)
  const lines = (await readFile(lifecycleLog, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(lines.length, 3)
  const [s1, e1, s2] = lines.map(line => {
    const [kind, pid, ts] = line.split(':')
    return { kind, pid, ts: Number(ts) }
  })
  assert.equal(s1.kind, 'start')
  assert.equal(e1.kind, 'exit')
  assert.equal(s1.pid, e1.pid)
  assert.equal(s2.kind, 'start')
  assert.notEqual(s2.pid, s1.pid)
  assert.ok(s2.ts >= e1.ts, `Expected manual start after exit (${e1.ts}), got ${s2.ts}`)
})

test('LoudnessNormalizer measures speech-gated RMS, preserves silence floor, and soft-limits peaks', () => {
  const sampleRate = 48000
  const toDbfs = (rms: number) => 20 * Math.log10(Math.max(rms, 1e-12))

  // 1. Quiet speech (-35 dBFS tone, amp = 0.025) interleaved with pauses and floor noise
  const speech = new Float32Array(sampleRate * 2.5)
  for (let i = 0; i < speech.length; i++) {
    const t = i / sampleRate
    const isPause = t < 0.4 || (t >= 1.1 && t < 1.5)
    speech[i] = isPause ? 0.0002 * Math.sin(2 * Math.PI * 100 * t) : 0.025 * Math.sin(2 * Math.PI * 240 * t)
  }
  const normalized = normalizePcmSamples(speech, sampleRate, {
    targetDbfs: DEFAULT_TARGET_RMS_DBFS,
    gainOffsetDb: 0,
  })
  const { gatedRms: outRms, peak: outPeak } = measureGatedRms([normalized], sampleRate)
  assert.ok(
    Math.abs(toDbfs(outRms) - DEFAULT_TARGET_RMS_DBFS) < 0.2,
    `Expected normalized RMS near ${DEFAULT_TARGET_RMS_DBFS} dBFS, got ${toDbfs(outRms).toFixed(2)} dBFS`
  )
  assert.ok(outPeak < 10 ** (-1.0 / 20))
  // Silence section remains negligible and well below Mouth noiseFloor (0.01)
  assert.ok(Math.abs(normalized[1000]) < 0.001)

  // 2. Sub-gate background noise / silence retains unity gain (unchanged buffer)
  const silence = new Float32Array(sampleRate * 0.5)
  for (let i = 0; i < silence.length; i++) silence[i] = 0.0005 * Math.sin((2 * Math.PI * 60 * i) / sampleRate)
  const silenceStats = measureGatedRms([silence], sampleRate)
  assert.equal(silenceStats.gatedRms, 0)
  assert.equal(computeSentenceGain(silenceStats.gatedRms, silenceStats.peak), 1)
  assert.equal(normalizePcmSamples(silence, sampleRate), silence)

  // 3. Hot transient spikes are smoothly soft-limited below -1.0 dBFS without NaN
  const clipped = applyGainAndSoftClip(Float32Array.from([0.95, -1.6, 0.2, -0.89]), 1.2)
  const ceiling = 10 ** (-1.0 / 20)
  for (const sample of clipped) {
    assert.ok(Number.isFinite(sample) && Math.abs(sample) < ceiling, `Expected < ${ceiling}, got ${sample}`)
  }

  // 4. Sub-10ms marker buffer (< half a 20ms block) resolves to zero gated RMS and passes through unchanged
  const marker = Float32Array.from([0.25, -0.5])
  const markerStats = measureGatedRms([marker], sampleRate)
  assert.equal(markerStats.gatedRms, 0)
  assert.deepEqual([...normalizePcmSamples(marker, sampleRate)], [0.25, -0.5])
})

test('normalizeAudioChunks flushes buffered prefix chunks before rethrowing upstream failure', async () => {
  const yielded: Float32Array[] = []
  await assert.rejects(
    async () => {
      for await (const chunk of normalizeAudioChunks(
        (async function* (): AsyncGenerator<AudioChunk> {
          yield { samples: Float32Array.from([0.25, -0.5]), sampleRate: 48000 }
          throw new Error('upstream failure mid-window')
        })(),
        { maxWindowSec: 1.0, maxWindowChunks: 24 }
      )) {
        yielded.push(chunk.samples)
      }
    },
    /upstream failure mid-window/u
  )
  assert.equal(yielded.length, 1)
  assert.deepEqual([...yielded[0]], [0.25, -0.5])
})

test('M32 stream gain keeps slewing after a level change on active block 25', async () => {
  async function* input(): AsyncGenerator<AudioChunk> {
    for (let i = 0; i < 120; i++) yield { sampleRate: 48000, samples: new Float32Array(960).fill(i < 24 ? 0.012 : 0.1) }
  }
  const levels: number[] = []
  for await (const chunk of normalizeAudioChunksCausal(input(), { targetDbfs: -26 })) {
    levels.push(20 * Math.log10(chunk.samples[959]))
  }
  assert.equal(levels.length, 120)
  assert.ok(levels[24] > -10)
  for (let i = 25; i < levels.length; i++) assert.ok(levels[i - 1] - levels[i] <= 0.361)
  assert.ok(Math.abs(levels[119] + 26) < 0.02, String(levels[119]))
})

test('M35 non-segmented cancellation at iterator completion suppresses sentence_end', async () => {
  for (const ttsPlaybackMode of ['stream', 'sentence'] as const) {
    const ac = new AbortController()
    const events: string[] = []
    const engine: SentenceEngine = {
      productionRtf: 1,
      async *synthesize() {
        yield { samples: new Float32Array(960), sampleRate: 48000 }
        ac.abort()
      },
    }
    const pipeline = new TTSPipeline(engine, ac.signal, event => events.push(event.type), { ttsPlaybackMode, ttsBufferMarginMs: 0 })
    async function* input(): AsyncGenerator<Sentence> {
      yield { id: 'cancel', index: 0, text: '取消。', emotion: 'neutral' }
    }
    for await (const _ of pipeline.run(input())) assert.equal(ac.signal.aborted, false)
    assert.deepEqual(events, ['segment_start'])
  }
})

test('P2-5 TTSPipeline stream mode emits first normalized PCM chunk immediately without tail holdback', async () => {
  const sampleRate = 48000
  const ac = new AbortController()
  let releaseSecond!: () => void
  const secondGate = new Promise<void>(resolve => {
    releaseSecond = resolve
  })

  const makeSine = (amplitude: number, len = 9600) => {
    const buf = new Float32Array(len)
    for (let i = 0; i < len; i++) buf[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / sampleRate)
    return buf
  }

  const engine: SentenceEngine = {
    productionRtf: 0.4,
    async *synthesize(): AsyncGenerator<AudioChunk> {
      yield { samples: makeSine(0.025, 9600), sampleRate }
      await secondGate
      yield { samples: makeSine(0.025, 9600), sampleRate }
    },
  }

  const pipeline = new TTSPipeline(engine, ac.signal, () => {}, {
    ttsPlaybackMode: 'stream',
    ttsBufferMarginMs: 0,
    ttsLoudnessNormalize: true,
    ttsTargetRmsDbfs: DEFAULT_TARGET_RMS_DBFS,
    ttsEmotionGainDb: { ...DEFAULT_EMOTION_GAIN_DB },
  })
  const iterator = pipeline
    .run(
      (async function* (): AsyncGenerator<Sentence> {
        yield { id: 'stream-1', index: 0, text: '测试流式首音不攒包。', emotion: 'neutral' }
      })()
    )[Symbol.asyncIterator]()

  const first = await Promise.race([
    iterator.next(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stream first chunk stalled')), 500)),
  ])
  assert.equal(first.done, false)
  const firstRmsDb = 20 * Math.log10(Math.max(measureGatedRms([first.value.samples], sampleRate).gatedRms, 1e-12))
  assert.ok(
    Math.abs(firstRmsDb - DEFAULT_TARGET_RMS_DBFS) < 0.5,
    `Expected causal stream chunk 1 normalized near ${DEFAULT_TARGET_RMS_DBFS} dBFS, got ${firstRmsDb.toFixed(2)} dBFS`
  )

  releaseSecond()
  const second = await iterator.next()
  assert.equal(second.done, false)
  const done = await iterator.next()
  assert.equal(done.done, true)
})

test('TTSPipeline normalizes emotion loudness contour, voice gainDb, and playback modes', async () => {
  const sampleRate = 48000
  const toDbfs = (rms: number) => 20 * Math.log10(Math.max(rms, 1e-12))

  const makeSpeechChunks = (amplitude: number, chunkCount = 40, chunkSamples = 4800): Float32Array[] => {
    const chunks: Float32Array[] = []
    for (let c = 0; c < chunkCount; c++) {
      const buf = new Float32Array(chunkSamples)
      const isPause = c < 2 || c === 15
      for (let i = 0; i < chunkSamples; i++) {
        const amp = isPause ? 0.0001 : amplitude
        buf[i] = amp * Math.sin((2 * Math.PI * 220 * (c * chunkSamples + i)) / sampleRate)
      }
      chunks.push(buf)
    }
    return chunks
  }

  const rawAmpByEmotion: Record<Sentence['emotion'], number> = {
    sad: 0.023,
    surprised: 0.024,
    neutral: 0.026,
    happy: 0.030,
    pout: 0.080,
    angry: 0.110,
  }

  const runEmotion = async (
    emotion: Sentence['emotion'],
    mode: 'adaptive' | 'sentence' | 'stream',
    segmentText: boolean,
    opts: { enable?: boolean; engineGainDb?: number } = {}
  ) => {
    const ac = new AbortController()
    const engine: SentenceEngine = {
      productionRtf: 0.4,
      segmentText,
      firstBufferSec: 2,
      gainDb: () => opts.engineGainDb ?? 0,
      async *synthesize(sentence: Sentence): AsyncGenerator<AudioChunk> {
        for (const samples of makeSpeechChunks(rawAmpByEmotion[sentence.emotion])) {
          yield { samples, sampleRate }
        }
      },
    }
    const pipeline = new TTSPipeline(engine, ac.signal, () => {}, {
      ttsPlaybackMode: mode,
      ttsBufferMarginMs: 0,
      ttsLoudnessNormalize: opts.enable ?? true,
      ttsTargetRmsDbfs: DEFAULT_TARGET_RMS_DBFS,
      ttsEmotionGainDb: { ...DEFAULT_EMOTION_GAIN_DB },
    })
    const out: Float32Array[] = []
    for await (const chunk of pipeline.run(
      (async function* (): AsyncGenerator<Sentence> {
        yield { id: `emo-${emotion}`, index: 0, text: '这是一段用来测试六种情绪响度归一化的语音。', emotion }
      })()
    )) {
      out.push(chunk.samples)
    }
    return out
  }

  // Segmented adaptive mode: compress >12 dB raw gap into ~3 dB natural contour around -28.5 dBFS
  const measured: Record<string, number> = {}
  for (const emo of ['sad', 'surprised', 'neutral', 'happy', 'pout', 'angry'] as const) {
    const chunks = await runEmotion(emo, 'adaptive', true)
    assert.equal(chunks.length, 40)
    const { gatedRms, peak } = measureGatedRms(chunks, sampleRate)
    assert.ok(peak < 10 ** (-1.0 / 20))
    measured[emo] = toDbfs(gatedRms)
    const expected = DEFAULT_TARGET_RMS_DBFS + DEFAULT_EMOTION_GAIN_DB[emo]
    assert.ok(
      Math.abs(measured[emo] - expected) < 0.35,
      `Emotion ${emo} expected ~${expected.toFixed(1)} dBFS, got ${measured[emo].toFixed(2)} dBFS`
    )
    // Intra-sentence constant gain check (first half active window vs tail half beyond window)
    const headRms = measureGatedRms(chunks.slice(4, 20), sampleRate).gatedRms
    const tailRms = measureGatedRms(chunks.slice(24, 40), sampleRate).gatedRms
    assert.ok(Math.abs(toDbfs(headRms) - toDbfs(tailRms)) < 0.05)
  }
  assert.ok(measured.sad < measured.neutral && measured.neutral < measured.happy && measured.happy < measured.angry)

  // Per-voice gainDb override shifts output level cleanly across sentence/stream/non-segmented adaptive modes
  for (const [mode, segmented] of [
    ['adaptive', false],
    ['sentence', false],
    ['stream', false],
  ] as const) {
    const boosted = await runEmotion('neutral', mode, segmented, { engineGainDb: 1.5 })
    const boostedDb = toDbfs(measureGatedRms(boosted, sampleRate).gatedRms)
    assert.ok(
      Math.abs(boostedDb - (DEFAULT_TARGET_RMS_DBFS + 1.5)) < 0.35,
      `Mode ${mode} boosted neutral expected ~-27.0 dBFS, got ${boostedDb.toFixed(2)} dBFS`
    )
  }

  // Bypass mode returns original amplitude untouched
  const rawChunks = await runEmotion('angry', 'adaptive', true, { enable: false })
  const rawDb = toDbfs(measureGatedRms(rawChunks, sampleRate).gatedRms)
  assert.ok(rawDb > -23.0, `Expected bypass angry > -23 dBFS, got ${rawDb.toFixed(2)} dBFS`)
})
