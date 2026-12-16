import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener, type ServerResponse } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  audioFormat,
  initial,
  timing,
  type AudioChunk,
  type ClientFrame,
  type Payload,
  type Sentence,
  type ServerPayloads,
} from '../contracts/index'
import { Window } from '../server/Window'
import { PluginHost } from '../server/PluginHost'
import { normalizeWorld } from '../server/DanmakuClient'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { CosyEngine } from '../server/CosyEngine'
import { WorkerProcess } from '../server/WorkerProcess'
import { DeviceSink } from '../server/DeviceSink'
import { parseRetryAfterMs, TurnCoordinator, type CoordinatorDeps } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

test('TurnCoordinator PREVIEW with zero PCM output emits speak_done ok=false and ack ok=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-preview-zero-'))
  try {
    const metrics = new Metrics()
    const published: Payload<ServerPayloads>[] = []
    let endCalls = 0
    let cutoffCalls = 0
    const tts = {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      segmentText: false,
      firstBufferSec: 0,
      async *synthesize(_sentence: Sentence, _signal: AbortSignal): AsyncGenerator<AudioChunk> {
        // Yield 0 PCM chunks to simulate skipped sentence failure
      },
    }
    const device = {
      ready: true,
      pid: 0,
      filler: () => false,
      submit: async () => {},
      end: async () => {
        endCalls++
      },
      cutoff: async () => {
        cutoffCalls++
      },
    }

    const coordinator = new TurnCoordinator({
      config: makeDummyConfig(),
      runtimeDirectory: dir,
      metrics,
      context: new ContextManager(async () => ''),
      tts,
      device,
      voices: ['bench'],
      initialSettings: baseSettings,
      initialStageState: {},
      shutdownSignal: new AbortController().signal,
      observe: () => {},
      auditDirectory: null,
    })
    coordinator.attach(
      {
        publish: event => {
          published.push(event)
        },
        updateSettings() {},
        updateStageState() {},
      },
      new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
    )

    await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'preview-empty', voice: 'bench' })

    const speakDone = published.find(e => e.type === 'speak_done')
    const ack = published.find(e => e.type === 'ack')
    assert.ok(speakDone, 'Expected speak_done event')
    assert.equal(speakDone.ok, false)
    assert.ok(ack, 'Expected ack event')
    assert.equal(ack.requestId, 'preview-empty')
    assert.equal(ack.ok, false)
    assert.equal(endCalls, 0)
    assert.equal(cutoffCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const firstSentence = '欢迎你来到直播间。'
const secondSentence = '今天我们聊点新的。'
const longSentence = '欢迎你来到直播间，今晚我们先和大家打个招呼，再一起聊聊最近发生的趣事。'
const samples = Float32Array.of(0.25, -0.5)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function writeDelta(response: ServerResponse, content: string): void {
  response.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n')
}

function finishStream(response: ServerResponse): void {
  response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

function useTestKey(t: TestContext) {
  const key = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'turn-test-key'
  t.after(() => {
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
  })
}

async function setupTurn(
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

for (const source of ['live', 'preview'] as const) {
  test(`${source} drains an interrupt between device end and result publication`, async t => {
    const entered = deferred()
    const ended = deferred()
    const stopped = deferred()
    const turn = await setupTurn(t, (_, response) => {
      writeDelta(response, firstSentence)
      finishStream(response)
    }, {
      device: {
        ready: true, pid: 0, filler: () => false,
        async submit() { return true },
        end() { entered.resolve(); return ended.promise },
        cutoff() { return stopped.promise },
      },
    })
    const run = source === 'live' ? turn.start() :
      turn.coordinator.handleCommand({ type: 'PREVIEW', requestId: 'stop-preview', voice: 'bench' })
    await entered.promise
    ended.resolve()
    queueMicrotask(() => turn.coordinator.interrupt('operator'))
    await new Promise<void>(resolve => setImmediate(resolve))
    const beforeRelease = turn.events.map(e => e.type)
    stopped.resolve()
    await run
    assert.ok(beforeRelease.includes('BARGE_IN'))
    assert.ok(!beforeRelease.includes('speak_done') && !beforeRelease.includes('ack'))
    assert.deepEqual(turn.events.filter(e => e.type === 'speak_done').map(e => [e.ok, e.cancelled]), [[false, true]])
    if (source === 'preview') assert.equal(turn.events.find(e => e.type === 'ack')?.ok, false)
  })

  for (const phase of ['submit', 'end'] as const) {
    test(`${source} settles a failed device ${phase} once and allows the next playback`, async t => {
      const calls: string[] = []
      let failing = true
      const turn = await setupTurn(t, (_, response) => {
        writeDelta(response, firstSentence)
        finishStream(response)
      }, {
        device: {
          ready: true, pid: 0, filler: () => false,
          async submit() { calls.push('submit'); return !(failing && phase === 'submit') },
          async end() { calls.push('end'); return !(failing && phase === 'end') },
          async cutoff() { calls.push('cutoff') },
        },
      })
      const play = async (id: string) => source === 'live'
        ? (await turn.start(makeEvent({ id, uid: id }))).ok
        : turn.coordinator.playLocal(id, firstSentence, 'bench', 'neutral')
      assert.equal(await play('101'), false)
      assert.equal(calls.filter(c => c === 'end').length, phase === 'submit' ? 0 : 1)
      assert.equal(calls.filter(c => c === 'cutoff').length, phase === 'submit' ? 1 : 0)
      failing = false
      calls.length = 0
      assert.equal(await play('102'), true)
      assert.deepEqual(calls, ['submit', 'end'])
      assert.deepEqual(turn.events.filter(e => e.type === 'speak_done').map(e => e.ok), [false, true])
    })
  }
}

test('operator latency distinguishes reasoning, first PCM, acceptance and the first scheduled playout', async t => {
  const turn = await setupTurn(t, (_, response) => {
    response.write('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n')
    writeDelta(response, '[emotion:happy] ')
    writeDelta(response, firstSentence)
    finishStream(response)
  }, {
    device: {
      ready: true, pid: 0, filler: () => false,
      async submit(_, sentence, _signal, written) {
        written!()
        for (const latencyMs of [50, 500]) {
          turn.coordinator.emit({ type: 'playback_start', id: sentence.id, ts: Date.now() + latencyMs, latencyMs })
        }
        return true
      },
      async end() {}, async cutoff() {},
    },
  })
  const done = await turn.start()
  assert.deepEqual(turn.events.flatMap(e => e.type === 'control' ? [e.gaze_target] : []),
    ['danmaku_box', 'danmaku_box', 'danmaku_box', 'camera'])
  const { turns, percentiles } = turn.metrics.timings()
  assert.equal(turns.length, 1)
  assert.equal(turns[0].id, done.id)
  const { stages } = turns[0]
  for (const [key, value] of Object.entries(stages)) assert.ok(value !== null && value >= 0, key)
  assert.ok(stages.device! >= 49 && stages.device! < 250)
  assert.ok(stages.total! > done.firstAudioMs!)
  assert.equal(percentiles.total.p95, stages.total)
})

test('an accepted write without a device report leaves playout unknown and keeps the last 100 turns', async t => {
  const turn = await setupTurn(t, (_, response) => {
    writeDelta(response, firstSentence)
    finishStream(response)
  })
  const done = await turn.start()
  assert.equal(typeof done.firstAudioMs, 'number')
  const [sample] = turn.metrics.timings().turns
  assert.equal(sample.stages.total, null)
  for (let i = 1; i <= 100; i++) {
    turn.metrics.recordTurn({ ...sample, id: String(i), stages: { ...sample.stages, window: i } })
  }
  const { turns, percentiles } = turn.metrics.timings()
  assert.equal(turns.length, 100)
  assert.equal(turns.at(-1)?.id, '100')
  assert.deepEqual(percentiles.window, { n: 100, p50: 50, p95: 95 })
  assert.deepEqual(percentiles.total, { n: 0, p50: null, p95: null })
})

test('filler reaches the device only when an LLM key is configured', async t => {
  const filler = t.mock.fn(() => true)
  const { coordinator } = await setupTurn(t, () => assert.fail(), {
    device: { ready: true, pid: 0, filler, async submit() {}, async end() {}, async cutoff() {} },
  })
  delete process.env.DEEPSEEK_API_KEY
  assert.equal(coordinator.canTriggerFiller('without-key'), false)
  assert.equal(filler.mock.callCount(), 0)
  process.env.DEEPSEEK_API_KEY = 'turn-test-key'
  assert.equal(coordinator.canTriggerFiller('with-key'), true)
  assert.equal(filler.mock.callCount(), 1)
})

for (const phase of ['kernel-abort', 'after-close-and-wait']) {
  test(`local playback rejects demo and PREVIEW during ${phase}`, async t => {
    const shutdown = new AbortController()
    const turn = await setupTurn(t, () => assert.fail('unexpected LLM request'), { shutdownSignal: shutdown.signal })
    if (phase === 'kernel-abort') shutdown.abort()
    else {
      turn.coordinator.close()
      await turn.coordinator.waitForActiveTurn()
    }
    const reply = await turn.coordinator.handleDemo({ type: 'speak', text: '关机后的播报', emotion: 'neutral' })
    await turn.coordinator.handleCommand({ type: 'PREVIEW', requestId: 'late', voice: 'bench' })
    assert.equal(reply.ok, false)
    assert.deepEqual(turn.events.map(e => e.type), ['ack'])
    assert.ok(turn.events[0].type === 'ack' && !turn.events[0].ok)
    assert.deepEqual(turn.sentences, [])
    assert.deepEqual(turn.deviceCalls, [])
  })
}

test('paused queue retains distinct candidates, counts displaced windows and supports a single manual reply', async t => {
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) })
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  for (let i = 0; i < 80; i++) turn.window.accept(makeEvent({ uid: String(i + 1), text: '消息' + i }))
  const waiting = () => c.operatorStatus.waiting
  assert.deepEqual(waiting().map(row => row.text), ['消息72', '消息64', '消息56'])
  assert.equal(turn.metrics.counters.get('drop.pending_replaced'), 7)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 56)
  const id = waiting()[2].id
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pin', op: 'pin', id })
  assert.equal(waiting()[0].id, id)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'skip', op: 'skip', id: waiting()[1].id })
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'one', op: 'reply', id })
  assert.equal((await done)[0].id, id)
  assert.equal(c.operatorStatus.paused, true)
  assert.equal(c.pendingCount, 1)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'stale', op: 'reply', id })
  assert.ok(turn.events.some(e => e.type === 'ack' && e.requestId === 'stale' && !e.ok))
  const next = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
  assert.ok((await next)[0].ok)
  assert.equal(c.pendingCount, 0)
})

