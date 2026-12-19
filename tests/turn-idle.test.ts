import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type Payload, type ServerPayloads } from '../contracts/index'
import { makeEvent } from './fixtures'
import { decodeControl } from '../server/StandaloneWSServer'
import { writeDelta, finishStream } from './fixtures/sse'
import { setupCoordinator } from './fixtures/coordinator'
import { setupTurn } from './fixtures/turn'

test('idle talk wakes at quota expiry without a viewer after fallback auth failure', async t => {
  let now = 1000, readyAt = Infinity, recoveries = 0, requests = 0
  const { coordinator, metrics, notices, start } = await setupTurn(t, (req, res) => {
    requests++
    req.resume()
    res.writeHead(401).end()
  }, { replyProvider: {
    firstClauseChars: 7,
    get ready() { return now >= readyAt },
    recover() { recoveries++; return readyAt },
    invalidate() {},
    async *stream(prompt, _selected, _signal, _trace, fallback, tail) {
      if (now < readyAt) return yield* fallback.stream(prompt, tail)
      yield { type: 'text', delta: '聊聊今天吧。' }
      yield { type: 'done', finishReason: 'stop' }
    },
  } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  coordinator.currentSettings.idleTalkEnabled = true
  coordinator.currentSettings.idleTalkIntervalSec = 30
  assert.equal((await start()).ok, false)
  await coordinator.waitForActiveTurn()
  assert.equal(coordinator.operatorStatus.llm, 'auth_failed')
  tick(29_999)
  assert.equal(recoveries, 0)
  tick(1)
  tick(90_000)
  assert.equal(recoveries, 1) // No polling while warming.
  readyAt = now
  coordinator.providerChanged()
  readyAt = now + 60_000
  coordinator.providerChanged()
  tick(50)
  tick(59_949)
  assert.equal(metrics.counters.get('idle.triggered') ?? 0, 0)
  const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  tick(1)
  assert.equal((await done)[0].ok, true)
  assert.equal(metrics.counters.get('idle.triggered'), 1)
  assert.equal(requests, 1)
})

test('idle SSE request follows the spoken chat and unselected question once, then falls back', async t => {
  const prompts: Record<string, unknown>[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    writeDelta(response, '这一站是古桥。')
    finishStream(response)
  }, {
    configOverrides: { idleTopics: ['换个话题'] },
    settingsOverrides: { idleTalkEnabled: true, streamTopic: '老街' },
    idleIntervalOverrideMs: 80,
  })
  const finished = () => once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  const first = finished()
  turn.window.accept(makeEvent({ uid: '1', text: '我猜是古桥！' }))
  turn.window.accept(makeEvent({ uid: '2', text: '接下来去哪？' }))
  turn.window.accept(makeEvent({ uid: '3', text: '接下来去哪？' }))
  turn.window.flush()
  assert.ok((await first)[0].ok)
  assert.ok((await finished())[0].ok)
  assert.ok((await finished())[0].ok)
  assert.deepEqual(prompts[0].live, { topic: '老街' })
  assert.equal((prompts[0].otherViewers as unknown[]).length, 1)
  assert.deepEqual(prompts[1].unselectedQuestions, [{ text: '接下来去哪？', occurrences: 2 }])
  assert.equal(prompts[1].lastHostReply, '这一站是古桥。')
  assert.equal(prompts[2].unselectedQuestions, undefined)
  assert.equal(prompts[2].lastHostReply, undefined)
  assert.equal(prompts[2].proactiveIdleTopic, '换个话题')
})

test('a topic change preserves queued replies without carrying their old peers into the next topic', async t => {
  const prompts: Record<string, unknown>[] = []
  const { coordinator, window, context, notices } = await setupCoordinator(t, async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const part of req) body += part
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    writeDelta(res, '收到了。')
    finishStream(res)
  }, { settingsOverrides: { streamTopic: '老街' } })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'p', op: 'pause' })
  window.accept(makeEvent({ uid: 'a', text: '在吗？', tags: ['chat', 'mention'] }))
  window.accept(makeEvent({ uid: 'b', text: '小店几点打烊？' }))
  window.flush()
  await coordinator.handleCommand({ type: 'SETTINGS_SET', requestId: 'new', revision: 0, patch: { streamTopic: '太空' } })
  const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'r', op: 'resume' })
  assert.ok((await done)[0].ok)
  assert.equal((prompts[0].selected as { text: string }).text, '在吗？')
  assert.deepEqual(prompts[0].live, { topic: '太空' })
  assert.deepEqual(prompts[0].otherViewers, [])
  const idle = context.assemble(makeEvent(), [], coordinator.currentSettings, { proactiveTopic: '新话题' })
  assert.deepEqual(JSON.parse(idle.at(-1)!.content), { live: { topic: '太空' }, proactiveIdleTopic: '新话题' })
})

test('changing activities and returning never revives a previous discussion or its late commits', async t => {
  const { coordinator, context } = await setupCoordinator(t, (_req, res) => res.end(), {
    settingsOverrides: { streamTopic: '老街', streamActivity: '散步' },
  })
  const settings = coordinator.currentSettings
  const live = { settings, others: [makeEvent({ text: '几点关门？' })] }
  const row = { id: 'first', kind: 'chat', ask: '看看这家', said: '就在桥边。', delivery: 'spoken', ending: 'done' } as const
  const idle = () => JSON.parse(context.assemble(makeEvent(), [], coordinator.currentSettings, {
    proactiveTopic: '现在聊点什么',
  }).at(-1)!.content)
  context.commit(row, null, live)
  assert.equal(idle().unselectedQuestions.length, 1)
  for (const streamActivity of ['喝茶', '散步']) {
    const revision = coordinator.currentSettings.revision
    await coordinator.handleCommand({ type: 'SETTINGS_SET', requestId: streamActivity, revision, patch: { streamActivity } })
    assert.equal(coordinator.currentSettings.revision, revision + 1)
  }
  context.commit({ ...row, id: 'late' }, null, live)
  assert.equal(idle().unselectedQuestions, undefined)
  assert.equal(idle().lastHostReply, undefined)
})

