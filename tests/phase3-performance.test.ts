import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { audioFormat, type AudioChunk, type Sentence } from '../contracts/index'
import { loadConfig, ttsWorkerPath } from '../server/config'
import { CosyEngine, HalfBandUpsampler2x, buildCosyWorkerArgs } from '../server/CosyEngine'
import { Metrics } from '../server/Metrics'
import { SentenceStream } from '../server/SentenceStream'
import { TTSPipeline } from '../server/TTSPipeline'
import { runFaultsAcceptance, runInspectAcceptance, runLatencyAcceptance, runSoakAcceptance } from '../server/acceptance'
import { measureLoopback, summarizeWarmLoopback } from '../server/acceptanceLoopback'
import { cacheStability, recordCacheUsage } from '../server/acceptanceSoak'
import { isLoopbackEndpoint, runDoctor } from '../server/acceptanceRuntime'
import { snapshotRuntime, verifyRuntime } from '../server/acceptanceManifest'
import type { SentenceEngine } from '../server/types'
import { makeDummyConfig } from './fixtures'

test('P3-1: First-clause weak pause splits long opener early while short interjections merge and high RTF raises prebuffer', { timeout: 3000 }, async () => {
  // 1a) The first long clause is available before its sentence finishes streaming.
  const fast = new SentenceStream('fast-clause', 'happy', undefined, undefined, false, { firstClauseWeakCut: true })
  const clause = '大家晚上好呀欢迎各位新老观众来到我们今天晚上的直播间，'
  const readFast = fast[Symbol.asyncIterator]()
  await fast.append(clause)
  assert.deepEqual((await readFast.next()).value, { id: 'fast-clause', index: 0, text: clause, emotion: 'happy' })
  await fast.append('今天我们来聊聊新特性。还有第二个话题，我们慢慢说。')
  await fast.end()
  assert.deepEqual((await readFast.next()).value, {
    id: 'fast-clause', index: 1, text: '今天我们来聊聊新特性。还有第二个话题，我们慢慢说。', emotion: 'happy',
  })
  assert.equal((await readFast.next()).done, true)

  // 1b) A short interjection stays with the reply even with firstClauseWeakCut enabled.
  const shortOpener = new SentenceStream('short-opener', 'neutral', undefined, undefined, false, { firstClauseWeakCut: true })
  const receivedShort: Sentence[] = []
  const readShort = (async () => {
    for await (const s of shortOpener) receivedShort.push(s)
  })()
  await shortOpener.append('好，')
  await shortOpener.append('我们继续测试下一句话！')
  await shortOpener.end()
  await readShort
  assert.equal(receivedShort.length, 1)
  assert.equal(receivedShort[0].text, '好，我们继续测试下一句话！')

  // 2) TTSPipeline segmented opens deterministically near cosyFirstBufferSeconds (~0.5s) on fast RTF,
  //    raises safety buffer on high RTF, and keeps first-sentence loudness completely decoupled from RTF.
  const makeStreamEngine = (
    productionRtf: number,
    chunksCount: number,
    intervalMs: number,
    onChunkProduced?: (count: number) => void
  ): SentenceEngine => ({
    productionRtf,
    segmentText: true,
    firstBufferSec: 3,
    initialFirstBufferSec: 0.5,
    async *synthesize(): AsyncGenerator<AudioChunk> {
      const len = 4800 // 0.1s @ 48 kHz
      for (let i = 0; i < chunksCount; i++) {
        if (i > 0 && intervalMs > 0) await new Promise(r => setTimeout(r, intervalMs))
        const buf = new Float32Array(len)
        for (let k = 0; k < len; k++) buf[k] = 0.05 * Math.sin((2 * Math.PI * 220 * (i * len + k)) / audioFormat.sampleRate)
        onChunkProduced?.(i + 1)
        yield { samples: buf, sampleRate: audioFormat.sampleRate }
      }
    },
  })

  const collectConcatPcm = async (pipeline: TTSPipeline, sentence: Sentence): Promise<Float32Array> => {
    const out: Float32Array[] = []
    for await (const chunk of pipeline.run(
      (async function* (): AsyncGenerator<Sentence> {
        yield sentence
      })()
    )) {
      out.push(chunk.samples)
    }
    const merged = new Float32Array(out.reduce((sum, c) => sum + c.length, 0))
    let off = 0
    for (const c of out) {
      merged.set(c, off)
      off += c.length
    }
    return merged
  }

  let producedFast = 0
  let chunksAtOpen = 0
  const fastReasons: Array<Record<string, unknown>> = []
  const fastPipeline = new TTSPipeline(
    makeStreamEngine(0.35, 16, 2, c => {
      producedFast = c
    }),
    new AbortController().signal,
    () => {},
    { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, cosyFirstBufferSeconds: 0.5 },
    e => {
      if (e.type === 'buffer_open') {
        chunksAtOpen = producedFast
        fastReasons.push(e)
      }
    }
  )
  const fastPcm = await collectConcatPcm(fastPipeline, {
    id: 'p3-fast',
    index: 0,
    text: '大家晚上好呀，欢迎来到今晚的直播间。',
    emotion: 'happy',
  })
  assert.equal(fastReasons.length, 1)
  assert.equal(fastReasons[0].reason, 'target')
  assert.ok(Number(fastReasons[0].requiredSec) <= 0.51, `Expected <=0.51s gate, got ${fastReasons[0].requiredSec}`)
  assert.ok(
    Number(fastReasons[0].generatedSec) >= 0.5 && Number(fastReasons[0].generatedSec) <= 0.61,
    `Expected target open near 0.5s, got ${fastReasons[0].generatedSec}`
  )
  assert.ok(
    chunksAtOpen >= 5 && chunksAtOpen <= 7,
    `Expected gate to open early at 5..7 of 16 chunks, got ${chunksAtOpen}`
  )

  const slowReasons: Array<Record<string, unknown>> = []
  const slowPipeline = new TTSPipeline(
    makeStreamEngine(1.6, 16, 0),
    new AbortController().signal,
    () => {},
    { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, cosyFirstBufferSeconds: 0.5 },
    e => {
      if (e.type === 'buffer_open') slowReasons.push(e)
    }
  )
  const slowPcmSameText = await collectConcatPcm(slowPipeline, {
    id: 'p3-slow',
    index: 0,
    text: '大家晚上好呀，欢迎来到今晚的直播间。',
    emotion: 'happy',
  })
  assert.equal(slowReasons.length, 1)
  assert.ok(
    Number(slowReasons[0].requiredSec) >= 2.0,
    `Expected high-RTF safety gate >=2.0s, got ${slowReasons[0].requiredSec}`
  )
  assert.equal(fastPcm.length, slowPcmSameText.length)
  let rtfLoudnessDiff = 0
  for (let i = 0; i < fastPcm.length; i++) {
    const d = Math.abs(fastPcm[i] - slowPcmSameText[i])
    if (d > rtfLoudnessDiff) rtfLoudnessDiff = d
  }
  assert.equal(rtfLoudnessDiff, 0, 'First-sentence loudness normalization must be independent of GPU RTF')

  // 3) First sentence with leading silence / quiet onset smoothly converges to same loudness as steady sentence 1
  const chunkRms = (samples: Float32Array) => {
    let sum = 0
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
    return Math.sqrt(sum / samples.length)
  }
  const makeSine = (amp: number, len = 4800) => {
    const buf = new Float32Array(len)
    for (let k = 0; k < len; k++) buf[k] = amp * Math.sin((2 * Math.PI * 220 * k) / audioFormat.sampleRate)
    return buf
  }
  const twoSentenceEngine: SentenceEngine = {
    productionRtf: 0.35,
    segmentText: true,
    firstBufferSec: 3,
    initialFirstBufferSec: 0.5,
    async *synthesize(sentence): AsyncGenerator<AudioChunk> {
      if (sentence.index === 0) {
        for (let i = 0; i < 4; i++) yield { samples: makeSine(1e-5), sampleRate: audioFormat.sampleRate }
        yield { samples: makeSine(0.008), sampleRate: audioFormat.sampleRate }
        for (let i = 0; i < 12; i++) yield { samples: makeSine(0.08), sampleRate: audioFormat.sampleRate }
      } else {
        for (let i = 0; i < 12; i++) yield { samples: makeSine(0.08), sampleRate: audioFormat.sampleRate }
      }
    },
  }
  const s0Chunks: Float32Array[] = []
  const s1Chunks: Float32Array[] = []
  const onsetPipeline = new TTSPipeline(twoSentenceEngine, new AbortController().signal, () => {}, {
    ttsPlaybackMode: 'adaptive',
    ttsBufferMarginMs: 0,
    cosyFirstBufferSeconds: 0.5,
  })
  for await (const chunk of onsetPipeline.run(
    (async function* (): AsyncGenerator<Sentence> {
      yield { id: 'p3-s0', index: 0, text: '嗯……大家好呀，很高兴见到你们！', emotion: 'neutral' }
      yield { id: 'p3-s1', index: 1, text: '今天天气也很不错呢，对吧？', emotion: 'neutral' }
    })()
  )) {
    if (chunk.sentence.index === 0) s0Chunks.push(chunk.samples)
    else s1Chunks.push(chunk.samples)
  }
  const rms0Tail = chunkRms(s0Chunks.at(-1)!)
  const rms1Tail = chunkRms(s1Chunks.at(-1)!)
  const dbDelta = Math.abs(20 * Math.log10(rms0Tail / rms1Tail))
  assert.ok(dbDelta <= 0.5, `Expected sentence 0 tail to match sentence 1 loudness within 0.5 dB, got ${dbDelta} dB`)
})