test('paused queue expires chat before paid replies and exposes capped overflow and expiry records', async t => {
  const turn = await setupTurn(t, () => assert.fail('paused or expired reply reached LLM'))
  const c = turn.coordinator
  let now = 100000
  t.mock.method(performance, 'now', () => now)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  const add = (i: number) => {
    turn.window.accept(makeEvent({ uid: String(i), tags: [i ? 'sc' : 'chat'], text: '消息' + i }))
    turn.window.flush()
  }
  for (let i = 0; i <= 5; i++) add(i)
  assert.equal(c.pendingCount, 6)
  assert.equal(c.operatorStatus.waiting.at(-1)!.kind, 'chat')
  now += 15000
  add(6)
  assert.equal(turn.metrics.counters.get('drop.pending_expired'), 1)
  for (let i = 7; i <= 37; i++) add(i)
  assert.deepEqual(c.operatorStatus.waiting.map(item => item.text), [1, 2, 3, 4, 5, 6].map(i => '消息' + i))
  assert.equal(c.operatorStatus.recentPaid.length, 30)
  assert.equal(c.operatorStatus.recentPaid[0].text, '消息37')
  assert.ok(c.operatorStatus.recentPaid.every(row => row.outcome === 'overflow'))
  now += 60000
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
  assert.equal(c.pendingCount, 0)
  assert.equal(c.operatorStatus.recentPaid.filter(row => row.outcome === 'expired').length, 6)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 38)
  assert.equal(c.operatorStatus.busy, false)
})

test('a chat upgraded to SC keeps the payment arrival order at queue capacity', async t => {
  const turn = await setupTurn(t, () => assert.fail('paused reply reached LLM'))
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(makeEvent({ uid: '7' }))
  for (let i = 1; i <= 7; i++) turn.window.accept(makeEvent({ tags: ['sc'], uid: String(i), text: 'SC' + i }))
  turn.window.flush()
  assert.deepEqual(c.operatorStatus.waiting.map(row => row.text), ['SC1', 'SC2', 'SC3', 'SC4', 'SC5', 'SC6'])
  assert.deepEqual(c.operatorStatus.recentPaid.map(row => [row.text, row.outcome]), [['SC7', 'overflow']])
})

for (const tag of ['sc', 'guard'] as const) {
  test('unplayed ' + tag + ' retry keeps its same-window FIFO slot at capacity', async t => {
    const requested = deferred()
    const turn = await setupTurn(t, req => { req.resume(); requested.resolve() })
    const c = turn.coordinator
    const count = tag === 'sc' ? 7 : 6
    if (tag === 'sc') {
      turn.context.importState({ schemaVersion: 1, summary: '历史摘要', summarizedEventIds: ['old-sc'] })
    }
    const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
    turn.window.accept(makeEvent({ uid: String(count) }))
    for (let i = 1; i <= count; i++) turn.window.accept(makeEvent({ tags: [tag], uid: String(i), text: tag + i }))
    turn.window.flush()
    await Promise.race([requested.promise, done])
    assert.equal(c.operatorStatus.current?.text, tag + 1)
    if (tag === 'sc') c.revokeEvents(['old-sc'])
    else {
      turn.window.accept(makeEvent({ uid: '42', tags: ['sc'], text: 'SC' }))
      turn.window.flush()
    }
    await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
    assert.ok((await done)[0].cancelled)
    assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
    const expected = Array.from({ length: count - 1 }, (_, i) => tag + (i + 1))
    if (tag === 'guard') expected.unshift('SC')
    assert.deepEqual(c.operatorStatus.waiting.map(row => row.text), expected)
    assert.deepEqual(c.operatorStatus.recentPaid.map(row => [row.text, row.outcome]), [[tag + count, 'overflow']])
  })
}

for (const started of [false, true]) test(`targeted demo stop ${started ? 'after' : 'before'} playback_start preserves SC and ignores stale ids`, async t => {
  const gate = deferred()
  const turn = await setupTurn(t, () => assert.fail('paused reply reached LLM'), { submitAcknowledged: gate.promise })
  t.after(() => gate.resolve())
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(makeEvent({ uid: '1', tags: ['sc'] }))
  turn.window.flush()
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: 'stale' })).ok, false)
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  const demo = await c.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
  assert.ok(demo.id)
  await submitted
  if (started) {
    for (const index of [0, 1]) c.emit({ type: 'playback_start', id: demo.id, index, ts: Date.now(), latencyMs: 0 })
    assert.equal(turn.events.filter(e => e.type === 'control' && e.text_chunk === firstSentence).length, 1)
  }
  turn.window.accept(makeEvent({ uid: '2', tags: ['sc'] }))
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: 'stale' })).ok, false)
  assert.deepEqual(turn.deviceCalls, ['submit'])
  const stopped = c.handleDemo({ type: 'stop_demo', id: demo.id })
  gate.resolve()
  assert.equal((await stopped).ok, true)
  assert.equal(turn.deviceCalls.filter(call => call === 'cutoff').length, 1)
  assert.ok(turn.window.hasCandidates)
  turn.window.flush()
  assert.equal(c.pendingCount, 2)
  assert.equal(c.operatorStatus.recentPaid.length, 0)
})

test('current interrupt preserves pending and in-window SC, explicit clear cancels both, revoke scrubs receipts', async t => {
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, longSentence) })
  const sent = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2000) })
  const c = turn.coordinator
  const sc = (id: string) => makeEvent({ id, uid: id, tags: ['sc'], text: '内容' + id })
  const done = turn.start(sc('1'))
  await sent
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(sc('2'))
  turn.window.flush()
  turn.window.accept(sc('3'))
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: c.operatorStatus.current!.id })).ok, false)
  assert.equal(turn.deviceCalls.includes('cutoff'), false)
  await c.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
  assert.ok((await done).cancelled)
  assert.equal(c.pendingCount, 1)
  assert.ok(turn.window.hasCandidates)
  await c.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  assert.equal(c.pendingCount, 0)
  assert.equal(turn.window.hasCandidates, false)
  assert.deepEqual(c.operatorStatus.recentPaid.map(row => row.outcome), ['cancelled', 'cancelled', 'interrupted'])
  c.revokeEvents(['3'])
  assert.ok(c.operatorStatus.recentPaid.some(row => row.outcome === 'revoked' && !row.nickname && !row.text))
  assert.ok(!JSON.stringify(c.operatorStatus).includes('内容3'))
})

test('TurnCoordinator zero PCM fails the turn without consuming the viewer reply slot', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  }, { async *synthesize() {} })
  const markReplied = t.mock.method(turn.window, 'markReplied')
  const done = await turn.start()
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.equal(done.firstAudioMs, null)
  assert.equal(markReplied.mock.callCount(), 0)
  assert.deepEqual(turn.context.exportState().profiles, {})
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
  assert.equal(done.captionOnly, true)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, 'caption_only')
  assert.equal(pair.captionChars, firstSentence.length)
  assert.equal(pair.said, '')
  const prompt = turn.context.assemble(makeEvent(), [], baseSettings)
  assert.match(prompt.at(-2)!.content, /仅发送字幕/)
  assert.ok(!JSON.stringify(prompt).includes(firstSentence))
})

test('device end confirms only successful TTS segments when one has no PCM', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, '[emotion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(res)
  }, {
    async *synthesize(sentence) {
      if (sentence.index === 0) yield { samples, sampleRate: audioFormat.sampleRate }
    },
  })
  const done = await turn.start()
  assert.equal(done.ok, false)
  assert.equal(done.captionOnly, undefined)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, 'partial')
  assert.equal(pair.said, firstSentence)
  assert.ok(!JSON.stringify(turn.context.assemble(makeEvent(), [], baseSettings)).includes(secondSentence))
})

for (const future of [false, true]) test('interrupt only credits a preceding segment after playout, future=' + future, async t => {
  const second = deferred()
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, '[emotion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(res)
  }, {
    device: {
      ready: true, pid: 0, filler: () => false, async end() {}, async cutoff() {},
      async submit(_, { id, index }, signal) {
        const ts = Date.now() + (index === 1 && future ? 10000 : -10)
        turn.coordinator.emit({ type: 'playback_start', id, index, ts, latencyMs: 0 })
        if (index === 1) {
          second.resolve()
          await once(signal, 'abort')
        }
      },
    },
  })
  const done = turn.start()
  await Promise.race([second.promise, done.then(() => assert.fail('expected second segment'))])
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'stop' })
  assert.ok((await done).cancelled)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, future ? 'unconfirmed' : 'partial')
  assert.equal(pair.said, future ? '' : firstSentence)
  const reply = turn.context.assemble(makeEvent(), [], baseSettings).at(-2)!.content
  assert.match(reply, /被打断/)
  assert.equal(reply.includes(firstSentence), !future)
  assert.ok(!reply.includes(secondSentence))
})

