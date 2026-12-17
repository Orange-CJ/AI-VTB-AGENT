import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type ServerResponse } from 'node:http'
import { timing } from '../contracts/index'
import { parseRetryAfterMs } from '../server/TurnCoordinator'
import { makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, secondSentence, setupTurn } from './fixtures/turn'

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