test('P3-2: Hardware inference config validates safely, CosyEngine forwards CLI flags, and native cosy-worker rejects bad flags', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p3-cfg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 1) loadConfig validation & defaults
  const defaultCfgPath = join(dir, 'default.json')
  await writeFile(defaultCfgPath, JSON.stringify({ port: 8787 }))
  const def = await loadConfig(defaultCfgPath)
  assert.equal(def.cosyFirstBufferSeconds, 0.5)
  assert.equal(def.cosyBackend, 'CUDA0')
  assert.equal(def.cosyDiffusionSteps, 10)
  assert.equal(def.cosyThreads, 4)
  assert.equal(def.cosyChunkTokens, 25)

  const customCfgPath = join(dir, 'custom.json')
  await writeFile(
    customCfgPath,
    JSON.stringify({
      port: 8787,
      cosyBufferSeconds: 2.5,
      cosyFirstBufferSeconds: 0.35,
      cosyBackend: 'CUDA1',
      cosyDiffusionSteps: 6,
      cosyThreads: 8,
      cosyChunkTokens: 20,
    })
  )
  const custom = await loadConfig(customCfgPath)
  assert.equal(custom.cosyFirstBufferSeconds, 0.35)
  assert.equal(custom.cosyBackend, 'CUDA1')
  assert.equal(custom.cosyDiffusionSteps, 6)
  assert.equal(custom.cosyThreads, 8)
  assert.equal(custom.cosyChunkTokens, 20)

  const badExceed = join(dir, 'bad-exceed.json')
  await writeFile(badExceed, JSON.stringify({ port: 8787, cosyBufferSeconds: 1, cosyFirstBufferSeconds: 1.5 }))
  await assert.rejects(loadConfig(badExceed), /cannot exceed/u)

  const badSteps = join(dir, 'bad-steps.json')
  await writeFile(badSteps, JSON.stringify({ port: 8787, cosyDiffusionSteps: 0 }))
  await assert.rejects(loadConfig(badSteps), /cosyDiffusionSteps invalid/u)

  const badBackend = join(dir, 'bad-backend.json')
  await writeFile(badBackend, JSON.stringify({ port: 8787, cosyBackend: 'CUDA0;rm' }))
  await assert.rejects(loadConfig(badBackend), /cosyBackend invalid/u)

  // 2) CosyEngine buildCosyWorkerArgs & child argv pass-through
  const args = buildCosyWorkerArgs({
    ttsModel: 'model.gguf',
    cosyPrompt: 'prompt.gguf',
    cosyBackend: 'CUDA1',
    cosyDiffusionSteps: 6,
    cosyThreads: 8,
    cosyChunkTokens: 15,
  })
  assert.deepEqual(args, [
    'model.gguf',
    'prompt.gguf',
    '--backend',
    'CUDA1',
    '--diffusion-steps',
    '6',
    '--threads',
    '8',
    '--chunk-tokens',
    '15',
  ])

  const echoWorker = join(dir, 'echo-worker.mjs')
  const echoSource = [
    "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1, backend: 'CUDA1', diffusionSteps: 6, threads: 8, chunkTokens: 15, executablePath: process.execPath, cosyLibraryPath: 'cosyvoice.dll', cosyLibrarySha256: 'a'.repeat(64), argv: process.argv.slice(2) }))",
    'process.stdin.resume()',
  ].join('\n')
  await writeFile(echoWorker, echoSource, 'utf8')
  const sha = createHash('sha256').update(echoSource, 'utf8').digest('hex')
  const observedEvents: Record<string, unknown>[] = []
  const engine = new CosyEngine(
    makeDummyConfig({
      ttsExecutable: process.execPath,
      ttsModel: echoWorker,
      ttsSha256: sha,
      cosyBackend: 'CUDA1',
      cosyDiffusionSteps: 6,
      cosyThreads: 8,
      cosyChunkTokens: 15,
    }),
    new Metrics(),
    e => observedEvents.push(e)
  )
  t.after(() => engine.close())
  await engine.start()
  const until = Date.now() + 3000
  while (!engine.ready && Date.now() < until) await new Promise(r => setTimeout(r, 15))
  assert.equal(engine.ready, true)
  assert.deepEqual(engine.workerInfo, {
    backend: 'CUDA1',
    diffusionSteps: 6,
    threads: 8,
    chunkTokens: 15,
    executableSha256: createHash('sha256').update(await readFile(process.execPath)).digest('hex'),
    cosyLibrarySha256: null,
    sourceSha256: null,
    baseRevision: null,
  })
  const readyEvt = observedEvents.find(e => e.type === 'ready')
  assert.equal(readyEvt?.executablePath, undefined)
  assert.equal(readyEvt?.cosyLibrarySha256, null)
  assert.equal(readyEvt?.cosyLibraryPath, undefined)
  assert.deepEqual(readyEvt?.argv, [
    'dummy-prompt',
    '--backend',
    'CUDA1',
    '--diffusion-steps',
    '6',
    '--threads',
    '8',
    '--chunk-tokens',
    '15',
  ])

  // 3) Native cosy-worker.exe CLI validation (explicit skip when binary absent in CI)
  const nativeExe = resolve(process.env.COSY_WORKER_EXE ?? 'build/cosy-native/bin/cosy-worker.exe')
  if (process.env.COSY_WORKER_EXE !== undefined) assert.ok(existsSync(nativeExe), 'COSY_WORKER_EXE does not exist')
  const skip = !existsSync(nativeExe) && 'No local worker. Set COSY_WORKER_EXE to require native CLI validation.'
  await t.test('native cosy-worker CLI validation', { skip }, async () => {
    const workerEnv = { ...process.env, PATH: ttsWorkerPath(makeDummyConfig(), dirname(nativeExe)) }
    for (const [badArgs, expectedErr] of [
      [['m.gguf', 'p.gguf', '--diffusion-steps', '0'], /--diffusion-steps out of range/u],
      [['m.gguf', 'p.gguf', '--unknown-flag', '1'], /unknown flag/u],
    ] as const) {
      const res = await new Promise<{ code: number | null; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawn(nativeExe, badArgs, {
          windowsHide: true,
          env: workerEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stderr = ''
        child.stderr.setEncoding('utf8').on('data', chunk => {
          stderr += chunk
        })
        child.on('error', rejectRun)
        child.on('close', code => resolveRun({ code, stderr }))
      })
      assert.equal(res.code, 1, `native CLI exited with ${res.code}. Check DLLs and LIVE2D_CUDA_BIN. ${res.stderr}`)
      assert.match(res.stderr, expectedErr)
    }
  })
})