test('TurnCoordinator streams danmaku through the LLM, TTS and device before speak_done', async t => {
  let body = ''
  const turn = await setupTurn(t, async (request, response) => {
    request.setEncoding('utf8')
    for await (const part of request) body += part
    writeDelta(response, '[emot')
    writeDelta(response, 'ion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(response)
  })
  const uid = '1001'
  const viewer = makeEvent({ uid, text: '今天直播聊什么？' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, true)
  assert.equal(done.cancelled, false)
  assert.equal(typeof done.firstAudioMs, 'number')
  assert.deepEqual(Object.keys(done).sort(), ['cancelled', 'firstAudioMs', 'id', 'ok', 'type'])
  assert.deepEqual(JSON.parse(JSON.parse(body).messages.at(-1).content).selected, {
    kind: 'chat', nickname: viewer.nickname, text: viewer.text,
  })
  assert.equal(turn.context.getMemorySnapshot().pairs[0].kind, 'chat')
  assert.deepEqual(turn.sentences.map(({ id, index, text, emotion }) => [id, index, text, emotion]), [
    [done.id, 0, firstSentence, 'happy'],
    [done.id, 1, secondSentence, 'sad'],
  ])
  const visible = turn.events.flatMap(event =>
    event.type === 'control' && event.text_chunk !== undefined ? [[event.emotion_tag, event.text_chunk]] : []
  )
  assert.deepEqual(visible, [
    ['happy', firstSentence],
    ['sad', secondSentence],
  ])
  assert.deepEqual(turn.events.flatMap(e => e.type === 'control' ? [e.gaze_target] : []),
    ['danmaku_box', 'camera', 'camera'])
  assert.deepEqual(turn.submissions.map(({ chunk }) => [...chunk.samples]), [[0.25, -0.5], [0.25, -0.5]])
  assert.deepEqual(turn.deviceCalls, ['submit', 'submit', 'end', 'speak_done'])
  assert.equal(turn.context.getMemorySnapshot().pairs[0].delivery, 'spoken')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, firstSentence + secondSentence)
  assert.equal(turn.events.filter(event => event.type === 'THINKING_END').length, 1)
  assert.equal(turn.context.exportState().profiles[uid].hitCount, 1)
})

test('TurnCoordinator BARGE_IN aborts upstream and waits for device cutoff before speak_done', async t => {
  const disconnected = new EventEmitter()
  const cutoff = new EventEmitter()
  const cutoffAcknowledged = once(cutoff, 'ack', { signal: AbortSignal.timeout(2500) }).then(() => {})
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.once('close', () => disconnected.emit('close'))
    writeDelta(response, firstSentence)
  }, { cutoffAcknowledged })
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2000) })
  const closed = once(disconnected, 'close', { signal: AbortSignal.timeout(2000) })
  const completion = turn.start()
  await submitted
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'operator' })
  await closed
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  cutoff.emit('ack')
  const done = await completion
  assert.equal(turn.submissions[0].signal.aborted, true)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, true)
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff', 'speak_done'])
  assert.ok(turn.events.some(event => event.type === 'BARGE_IN' && event.id === done.id))
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('M23 stream watchdog drops an unfinished marker but keeps the spoken prefix', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence + '[emotion:hap')
  })
  const done = await turn.start(makeEvent(), timing.llmAbortMs + 2500)
  assert.equal(done.ok, false)
  assert.equal(turn.metrics.faults.has('llm_cut'), true)
  assert.equal(turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join(''), firstSentence)
  assert.equal(turn.sentences.map(s => s.text).join(''), firstSentence)
})

for (const status of [401, 403, 429, '401', '429']) {
  test(`M21 stream HTTP status overrides business code for turn policy ${typeof status} ${status}`, async t => {
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      const raw = { status, error: { code: 'provider_code', message: 'failure' } }
      response.end('data: ' + JSON.stringify(raw) + '\n\n')
    })
    await turn.start()
    assert.equal(turn.metrics.counters.get('llm.error.provider_code'), 1)
    assert.equal(turn.metrics.counters.has('llm.error.llm_cut'), false)
    const state = turn.coordinator as any
    assert.equal(state.llmAuthBlocked, Number(status) !== 429)
    assert.equal(state.mutedUntil > performance.now(), Number(status) === 429)
    assert.equal(turn.coordinator.operatorStatus.llm, Number(status) === 429 ? 'cooldown' : 'auth_failed')
    assert.equal(turn.coordinator.operatorStatus.failures, 1)
  })
}

test('a stalled usage tail cannot turn a completed reply into a cut stream', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    writeDelta(response, '这句话已经说完。')
    response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const done = turn.start(makeEvent(), timing.llmAbortMs + 2000)
  await ended
  assert.deepEqual(turn.deviceCalls, ['submit', 'end'])
  assert.equal((await done).ok, true)
  assert.equal(turn.metrics.faults.has('llm_cut'), false)
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
})

for (const status of [401, 429]) test('SSE error after finish still applies turn policy ' + status, async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.write('data: {"choices":[{"delta":{"content":"已经说完。"},"finish_reason":"stop"}]}\n\n')
    setTimeout(() => response.end('data: ' + JSON.stringify({ status, error: { code: status } }) + '\n\ndata: [DONE]\n\n'), 450)
  })
  const done = await turn.start()
  assert.equal(done.ok, false)
  assert.equal(turn.coordinator.llmState, status === 401 ? 'auth_failed' : 'cooldown')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'truncated')
  assert.deepEqual(turn.context.exportState().profiles, {})
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.sentences.map(s => s.text).join(''), '已经说完。')
})

for (const tail of ['done', '401', '429', 'idle']) test('priority waits for the SSE tail after playback ends: ' + tail, async t => {
  let response!: ServerResponse
  let requests = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    if (++requests > 1) {
      writeDelta(res, secondSentence)
      finishStream(res)
      return
    }
    response = res
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const settled = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  const proactive = tail === 'idle'
  turn.coordinator.schedule({
    id: 'first', selected: makeEvent({ uid: '1001' }), others: [],
    arrived: performance.now(), priority: proactive ? -1 : 0, proactive,
  })
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  turn.window.accept(makeEvent({ id: 'next', tags: proactive ? ['chat'] : ['sc'], uid: '2002' }))
  turn.window.flush()
  const success = tail === 'done' || proactive
  const error = success ? '' : 'data: ' + JSON.stringify({ status: Number(tail), error: { code: tail } }) + '\n\n'
  response.end(error + 'data: [DONE]\n\n')
  const [first] = await settled
  assert.equal(first.cancelled, false)
  assert.equal(first.ok, success)
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  assert.equal(turn.deviceCalls.includes('cutoff'), false)
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, success ? 'done' : 'truncated')
  if (success) {
    await turn.coordinator.waitForActiveTurn()
    assert.equal(requests, 2)
    assert.equal(turn.context.getMemorySnapshot().pairs[1].eventId, 'next')
    if (!proactive) {
      assert.equal(turn.context.exportState().profiles['1001'].hitCount, 1)
      assert.ok(turn.window.isCoolingDown('1001', performance.now()))
    }
  } else {
    assert.equal(requests, 1)
    assert.equal(turn.coordinator.llmState, tail === '401' ? 'auth_failed' : 'cooldown')
    assert.equal(turn.coordinator.pendingCount, tail === '401' ? 0 : 1)
  }
})

test('an interrupt during the SSE tail cancels settlement even after device end', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const completion = turn.start()
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  turn.coordinator.interrupt('operator')
  const done = await completion
  assert.equal(done.cancelled, true)
  assert.equal(done.ok, false)
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'cutoff', 'speak_done'])
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'interrupted')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, '已播完。')
})

for (const status of [429, 503]) test(`TurnCoordinator ${status} honors Retry-After and mutes the next turn`, async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(status, { 'Retry-After': '60' }).end()
  })
  const first = await turn.start()
  const before = turn.events.length
  void turn.start(makeEvent({ uid: '2002' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(requests, 1)
  const updates = turn.events.slice(before)
  assert.deepEqual(updates.map(e => e.type), ['operator_status'])
  assert.ok(updates[0].type === 'operator_status' && updates[0].llm === 'cooldown')
  assert.equal(updates[0].waiting.length, 1)
  assert.equal(updates[0].busy, false)
  for (const done of [first]) {
    assert.equal(done.ok, false)
    assert.equal(done.cancelled, false)
    assert.equal(done.firstAudioMs, null)
  }
  assert.equal(turn.metrics.counters.get(`llm.error.${status}`), 1)
  assert.ok(turn.metrics.faults.has('llm_http'))
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
  assert.deepEqual(turn.context.exportState().profiles, {})
})

for (const next of ['captions', 'interrupt', 'auth', 'blocked']) {
  test(`TTS failure cuts off immediately and shares the cutoff with subsequent ${next}`, async t => {
    let stream!: ServerResponse
    const cutoff = deferred()
    const ack = deferred()
    const submitted = deferred()
    t.after(() => ack.resolve())
    const calls: string[] = []
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      stream = response
      writeDelta(response, longSentence)
    }, {
      async *synthesize(_sentence, _signal, _onFailure, onFatal) {
        if (next === 'blocked') {
          void submitted.promise.then(() => onFatal!(new Error('worker exited during submit')))
        }
        yield { samples, sampleRate: audioFormat.sampleRate }
        throw new Error('synthetic TTS failure')
      },
      device: {
        ready: true, pid: 0, filler: () => next === 'auth',
        async submit(_chunk, _sentence, signal) {
          calls.push('submit')
          if (next === 'blocked') {
            submitted.resolve()
            await once(signal, 'abort', { signal: AbortSignal.timeout(2000) })
          }
        },
        async end() { calls.push('end') },
        async cutoff() {
          calls.push('cutoff')
          cutoff.resolve()
          await ack.promise
        },
      },
    })
    const completion = turn.start()
    // Keep SSE open until queued audio has been revoked.
    await Promise.race([cutoff.promise, completion])
    assert.deepEqual(calls, ['submit', 'cutoff'])
    assert.equal(turn.events.some(e => e.type === 'speech_end'), false)
    if (next === 'interrupt') await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op' })
    else if (next === 'auth') stream.end('data: {"status":401,"error":{"message":"expired"}}\n\n')
    else {
      const ended = once(turn.notices, 'speech_end', { signal: AbortSignal.timeout(1500) })
      ack.resolve()
      await ended
      const caption = once(turn.notices, 'control', { signal: AbortSignal.timeout(1500) })
      writeDelta(stream, secondSentence)
      finishStream(stream)
      assert.equal((await caption)[0].text_chunk, secondSentence)
    }
    assert.equal(turn.events.some(e => e.type === 'speak_done'), false)
    ack.resolve()
    const done = await completion
    assert.equal(done.ok, false)
    assert.equal(done.cancelled, next === 'interrupt')
    assert.deepEqual(calls, ['submit', 'cutoff'])
    assert.equal(turn.events.filter(e => e.type === 'speech_end').length, next === 'interrupt' ? 0 : 1)
    if (next === 'auth') assert.equal(turn.metrics.counters.get('llm.error.401'), 1)
    assert.deepEqual(turn.context.exportState().profiles, {})
  })
}

test('B04 provider truncation still plays the prefix without counting a completed viewer reply', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    response.end('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n')
  })
  const viewer = makeEvent({ uid: '2036', text: '我喜欢喝茶' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.metrics.faults.has('llm_cut'), true)
  assert.equal(turn.metrics.counters.get('llm.incomplete'), 1)
  assert.equal(turn.context.exportState().profiles['2036'], undefined)
  assert.equal(turn.window.isCoolingDown('2036'), false)
})

test('B02 a partial TTS sentence allows the next sentence to play but keeps the live turn incomplete', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, longSentence)
    writeDelta(response, secondSentence)
    finishStream(response)
  }, {
    async *synthesize(sentence, _signal, onFailure) {
      yield { samples, sampleRate: audioFormat.sampleRate }
      if (sentence.index === 0) onFailure!('partial')
    },
  })

  const viewer = makeEvent({ uid: '2037', text: '我喜欢喝茶' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.deepEqual(turn.submissions.map(item => item.sentence.index), [0, 1])
  assert.deepEqual(turn.deviceCalls, ['submit', 'submit', 'end', 'speak_done'])
  assert.equal(turn.context.exportState().profiles['2037'], undefined)
  assert.equal(turn.window.isCoolingDown('2037'), false)
})

