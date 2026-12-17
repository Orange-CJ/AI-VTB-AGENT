import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import { CosyEngine, HalfBandUpsampler2x, buildCosyWorkerArgs } from '../server/CosyEngine'
import { DeviceSink } from '../server/DeviceSink'
import { makeDummyConfig } from './fixtures'
import { loadConfig, ttsWorkerPath } from '../server/config'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { SentenceStream } from '../server/SentenceStream'
import { TTSPipeline } from '../server/TTSPipeline'
import { type SentenceEngine } from '../server/types'
import { samplePcm } from './fixtures/coordinator'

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

test('R2-PcmToAudible-Once-Per-Turn: DeviceSink records pcmToAudible once on first sentence played per turn', async t => {
  const mockWorker = [
    "const rl = require('node:readline').createInterface({ input: process.stdin })",
    'console.log(JSON.stringify({ type: "ready", fillers: false }))',
    'console.log(JSON.stringify({ type: "capacity", samples: 11520 }))',
    'rl.on("line", line => {',
    '  const m = JSON.parse(line)',
    '  if (m.type === "submit") {',
    '    console.log(JSON.stringify({ type: "capacity", samples: m.sampleCount }))',
    '    console.log(JSON.stringify({ type: "played", id: m.id, index: m.index, ts: Date.now(), latencyMs: 5 }))',
    '  } else if (m.type === "end") {',
    '    console.log(JSON.stringify({ type: "ended", id: m.id, ts: Date.now() }))',
    '  }',
    '})',
  ].join('\n')

  let readyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    readyResolve = resolve
  })
  const metrics = new Metrics()
  const events: Payload<ServerPayloads>[] = []
  const playedEvents = new EventEmitter()
  const repeated: [string, number][] = []
  const device = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    metrics,
    frame => {
      events.push(frame)
      playedEvents.emit(frame.type, frame)
    },
    () => {},
    null,
    { workerArgs: ['-e', mockWorker], onWorkerReady: () => readyResolve(),
      onSameEmotionStart: (id, index) => repeated.push([id, index]) }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  const signal = new AbortController().signal
  const p0 = once(playedEvents, 'playback_start', { signal: AbortSignal.timeout(2000) })
  assert.equal(
    await device.submit({ samples: samplePcm, sampleRate: audioFormat.sampleRate }, { id: 'turn-a', index: 0, text: '第一句', emotion: 'happy' }, signal),
    true
  )
  await p0

  const p1 = once(playedEvents, 'playback_start', { signal: AbortSignal.timeout(2000) })
  assert.equal(
    await device.submit({ samples: samplePcm, sampleRate: audioFormat.sampleRate }, { id: 'turn-a', index: 1, text: '第二句', emotion: 'sad' }, signal),
    true
  )
  await p1
  assert.equal(await device.submit({ samples: samplePcm, sampleRate: audioFormat.sampleRate },
    { id: 'turn-a', index: 2, text: '第三句', emotion: 'sad' }, signal), true)
  assert.equal(await device.end('turn-a'), true)
  assert.deepEqual(repeated, [['turn-a', 2]])

  assert.equal(events.filter(e => e.type === 'playback_start' && e.id === 'turn-a').length, 2)
  assert.equal(metrics.snapshot().samples.pcmToAudible?.n, 1)

  const p2 = once(playedEvents, 'playback_start', { signal: AbortSignal.timeout(2000) })
  assert.equal(
    await device.submit({ samples: samplePcm, sampleRate: audioFormat.sampleRate }, { id: 'turn-b', index: 0, text: '新一轮', emotion: 'neutral' }, signal),
    true
  )
  await p2
  assert.equal(await device.end('turn-b'), true)
  assert.equal(metrics.snapshot().samples.pcmToAudible?.n, 2)
})