function directZeroStuffedFir2x(input: Float32Array): Float32Array {
  // Independent textbook direct convolution against zero-stuffed 2x stream with 47-tap Kaiser half-band filter
  const oddTaps = [
    -0.000126191255, 0.000554050602, -0.001588254302, 0.003685463889, -0.007479304434, 0.013823355639,
    -0.023903236158, 0.039563235686, -0.064308783145, 0.10688099906, -0.199333659976, 0.632232324394,
  ]
  const h = new Float64Array(47)
  h[23] = 1
  for (let k = 0; k < oddTaps.length; k++) {
    const dist = 23 - 2 * k
    h[23 - dist] = oddTaps[k]!
    h[23 + dist] = oddTaps[k]!
  }
  const z = new Float64Array(input.length * 2)
  for (let i = 0; i < input.length; i++) z[i * 2] = input[i]!

  const out = new Float32Array(input.length * 2)
  for (let n = 0; n < out.length; n++) {
    let acc = 0
    for (let j = -23; j <= 23; j++) {
      const idx = n - j
      if (idx >= 0 && idx < z.length) acc += h[23 + j]! * z[idx]!
    }
    out[n] = acc
  }
  return out
}

test('P3-3: Zero-allocation HalfBandUpsampler2x ring matches standalone 47-tap FIR convolution across boundaries', () => {
  // Edge lengths (0, 1, 12, 24)
  for (const edgeLen of [0, 1, 12, 24]) {
    const sig = new Float32Array(edgeLen)
    for (let i = 0; i < edgeLen; i++) sig[i] = Math.sin(0.37 * i + 0.1)
    const up = new HalfBandUpsampler2x()
    const body = up.process(sig)
    const tail = up.flush()
    const got = new Float32Array(body.length + tail.length)
    got.set(body, 0)
    got.set(tail, body.length)
    const expected = directZeroStuffedFir2x(sig)
    assert.equal(got.length, expected.length)
    let edgeDiff = 0
    for (let i = 0; i < got.length; i++) edgeDiff = Math.max(edgeDiff, Math.abs(got[i] - expected[i]))
    assert.ok(edgeDiff <= 1e-7, `Edge length ${edgeLen}: expected <= 1e-7 diff vs direct FIR, got ${edgeDiff}`)
  }

  // Multi-tone 1237-sample signal chunked across arbitrary prime/non-multiple boundaries
  const N = 1237
  const full = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    full[i] =
      0.5 * Math.sin((2 * Math.PI * 1100 * i) / 24000) +
      0.3 * Math.cos((2 * Math.PI * 3700 * i) / 24000)
  }
  const expected = directZeroStuffedFir2x(full)

  const streamed = new HalfBandUpsampler2x()
  const chunkSizes = [1, 2, 7, 12, 13, 63, 19, 240, 5, 111]
  const chunks: Float32Array[] = []
  let cursor = 0
  let step = 0
  while (cursor < N) {
    const size = Math.min(chunkSizes[step % chunkSizes.length]!, N - cursor)
    const out = streamed.process(full.subarray(cursor, cursor + size))
    if (out.length > 0) chunks.push(out)
    cursor += size
    step++
  }
  const tail = streamed.flush()
  if (tail.length > 0) chunks.push(tail)

  const actual = new Float32Array(chunks.reduce((sum, c) => sum + c.length, 0))
  let writeAt = 0
  for (const c of chunks) {
    actual.set(c, writeAt)
    writeAt += c.length
  }

  assert.equal(actual.length, expected.length)
  let maxDiff = 0
  for (let i = 0; i < actual.length; i++) {
    const diff = Math.abs(actual[i] - expected[i])
    if (diff > maxDiff) maxDiff = diff
  }
  assert.ok(maxDiff <= 1e-7, `Expected direct 47-tap FIR match within Float32 rounding, got maxDiff=${maxDiff}`)
})