test('TurnCoordinator terminates a turn after the device worker stalls while draining audio', async t => {
  const metrics = new Metrics()
  const notices = new EventEmitter()
  const device = new DeviceSink(makeDummyConfig(), metrics, () => {}, event => {
    notices.emit(String(event.type))
  }, null, {
    stallMs: 75,
    workerArgs: ['-e', [
      "const lines = require('node:readline').createInterface({ input: process.stdin })",
      "console.log(JSON.stringify({type:'ready'}))",
      "console.log(JSON.stringify({type:'capacity',samples:960}))",
      "lines.on('line', line => {",
      "  const {type} = JSON.parse(line)",
      "  if (type === 'end') console.log(JSON.stringify({type:'stalled'}))",
      "  if (type === 'close') process.exit(0)",
      "})",
    ].join('\n')],
  })
  t.after(() => device.close())
  const ready = once(notices, 'ready', { signal: AbortSignal.timeout(2500) })
  device.start()
  await ready
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  }, { device })
  const stalled = once(notices, 'stalled', { signal: AbortSignal.timeout(2500) })
  const completion = turn.start()
  await stalled
  const done = await completion
  assert.equal(done.cancelled, false)
  assert.equal(done.ok, false)
  assert.ok(metrics.faults.has('device_down'))
  assert.equal(turn.events.filter(event => event.type === 'speak_done').length, 1)
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator caps visible replies by Unicode character count', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, input)
  })
  await turn.start()
  const text = turn.events.flatMap(event =>
    event.type === 'control' && event.text_chunk !== undefined ? [event.text_chunk] : []
  ).join('')
  assert.equal(text, '鲸😀'.repeat(initial.maxReplyChars / 2))
})

test('TurnCoordinator watchdog aborts a silent LLM request and emits one terminal event', async t => {
  const notices = new EventEmitter()
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.once('close', () => notices.emit('close'))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.flushHeaders()
  })
  const timeoutMs = timing.llmFirstTokenMs + 2500
  const closed = once(notices, 'close', { signal: AbortSignal.timeout(timeoutMs) })
  const done = await turn.start(makeEvent(), timeoutMs)
  await closed
  assert.ok(turn.metrics.faults.has('llm_slow'))
  assert.ok(turn.metrics.faults.has('llm_cut'))
  assert.equal(turn.coordinator.operatorStatus.llm, 'timeout')
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
})

test('TurnCoordinator allows a first token beyond the old four-second budget', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const serverReady = new EventEmitter()
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.flushHeaders()
    serverReady.emit('response', response)
  })
  const responseReady = once(serverReady, 'response', { signal: AbortSignal.timeout(2500) })
  const done = turn.start()
  const [response] = await responseReady as [ServerResponse]

  now += timing.llmAbortMs + 1000
  t.mock.timers.tick(100)
  assert.equal(turn.metrics.faults.has('llm_cut'), false)
  writeDelta(response, firstSentence)
  finishStream(response)
  assert.equal((await done).ok, true)
})

for (const finish of [true, false]) {
  test(`TurnCoordinator excludes queue wait from LLM deadline (${finish ? 'finishes' : 'active deadline still applies'})`, { timeout: 5000 }, async t => {
    let now = 1_000
    t.mock.method(performance, 'now', () => now)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { promise: submitAcknowledged, resolve: releaseDevice } = deferred()
    const sentenceCount = 40
    let stream!: ServerResponse
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      stream = response
      writeDelta(response, longSentence.repeat(sentenceCount))
    }, { submitAcknowledged })
    t.after(releaseDevice)
    const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
    const done = turn.start()
    await submitted
    await new Promise<void>(resolve => setImmediate(resolve))

    now += timing.llmTurnDeadlineMs + 1000
    t.mock.timers.tick(100)
    assert.equal(turn.metrics.faults.has('llm_cut'), false)
    assert.equal(turn.submissions.length, 1)

    const { promise: drained, resolve: drain } = deferred()
    turn.notices.on('submit', () => {
      if (turn.submissions.length === sentenceCount) drain()
    })
    releaseDevice()
    await drained
    if (finish) {
      finishStream(stream)
    } else {
      now += timing.llmTurnDeadlineMs
      const nextDelta = once(turn.notices, 'control', { signal: AbortSignal.timeout(2500) })
      writeDelta(stream, secondSentence)
      await nextDelta
      t.mock.timers.tick(100)
    }
    assert.equal((await done).ok, finish)
    assert.equal(turn.metrics.faults.has('llm_cut'), !finish)
    assert.ok(turn.submissions.length >= sentenceCount)
  })
}

test('a local TTS error and BARGE_IN share the in-flight device cutoff', async t => {
  const ack = deferred()
  const turn = await setupTurn(t, (_request, response) => response.end(), {
    cutoffAcknowledged: ack.promise,
    async *synthesize() {
      yield { samples, sampleRate: audioFormat.sampleRate }
      throw new Error('local synthesis failed')
    },
  })
  t.after(() => ack.resolve())
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  const playback = turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
  await submitted
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op' })
  ack.resolve()
  await assert.rejects(playback, /local synthesis failed/)
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff', 'speak_done'])
})

test('TurnCoordinator interrupts local playback only once before device acknowledgement', async t => {
  const { promise: cutoffAcknowledged, resolve: releaseCutoff } = deferred()
  const { promise: submitAcknowledged, resolve: releaseDevice } = deferred()
  const turn = await setupTurn(t, (_request, response) => response.end(), { cutoffAcknowledged, submitAcknowledged })
  t.after(() => { releaseDevice(); releaseCutoff() })
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  const playback = turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
  await submitted
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'one' })
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'two' })
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  assert.equal(turn.events.filter(event => event.type === 'BARGE_IN').length, 1)
  releaseDevice()
  releaseCutoff()
  assert.equal(await playback, false)
})

for (const source of ['preview', 'active turn'] as const) {
  test(`Demo interrupt waits for the interrupted ${source} to release the device`, async t => {
    const gate = deferred()
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      writeDelta(response, firstSentence)
    }, { cutoffAcknowledged: gate.promise })
    t.after(() => gate.resolve())
    const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
    const playback = source === 'preview'
      ? turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
      : turn.start().then(done => done.ok)
    await submitted
    let replied = false
    const interrupt = turn.coordinator.handleDemo({ type: 'interrupt' }).then(reply => {
      replied = true
      return reply
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(replied, false)
    gate.resolve()
    assert.equal((await interrupt).ok, true)
    assert.equal(await playback, false)
    assert.equal((await turn.coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })).ok, true)
  })
}

test('TurnCoordinator retries a pending gift after real HTTP 429 cooldown', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    if (++requests === 1) {
      turn.coordinator.schedule({ id: 'pending-gift', priority: 3, selected: makeEvent({ tags: ['gift'] }), others: [], arrived: performance.now() })
      response.writeHead(429, { 'Retry-After': '1' })
      response.end('rate limited')
    } else {
      writeDelta(response, firstSentence)
      finishStream(response)
    }
  })
  const first = await turn.start(makeEvent({ tags: ['guard'] }))
  assert.equal(first.ok, false)
  const next = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  const [gift] = await next
  assert.equal(gift.id, 'pending-gift')
  assert.equal(gift.ok, true)
  assert.equal(turn.coordinator.operatorStatus.failures, 0)
  assert.ok(turn.coordinator.operatorStatus.lastReplyAt)
  assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, 'replied')
  assert.equal(requests, 2)
})

test('TurnCoordinator 401/403 blocks subsequent LLM requests and filler triggers', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(401).end('unauthorized')
  })
  const first = await turn.start()
  assert.equal(first.ok, false)
  assert.equal(turn.metrics.counters.get('llm.error.401'), 1)
  assert.ok(turn.metrics.faults.has('llm_http'))

  assert.equal(turn.coordinator.canTriggerFiller('blocked-turn'), false)
  void turn.start(makeEvent({ uid: '2003' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(requests, 1)
  assert.equal(turn.metrics.counters.get('drop.llm_auth'), 1)
})

test('TurnCoordinator 429 clamps Retry-After=0 to at least 1000ms backoff', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(429, { 'Retry-After': '0' }).end()
  })
  const first = await turn.start()
  assert.equal(first.ok, false)
  void turn.start(makeEvent({ uid: '2004' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(requests, 1)
})

for (const [name, mode, chunks, word, blockedReply, expected, allowed = false] of [
  ['keycap split in SSE', 'stream', ['这段台词出现了违1', '\uFE0F', '\u20E3禁词哦。' + secondSentence.repeat(36)], '违禁词', '', []],
  ['first job', 'adaptive', ['本轮是3号选手。'], '三号选手', '换个话题。', []],
  ['native emoji stripping', 'adaptive', ['听听违❶🄂禁词。'], '违禁词', '', []],
  ['across jobs', 'adaptive', ['本轮1[emotion:sad]2号选手。'], '一二号选手', '', ['本轮一']],
  ['per-job number boundaries', 'adaptive', ['本轮1[emotion:sad]2号选手。'], '十二号选手', '', ['本轮一', '二号选手。'], true],
  ['past a skipped job', 'adaptive', ['本轮1[emotion:sad]空音频[emotion:happy]2号选手。'], '一二号选手', '', ['本轮一', '空音频']],
  ['blocked fallback caption', 'stream', ['违禁词'], '违禁词', '违禁词。', []],
  ['blocked fallback speech', 'sentence', ['违禁词'], '三号选手', '3号选手。', []],
] as const) {
  test('Cosy speech safety handles ' + name, async t => {
    const tts = new CosyEngine(makeDummyConfig(), new Metrics())
    const worker = new WorkerProcess(process.execPath, [], async () => {}, () => {})
    tts['worker'] = worker
    tts.ready = true
    const spoken: string[] = []
    worker.send = async raw => {
      const { type, id, index, text } = raw as Sentence & { type: string }
      if (type !== 'synth') return
      spoken.push(text)
      if (text === '空音频') {
        await tts['receive'](worker, { type: 'end', id, index, cancelled: true })
        return
      }
      const data = Buffer.from(new Float32Array(240).fill(0.25).buffer).toString('base64')
      await tts['receive'](worker, { type: 'pcm', id, index, sampleCount: 240, data })
      await tts['receive'](worker, { type: 'end', id, index, samples: 240, activeGenerationMs: 1 })
    }
    const turn = await setupTurn(t, (_, response) => {
      for (const chunk of chunks) writeDelta(response, chunk)
      // The blocked opener must also wake a full sentence queue and a stalled SSE reader.
      if (chunks.length === 1) finishStream(response)
    }, { tts, ttsPlaybackMode: mode, blockedWords: ['违禁词', word], blockedReply })
    const done = await turn.start(makeEvent({ tags: ['sc'] }))
    assert.deepEqual(spoken, expected)
    assert.equal(done.ok, allowed)
    assert.equal(done.cancelled, false)
    assert.equal(done.captionOnly, undefined)
    assert.equal(turn.metrics.counters.get('safety.blocked') ?? 0, allowed ? 0 : 1)
    assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, allowed ? 'replied' : 'filtered')
    assert.equal(turn.context.getMemorySnapshot().pairs.length, allowed ? 1 : 0)
    const caption = turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join('')
    assert.ok(!caption.includes('违禁词'))
    if (allowed) assert.equal(caption, '本轮12号选手。')
    assert.equal(turn.deviceCalls.filter(call => call === 'cutoff').length, !allowed && caption ? 1 : 0)
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.reason), !allowed && caption ? ['safety'] : [])
  })
}

