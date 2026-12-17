import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Payload, type ServerPayloads } from '../contracts/index'
import { Window } from '../server/Window'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { DeviceSink } from '../server/DeviceSink'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { useTestKey } from './fixtures/turn'
import { setupCoordinator } from './fixtures/coordinator'

test('a dropped keyword does not interrupt the active reply', async t => {
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '好的。'); finishStream(res) })
  const decision = (id: string, priority: number, rank = priority) => ({
    id, arrived: performance.now(), selected: makeEvent({ id }), others: [], priority, rank,
  })
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.schedule(decision('active', 0))
  turn.coordinator.schedule(decision('waiting', 0, 2))
  turn.coordinator.schedule(decision('keyword', 1))
  assert.equal(turn.metrics.counters.get('drop.pending_lower_priority'), 1)
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  turn.coordinator.revokeEvents(['waiting'])
  const [completed] = await done
  assert.equal(completed.ok, true)
})

test('a paid turn waiting for first device credit can still be preempted and replayed', async t => {
  const submitted = new EventEmitter()
  let calls = 0
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '谢谢你的支持！'); finishStream(res) }, {
    device: { ready: true, pid: 0, filler: () => false, async cutoff() {}, async end() { return true },
      async submit(_chunk, _sentence, signal) {
        if (++calls > 1) return true
        submitted.emit('waiting')
        await once(signal, 'abort')
        return false
      } },
  })
  const waiting = once(submitted, 'waiting', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ tags: ['gift'], uid: '101' }))
  turn.window.flush()
  await waiting
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ tags: ['sc'], uid: '102' }))
  turn.window.flush()
  // Stopping just the current turn during cutoff must not cancel the gift retry.
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'stop-current' })
  const [interrupted] = await done
  assert.equal(interrupted.cancelled, true)
  assert.equal(interrupted.firstAudioMs, null)
  for (let i = 0; i < 2; i++) {
    const [completed] = await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
    assert.equal(completed.ok, true)
  }
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(r => [r.kind, r.outcome]),
    [['gift', 'replied'], ['sc', 'replied']])
})

test('a gift with a partially written PCM chunk finishes before the waiting SC', async t => {
  const writes = new EventEmitter()
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '谢谢你的支持！'); finishStream(res) }, {
    device: { ready: true, pid: 0, filler: () => false, async cutoff() {}, async end() { return true },
      async submit(_chunk, sentence, _signal, onFirstWrite) {
        if (sentence.id === 'gift') {
          onFirstWrite!()
          writes.emit('partial')
          await once(writes, 'finish', { signal: AbortSignal.timeout(2500) })
        }
        return true
      } },
  })
  const partial = once(writes, 'partial', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.schedule({ id: 'gift', arrived: performance.now(), selected: makeEvent({ tags: ['gift'] }), others: [], priority: 3 })
  await partial
  turn.coordinator.schedule({ id: 'sc', arrived: performance.now(), selected: makeEvent({ tags: ['sc'] }), others: [], priority: 5 })
  const completed = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  writes.emit('finish')
  const [gift] = await completed
  assert.equal(gift.id, 'gift')
  assert.equal(gift.ok, true)
  assert.equal(typeof gift.firstAudioMs, 'number')
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
})

test('R2-P2-2: Preempted unspoken Gift is re-queued and spoken after higher-priority SC', async t => {
  let reqCount = 0
  let releaseFirstGift!: () => void
  const giftRequestStarted = new EventEmitter()
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  const seenPrompts: string[] = []

  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const selectedText = JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text
    seenPrompts.push(selectedText)
    if (++reqCount === 1) {
      giftRequestStarted.emit('started')
      await firstGiftGate
      return
    }
    writeDelta(response, selectedText.includes('醒目留言') ? '谢谢老板的醒目留言！' : '谢谢你的礼物！')
    finishStream(response)
  })

  const gift = makeEvent({ id: 'gift-1', uid: '301', tags: ['gift'], text: '送出 火箭 ×1' })
  const started = once(giftRequestStarted, 'started', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(gift)
  turn.window.flush()
  await started

  const sc = makeEvent({ id: 'sc-high', uid: '302', tags: ['sc'], text: '醒目留言(¥100):紧急插队' })
  turn.window.accept(sc)
  turn.window.flush()
  releaseFirstGift()

  let completedTurns = 0
  while (completedTurns < 3) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
    completedTurns++
  }

  assert.deepEqual(seenPrompts, [
    '送出 火箭 ×1',
    '醒目留言(¥100):紧急插队',
    '送出 火箭 ×1',
  ])
  assert.deepEqual(
    turn.spokenSentences.map(s => s.text),
    ['谢谢老板的醒目留言！', '谢谢你的礼物！']
  )
})