test('cold and preemption target opens cannot compensate for a short warm turn', async t => {
  const run = TTSPipeline.prototype.run
  let turns = 0
  t.mock.method(TTSPipeline.prototype, 'run', async function* (this: TTSPipeline, sentences: AsyncIterable<Sentence>) {
    if (++turns !== 2) {
      yield* run.call(this, sentences)
      return
    }
    const engine = this['engine']
    const shorten = t.mock.method(engine, 'synthesize', async function* () {
      yield { samples: new Float32Array(32), sampleRate: audioFormat.sampleRate }
    })
    try { yield* run.call(this, sentences) } finally { shorten.mock.restore() }
  })
  const report = await runLatencyAcceptance({ cold: 1, eligible: 1 })
  assert.equal(report.status, 'FAIL')
  assert.equal(report.observed.warmTargetTurns, 0)
  assert.ok((report.observed.openReasons as Record<string, number>).target > 0)
})

test('loopback P95 budgets exclude low turns even when mixing modes hides a disabled overrun', () => {
  const sample = (n: number, slow: boolean) => {
    const mode = n % 4 === 0 ? 'low' as const : 'disabled' as const
    const total = slow ? 900 : 680
    const synthesis = slow ? 520 : 300
    return {
      id: String(n), mode, ok: true, arrived: 0, played: total, finished: 1500, cut: null, tailMs: null,
      measurementError: null, gap: false, noiseRms: 0, threshold: 0.001,
      stages: { window: 100, queue: 0, request: 10, token: 190, reasoning: 0, sentence: 40,
        synthesis, buffer: 15, submit: 5, device: 20, total },
      arrivalToDecisionMs: 100, decisionToFirstTokenMs: 200, firstTokenToPcmMs: 40 + synthesis,
      pcmToSubmitMs: 20, submitToAudibleMs: 20, pcmToAudibleMs: 40, endToEndMs: total,
    }
  }
  const slowLow = summarizeWarmLoopback(Array.from({ length: 200 }, (_, n) => sample(n, n % 4 === 0)))
  assert.deepEqual([slowLow.warm.attempted, slowLow.warmDisabled.attempted, slowLow.warmLow.attempted], [200, 150, 50])
  assert.deepEqual([slowLow.warm.endToEndMs.p95, slowLow.warmDisabled.endToEndMs.p95, slowLow.warmLow.endToEndMs.p95],
    [900, 680, 900])
  assert.equal(slowLow.disabledWithinBudget, true)
  // Eight slow disabled turns exceed 5% of 150, but only 4% of the combined 200.
  const masked = summarizeWarmLoopback(Array.from({ length: 200 }, (_, n) => sample(n, n < 32 && n % 4 === 1)))
  assert.deepEqual([masked.warm.endToEndMs.p95, masked.warmDisabled.endToEndMs.p95], [680, 900])
  assert.equal(masked.disabledWithinBudget, false)
  assert.equal(summarizeWarmLoopback([sample(0, false)]).disabledWithinBudget, false)
})

