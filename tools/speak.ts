/** 正常离线单句合成命令，不是延迟/音质验收程序。 */
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { once } from 'node:events'
import { loadConfig } from '../server/config'
import { parseSpeakArgs } from '../server/config-source.mjs'
import { CosyEngine } from '../server/CosyEngine'
import { DeviceSink } from '../server/DeviceSink'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'

const { text, configPath, outPath } = parseSpeakArgs(process.argv.slice(2))
const config = await loadConfig(configPath),
  metrics = new Metrics(),
  abort = new AbortController(),
  tts = new CosyEngine(config, metrics)
const device = new DeviceSink(config, metrics, () => {})
const out = outPath === null ? null : createWriteStream(outPath, { flags: 'wx' })
let outError: unknown = null
if (out !== null) {
  out.on('error', error => {
    outError = error
  })
}
try {
  if (out !== null) {
    await once(out, 'open')
    if (outError !== null) throw outError
  }
  await tts.start()
  if (out === null) device.start()
  const deadline = Date.now() + 120000
  while (!tts.ready || (out === null && !device.ready)) {
    if (Date.now() > deadline) throw new Error('worker startup deadline exceeded')
    await new Promise<void>(r => setTimeout(r, 50))
  }
  const sentence = { id: randomUUID(), index: 0, text, emotion: 'neutral' as const }
  let samples = 0
  let deviceOk = true
  const input = async function* () {
    yield sentence
  }
  const pipeline = new TTSPipeline(
    tts,
    abort.signal,
    () => {},
    out === null ? config : { ...config, ttsPlaybackMode: 'sentence' }
  )
  for await (const chunk of pipeline.run(input())) {
    samples += chunk.samples.length
    if (out === null) {
      if (!(await device.submit(chunk, sentence, pipeline.playbackSignal))) {
        deviceOk = false
        break
      }
    } else {
      if (outError !== null) throw outError
      const bytes = Buffer.allocUnsafe(chunk.samples.length * 4)
      chunk.samples.forEach((value, i) => bytes.writeFloatLE(value, i * 4))
      if (!out.write(bytes)) await once(out, 'drain')
    }
  }
  if (out === null && deviceOk) deviceOk = await device.end(sentence.id)
  else if (out !== null) {
    if (outError !== null) throw outError
    out.end()
    await once(out, 'finish')
  }
  const complete = samples > 0 && !pipeline.hasSentenceFailure && deviceOk
  console.log(
    JSON.stringify({
      case: 'tts-speak',
      status: complete ? 'COMPLETED' : 'INCOMPLETE',
      observed: { samples, sampleRate: 48000, channels: 1, format: 'f32le', model: 'CosyVoice3 GGUF' },
      limit: '不代表音质或性能验收通过',
      evidence: outPath,
    })
  )
  if (!complete) process.exitCode = 2
} finally {
  abort.abort()
  if (out !== null && !out.writableFinished) out.destroy()
  await Promise.all([tts.close(), device.close()])
}