test('R3-P1-2: Preempted unspoken Gift replays through real DeviceSink with a fresh turn ID', async t => {
  const deviceEvents: Array<Record<string, unknown>> = []
  let workerReadyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    workerReadyResolve = resolve
  })

  const mockWorkerScript = [
    "const readline = require('node:readline')",
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'const submittedTurns = new Set()',
    'send({ type: "ready", fillers: false })',
    'send({ type: "capacity", samples: 11520 })',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.type === "submit") {',
    '    if (msg.sampleCount > 0) submittedTurns.add(msg.id)',
    '    send({ type: "capacity", samples: msg.sampleCount })',
    '  } else if (msg.type === "cutoff") {',
    '    send({ type: "cutoff_done", id: msg.id })',
    '  } else if (msg.type === "end") {',
    '    if (submittedTurns.has(msg.id)) send({ type: "played", id: msg.id, ts: Date.now(), latencyMs: 5 })',
    '    send({ type: "ended", id: msg.id, ts: Date.now() })',
    '  }',
    '})',
  ].join('\n')

  const deviceConfig = makeDummyConfig({ python: process.execPath })
  const device = new DeviceSink(
    deviceConfig,
    new Metrics(),
    frame => {
      deviceEvents.push(frame as unknown as Record<string, unknown>)
    },
    () => {},
    null,
    {
      workerArgs: ['-e', mockWorkerScript],
      onWorkerReady: () => workerReadyResolve(),
    }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  let llmCall = 0
  let releaseFirstGift!: () => void
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  let giftStartedResolve!: () => void
  const giftStarted = new Promise<void>(resolve => {
    giftStartedResolve = resolve
  })

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      const selectedText = JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text
      llmCall++
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (llmCall === 1) {
        giftStartedResolve()
        await firstGiftGate
        return
      }
      writeDelta(response, selectedText.includes('醒目留言') ? '感谢老板的SC！' : '也谢谢刚才的礼物！')
      finishStream(response)
    },
    { device }
  )

  const doneEvents: Payload<ServerPayloads, 'speak_done'>[] = []
  const allDone = new Promise<void>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      doneEvents.push(ev)
      const nonCancelled = doneEvents.filter(d => !d.cancelled)
      if (nonCancelled.length >= 2) {
        turn.notices.off('speak_done', onDone)
        resolve()
      }
    }
    turn.notices.on('speak_done', onDone)
  })

  turn.window.accept(makeEvent({ id: 'gift-r3-1', uid: '701', tags: ['gift'], text: '送出小心心' }))
  turn.window.flush()
  await giftStarted

  turn.window.accept(makeEvent({ id: 'sc-r3-1', uid: '702', tags: ['sc'], text: '醒目留言(¥50):加油' }))
  turn.window.flush()
  releaseFirstGift()

  await Promise.race([
    allDone,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SC and retried Gift')), 4000)),
  ])

  const cancelledGift = doneEvents.find(d => d.cancelled === true)
  assert.ok(cancelledGift)
  const completed = doneEvents.filter(d => !d.cancelled)
  assert.equal(completed.length, 2)
  assert.equal(completed.every(d => d.ok === true), true)
  const playedIds = deviceEvents.filter(e => e.type === 'playback_start').map(e => String(e.id))
  const scTurnId = String(completed[0].id)
  const replayedGiftId = String(completed[1].id)
  assert.notEqual(replayedGiftId, String(cancelledGift.id))
  assert.equal(playedIds.includes(scTurnId), true)
  assert.equal(playedIds.includes(replayedGiftId), true)
  assert.equal(turn.spokenSentences.some(s => s.text === '感谢老板的SC！'), true)
  assert.equal(turn.spokenSentences.some(s => s.text === '也谢谢刚才的礼物！'), true)
})

test('R4-P1-Race: Manual BARGE_IN during in-flight priority preemption cutoff cancels re-queueing the Gift', async t => {
  const submittedPcmIds: string[] = []
  let workerReadyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    workerReadyResolve = resolve
  })
  const mockWorkerScript = [
    "const readline = require('node:readline')",
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'send({ type: "ready", fillers: false })',
    'send({ type: "capacity", samples: 11520 })',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.type === "submit") {',
    '    send({ type: "envelope", id: msg.id, frames: [0.5], ts: Date.now(), latencyMs: 1 })',
    '    send({ type: "capacity", samples: msg.sampleCount })',
    '  } else if (msg.type === "cutoff") {',
    '    setTimeout(() => send({ type: "cutoff_done", id: msg.id }), 120)',
    '  } else if (msg.type === "end") {',
    '    send({ type: "played", id: msg.id, ts: Date.now(), latencyMs: 5 })',
    '    send({ type: "ended", id: msg.id, ts: Date.now() })',
    '  }',
    '})',
  ].join('\n')

  const device = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    () => {},
    frame => {
      if (frame.type === 'envelope') submittedPcmIds.push(String(frame.id))
    },
    null,
    { workerArgs: ['-e', mockWorkerScript], onWorkerReady: () => workerReadyResolve() }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  let llmCall = 0
  let releaseFirstGift!: () => void
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  let giftStartedResolve!: () => void
  const giftStarted = new Promise<void>(resolve => {
    giftStartedResolve = resolve
  })

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      request.resume()
      llmCall++
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (llmCall === 1) {
        giftStartedResolve()
        await firstGiftGate
        return
      }
      writeDelta(response, '不应执行的后续回复。')
      finishStream(response)
    },
    { device }
  )

  const giftDonePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  const priorityBargePromise = once(turn.notices, 'BARGE_IN', { signal: AbortSignal.timeout(2500) })

  turn.window.accept(makeEvent({ id: 'gift-race-1', uid: '711', tags: ['gift'], text: '送出小心心' }))
  turn.window.flush()
  await giftStarted

  turn.window.accept(makeEvent({ id: 'sc-race-1', uid: '712', tags: ['sc'], text: '醒目留言(¥50):高优插队' }))
  turn.window.flush()
  const [bargeEvent] = (await priorityBargePromise) as [Payload<ServerPayloads, 'BARGE_IN'>]
  assert.equal(bargeEvent.reason, 'priority')

  // Operator BARGE_IN arrives while priority cutoff_done is still in flight (120ms delayed)
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op-barge-race' })
  releaseFirstGift()

  const [giftDone] = (await giftDonePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(giftDone.cancelled, true)
  assert.equal(giftDone.ok, false)

  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(llmCall, 1)
  assert.equal(submittedPcmIds.length, 0)
  assert.equal(turn.spokenSentences.length, 0)
  assert.equal(turn.events.filter(e => e.type === 'BARGE_IN').length, 1)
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