test('TurnCoordinator proactive idle talk triggers after silence and is immediately preempted by real chat', async t => {
  let reqCount = 0
  let releaseIdleStream!: () => void
  const idleStreamGate = new Promise<void>(resolve => {
    releaseIdleStream = resolve
  })
  const prompts: Record<string, unknown>[] = []
  let fillerCalls = 0

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      const parsed = JSON.parse(JSON.parse(body).messages.at(-1).content)
      prompts.push(parsed)
      if (++reqCount === 1) {
        writeDelta(response, '今天天气真不错，大家都在忙什么呀？')
        await idleStreamGate
        return
      }
      writeDelta(response, '当然记得你呀！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['聊聊今天的天气'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 60,
      device: {
        ready: true,
        pid: 0,
        filler: () => {
          fillerCalls++
          return true
        },
        async submit() {
          return true
        },
        async end() {
          return true
        },
        async cutoff() {},
      },
    }
  )

  const idleStarted = once(turn.notices, 'control', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.resetIdleTimer()
  await idleStarted
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(prompts[0].proactiveIdleTopic, '聊聊今天的天气')
  assert.equal(fillerCalls, 0)

  const chatDone = new Promise<Payload<ServerPayloads, 'speak_done'>>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      if (ev.id !== 'idle-id' && ev.ok) {
        turn.notices.off('speak_done', onDone)
        resolve(ev)
      }
    }
    turn.notices.on('speak_done', onDone)
  })
  turn.window.accept(makeEvent({ id: 'real-chat', uid: '777', text: '主播我来啦' }))
  turn.window.flush()
  releaseIdleStream()

  const done = await chatDone
  assert.equal(done.ok, true)
  assert.equal(turn.metrics.counters.get('idle.preempted'), 1)
  assert.equal((prompts[1].selected as any).text, '主播我来啦')

  const decoded = decodeControl({
    type: 'SETTINGS_SET',
    requestId: 'idle-cfg',
    revision: 0,
    patch: { idleTalkEnabled: true, idleTalkIntervalSec: 120, streamTopic: '  旅行 ', streamActivity: '看图竞猜' },
  })
  assert.equal(decoded.type, 'SETTINGS_SET')
  assert.equal(decoded.patch.idleTalkEnabled, true)
  assert.equal(decoded.patch.idleTalkIntervalSec, 120)
  assert.equal(decoded.patch.streamTopic, '旅行')
  assert.equal(decoded.patch.streamActivity, '看图竞猜')
  assert.throws(() => decodeControl({ ...decoded, patch: { streamTopic: '字'.repeat(101) } }), /streamTopic/)
  assert.throws(() => decodeControl({ ...decoded, patch: { streamActivity: 42 } }), /streamActivity/)
})

test('P2-3: Danmaku arriving in Window before idle expiry cancels pending idle talk before flush', async t => {
  const prompts: Record<string, unknown>[] = []
  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
      writeDelta(response, '欢迎来到直播间！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['不该被触发的话题'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 80,
    }
  )

  turn.coordinator.resetIdleTimer()
  await new Promise(resolve => setTimeout(resolve, 30))
  turn.window.accept(makeEvent({ id: 'live-1', uid: '888', text: '真实观众弹幕' }))
  // Keep the full aggregation window open across the idle deadline.
  turn.window.accept(makeEvent({ id: 'live-2', uid: '889', text: '另一条弹幕' }))

  await new Promise(resolve => setTimeout(resolve, 110))
  assert.equal(prompts.length, 0)
  assert.equal(turn.metrics.counters.get('idle.triggered') ?? 0, 0)

  const [done] = (await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })) as [
    Payload<ServerPayloads, 'speak_done'>,
  ]
  assert.equal(done.ok, true)
  assert.equal(prompts.length, 1)
  assert.equal((prompts[0].selected as any).text, '真实观众弹幕')
})

test('R2-P2-3: Active idle talk emits BARGE_IN immediately on viewer arrival without waiting 400ms flush', async t => {
  let reqCount = 0
  let releaseIdle!: () => void
  const idleGate = new Promise<void>(resolve => {
    releaseIdle = resolve
  })
  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      request.resume()
      if (++reqCount === 1) {
        writeDelta(response, '正在暖场自言自语...')
        await idleGate
        return
      }
      writeDelta(response, '马上回复你！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['聊聊今天'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 50,
    }
  )

  const idleSubmitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.resetIdleTimer()
  await idleSubmitted

  const bargeInPromise = once(turn.notices, 'BARGE_IN', { signal: AbortSignal.timeout(2500) })
  const t0 = performance.now()
  // Do NOT call window.flush(): verify BARGE_IN fires immediately at accept() instead of after 400ms window flush
  turn.window.accept(makeEvent({ id: 'viewer-barge', uid: '801', text: '主播我来打断了' }))
  await bargeInPromise
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 150, `Expected immediate BARGE_IN, took ${elapsedMs}ms`)
  releaseIdle()

  const viewerDone = new Promise<Payload<ServerPayloads, 'speak_done'>>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      if (!ev.cancelled) {
        turn.notices.off('speak_done', onDone)
        resolve(ev)
      }
    }
    turn.notices.on('speak_done', onDone)
  })
  const done = await viewerDone
  assert.equal(done.ok, true)
  assert.equal(turn.spokenSentences.some(s => s.text === '马上回复你！'), true)
})