test('loopback measures the first audible bin and rejects missing or interrupted evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loopback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const wav = Buffer.alloc(44 + 48000 * 4)
  wav.write('RIFF')
  wav.write('WAVEfmt ', 8)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(48000, 24)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  wav.fill(8, 44 + 500 * 192, 44 + 510 * 192)
  await writeFile(join(dir, 'loopback.wav'), wav)
  const journal = [
    { type: 'ready', pid: 10, sampleRate: 48000, channels: 2 },
    { type: 'clock', startedAt: 0 },
    { type: 'capture_gap', atSample: 900 * 48, samples: 480 },
    { type: 'captured', samples: 48000, discontinuities: 0, insertedSilenceSamples: 480 },
  ].map(e => JSON.stringify({ ...e, source: 'loopback', devicePid: 10 }))
  const log = join(dir, 'events.jsonl')
  await writeFile(log, journal.join('\n'))
  const turn = { id: 'one', ok: true, mode: 'disabled' as const, arrived: 200, played: 470, finished: 700,
    cut: null, stages: { window: 80, queue: 0, request: 1, token: 2, reasoning: 0, sentence: 2,
      synthesis: 120, buffer: 12, submit: 0, device: 53, total: 270 } }
  const rows = (await measureLoopback(dir, [turn, { ...turn, finished: 800 }, { ...turn, played: 650 }])).trials
  assert.deepEqual(rows.map(r => r.endToEndMs), [300, null, null])
  assert.deepEqual(rows.map(r => r.gap), [false, true, false])
  await writeFile(log, [...journal,
    JSON.stringify({ source: 'tts', type: 'pcm', id: turn.id, sampleCount: 10, observedAt: 360 }),
    JSON.stringify({ source: 'device', type: 'first_submit', id: turn.id, observedAt: 440 }),
  ].join('\n'))
  const [delayed, early, exact, truncated] = (await measureLoopback(dir, [
    { ...turn, played: 650 }, { ...turn, mode: 'interrupt', cut: 530 },
    { ...turn, mode: 'interrupt', cut: 510 }, { ...turn, finished: 975 },
  ])).trials
  assert.deepEqual([delayed.endToEndMs, delayed.pcmToAudibleMs, delayed.pcmToSubmitMs, delayed.submitToAudibleMs],
    [300, 140, 80, 60])
  assert.equal(early.tailMs, null)
  assert.match(early.measurementError!, /已结束/)
  assert.equal(exact.tailMs, 0)
  assert.equal(truncated.endToEndMs, null)
  assert.match(truncated.measurementError!, /未覆盖/)
  // The software can finish early while old audio still reaches the endpoint.
  wav.fill(8, 44 + 760 * 192, 44 + 770 * 192)
  await writeFile(join(dir, 'loopback.wav'), wav)
  const [cut] = (await measureLoopback(dir, [{
    ...turn, mode: 'interrupt', finished: 560, cut: 540, stages: { ...turn.stages, queue: 80 },
  }])).trials
  assert.equal(cut.tailMs, 230)
  assert.equal(cut.decisionToFirstTokenMs, 83)
  const partial = await measureLoopback(dir, [turn,
    { ...turn, id: null, ok: false, stages: null, played: null, finished: 3000, failure: 'timeout' }])
  assert.deepEqual(partial.trials.map(row => [row.endToEndMs, row.failure]), [[300, undefined], [null, 'timeout']])
  await writeFile(log, journal.slice(0, -1).join('\n'))
  await assert.rejects(measureLoopback(dir, [turn]), /不完整/)
})

test('offline soak refuses an implicit production configuration', async () => {
  const report = await runSoakAcceptance({ input: 'unused', minTurns: 1, wallHours: 1, speed: 1 })
  assert.equal(report.status, 'INCOMPLETE')
  assert.match(String(report.observed.reason), /--config/)
})

test('soak checks the inclusive cache boundary and every complete extra interval despite gaps', () => {
  const windowMs = 15 * 60000
  const buckets = Array.from({ length: 17 }, (_, interval) => ({
    interval, hitRate: interval === 3 ? 0.8 : interval === 16 ? 0 : 0.7,
  }))
  assert.equal(cacheStability(buckets, 16.5 * windowMs), true)
  assert.equal(cacheStability(buckets, 17 * windowMs), false)
  const missing = buckets.map(b => b.interval === 10 ? { ...b, hitRate: null } : b)
  assert.equal(cacheStability(missing, 16 * windowMs), null)
  assert.equal(cacheStability(missing, 17 * windowMs), false)
})

test('soak counts pre-finish stops separately and keeps partial provider usage missing', () => {
  const bucket = { interval: 3, hit: 0, miss: 0, missing: 0, stoppedEarly: 0 }
  recordCacheUsage(bucket, { prompt_cache_hit_tokens: 85, prompt_cache_miss_tokens: 15 }, false)
  recordCacheUsage(bucket, null, true)
  assert.deepEqual(bucket, { interval: 3, hit: 85, miss: 15, missing: 0, stoppedEarly: 1 })
  recordCacheUsage(bucket, null, false)
  recordCacheUsage(bucket, { prompt_cache_hit_tokens: 25 }, false)
  assert.equal(bucket.missing, 2)
  assert.equal(bucket.hit, 85)
})

