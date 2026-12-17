import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { type ServerResponse } from 'node:http'
import { timing } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import type { RequestTrace } from '../server/LLMStreamWorker'
import { TurnWatchdog } from '../server/TurnWatchdog'
import { makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, secondSentence, longSentence, deferred, setupTurn } from './fixtures/turn'

test('B5 LLM inactivity clock resumes once downstream TTS backpressure clears', t => {
  const started = 1000
  const { watchdog, abort, token, traceAt, checkAt } = setupWatchdogScenario(t, now => now - started)
  traceAt(started, { type: 'request_flushed' })
  token(started, 'text')
  watchdog.beginAppend()
  const resumed = started + timing.llmAbortMs + 100
  checkAt(resumed)
  assert.equal(abort.signal.aborted, false)
  watchdog.endAppend()
  checkAt(resumed + timing.llmAbortMs)
  assert.equal(abort.signal.aborted, true)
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

function setupWatchdogScenario(t: TestContext, backpressureMs: (now: number) => number = () => 0) {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const abort = new AbortController()
  const trace: Array<{ reason: string }> = []
  const metrics = new Metrics()
  const watchdog = new TurnWatchdog({
    started: 0,
    modelAbort: abort,
    metrics,
    backpressureMs,
    onSlow() {},
    onTimeout: reason => trace.push({ reason }),
  })
  t.after(() => watchdog.stop())
  return {
    watchdog, metrics, abort, trace,
    traceAt(at: number, event: RequestTrace) {
      now = at
      watchdog.trace(event, now)
    },
    token(at: number, type: 'reasoning' | 'text') {
      now = at
      watchdog.token(type)
    },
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
  const firstToken = setupWatchdogScenario(t)
  firstToken.traceAt(1100, { type: 'request_flushed' })
  firstToken.checkAt(1100 + timing.llmFirstTokenMs - 1)
  assert.equal(firstToken.abort.signal.aborted, false)
  assert.equal(firstToken.metrics.faults.has('llm_slow'), true)
  firstToken.checkAt(1100 + timing.llmFirstTokenMs)
  assert.equal(firstToken.abort.signal.aborted, true)
  assert.equal(firstToken.trace[0]?.reason, 'first_token')
})

test('TurnCoordinator watchdog enforces first-text deadline during reasoning stream', t => {
  const firstText = setupWatchdogScenario(t)
  firstText.traceAt(1100, { type: 'request_flushed' })
  firstText.token(1300, 'reasoning')
  firstText.token(8800, 'reasoning')
  firstText.checkAt(1100 + timing.llmFirstTokenMs)
  assert.equal(firstText.abort.signal.aborted, true)
  assert.equal(firstText.trace[0]?.reason, 'first_text')
})

test('TurnCoordinator watchdog applies stream_idle budget after slow first token', t => {
  const streamIdle = setupWatchdogScenario(t)
  streamIdle.traceAt(1100, { type: 'request_flushed' })
  streamIdle.checkAt(5100)
  assert.equal(streamIdle.abort.signal.aborted, false)
  streamIdle.token(5100, 'text')
  streamIdle.checkAt(5100 + timing.llmAbortMs - 1)
  assert.equal(streamIdle.abort.signal.aborted, false)
  streamIdle.checkAt(5100 + timing.llmAbortMs)
  assert.equal(streamIdle.abort.signal.aborted, true)
  assert.equal(streamIdle.trace[0]?.reason, 'stream_idle')
})

test('TurnCoordinator watchdog turn_deadline excludes measured backpressure', t => {
  const turnBudget = setupWatchdogScenario(t, now => Math.min(3000, now - 900))
  turnBudget.traceAt(500, { type: 'request_flushed' })
  turnBudget.token(900, 'text')
  turnBudget.watchdog.beginAppend()
  turnBudget.checkAt(3900)
  turnBudget.watchdog.endAppend()
  turnBudget.token(timing.llmTurnDeadlineMs + 1000, 'text')
  turnBudget.checkAt(timing.llmTurnDeadlineMs + 1000)
  assert.equal(turnBudget.abort.signal.aborted, false)
  turnBudget.token(timing.llmTurnDeadlineMs + 3000, 'text')
  turnBudget.checkAt(timing.llmTurnDeadlineMs + 3000)
  assert.equal(turnBudget.abort.signal.aborted, true)
  assert.equal(turnBudget.trace[0]?.reason, 'turn_deadline')
})

test('TurnCoordinator watchdog ignores request_not_sent once tokens arrive without flush trace', t => {
  const scenario = setupWatchdogScenario(t)
  scenario.token(1000, 'text')
  scenario.token(3500, 'text')
  scenario.checkAt(timing.llmAbortMs)
  assert.equal(scenario.abort.signal.aborted, false)
  scenario.checkAt(3500 + timing.llmAbortMs)
  assert.equal(scenario.abort.signal.aborted, true)
  assert.equal(scenario.trace[0]?.reason, 'stream_idle')
})

test('tool continuation deadline still includes the first round even when the new request is fresh', t => {
  const end = timing.llmTurnDeadlineMs
  const s = setupWatchdogScenario(t)
  s.traceAt(100, { type: 'request_flushed' })
  s.traceAt(500, { type: 'tool_tail' })
  s.traceAt(end - 500, { type: 'request', attempt: 1 })
  s.traceAt(end - 200, { type: 'request_flushed' })
  s.checkAt(end - 1)
  assert.equal(s.abort.signal.aborted, false)
  s.checkAt(end)
  assert.equal(s.trace[0]?.reason, 'turn_deadline')
})

test('tool progress without visible text is still subject to the idle deadline', t => {
  const s = setupWatchdogScenario(t)
  s.traceAt(100, { type: 'request_flushed' })
  s.traceAt(9100, { type: 'response_progress' })
  s.checkAt(9100 + timing.llmAbortMs - 1)
  assert.equal(s.abort.signal.aborted, false)
  s.checkAt(9100 + timing.llmAbortMs)
  assert.equal(s.trace[0]?.reason, 'stream_idle')
})
