import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { Window } from '../server/Window'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream, useTestKey } from './fixtures/sse'
import { firstSentence, samples, deferred, setupTurn } from './fixtures/turn'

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