test('acceptance excludes alternate loopback spellings from remote evidence', () => {
  for (const host of ['127.0.0.2', '127.1', '[::1]', '[::ffff:127.0.0.1]', 'localhost.', 'proxy.localhost'])
    assert.ok(isLoopbackEndpoint('https://' + host), host)
  for (const host of ['127.example.org', 'localhost.example.org', '[::ffff:192.0.2.1]', 'api.example.org'])
    assert.equal(isLoopbackEndpoint('https://' + host), false, host)
})

test('runtime manifest checks the configured executable directory, loopback and entire web tree', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-manifest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const out = join(root, 'expected.json')
  const bin = 'build/cosy-native/bin/'
  const exe = bin + 'cosy-worker.exe'
  for (const name of [exe, ...['cosyvoice', 'ggml', 'ggml-base', 'ggml-cpu', 'ggml-cuda'].map(s => bin + s + '.dll'),
    'workers/device.py', 'workers/bili.py', 'workers/blivechat.py', 'workers/plugin-job.py', 'build/process-loopback.exe',
    'server/main.ts', 'desktop/main.mjs', 'contracts/index.ts', 'web/dist/index.html', 'web/dist/assets/app.js']) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), name)
  }
  const snapshot = await snapshotRuntime(out, root)
  await assert.rejects(snapshotRuntime(out, root), { code: 'EEXIST' })
  const initial = await verifyRuntime(out, exe, root)
  assert.ok(initial.matched)
  assert.equal(initial.sha256, snapshot.sha256)
  await assert.rejects(verifyRuntime(out, 'cosy-worker.exe', root), /路径/)
  assert.equal((await verifyRuntime(out, 'other/cosy-worker.exe', root)).matched, false)
  await rm(join(root, 'build/process-loopback.exe'))
  await writeFile(join(root, bin, 'ggml-cuda.dll'), 'old')
  await writeFile(join(root, bin, 'stale.dll'), 'extra')
  await writeFile(join(root, 'web/dist/assets/app.js'), 'stale')
  await writeFile(join(root, 'server/main.ts'), 'stale')
  const result = await verifyRuntime(out, exe, root)
  assert.equal(result.matched, false)
  assert.deepEqual(result.missing, ['build/process-loopback.exe'])
  assert.deepEqual(result.changed, [bin + 'ggml-cuda.dll', 'server/main.ts', 'web/dist/assets/app.js'])
  assert.deepEqual(result.extra, [bin + 'stale.dll'])
  const configPath = join(root, 'doctor.json')
  await writeFile(configPath, JSON.stringify(makeDummyConfig({
    python: join(root, 'no-such-python'), ttsExecutable: exe, cosyBackend: 'CPU',
  })))
  const cwd = process.cwd()
  try {
    process.chdir(root)
    const doctor = await runDoctor({ configPath, manifest: out })
    assert.equal(doctor.status, 'FAIL')
    const issues = doctor.observed.issues as string[]
    assert.equal(issues.length, 1)
    assert.match(issues[0], /清单不符/)
  } finally {
    process.chdir(cwd)
  }
  await assert.rejects(snapshotRuntime(join(root, 'bad.json'), root), /缺少/)
  await writeFile(out, '{"version":1,"files":{}}')
  await assert.rejects(verifyRuntime(out, exe, root), /清单/)
})

test('doctor reports missing audio files and the selected voice before opening hardware', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'check.json')
  const missing = join(dir, 'missing')
  const config = makeDummyConfig({
    python: missing, ttsExecutable: missing, cosyBackend: 'CPU', ttsModel: missing, cosyPrompt: missing,
    cosyVoices: [{ id: 'alt', prompt: missing, instruction: '测试' }],
  })
  await writeFile(configPath, JSON.stringify(config))
  const report = await runDoctor({ configPath, voice: 'alt' })
  assert.equal(report.status, 'FAIL')
  assert.equal(report.observed.python, missing)
  const issues = JSON.stringify(report.observed.issues)
  for (const item of ['ttsExecutable', 'ttsModel', 'cosyPrompt', 'alt', 'python']) assert.ok(issues.includes(item))
  assert.match(issues, /找不到 Python 解释器/u)
  await writeFile(configPath, JSON.stringify({ ...config, python: '' }))
  const empty = await runDoctor({ configPath })
  assert.match(JSON.stringify(empty.observed.issues), /未配置 Python 解释器/u)
  const bytes = JSON.stringify({ ...config, ttsModel: configPath })
  await writeFile(configPath, bytes)
  const badHash = await runDoctor({ configPath })
  assert.equal(badHash.observed.modelSha256, createHash('sha256').update(bytes).digest('hex'))
  assert.match(JSON.stringify(badHash.observed.issues), /GGUF SHA-256 不匹配/)
})

