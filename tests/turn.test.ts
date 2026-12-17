import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { type ServerResponse } from 'node:http'
import { audioFormat } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import { DeviceSink } from '../server/DeviceSink'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, secondSentence, longSentence, samples, deferred, setupTurn } from './fixtures/turn'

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
