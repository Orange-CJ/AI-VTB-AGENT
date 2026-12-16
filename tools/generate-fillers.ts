/** Generate voice-matched 48 kHz mono PCM16 WAV filler clips using the configured local TTS engine. */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../server/config'
import { Metrics } from '../server/Metrics'
import { CosyEngine } from '../server/CosyEngine'
import { normalizePcmSamples } from '../server/LoudnessNormalizer'

export const DEFAULT_FILLER_PHRASES = [
  '嗯哼，让我看看。',
  '好嘞，稍等一下。',
  '哎呀，我瞧瞧哦。',
  '来啦来啦，我看一下。',
] as const

/** Trim leading/trailing silence, apply short edge fades, and encode 48 kHz mono PCM16 WAV. */
export function trimAndEncodeWav(samples: Float32Array, sampleRate = 48000, threshold = 0.008): Buffer {
  const pad = Math.round(sampleRate * 0.02) // keep 20 ms natural breathing room
  let start = 0
  while (start < samples.length && Math.abs(samples[start]) < threshold) start++
  let end = samples.length
  while (end > start && Math.abs(samples[end - 1]) < threshold) end--
  if (end <= start) {
    start = 0
    end = samples.length
  } else {
    start = Math.max(0, start - pad)
    end = Math.min(samples.length, end + pad)
  }
  const length = end - start
  const fade = Math.min(Math.round(sampleRate * 0.005), Math.floor(length / 2)) // 5 ms edge de-click fade
  const dataBytes = length * 2
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataBytes, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < length; i++) {
    let gain = 1
    if (fade > 0 && i < fade) gain = i / fade
    else if (fade > 0 && i >= length - fade) gain = (length - 1 - i) / fade
    const sample = Math.max(-1, Math.min(1, samples[start + i] * gain))
    wav.writeInt16LE(Math.round(sample * 32767), 44 + i * 2)
  }
  return wav
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const option = (flag: string, fallback: string): string => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const configPath = option('--config', 'config.local.json')
  const outDir = option('--out-dir', 'assets/tts/fillers')
  const config = await loadConfig(configPath)
  const metrics = new Metrics()
  const engine = new CosyEngine(config, metrics)
  const abort = new AbortController()
  await mkdir(outDir, { recursive: true })
  try {
    await engine.start()
    const deadline = Date.now() + 120000
    while (!engine.ready) {
      if (Date.now() > deadline) throw new Error('TTS worker startup timed out')
      await new Promise<void>(r => setTimeout(r, 50))
    }
    const generated: string[] = []
    for (let i = 0; i < DEFAULT_FILLER_PHRASES.length; i++) {
      const text = DEFAULT_FILLER_PHRASES[i]
      const chunks: Float32Array[] = []
      let total = 0
      let failed = false
      for await (const chunk of engine.synthesize(
        { id: randomUUID(), index: i, text, emotion: 'neutral' },
        abort.signal,
        () => { failed = true }
      )) {
        chunks.push(chunk.samples)
        total += chunk.samples.length
      }
      if (failed || total === 0) throw new Error(`未完整合成预载语气词 ${i + 1}`)
      const merged = new Float32Array(total)
      let offset = 0
      for (const part of chunks) {
        merged.set(part, offset)
        offset += part.length
      }
      const normalized = normalizePcmSamples(merged, 48000, {
        enabled: config.ttsLoudnessNormalize,
        targetDbfs: config.ttsTargetRmsDbfs,
        gainOffsetDb: config.ttsEmotionGainDb.neutral + engine.gainDb('neutral'),
      })
      const file = join(outDir, `filler-${i + 1}.wav`).replace(/\\/g, '/')
      await writeFile(file, trimAndEncodeWav(normalized, 48000))
      generated.push(file)
      console.log(
        JSON.stringify({ type: 'filler.generated', file, text, seconds: Number((total / 48000).toFixed(2)) })
      )
    }
    console.log('\n将以下配置写入 config.local.json 或候选配置即可启用预载抢答语气词：')
    console.log(JSON.stringify({ fillerFiles: generated }, null, 2))
  } finally {
    abort.abort()
    await engine.close()
  }
}

const isMainEntry = (): boolean => {
  if (!process.argv[1]) return false
  const entry = resolve(process.argv[1])
  const self = fileURLToPath(import.meta.url)
  const same = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  if (same(entry, self)) return true
  try {
    return same(realpathSync(entry), realpathSync(self))
  } catch {
    return false
  }
}

if (isMainEntry()) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