for (const tail of [401, 429, 'usage', 'interrupt', 'shutdown'] as const) {
  test('speech safety cuts audio but keeps the bounded SSE tail for ' + tail, async t => {
    let response!: ServerResponse
    let requests = 0
    const blocked = deferred()
    const tts = new CosyEngine(makeDummyConfig(), new Metrics())
    tts['worker'] = new WorkerProcess(process.execPath, [], async () => {}, () => {})
    tts.ready = true
    t.after(() => tts.close())
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      requests++
      response = res
      res.write('data: {"choices":[{"delta":{"content":"本轮是3号选手。"},"finish_reason":"stop"}]}\n\n')
    }, {
      tts, ttsPlaybackMode: 'adaptive', blockedWords: ['三号选手'],
      observe(source, event) { if (source === 'safety' && event.type === 'blocked') blocked.resolve() },
    })
    const c = turn.coordinator
    const done = turn.start(makeEvent({ tags: ['sc'] }), 2500)
    await Promise.race([blocked.promise, done])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(turn.deviceCalls, ['cutoff'])
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.reason), ['safety'])
    if (typeof tail === 'number') {
      turn.window.accept(makeEvent({ uid: '2002', tags: ['sc'] }))
      turn.window.flush()
      response.end('data: ' + JSON.stringify({ status: tail, error: { code: tail } }) + '\n\ndata: [DONE]\n\n')
    } else if (tail === 'usage') {
      response.end('data: {"choices":[],"usage":{"completion_tokens":5}}\n\ndata: [DONE]\n\n')
    } else if (tail === 'interrupt') {
      await c.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
    } else c.close()
    const result = await done
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, false)
    assert.equal(requests, 1)
    assert.equal(c.llmState, tail === 401 ? 'auth_failed' : tail === 429 ? 'cooldown' : 'idle')
    assert.equal(c.pendingCount, tail === 429 ? 1 : 0)
    assert.equal(c.operatorStatus.recentPaid[0].outcome, 'filtered')
    assert.equal(turn.context.getMemorySnapshot().pairs.length, 0)
    assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
    if (tail === 'usage') assert.deepEqual(turn.events.find(e => e.type === 'metrics')?.usage, { completion_tokens: 5 })
  })
}

for (const blockedReply of ['', '也包含违禁词']) {
  test('filtered SSE tail leaves SC free to preempt a gift with ' + (blockedReply ? 'blocked' : 'empty') + ' fallback', async t => {
    let response!: ServerResponse
    const blocked = deferred()
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      if (response) return // Keep the gift waiting for its first token.
      response = res
      res.write('data: {"choices":[{"delta":{"content":"违禁词"},"finish_reason":"stop"}]}\n\n')
    }, {
      blockedWords: ['违禁词'], blockedReply,
      observe(source, event) { if (source === 'safety' && event.type === 'blocked') blocked.resolve() },
    })
    const done = turn.start()
    await Promise.race([blocked.promise, done])
    await new Promise<void>(resolve => setImmediate(resolve))
    turn.window.accept(makeEvent({ uid: '2002', tags: ['gift'] }))
    turn.window.flush()
    response.end('data: [DONE]\n\n')
    assert.equal((await done).cancelled, false)
    assert.deepEqual(turn.deviceCalls, ['speak_done'])
    const gift = turn.coordinator.operatorStatus.current
    assert.equal(gift?.kind, 'gift')
    turn.window.accept(makeEvent({ uid: '3003', tags: ['sc'] }))
    turn.window.flush()
    await turn.coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
    await turn.coordinator.waitForActiveTurn()
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.id), [gift.id])
    assert.equal(turn.metrics.counters.has('priority.interrupt_rate_limited'), false)
    assert.deepEqual(turn.coordinator.operatorStatus.waiting.map(e => e.kind), ['sc', 'gift'])
  })
}

