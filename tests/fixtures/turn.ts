import { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../../contracts/index'
import { Window } from '../../server/Window'
import { ContextManager } from '../../server/ContextManager'
import { Metrics } from '../../server/Metrics'
import { TurnCoordinator, type CoordinatorDeps } from '../../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from '../fixtures'

export const firstSentence = '欢迎你来到直播间。'
export const secondSentence = '今天我们聊点新的。'
export const longSentence = '欢迎你来到直播间，今晚我们先和大家打个招呼，再一起聊聊最近发生的趣事。'
export const samples = Float32Array.of(0.25, -0.5)

export function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

export function useTestKey(t: TestContext) {
  const key = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'turn-test-key'
  t.after(() => {
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
  })
}

export async function setupTurn(
  t: TestContext,
  llm: RequestListener,
  options: {
    device?: CoordinatorDeps['device']
    tts?: CoordinatorDeps['tts']
    ttsPlaybackMode?: CoordinatorDeps['config']['ttsPlaybackMode']
    synthesize?: CoordinatorDeps['tts']['synthesize']
    cutoffAcknowledged?: Promise<void>
    submitAcknowledged?: Promise<void>
    plugins?: CoordinatorDeps['plugins']
    observe?: CoordinatorDeps['observe']
    thinking?: 'disabled' | 'low'
    blockedWords?: string[]
    blockedReply?: string
    shutdownSignal?: AbortSignal
  } = {}
) {
  const endpoint = createServer(llm)
  endpoint.listen(0, '127.0.0.1')
  t.after(() => {
    endpoint.close()
    endpoint.closeAllConnections()
  })
  await once(endpoint, 'listening')
  const address = endpoint.address()
  assert.ok(address && typeof address === 'object')
  useTestKey(t)
  const metrics = new Metrics()
  const context = new ContextManager(async () => '', undefined, { enabled: true, ttlDays: 30 })
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const deviceCalls: string[] = []
  const submissions: { chunk: AudioChunk; sentence: Sentence; signal: AbortSignal }[] = []
  const sentences: Sentence[] = []
  const device: CoordinatorDeps['device'] = options.device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit(chunk, sentence, signal) {
      submissions.push({ chunk, sentence, signal })
      deviceCalls.push('submit')
      notices.emit('submit')
      await options.submitAcknowledged
    },
    async end() { deviceCalls.push('end'); notices.emit('end') },
    async cutoff() {
      deviceCalls.push('cutoff')
      await options.cutoffAcknowledged
    },
  }
  const synthesize: CoordinatorDeps['tts']['synthesize'] = options.synthesize ?? (async function* () {
    yield { samples, sampleRate: audioFormat.sampleRate }
  })
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({
      llmUrl: 'http://127.0.0.1:' + address.port + '/v1/chat/completions',
      ttsPlaybackMode: options.ttsPlaybackMode ?? 'stream',
      blockedWords: options.blockedWords ?? [],
      ...(options.blockedReply !== undefined && { blockedReply: options.blockedReply }),
    }),
    runtimeDirectory: 'unused',
    metrics,
    context,
    tts: options.tts ?? {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence, signal, onFailure, onFatal, allowSpeech) {
        sentences.push(sentence)
        yield* synthesize(sentence, signal, onFailure, onFatal, allowSpeech)
      },
    },
    device,
    voices: ['bench'],
    plugins: options.plugins,
    initialSettings: { ...baseSettings, thinking: options.thinking ?? baseSettings.thinking },
    initialStageState: {},
    shutdownSignal: options.shutdownSignal ?? new AbortController().signal,
    observe: options.observe ?? (() => {}),
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach({
    publish(event) {
      events.push(event)
      if (event.type === 'speak_done') deviceCalls.push('speak_done')
      notices.emit(event.type, event)
    },
    updateSettings() {},
    updateStageState() {},
  }, window)

  function start(viewer = makeEvent(), timeoutMs = 3500) {
    const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(timeoutMs) })
    window.accept(viewer)
    window.flush()
    return done.then(([event]) => event as Payload<ServerPayloads, 'speak_done'>)
  }

  return { coordinator, context, metrics, events, notices, sentences, submissions, deviceCalls, window, start }
}
