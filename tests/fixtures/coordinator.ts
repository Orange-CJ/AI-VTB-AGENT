import { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../../contracts/index'
import { Window } from '../../server/Window'
import { ContextManager } from '../../server/ContextManager'
import { Metrics } from '../../server/Metrics'
import { TurnCoordinator, type CoordinatorDeps } from '../../server/TurnCoordinator'
import { baseSettings, makeDummyConfig } from '../fixtures'

export const samplePcm = Float32Array.of(0.25, -0.5)

export async function setupCoordinator(
  t: TestContext,
  llm: RequestListener,
  options: {
    configOverrides?: Partial<ReturnType<typeof makeDummyConfig>>
    settingsOverrides?: Partial<typeof baseSettings>
    idleIntervalOverrideMs?: number
    device?: CoordinatorDeps['device']
    ttsReady?: boolean
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-essentials-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const endpoint = createServer(llm)
  endpoint.listen(0, '127.0.0.1')
  t.after(() => {
    endpoint.close()
    endpoint.closeAllConnections()
  })
  await once(endpoint, 'listening')
  const address = endpoint.address()
  assert.ok(address && typeof address === 'object')

  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'essentials-test-key'
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
  })

  const metrics = new Metrics()
  const context = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const deviceCalls: string[] = []
  const spokenSentences: Sentence[] = []

  const device: CoordinatorDeps['device'] = options.device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit() {
      deviceCalls.push('submit')
      notices.emit('submit')
      return true
    },
    async end() {
      deviceCalls.push('end')
      return true
    },
    async cutoff() {
      deviceCalls.push('cutoff')
    },
  }

  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({
      llmUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      ttsPlaybackMode: 'stream',
      ...options.configOverrides,
    }),
    runtimeDirectory: dir,
    metrics,
    context,
    tts: {
      ready: options.ttsReady ?? true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence: Sentence): AsyncGenerator<AudioChunk> {
        spokenSentences.push(sentence)
        yield { samples: samplePcm, sampleRate: audioFormat.sampleRate }
      },
    },
    device,
    voices: ['bench'],
    initialSettings: { ...baseSettings, ...options.settingsOverrides },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    idleIntervalOverrideMs: options.idleIntervalOverrideMs,
  })

  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish(event) {
        events.push(event)
        notices.emit(event.type, event)
      },
      updateSettings() {},
      updateStageState() {},
    },
    window
  )

  return { coordinator, context, metrics, events, notices, deviceCalls, spokenSentences, window, dir }
}