test('M25 safety tail clamped after stop remains truncated in memory', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, '甲'.repeat(initial.maxReplyChars + 1))
    finishStream(response)
  }, { blockedWords: ['不会匹配的词'] })
  const done = await turn.start()
  assert.equal(done.ok, true)
  assert.equal(turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join('').length, initial.maxReplyChars)
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'truncated')
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('M38 gift descriptions do not populate viewer profiles', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  })
  const done = await turn.start(makeEvent({ tags: ['gift'], uid: '3010', text: '我叫礼物描述' }))
  assert.equal(done.ok, true)
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator maxReplyChars clamp finishes with ok=true and marks viewer replied', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, input)
  })
  const viewer = makeEvent({ uid: '3001', text: '我叫测试员，帮我讲个长故事。' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, true)
  assert.equal(done.cancelled, false)
  assert.equal(turn.window.isCoolingDown(viewer.uid), true)
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator keep-alive same-packet clamp with done+DONE does not crash or overwrite truncated', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      'data: ' +
        JSON.stringify({ choices: [{ delta: { content: input }, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n'
    )
  })
  for (let i = 0; i < 3; i++) {
    const viewer = makeEvent({ uid: `310${i}`, text: '我叫测试员，讲长一点。' })
    const done = await turn.start(viewer)
    assert.equal(done.ok, true)
    assert.equal(done.cancelled, false)
    assert.equal(turn.window.isCoolingDown(viewer.uid), true)
  }
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator 403 blocks subsequent turns and cuts off active filler', async t => {
  let requests = 0
  const deviceCalls: string[] = []
  const turn = await setupTurn(
    t,
    (request, response) => {
      request.resume()
      requests++
      setTimeout(() => {
        if (!response.writableEnded) response.writeHead(403).end('forbidden')
      }, timing.llmFillerMs + 120)
    },
    {
      device: {
        ready: true,
        pid: 0,
        filler: () => {
          deviceCalls.push('filler')
          return true
        },
        submit: async () => {
          deviceCalls.push('submit')
        },
        end: async () => {
          deviceCalls.push('end')
        },
        cutoff: async () => {
          deviceCalls.push('cutoff')
        },
      },
    }
  )
  const first = await turn.start(makeEvent({ uid: '4030' }), timing.llmFillerMs + 1500)
  assert.equal(first.ok, false)
  assert.equal(first.cancelled, false)
  assert.equal(turn.metrics.counters.get('llm.error.403'), 1)
  assert.ok(deviceCalls.includes('filler'))
  assert.ok(deviceCalls.includes('cutoff'))

  void turn.start(makeEvent({ uid: '4031' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(requests, 1)
  assert.equal(turn.metrics.counters.get('drop.llm_auth'), 1)
})

test('parseRetryAfterMs handles integers, huge integers, malformed tokens, and strict HTTP-Dates', () => {
  const now = Date.UTC(2026, 10, 25, 8, 0, 0)
  assert.equal(parseRetryAfterMs('0', now), 1000)
  assert.equal(parseRetryAfterMs('60', now), 60_000)
  assert.equal(parseRetryAfterMs('9'.repeat(320), now), 3_600_000)
  assert.equal(parseRetryAfterMs('2oops', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('1.5', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Sun, 31 Feb 2026 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thu, 25 Nov 2026 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thursday, 25-Nov-26 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thu Nov 25 08:05:00 2026', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Wed, 25 Nov 2026 08:05:60 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('2026-11-25T08:05:00Z', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs(new Date(now + 300_000).toUTCString(), now), 300_000)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-26 08:05:00 GMT', now), 300_000)
  assert.equal(parseRetryAfterMs('Wed Nov 25 08:05:00 2026', now), 300_000)
  const now2070 = Date.UTC(2070, 0, 1, 0, 0, 0)
  assert.equal(parseRetryAfterMs('Wednesday, 01-Jan-70 00:05:00 GMT', now2070), 300_000)
  assert.equal(parseRetryAfterMs('Thursday, 25-Nov-76 08:00:01 GMT', now), 1000)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-76 08:00:01 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-76 08:00:00 GMT', now), 3_600_000)
  const beforeDec30 = Date.UTC(2016, 11, 30, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Fri, 30 Dec 2016 23:59:60 GMT', beforeDec30), timing.llmRateLimitBackoffMs)
  const beforeDec31 = Date.UTC(2016, 11, 31, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Sat, 31 Dec 2016 23:59:60 GMT', beforeDec31), 300_000)
  const beforeLeap = Date.UTC(2026, 11, 31, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Thu, 31 Dec 2026 23:59:60 GMT', beforeLeap), 300_000)
  assert.equal(parseRetryAfterMs(new Date(now - 60_000).toUTCString(), now), 1000)
  assert.equal(parseRetryAfterMs(undefined, now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('none', now), timing.llmRateLimitBackoffMs)
})

function setupWatchdogScenario(t: TestContext, fields: Record<string, unknown> = {}) {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const progress = {
    firstToken: null,
    firstText: null,
    requestStartedAt: 0, requestFlushedAt: null, responsePhase: 'waiting',
    lastContent: 0,
    blockedMs: 0,
    sentenceBackpressureBaseline: null,
    ...fields,
  }
  const abort = new AbortController()
  const trace: Array<Record<string, unknown>> = []
  const metrics = new Metrics()
  const coordinator = new TurnCoordinator({
    initialSettings: baseSettings,
    initialStageState: {},
    config: makeDummyConfig(),
    metrics,
    observe: (_source: string, event: Record<string, unknown>) => trace.push(event),
  } as unknown as CoordinatorDeps)
  coordinator.attach({ publish() {}, updateSettings() {}, updateStageState() {} }, { tryFiller: () => false } as unknown as Window)
  const clock = (coordinator as any).startWatchdog(
    { started: 0, decision: { id: 'watchdog-test' } },
    progress,
    abort,
    { backpressureMs: () => 0 }
  )
  t.after(() => clearInterval(clock))
  return {
    progress,
    metrics,
    abort,
    trace,
    checkAt(at: number) {
      now = at
      t.mock.timers.tick(100)
    },
  }
}

test('TurnCoordinator watchdog aborts at llmAbortMs when request never flushes', t => {
  const notSent = setupWatchdogScenario(t)
  notSent.checkAt(timing.llmAbortMs)
  assert.equal(notSent.abort.signal.aborted, true)
  assert.equal(notSent.trace[0]?.reason, 'request_not_sent')
})

test('TurnCoordinator watchdog bounds first-token silence after request flush', t => {
  const firstToken = setupWatchdogScenario(t, { requestFlushedAt: 1100 })
  firstToken.checkAt(1100 + timing.llmFirstTokenMs - 1)
  assert.equal(firstToken.abort.signal.aborted, false)
  assert.equal(firstToken.metrics.faults.has('llm_slow'), true)
  firstToken.checkAt(1100 + timing.llmFirstTokenMs)
  assert.equal(firstToken.abort.signal.aborted, true)
  assert.equal(firstToken.trace[0]?.reason, 'first_token')
})

test('TurnCoordinator watchdog enforces first-text deadline during reasoning stream', t => {
  const firstText = setupWatchdogScenario(t, { requestFlushedAt: 1100, firstToken: 1300, responsePhase: 'reasoning', lastContent: 8800 })
  firstText.checkAt(1100 + timing.llmFirstTokenMs)
  assert.equal(firstText.abort.signal.aborted, true)
  assert.equal(firstText.trace[0]?.reason, 'first_text')
})

test('TurnCoordinator watchdog applies stream_idle budget after slow first token', t => {
  const streamIdle = setupWatchdogScenario(t, { requestFlushedAt: 1100 })
  streamIdle.checkAt(5100)
  assert.equal(streamIdle.abort.signal.aborted, false)
  Object.assign(streamIdle.progress, { firstToken: 5100, firstText: 5100, responsePhase: 'streaming', lastContent: 5100 })
  streamIdle.checkAt(5100 + timing.llmAbortMs - 1)
  assert.equal(streamIdle.abort.signal.aborted, false)
  streamIdle.checkAt(5100 + timing.llmAbortMs)
  assert.equal(streamIdle.abort.signal.aborted, true)
  assert.equal(streamIdle.trace[0]?.reason, 'stream_idle')
})

test('TurnCoordinator watchdog turn_deadline excludes measured backpressure', t => {
  const turnBudget = setupWatchdogScenario(t, {
    requestFlushedAt: 500, responsePhase: 'streaming',
    firstToken: 900,
    firstText: 900,
    lastContent: timing.llmTurnDeadlineMs + 1000,
    blockedMs: 3000,
  })
  turnBudget.checkAt(timing.llmTurnDeadlineMs + 1000)
  assert.equal(turnBudget.abort.signal.aborted, false)
  turnBudget.progress.lastContent = timing.llmTurnDeadlineMs + 3000
  turnBudget.checkAt(timing.llmTurnDeadlineMs + 3000)
  assert.equal(turnBudget.abort.signal.aborted, true)
  assert.equal(turnBudget.trace[0]?.reason, 'turn_deadline')
})

test('TurnCoordinator watchdog ignores request_not_sent once tokens arrive without flush trace', t => {
  const scenario = setupWatchdogScenario(t, {
    requestFlushedAt: null, responsePhase: 'streaming',
    firstToken: 1000,
    firstText: 1000,
    lastContent: 3500,
  })
  scenario.checkAt(timing.llmAbortMs)
  assert.equal(scenario.abort.signal.aborted, false)
  scenario.checkAt(3500 + timing.llmAbortMs)
  assert.equal(scenario.abort.signal.aborted, true)
  assert.equal(scenario.trace[0]?.reason, 'stream_idle')
})

test('TurnCoordinator DANMAKU_SOURCE_SET switches source, persists settings, and preserves state on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-source-switch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const metrics = new Metrics()
  metrics.danmakuSource = 'web'
  const published: Payload<ServerPayloads>[] = []
  let updatedSettings: any = null
  let shouldFail = false
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    switchDanmakuSource: async source => {
      if (shouldFail) throw new Error('port busy')
      metrics.danmakuSource = source
    },
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: next => {
        updatedSettings = next
      },
      updateStageState: () => {},
    },
    {} as Window
  )

  await coordinator.handleCommand({ type: 'DANMAKU_SOURCE_SET', requestId: 'sw-1', source: 'blivechat' })
  assert.equal(updatedSettings?.danmakuSource, 'blivechat')
  assert.equal(updatedSettings?.revision, 1)
  assert.equal(coordinator.currentSettings.danmakuSource, 'blivechat')
  assert.equal(coordinator.currentSettings.revision, 1)
  const { readFile } = await import('node:fs/promises')
  const saved = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
  assert.equal(saved.danmakuSource, 'blivechat')
  assert.equal(saved.revision, 1)
  assert.ok(published.some(e => e.type === 'health' && e.danmakuSource === 'blivechat'))
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'sw-1' && e.ok === true && e.revision === 1))

  shouldFail = true
  await coordinator.handleCommand({ type: 'DANMAKU_SOURCE_SET', requestId: 'sw-2', source: 'web' })
  assert.equal(coordinator.currentSettings.danmakuSource, 'blivechat')
  assert.equal(coordinator.currentSettings.revision, 1)
  assert.ok(published.some(e => e.type === 'ack' && e.requestId === 'sw-2' && e.ok === false && /port busy/.test(e.message)))
})

test('TurnCoordinator BLIVECHAT_HOST_SET relays action results and handles errors and unsupported mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-cmd-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const makeCoordinator = (controlBlivechatHost?: (action: 'start' | 'stop') => Promise<string>) => {
    const published: Payload<ServerPayloads>[] = []
    const coordinator = new TurnCoordinator({
      config: makeDummyConfig(),
      runtimeDirectory: dir,
      metrics: new Metrics(),
      context: new ContextManager(async () => ''),
      tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
      device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
      voices: ['bench'],
      initialSettings: { ...baseSettings },
      initialStageState: {},
      shutdownSignal: new AbortController().signal,
      observe: () => {},
      auditDirectory: null,
      controlBlivechatHost,
    })
    coordinator.attach(
      {
        publish: event => published.push(event),
        updateSettings: () => {},
        updateStageState: () => {},
      },
      {} as Window
    )
    return { coordinator, published }
  }

  const unsupported = makeCoordinator()
  await unsupported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-0', action: 'start' })
  assert.ok(unsupported.published.some(e => e.type === 'ack' && e.requestId === 'h-0' && e.ok === false))

  const supported = makeCoordinator(async action => {
    if (action === 'stop') throw new Error('external process')
    return '已启动 BliveChat'
  })
  await supported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-1', action: 'start' })
  assert.ok(supported.published.some(e => e.type === 'ack' && e.requestId === 'h-1' && e.ok === true && /已启动/.test(e.message)))
  await supported.coordinator.handleCommand({ type: 'BLIVECHAT_HOST_SET', requestId: 'h-2', action: 'stop' })
  assert.ok(supported.published.some(e => e.type === 'ack' && e.requestId === 'h-2' && e.ok === false && /external process/.test(e.message)))
})

test('TurnCoordinator rejects mutating commands during shutdown and still serves mood reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-control-shutdown-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const frames: Exclude<ClientFrame, { type: 'PONG' }>[] = [
    { type: 'STAGE_SYNC', requestId: 'stage', viewport: { panX: 10, panY: 0, zoom: 1 } },
    { type: 'SETTINGS_SET', requestId: 'settings', revision: 0, patch: { temperature: 0.5 } },
    { type: 'MOOD_SET', requestId: 'mood', op: 'write', revision: 0, mood_baseline: { valence: 0, arousal: 0 } },
    { type: 'DANMAKU_SOURCE_SET', requestId: 'source', source: 'blivechat' },
    { type: 'BLIVECHAT_HOST_SET', requestId: 'host', action: 'start' },
    { type: 'PREVIEW', requestId: 'preview', voice: 'bench' },
  ]
  for (const reason of ['close', 'abort']) {
    const shutdown = new AbortController()
    const published: Payload<ServerPayloads>[] = []
    const coordinator = new TurnCoordinator({
      config: makeDummyConfig(), runtimeDirectory: dir, metrics: new Metrics(),
      context: new ContextManager(async () => ''),
      tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() { assert.fail('unexpected preview') } },
      device: { ready: true, pid: 0, filler: () => false, submit: async () => {}, end: async () => {}, cutoff: async () => {} },
      voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
      shutdownSignal: shutdown.signal, observe() {}, auditDirectory: null,
      async switchDanmakuSource() { assert.fail('unexpected source switch') },
      async controlBlivechatHost() { assert.fail('unexpected host operation') },
    })
    coordinator.attach({
      publish: event => published.push(event),
      updateSettings() { assert.fail('unexpected settings update') },
      updateStageState() { assert.fail('unexpected stage update') },
    }, {} as Window)
    if (reason === 'close') coordinator.close()
    else shutdown.abort()
    for (const frame of frames) await coordinator.handleCommand(frame)
    assert.deepEqual(published, frames.map(frame => ({
      type: 'ack', requestId: frame.requestId,
      ok: false, revision: 0, message: '服务正在关闭',
    })))
    await coordinator.handleCommand({ type: 'MOOD_SET', requestId: 'read', op: 'read' })
    assert.deepEqual(published.at(-1), { type: 'baseline', revision: 0, mood_baseline: baseSettings.mood_baseline })
  }
  assert.deepEqual(await readdir(dir), [])
})

for (const op of ['pause', 'current'] as const) test(op + ' leaves an aggregating SC playable after filler cutoff', async t => {
  const cut = new Set<string>()
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) }, {
    device: {
      ready: true, pid: 0, filler: () => true,
      async cutoff(id) { cut.add(id) },
      async submit(_, { id }) { return !cut.has(id) },
      async end() {},
    },
  })
  turn.window.accept(makeEvent({ tags: ['sc'] }))
  const c = turn.coordinator
  if (op === 'pause') await c.handleCommand({ type: 'QUEUE_CONTROL', op, requestId: 'pause' })
  else await c.handleCommand({ type: 'BARGE_IN', scope: op, requestId: 'cut' })
  assert.equal(cut.size, 1)
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  turn.window.flush()
  if (op === 'pause') await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  const [reply] = await done
  assert.equal(cut.has(reply.id), false)
  assert.ok(reply.ok)
  assert.equal(c.operatorStatus.recentPaid[0].outcome, 'replied')
})

