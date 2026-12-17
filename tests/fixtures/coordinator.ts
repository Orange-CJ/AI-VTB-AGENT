import type { TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import type { RequestListener } from 'node:http'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../../contracts/index'
import { Window } from '../../server/Window'
import { ContextManager } from '../../server/ContextManager'
import { Metrics } from '../../server/Metrics'
import { TurnCoordinator, type CoordinatorDeps } from '../../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, samplePcm } from '../fixtures'
import { fixtureDir } from './workspace'
import { llmEndpoint } from './sse'

export async function setupCoordinator(
  t: TestContext,
  llm: RequestListener,
  options: {
    configOverrides?: Partial<ReturnType<typeof makeDummyConfig>>
    settingsOverrides?: Partial<typeof baseSettings>
    idleIntervalOverrideMs?: number
    device?: CoordinatorDeps['device']
    ttsReady?: boolean
    context?: ContextManager
  } = {}
) {
  const dir = await fixtureDir(t, 'vtuber-coordinator-')
  const llmUrl = await llmEndpoint(t, llm)
  const metrics = new Metrics()
  const context = options.context ?? new ContextManager(async () => '', undefined, {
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
      llmUrl,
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
        spokenSentences.push({ ...sentence })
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