test('doctor rejects a non-GGUF model even with matching SHA and checks only the chosen voice references', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-gguf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'check.json')
  const model = join(dir, 'wrong.gguf')
  const prompt = join(dir, 'truncated.gguf')
  await writeFile(model, '{}')
  await writeFile(prompt, 'GGUF')
  const config = makeDummyConfig({
    python: join(dir, 'missing'), ttsExecutable: join(dir, 'unused'), cosyBackend: 'CPU',
    ttsModel: model, ttsSha256: createHash('sha256').update('{}').digest('hex'), cosyPrompt: prompt,
    cosyVoices: [{ id: 'alt', prompt, instruction: '测试', emotions: { happy: { prompt, instruction: '开心' } } }],
  })
  await writeFile(configPath, JSON.stringify(config))
  const base = await runDoctor({ configPath })
  const issues = JSON.stringify(base.observed.issues)
  assert.match(issues, /GGUF v3[^"]+ttsModel/u)
  assert.match(issues, /GGUF v3[^"]+cosyPrompt/u)
  assert.doesNotMatch(issues, /SHA-256 不匹配|核对 alt 的/u)
  const selected = await runDoctor({ configPath, voice: 'alt' })
  assert.match(JSON.stringify(selected.observed.issues), /GGUF v3[^"]+alt 的 happy/u)
})

test('doctor inspects the selected Windows worker and its runtime DLL path without launching it', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-预检 '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'build/cosy-native/bin')
  await mkdir(bin, { recursive: true })
  const configPath = join(root, 'check.json')
  const config = makeDummyConfig({
    python: join(root, 'missing'), ttsExecutable: 'candidate', cosyBackend: 'CPU',
    ttsModel: join(root, 'missing-model'), cosyPrompt: join(root, 'missing-prompt'),
  })
  const pe = Buffer.alloc(128)
  pe.write('MZ')
  pe.writeUInt32LE(64, 60)
  pe.write('PE', 64)
  pe.writeUInt16LE(0x0002, 86)
  const worker = Buffer.concat([pe, Buffer.from('cosyvoice.dll\0promptPath')])
  const swapped = join(root, 'wrong.exe')
  await writeFile(swapped, pe)
  pe.writeUInt16LE(0x2002, 86)
  for (const name of ['cosyvoice', 'ggml', 'ggml-base', 'ggml-cpu']) await writeFile(join(bin, name + '.dll'), pe)
  const cwd = process.cwd()
  const path = process.env.PATH
  const cudaBin = process.env.LIVE2D_CUDA_BIN
  try {
    process.chdir(root)
    process.env.PATH = ''
    delete process.env.LIVE2D_CUDA_BIN
    for (const ttsExecutable of [config.ttsExecutable, 'candidate.v1']) {
      await writeFile(join(bin, ttsExecutable + '.exe'), worker)
      await writeFile(configPath, JSON.stringify({ ...config, ttsExecutable }))
      const report = await runDoctor({ configPath })
      assert.doesNotMatch(JSON.stringify(report.observed.issues), /ttsExecutable|\.dll/u)
    }
    // Keep the configured bin outside both the current directory and the default build fallback.
    process.chdir(dirname(bin))
    await writeFile(configPath, JSON.stringify({ ...config, ttsExecutable: join(bin, 'absent.exe') }))
    const absent = JSON.stringify((await runDoctor({ configPath })).observed.issues)
    assert.match(absent, /ttsExecutable[^"]*absent\.exe/u)
    assert.doesNotMatch(absent, /\.dll/u)
    await writeFile(configPath, JSON.stringify({ ...config, ttsExecutable: 'bin/candidate.v1' }))
    const partial = JSON.stringify((await runDoctor({ configPath })).observed.issues)
    assert.match(partial, /找不到 ttsExecutable bin\/candidate\.v1"/u)
    assert.doesNotMatch(partial, /\.dll/u)
    process.chdir(root)
    await writeFile(join(root, 'cosyvoice.dll'), 'empty')
    await writeFile(join(bin, 'ggml.dll'), Buffer.concat([pe, Buffer.from('ggml-cuda.dll')]))
    await writeFile(configPath, JSON.stringify({ ...config, ttsExecutable: swapped }))
    const issues = JSON.stringify((await runDoctor({ configPath })).observed.issues)
    assert.match(issues, /ttsExecutable[^"]*wrong\.exe/u)
    assert.match(issues, /cosyvoice\.dll/u)
    assert.match(issues, /ggml-cuda\.dll/u)
  } finally {
    process.chdir(cwd)
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    if (cudaBin === undefined) delete process.env.LIVE2D_CUDA_BIN
    else process.env.LIVE2D_CUDA_BIN = cudaBin
  }
})

test('P3-4: accept.mjs inspects honestly as INCOMPLETE, covers open(target), routes --live, and drills faults', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p3-accept-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 1) Inspect extension seams -> honest INCOMPLETE requiring manual architectural sign-off (exit 2)
  const inspectReport = await runInspectAcceptance()
  assert.equal(inspectReport.status, 'INCOMPLETE')
  assert.equal((inspectReport.observed as { manualReviewPending: boolean }).manualReviewPending, true)

  const cliInspect = await new Promise<{ code: number | null; stdout: string }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ['tools/accept.mjs', 'inspect', '--extensions'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
    })
    child.on('error', rejectRun)
    child.on('exit', code => resolveRun({ code, stdout }))
  })
  assert.equal(cliInspect.code, 2)
  const parsedCli = JSON.parse(cliInspect.stdout.trim())
  assert.equal(parsedCli.case, 'inspect')
  assert.equal(parsedCli.status, 'INCOMPLETE')
  assert.equal(Object.values(parsedCli.observed.checks as Record<string, boolean>).every(Boolean), true)

  // 2) Offline hardware checks require an explicit configuration.
  const earlyOut = join(dir, 'early.json')
  await writeFile(earlyOut, '{"status":"PASS"}')
  const incompleteLoopback = await runLatencyAcceptance({ loopback: true, outPath: earlyOut })
  assert.equal(incompleteLoopback.status, 'INCOMPLETE')
  assert.deepEqual(JSON.parse(await readFile(earlyOut, 'utf8')), incompleteLoopback)

  // 3) Full 200-turn + 5 true-cold + 5 preemption orchestration replay -> INCOMPLETE without hardware, orchestrationOk=true, hits open('target')
  const latencyOut = join(dir, 'latency-report.json')
  const latency = await runLatencyAcceptance({ eligible: 200, cold: 5, outPath: latencyOut })
  assert.equal(latency.status, 'INCOMPLETE')
  const obs = latency.observed as any
  assert.equal(obs.orchestrationOk, true)
  assert.equal(obs.warmTargetTurns, 200)
  assert.ok(obs.openReasons.target >= 200, `Expected >=200 target gate opens, got ${JSON.stringify(obs.openReasons)}`)
  assert.equal(obs.warm.endToEndMs.n, 200)
  assert.equal(obs.cold.endToEndMs.n, 5)
  assert.equal(obs.preempted.count, 5)
  assert.ok(obs.warm.endToEndMs.p50 <= obs.warm.endToEndMs.p95 && obs.warm.endToEndMs.p95 <= obs.warm.endToEndMs.max)
  const writtenLatency = JSON.parse(await readFile(latencyOut, 'utf8'))
  assert.equal(writtenLatency.status, 'INCOMPLETE')

  // 3b) --live routes requests to configured llmUrl instead of internal mock server and honors llmDialect
  let liveRequests = 0
  const seenOpenAiBodies: Array<Record<string, unknown>> = []
  const liveServer = createServer((req, res: ServerResponse) => {
    const reqChunks: Buffer[] = []
    req.on('data', chunk => reqChunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      liveRequests++
      const bodyText = Buffer.concat(reqChunks).toString('utf8')
      const parsed = JSON.parse(bodyText) as Record<string, unknown> & { messages?: Array<{ content?: string }> }
      seenOpenAiBodies.push(parsed)
      const isBaseTurn = (parsed.messages?.at(-1)?.content ?? '').includes('LATENCY_PREEMPT_BASE')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"[emotion:happy]测试线上路由，"},"finish_reason":null}]}\n\n')
      if (isBaseTurn) {
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write('data: {"choices":[{"delta":{"content":"链路正常！"},"finish_reason":null}]}\n\n')
            res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
          }
        }, 400)
        req.on('close', () => clearTimeout(timer))
      } else {
        res.write('data: {"choices":[{"delta":{"content":"链路正常！"},"finish_reason":null}]}\n\n')
        res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      }
    })
  })
  await new Promise<void>(resolveListen => liveServer.listen(0, '127.0.0.1', resolveListen))
  const liveAddr = liveServer.address() as { port: number }
  const liveCfgPath = join(dir, 'live-route.json')
  await writeFile(
    liveCfgPath,
    JSON.stringify({
      port: 8787,
      llmUrl: `http://127.0.0.1:${liveAddr.port}/v1/chat/completions`,
      llmDialect: 'openai',
    })
  )
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'test-live-routing'
  try {
    const liveLatency = await runLatencyAcceptance({ eligible: 2, cold: 1, live: true, configPath: liveCfgPath })
    assert.equal(liveLatency.status, 'INCOMPLETE')
    assert.equal((liveLatency.observed as any).mode, 'live-llm-replay-audio')
    assert.equal((liveLatency.observed as any).orchestrationOk, true)
    assert.ok((liveLatency.observed as any).excludedSegments.includes('arrivalToDecision'))
    assert.ok(liveRequests >= 3, `Expected --live to route cold+warm+preempt requests to configured llmUrl, got ${liveRequests}`)
    assert.equal(seenOpenAiBodies.some(b => 'thinking' in b || 'reasoning_effort' in b), false)
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    liveServer.close()
    liveServer.closeAllConnections()
  }

  // 3c) Preemption acceptance rejects when target LLM turn fails with HTTP 500 instead of counting cancelled=false as preempted
  const failPreemptServer = createServer((req, res: ServerResponse) => {
    const reqChunks: Buffer[] = []
    req.on('data', chunk => reqChunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(reqChunks).toString('utf8')) as { messages?: Array<{ content?: string }> }
      const isBaseTurn = (parsed.messages?.at(-1)?.content ?? '').includes('LATENCY_PREEMPT_BASE')
      if (isBaseTurn) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end('{"error":"synthetic 500"}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"[emotion:happy]测试正常回复，今天也很开心！"},"finish_reason":null}]}\n\n')
      res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise<void>(resolveListen => failPreemptServer.listen(0, '127.0.0.1', resolveListen))
  const failAddr = failPreemptServer.address() as { port: number }
  const failCfgPath = join(dir, 'fail-preempt.json')
  await writeFile(failCfgPath, JSON.stringify({ port: 8787, llmUrl: `http://127.0.0.1:${failAddr.port}/v1/chat/completions` }))
  process.env.DEEPSEEK_API_KEY = 'test-fail-preempt'
  try {
    await assert.rejects(
      runLatencyAcceptance({ eligible: 1, cold: 0, live: true, configPath: failCfgPath }),
      /expected preempted turn .* to end cancelled/
    )
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    failPreemptServer.close()
    failPreemptServer.closeAllConnections()
  }

  // 4) Fault recovery drills: DanmakuClient auto-reconnect, kill TTS daemon, drop stage WS
  const faultsOut = join(dir, 'faults-report.json')
  const faults = await runFaultsAcceptance({ networkDownSec: 0.1, killTts: true, dropStage: true, outPath: faultsOut })
  assert.equal(faults.status, 'PASS')
  const fObs = faults.observed as Record<string, { ok: boolean; recoveryMs: number }>
  assert.equal(fObs.networkDown.ok, true)
  assert.equal(fObs.killTts.ok, true)
  assert.equal(fObs.dropStage.ok, true)
  assert.ok(fObs.killTts.recoveryMs <= 30_000)
})