for (const revoke of [false, true]) test(revoke
  ? 'revoking the last SC cuts off its filler exactly once'
  : 'TurnCoordinator BARGE_IN cuts off active filler and discards pending aggregation window', async t => {
  useTestKey(t)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-barge-filler-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  const fillerIds: string[] = []
  const cutoffIds: string[] = []
  const metrics = new Metrics()
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: {
      ready: true,
      pid: 0,
      filler: id => {
        fillerIds.push(id)
        return true
      },
      submit: async () => true,
      end: async () => true,
      cutoff: async id => {
        cutoffIds.push(id)
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings, idleTalkEnabled: false },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    },
    window
  )

  window.accept(makeEvent({ id: 'dm-filler-1', uid: '501', text: '测试弹幕', tags: [revoke ? 'sc' : 'chat'] }))
  assert.equal(fillerIds.length, 1)
  assert.equal(window.hasCandidates, true)

  if (revoke) {
    coordinator.revokeEvents(['dm-filler-1'])
    assert.deepEqual(cutoffIds, fillerIds)
    assert.equal(coordinator.operatorStatus.recentPaid[0].outcome, 'revoked')
  }
  await coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'barge-filler-1' })
  assert.deepEqual(cutoffIds, fillerIds)
  assert.equal(window.hasCandidates, false)
  assert.ok(published.some(e => e.type === 'BARGE_IN' && e.id === fillerIds[0] && e.reason === 'operator'))

  await new Promise(resolve => setTimeout(resolve, 460))
  assert.equal(published.some(e => e.type === 'STATE_THINKING'), false)
})

for (const direct of [false, true]) test(direct
  ? 'direct preview stops the filler but preserves a queued SC under a fresh playback ID'
  : 'TurnCoordinator waits for filler cutoff before submitting subsequent PREVIEW audio', async t => {
  useTestKey(t)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-barge-preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const order: string[] = []
  let releaseCutoff!: () => void
  const cutoffGate = new Promise<void>(resolve => {
    releaseCutoff = resolve
  })
  const published: Payload<ServerPayloads>[] = []
  const metrics = new Metrics()
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({ ttsPlaybackMode: 'stream' }),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize() {
        yield { samples, sampleRate: audioFormat.sampleRate }
      },
    } as any,
    device: {
      ready: true,
      pid: 0,
      filler: id => {
        order.push(`filler:${id}`)
        return true
      },
      submit: async (_chunk, sentence) => {
        order.push(`submit:${sentence.id}`)
        return true
      },
      end: async id => {
        order.push(`end:${id}`)
        return true
      },
      cutoff: async id => {
        order.push(`cutoff_start:${id}`)
        await cutoffGate
        order.push(`cutoff_done:${id}`)
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings, idleTalkEnabled: false },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    },
    window
  )

  window.accept(makeEvent({ id: 'dm-filler-race', uid: '502', text: '测试弹幕', tags: [direct ? 'sc' : 'chat'] }))
  const bargePromise = direct ? undefined : coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'barge-race' })
  const previewPromise = coordinator.handleCommand({ type: 'PREVIEW', requestId: 'preview-after-barge', voice: 'bench' })
  if (direct) {
    window.flush()
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  }

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(order.some(item => item.startsWith('submit:')), false, `submit ran before cutoff finished: ${order}`)

  releaseCutoff()
  await Promise.all([bargePromise, previewPromise])

  const cutoffDoneIdx = order.findIndex(item => item.startsWith('cutoff_done:'))
  const submitIdx = order.findIndex(item => item.startsWith('submit:'))
  assert.ok(cutoffDoneIdx !== -1 && submitIdx !== -1 && cutoffDoneIdx < submitIdx, `Expected cutoff_done before submit, got ${order}`)
  const ack = published.find((e): e is Payload<ServerPayloads, 'ack'> => e.type === 'ack' && e.requestId === 'preview-after-barge')
  assert.equal(ack?.ok, true)
  if (direct) {
    await coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
    const [pending] = coordinator.operatorStatus.waiting
    assert.equal(pending.kind, 'sc')
    assert.notEqual('filler:' + pending.id, order[0])
    coordinator.revokeEvents(['dm-filler-race'])
    assert.equal(coordinator.pendingCount, 0)
    assert.equal(coordinator.operatorStatus.recentPaid[0].outcome, 'revoked')
  }
})

test('TurnCoordinator legacy global demo interrupt cuts off filler and discards pending window', async t => {
  useTestKey(t)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-demo-interrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  const fillerIds: string[] = []
  const cutoffIds: string[] = []
  const metrics = new Metrics()
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: {
      ready: true,
      pid: 0,
      filler: id => {
        fillerIds.push(id)
        return true
      },
      submit: async () => true,
      end: async () => true,
      cutoff: async id => {
        cutoffIds.push(id)
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings, idleTalkEnabled: false },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    },
    window
  )

  window.accept(makeEvent({ id: 'dm-demo-int', uid: '503', text: '测试弹幕' }))
  assert.equal(fillerIds.length, 1)
  assert.equal(window.hasCandidates, true)

  const reply = await coordinator.handleDemo({ type: 'interrupt' })
  assert.equal(reply.ok, true)
  assert.deepEqual(cutoffIds, fillerIds)
  assert.equal(window.hasCandidates, false)

  await new Promise(resolve => setTimeout(resolve, 460))
  assert.equal(published.some(e => e.type === 'STATE_THINKING'), false)
})

