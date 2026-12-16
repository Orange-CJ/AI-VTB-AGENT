/** Offline operator voice benchmark. No device, network, or state writes. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { audioFormat, type EmotionTag } from '../contracts/index'
import { loadConfig } from '../server/config'
import { CosyEngine } from '../server/CosyEngine'
import { measureGatedRms } from '../server/LoudnessNormalizer'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'

const cases: [EmotionTag, string][] = [
  ['neutral', '橙子，听得到我说话吗？'],
  ['happy', '好耶，终于把这个小家伙调好了！'],
  ['pout', '说好只改一个小地方，怎么又熬到半夜啦？'],
  ['neutral', '现在是晚上八点半，室温二十三点五度，窗外刚刚下过一场雨。'],
]
const args = process.argv.slice(2)
if (args.includes('--paired')) {
  const lines = cases.splice(0, cases.length).slice(0, 3)
  for (const [, text] of lines) for (const [tag] of lines) cases.push([tag, text])
}
const [out, chunkTokens] = args.filter(arg => arg !== '--paired')
if (!out) throw new Error('Usage: tsx tools/benchmark-speech.ts <new-directory> [chunkTokens] [--paired]')
const config = await loadConfig()
if (chunkTokens) {
  const tokens = Number(chunkTokens)
  if (!Number.isInteger(tokens) || tokens < 5 || tokens > 100) throw new Error('Expected 5..100 tokens')
  config.cosyChunkTokens = tokens
}
const settings = await readFile('runtime/settings.json', 'utf8').then(s => JSON.parse(s), e => {
  if (e.code !== 'ENOENT') throw e
  return {}
})
if (config.cosyVoices?.some(v => v.id === settings.voice)) config.voiceId = settings.voice
await mkdir(out)
const rate = audioFormat.sampleRate
const db = (x: number) => Math.round(200 * Math.log10(Math.max(x, 1e-8))) / 10
function wav(samples: Float32Array) {
  const bytes = Buffer.alloc(44 + samples.length * 2)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  samples.forEach((s, i) => bytes.writeInt16LE(Math.round(Math.min(1, Math.max(-1, s)) * 32767), 44 + i * 2))
  return bytes
}

let start = performance.now()
const ms = () => Math.round(performance.now() - start)
let firstPcmMs: number | undefined
let verificationMs: number | undefined
let nativeStartupMs: unknown
const engine = new CosyEngine(config, new Metrics(), event => {
  if (event.type === 'model_verified') verificationMs = Math.round(Number(event.elapsedMs))
  if (event.type === 'ready') nativeStartupMs = event.startupMs
  if (event.type === 'pcm') firstPcmMs ??= ms()
})
const abort = new AbortController()
try {
  await engine.start()
  while (!engine.ready) {
    if (ms() > 120000) throw new Error('Cosy worker startup timeout')
    await delay(20)
  }
  const info = { startupMs: ms(), verificationMs, nativeStartupMs, voice: engine.voice, mode: config.ttsPlaybackMode, worker: engine.workerInfo }
  console.log(info)
  const results = []
  for (const [i, [emotion, text]] of [cases[0], ...cases].entries()) {
    const id = randomUUID()
    const sentence = { id, index: 0, emotion, text }
    let bufferSec: number | undefined
    const pipeline = new TTSPipeline(engine, abort.signal, () => {}, config, event => {
      if (event.type === 'buffer_open') bufferSec = Number(event.requiredSec)
    })
    const chunks: Float32Array[] = []
    let firstOutMs: number | undefined
    let length = 0, deficitMs = 0
    firstPcmMs = undefined
    start = performance.now()
    for await (const chunk of pipeline.run((async function* () { yield sentence })())) {
      const now = ms()
      firstOutMs ??= now
      deficitMs = Math.max(deficitMs, now - firstOutMs - length / rate * 1000)
      length += chunk.samples.length
      chunks.push(chunk.samples)
    }
    const totalMs = ms()
    if (!length || pipeline.hasSentenceFailure) throw new Error('Incomplete case ' + i)
    const samples = new Float32Array(length)
    let offset = 0, peak = 0, power = 0
    for (const chunk of chunks) {
      samples.set(chunk, offset)
      offset += chunk.length
    }
    for (const x of samples) {
      peak = Math.max(peak, Math.abs(x))
      power += x * x
    }
    if (!Number.isFinite(power) || !power) throw new Error('Invalid PCM')
    const row = { i, emotion, text, firstPcmMs, firstOutMs, bufferSec, totalMs, durationMs: Math.round(length * 1000 / rate),
      rtf: +(totalMs * rate / length / 1000).toFixed(3), deficitMs: Math.round(deficitMs),
      rmsDbfs: db(Math.sqrt(power / length)), peakDbfs: db(peak),
      gatedDbfs: db(measureGatedRms(chunks, rate).gatedRms) }
    console.log(JSON.stringify(row))
    results.push(row)
    if (i) await writeFile(join(out, i + '-' + emotion + '.wav'), wav(samples))
  }
  await writeFile(join(out, 'timings.json'), JSON.stringify({ ...info, results }, null, 2))
} finally {
  abort.abort()
  await engine.close()
}