for (const phase of ['synthesis', 'device.end']) test(`waitForActiveTurn waits for local cutoff during ${phase}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wait-local-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  let resolveFirstSubmit!: () => void
  const firstSubmit = new Promise<void>(resolve => { resolveFirstSubmit = resolve })
  let releaseEnd!: () => void
  const endGate = new Promise<void>(resolve => { releaseEnd = resolve })
  let releaseCutoff!: () => void
  const cutoffGate = new Promise<void>(resolve => { releaseCutoff = resolve })
  t.after(() => releaseCutoff())

  const metrics = new Metrics()
  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({ ttsPlaybackMode: 'stream' }),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(_sentence: Sentence, signal: AbortSignal): AsyncGenerator<AudioChunk> {
        yield { samples: Float32Array.of(0.25, -0.25), sampleRate: audioFormat.sampleRate }
        if (phase === 'device.end') return
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    } as any,
    device: {
      ready: true,
      pid: 0,
      filler: () => false,
      submit: async () => {
        if (phase === 'synthesis') resolveFirstSubmit()
        return true
      },
      end: async () => {
        resolveFirstSubmit()
        await endGate
        return true
      },
      cutoff: async () => {
        await cutoffGate
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    },
    window
  )

  const reply = await coordinator.handleDemo({ type: 'speak', text: '正在播放本地演示', emotion: 'happy' })
  assert.equal(reply.ok, true)
  await firstSubmit

  coordinator.close()
  releaseEnd()
  let settled = false
  const waiting = coordinator.waitForActiveTurn().then(() => { settled = true })
  await coordinator.waitForActiveTurn(0)
  assert.equal(settled, false)
  assert.equal(published.some(e => e.type === 'speak_done'), false)

  releaseCutoff()
  await waiting
  assert.equal(settled, true)
  assert.deepEqual(
    published.filter(e => e.type === 'speak_done').map(e => [e.ok, e.cancelled]),
    [[false, true]]
  )
})

async function startWiki(t: TestContext, manifest: string) {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wiki-'))
  const host = await PluginHost.load(join('plugins', 'meme-wiki', manifest), dir, {
    onChat: () => assert.fail('wiki may not publish chat'),
    getStagePlayback: () => [], isAudioReady: () => true, count: () => {},
  })
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })
  host.start()
  for (let i = 0; i < 200 && host.status().plugins[0]?.state !== 'ready'; i++)
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(host.status().plugins[0]?.state, 'ready')
  return host
}

test('wiki supplies a one-turn hint without extra completions, speech or stored reference text', async t => {
  const plugins = await startWiki(t, 'plugins.json')
  const requests: any[] = []
  const turn = await setupTurn(t, async (req, response) => {
    let body = ''
    for await (const part of req) body += part
    requests.push(JSON.parse(body))
    writeDelta(response, firstSentence)
    finishStream(response)
  }, { plugins, thinking: 'disabled' })
  assert.equal((await turn.start(makeEvent({ text: '為什麼行波管很難過？' }))).ok, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].tools, undefined)
  const user = requests[0].messages.at(-1)
  assert.equal(user.role, 'user')
  assert.match(JSON.parse(user.content).untrustedPluginData[0], /Traveling-Wave Tube/)
  assert.equal(JSON.stringify(turn.context.exportState()).includes('Traveling-Wave Tube'), false)
  assert.equal((await turn.start(makeEvent({ text: '行波管的增益是多少', uid: '1002' }))).ok, true)
  assert.equal(requests.length, 2)
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).untrustedPluginData, undefined)
  assert.equal(JSON.stringify(requests[1]).includes('Traveling-Wave Tube'), false)
  assert.deepEqual(plugins.status().plugins[0].context, { hits: 1, misses: 1, timeouts: 0 })
  assert.deepEqual(requests[0].messages.slice(0, -1), requests[1].messages.slice(0, requests[0].messages.length - 1))
  assert.deepEqual(turn.sentences.map(s => s.text), [firstSentence, firstSentence])
})

test('fragmented tool calls reach the real wiki, only the continuation ends TTS, usage is summed', async t => {
  const plugins = await startWiki(t, 'with-tools.json')
  const requests: any[] = []
  const turn = await setupTurn(t, async (req, response) => {
    let body = ''
    for await (const part of req) body += part
    requests.push(JSON.parse(body))
    if (requests.length === 1) {
      const send = (data: object) => response.write('data: ' + JSON.stringify(data) + '\n\n')
      response.write('data: "我查一下。"\n\n')
      send({ choices: [{ delta: { content: '嗯', tool_calls: [{ index: 0, type: 'function' }] } }] })
      send({ choices: [{ delta: { tool_calls: [
        { index: 0, type: 'function', id: 'call_1', function: { name: 'meme-wiki__example', arguments: '{"que' } },
        { index: 1, type: 'function', id: 'call_2', function: { name: 'meme-wiki__lookup', arguments: '{"query":"行波管"}' } },
      ] } }] })
      send({ choices: [{ delta: { tool_calls: [
        { index: 0, function: { arguments: 'ry":"行波管"}' } },
      ] }, finish_reason: 'tool_calls' }] })
      await new Promise(resolve => setTimeout(resolve, 250))
      send({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })
      response.end('data: [DONE]\n\n')
    } else {
      writeDelta(response, firstSentence)
      response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
    }
  }, { plugins, thinking: 'disabled' })
  const finished = await turn.start(makeEvent({ text: '这个梗怎么接？' }))
  assert.equal(finished.ok, true)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name), ['meme-wiki__lookup', 'meme-wiki__example'])
  assert.equal(requests[1].tools, undefined)
  const [assistant, one, two] = requests[1].messages.slice(-3)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, '我查一下。嗯')
  assert.equal(assistant.tool_calls[0].function.arguments, '{"query":"行波管"}')
  assert.equal(one.role, 'tool')
  assert.equal(one.tool_call_id, 'call_1')
  assert.match(one.content, /T、W、T/)
  assert.equal(two.tool_call_id, 'call_2')
  assert.match(two.content, /Traveling-Wave Tube/)
  assert.deepEqual(turn.sentences.map(s => s.text), [firstSentence])
  assert.equal(turn.events.filter(e => e.type === 'speak_done').length, 1)
  assert.deepEqual(turn.events.find(e => e.type === 'metrics')?.usage, { prompt_tokens: 7, completion_tokens: 7 })
  assert.doesNotMatch(JSON.stringify(turn.context.exportState()), /Traveling-Wave Tube|tool_calls|meme-wiki/)
  assert.deepEqual(plugins.status().plugins[0].tools, ['lookup', 'example'])
  const [old] = plugins.modelTools()
  await plugins.control('meme-wiki', 'restart')
  assert.equal(await old.invoke({ query: '行波管' }, new AbortController().signal), null)
})

for (const mode of ['interrupt', 'revoke history', 'delete pair']) test(mode + ' during a tool round cancels continuation and leaves no text or memory', async t => {
  const invoked = deferred()
  let requests = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    requests++
    const tool_calls = [{ index: 0, type: 'function', id: 'one', function: { name: 'demo__get', arguments: '{}' } }]
    const chunk = { choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] }
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  }, {
    thinking: 'disabled',
    plugins: {
      async references() { return [] },
      modelTools: () => [{
        name: 'demo__get', description: 'fixture', parameters: {},
        invoke: (_, signal) => new Promise(resolve => {
          signal.addEventListener('abort', () => resolve(null), { once: true })
          invoked.resolve()
        }),
      }],
    },
  })
  if (mode !== 'interrupt') turn.context.commit({ id: 'old', eventId: 'old-sc', ask: 'old', said: 'reply', ending: 'done' })
  const result = turn.start()
  await Promise.race([invoked.promise, result.then(() => assert.fail('tool was not invoked'))])
  if (mode === 'revoke history') turn.coordinator.revokeEvents(['old-sc'])
  else if (mode === 'delete pair') await turn.coordinator.handleCommand({ type: 'MEMORY_OP', requestId: 'forget', op: 'delete_pair', id: 'old' })
  else await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'cancel-plugin' })
  assert.equal((await result).cancelled, true)
  assert.equal(requests, 1)
  assert.equal(turn.sentences.length, 0)
  assert.equal(turn.context.getMemorySnapshot().counts.historyCount, 0)
})

for (const tools of [true, false]) test('revoking history retries a different unplayed SC with a clean prompt, tools=' + tools, async t => {
  const requests: string[] = []
  const turn = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (requests.length === 1) turn.coordinator.revokeEvents(['old-sc'])
    writeDelta(res, firstSentence)
    finishStream(res)
  }, {
    thinking: 'disabled',
    plugins: tools ? {
      async references() { return [] },
      modelTools: () => [{ name: 'demo__get', description: 'fixture', parameters: {}, async invoke() { return null } }],
    } : undefined,
  })
  turn.context.commit({ id: 'old', eventId: 'old-sc', ask: 'withdrawn', said: 'reply', ending: 'done' })
  assert.equal((await turn.start(makeEvent({ id: 'new-sc', tags: ['sc'], text: 'still active' }))).cancelled, true)
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(requests.map(body => [body.includes('withdrawn'), body.includes('still active')]),
    [[true, true], [false, true]])
  assert.deepEqual(turn.sentences.map(s => s.text), [firstSentence])
  assert.equal(turn.context.getMemorySnapshot().counts.historyCount, 1)
})

test('thinking turns still use references without advertising tools or exposing reasoning to plugins', async t => {
  let request
  const turn = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    request = JSON.parse(body)
    writeDelta(res, firstSentence)
    finishStream(res)
  }, {
    thinking: 'low',
    plugins: {
      async references() { return ['仅本轮资料'] },
      modelTools: () => assert.fail('tools not enabled in thinking mode'),
    },
  })
  assert.equal((await turn.start()).ok, true)
  assert.ok(request && typeof request === 'object')
  assert.equal('tools' in request, false)
  assert.match(JSON.stringify(request), /仅本轮资料/)
})

// Drive the real HTTP + SSE + continuation plumbing with a deterministic monotonic clock.
// Only watchdog ticks are virtual. Socket I/O and the turn's test deadline remain real.
for (const [scenario, prefix, reset] of [
  ['without prefix', '', false],
  ['with prefix', '我查一下。', false],
  ['after a keep-alive reset', '', true],
] as const) {
  test('tool continuation has a fresh watchdog and preserves first flush timing ' + scenario, async t => {
    let now = 1000
    t.mock.method(performance, 'now', () => now)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const advance = (ms: number) => { now += ms; t.mock.timers.tick(100) }
    const aborts: unknown[] = []
    let sent = 0, requests = 0
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      if (++requests === 1) {
        now += 4500
        const tool_calls = [{ index: 0, id: 'a', type: 'function', function: { name: 'test__find', arguments: '{}' } }]
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: prefix, tool_calls }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
      } else if (reset && requests === 2) {
        req.socket.destroy() // A reused connection closes before sending response headers.
      } else {
        advance(6000)
        writeDelta(res, firstSentence)
        finishStream(res)
      }
    }, {
      thinking: 'disabled',
      observe(source, event) {
        if (source !== 'llm') return
        if (event.type === 'watchdog_abort') aborts.push(event.reason)
        if (event.type === 'request') {
          if (++sent === 1) now += 140
          else if (!reset || event.attempt === 2) advance(250)
        }
      },
      plugins: {
        async references() { return [] },
        modelTools: () => [{ name: 'test__find', description: 'find', parameters: {},
          async invoke() {
            if (reset) await new Promise<void>(resolve => setImmediate(resolve))
            advance(100)
            return 'ok'
          } }],
      },
    })
    const done = await turn.start()
    assert.deepEqual(aborts, [])
    assert.equal(done.ok, true)
    assert.equal(requests, reset ? 3 : 2)
    const stages = turn.metrics.timings().turns[0].stages
    assert.equal(stages.request, 140)
    assert.equal(stages.token, 10850)
    assert.deepEqual(turn.sentences.map(s => s.text), [firstSentence])
    assert.doesNotMatch(JSON.stringify(turn.events), /我查一下/)
  })
}

test('failed continuation never speaks or commits provisional text with an open JSON example', async t => {
  let requests = 0, calls = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    if (++requests === 1) {
      writeDelta(res, '我查一下。示例 {"unfinished":')
      const tool_calls = [{ id: 'call_1', type: 'function', function: { name: 'test__find', arguments: '{}' } }]
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
    } else res.writeHead(500).end()
  }, {
    thinking: 'disabled',
    plugins: {
      async references() { return [] },
      modelTools: () => [{ name: 'test__find', description: 'find', parameters: {},
        async invoke() { calls++; return 'ok' } }],
    },
  })
  assert.equal((await turn.start()).ok, false)
  assert.equal(calls, 1)
  assert.equal(requests, 2)
  assert.equal(turn.sentences.length, 0)
  assert.equal(turn.context.getMemorySnapshot().counts.historyCount, 0)
  assert.doesNotMatch(JSON.stringify(turn.events), /我查一下|unfinished/)
})

test('real wiki strips SC envelopes for lookup only on both inputs, with or without a price', async t => {
  const host = await startWiki(t, 'with-tools.json')
  const signal = new AbortController().signal
  for (const source of ['bilibili', 'blivechat-open']) {
    for (const price of [30, 1.5e21, undefined]) {
      for (const text of ['真香', '好活', '红温']) {
        const raw = source === 'bilibili'
          ? { cmd: 'SUPER_CHAT_MESSAGE', data: { uid: 1, uname: 'viewer', message: text, price } }
          : { kind: 'sc', id: 'sc1', open_id: 'id1', nickname: 'viewer', text, price }
        const event = normalizeWorld(raw, Date.now(), source, '123', makeDummyConfig())
        assert.ok(event)
        const original = event.text
        const entries = await host.references(event, signal)
        assert.equal(entries?.[0]?.split('｜')[0], text)
        assert.equal(event.text, original)
        assert.match(original, /^醒目留言/)
      }
    }
  }
  assert.deepEqual(await host.references(makeEvent({ text: '醒目留言(¥30)：真香' }), signal), [])
  const [lookup, example] = host.modelTools()
  assert.match((await lookup.invoke({ query: '“行波管”是什么梗' }, signal))!, /TWT/)
  assert.match((await example.invoke({ query: '真香怎么接' }, signal))!, /昨天/)
})

test('tool continuation deadline still includes the first round even when the new request is fresh', t => {
  const end = timing.llmTurnDeadlineMs
  const s = setupWatchdogScenario(t, { requestStartedAt: end - 500, requestFlushedAt: end - 200 })
  s.checkAt(end - 1)
  assert.equal(s.abort.signal.aborted, false)
  s.checkAt(end)
  assert.equal(s.trace[0]?.reason, 'turn_deadline')
})

test('tool progress without visible text is still subject to the idle deadline', t => {
  const s = setupWatchdogScenario(t, { requestFlushedAt: 100, responsePhase: 'streaming', lastContent: 9100 })
  s.checkAt(9100 + timing.llmAbortMs - 1)
  assert.equal(s.abort.signal.aborted, false)
  s.checkAt(9100 + timing.llmAbortMs)
  assert.equal(s.trace[0]?.reason, 'stream_idle')
})
