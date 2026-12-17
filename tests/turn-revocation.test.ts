import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initial, type Payload, type ServerPayloads } from '../contracts/index'
import { normalizeWorld, normalizeRevocations, ReplayInput } from '../server/DanmakuClient'
import { ContextManager, type PersistedMemory } from '../server/ContextManager'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { saveMemory } from '../server/config'
import { writeDelta, finishStream } from './fixtures/sse'
import { setupCoordinator } from './fixtures/coordinator'

test('ContextManager persists recent history and the failed summary batch separately', async () => {
  let summaryCalls = 0
  const cm = new ContextManager(
    async () => {
      summaryCalls++
      throw new Error('summary unavailable')
    },
    undefined,
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  const total = initial.contextTurns + initial.summaryBatch
  for (let i = 0; i < total; i++) {
    cm.commit({ id: `t-${i}`, ask: `问题${i}`, nickname: '观众', said: `回答${i}`, ending: 'done' }, '1001')
  }
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(summaryCalls, 1)
  assert.equal(cm.droppedSummaryPairs, 0)

  const exported = cm.exportState()
  assert.equal(exported.history?.length, initial.contextTurns)
  assert.deepEqual(exported.pendingSummary?.map(p => p.id),
    Array.from({ length: initial.summaryBatch }, (_, i) => `t-${i}`))

  const restored = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  restored.importState(exported)
  const prompt = restored.assemble(makeEvent({ uid: '1001', text: '继续聊' }), [], baseSettings)
  assert.match(prompt[2].content, /问题8/u)
  assert.equal(prompt[3].content, '回答8')
})

test('P2-2: ContextManager snapshot emitted during commit includes the current turn when viewerProfiles enabled', () => {
  const snapshots: PersistedMemory[] = []
  const cm = new ContextManager(
    async () => '',
    snapshot => snapshots.push(snapshot),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  cm.commit({ id: 't1', ask: '第一问', nickname: '甲', said: '第一答', ending: 'done' }, '1001')
  cm.commit({ id: 't2', ask: '第二问', nickname: '甲', said: '第二答', ending: 'done' }, '1001')

  const latest = snapshots.at(-1)
  assert.ok(latest)
  assert.equal(latest.history?.length, 2)
  assert.deepEqual(
    latest.history?.map(pair => pair.id),
    ['t1', 't2']
  )

  const restored = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  restored.importState(latest)
  assert.equal(restored.exportState().history?.length, 2)
})

test('P2-4: SuperChat deletion revokes queued and in-window events across Web, BliveChat, and Replay', async t => {
  const cfg = makeDummyConfig({ room: '123456' })
  assert.deepEqual(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [888, '999'] } }, 'bilibili', cfg.room),
    ['bilibili:123456:sc:888', 'bilibili:123456:sc:999']
  )
  assert.deepEqual(
    normalizeRevocations({ kind: 'sc_del', ids: ['sc-1', 'sc-2'] }, 'blivechat-open', cfg.room),
    ['blivechat-open:123456:sc-1', 'blivechat-open:123456:sc-2']
  )

  const seenPrompts: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  let reqCount = 0
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    seenPrompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text)
    if (++reqCount === 1) await firstGate
    writeDelta(response, '收到！')
    finishStream(response)
  })

  // Revoke an SC while still buffered in Window (before flush)
  const inWindowSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1001, uid: 11, price: 30, message: '违规SC将撤回', user_info: { uname: '甲' } },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )!
  turn.window.accept(inWindowSc)
  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [1001] } }, 'bilibili', cfg.room)
  )
  assert.equal(turn.window.hasCandidates, false)
  assert.equal(turn.metrics.counters.get('sc.deleted'), 1)

  // Revoke a queued SC waiting behind an active turn
  const activeChat = makeEvent({ id: 'active-chat', uid: '20', text: '正在播的弹幕' })
  const queuedRemoved = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1002, uid: 21, price: 50, message: '待播但被删的SC', user_info: { uname: '乙' } },
    },
    2000,
    'bilibili',
    cfg.room,
    cfg
  )!
  const queuedKept = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1003, uid: 22, price: 100, message: '正常保留的SC', user_info: { uname: '丙' } },
    },
    3000,
    'bilibili',
    cfg.room,
    cfg
  )!

  turn.window.accept(activeChat)
  turn.window.flush()
  await new Promise(resolve => setTimeout(resolve, 20))

  turn.window.accept(queuedRemoved)
  turn.window.accept(queuedKept)
  turn.window.flush()

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [1002] } }, 'bilibili', cfg.room)
  )
  releaseFirst()
  while (seenPrompts.length < 2) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(seenPrompts, ['正在播的弹幕', '醒目留言(¥100):正常保留的SC'])
  assert.equal(turn.metrics.counters.get('sc.deleted'), 2)

  // ReplayInput triggers onRevoke for recorded delete frames
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-scdel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const replayPath = join(dir, 'sc-del.jsonl')
  await writeFile(
    replayPath,
    [
      JSON.stringify({
        schemaVersion: 1,
        offsetMs: 0,
        ts: 100,
        source: 'blivechat-open',
        raw: { kind: 'sc_del', ids: ['sc-99'] },
      }),
    ].join('\n') + '\n',
    'utf8'
  )
  const replayedRevokes: string[] = []
  const replayEvents = []
  for await (const ev of new ReplayInput(replayPath, 100, cfg, ids => replayedRevokes.push(...ids)).events(
    new AbortController().signal
  )) {
    replayEvents.push(ev)
  }
  assert.equal(replayEvents.length, 0)
  assert.deepEqual(replayedRevokes, ['blivechat-open:123456:sc-99'])
})

test('R2-P2-1: Revoked active SC and post-turn SC are excluded from subsequent LLM prompts', async t => {
  let reqCount = 0
  let releaseScStream!: () => void
  const scGate = new Promise<void>(resolve => {
    releaseScStream = resolve
  })
  const promptsHistory: string[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    promptsHistory.push(body)
    if (++reqCount === 1) {
      writeDelta(response, '感谢老板的醒目留言。')
      await scGate
      return
    }
    writeDelta(response, '正常回复下一条。')
    finishStream(response)
  })

  const cfg = makeDummyConfig({ room: '123456' })
  const activeSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 7001, uid: 701, price: 50, message: '敏感撤回原文XYZ', user_info: { uname: '金主' } },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )!
  turn.window.accept(activeSc)
  turn.window.flush()
  await once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [7001] } }, 'bilibili', cfg.room)
  )
  releaseScStream()
  const [scDone] = (await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })) as [
    Payload<ServerPayloads, 'speak_done'>,
  ]
  assert.equal(scDone.cancelled, true)

  const nextDone = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ id: 'follow-up', uid: '702', text: '刚才聊什么了' }))
  turn.window.flush()
  await nextDone

  assert.equal(promptsHistory.length, 2)
  assert.equal(promptsHistory[1].includes('敏感撤回原文XYZ'), false)
  assert.equal(promptsHistory[1].includes('感谢老板的醒目留言'), false)

  // Revoking an already-completed SC also purges it from ContextManager
  const doneSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 7002, uid: 703, price: 30, message: '播完后被删除的SC', user_info: { uname: '乙' } },
    },
    2000,
    'bilibili',
    cfg.room,
    cfg
  )!
  const doneScPromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(doneSc)
  turn.window.flush()
  await doneScPromise
  assert.equal(turn.context.exportState().history?.some(h => h.ask.includes('播完后被删除的SC')), true)

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [7002] } }, 'bilibili', cfg.room)
  )
  assert.equal(turn.context.exportState().history?.some(h => h.ask.includes('播完后被删除的SC')), false)
})

test('R3-P2: Revoked SC cannot poison in-flight or persisted ContextManager summaries', async () => {
  const batches: string[][] = []
  let releaseFirstSummary!: (value: string) => void
  let resolveSecondSummary!: (value: string) => void
  let callIndex = 0
  const snapshots: PersistedMemory[] = []

  const ctx = new ContextManager(
    async (_old, batch) => {
      callIndex++
      batches.push(batch.map(item => item.eventId ?? item.id))
      if (callIndex === 1) {
        return new Promise<string>(resolve => {
          releaseFirstSummary = resolve
        })
      }
      return new Promise<string>(resolve => {
        resolveSecondSummary = resolve
      })
    },
    state => snapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  // Commit summaryBatch pairs first (including revoked SC), then overflow them into pending via contextTurns more clean pairs
  for (let i = 0; i < initial.summaryBatch; i++) {
    const isRevokedSc = i === 1
    ctx.commit(
      {
        id: `t-pre-${i}`,
        eventId: isRevokedSc ? 'sc-inflight-revoke' : `clean-pre-${i}`,
        ask: isRevokedSc ? 'SECRET_INFLIGHT_SC' : `干净对话-${i}`,
        said: `回复-${i}`,
        ending: 'done',
      },
      String(100 + i)
    )
  }
  for (let i = 0; i < initial.contextTurns; i++) {
    ctx.commit(
      {
        id: `t-fill-${i}`,
        eventId: `clean-fill-${i}`,
        ask: `填充-${i}`,
        said: `填充回复-${i}`,
        ending: 'done',
      },
      String(200 + i)
    )
  }

  assert.equal(callIndex, 1)
  assert.equal(batches[0].includes('sc-inflight-revoke'), true)

  // Revoke while summary call #1 is in flight, and push 1 more clean pair to replenish a full clean batch
  ctx.revoke(new Set(['sc-inflight-revoke']))
  ctx.commit(
    {
      id: 't-replenish',
      eventId: 'clean-replenish',
      ask: '补充干净对话',
      said: '补充干净回复',
      ending: 'done',
    },
    '399'
  )

  releaseFirstSummary('包含 SECRET_INFLIGHT_SC 的污染摘要')
  await new Promise<void>(resolve => setImmediate(resolve))
  await new Promise<void>(resolve => setImmediate(resolve))

  assert.equal(ctx.exportState().summary, '')
  assert.equal(snapshots.some(s => s.summary.includes('SECRET_INFLIGHT_SC')), false)
  assert.equal(callIndex, 2)
  assert.equal(batches[1].includes('sc-inflight-revoke'), false)

  resolveSecondSummary('仅包含干净历史的新摘要')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ctx.exportState().summary, '仅包含干净历史的新摘要')

  // Completed summary must also clear on revoke and persist clean state across restart recovery
  const persistedSnapshots: PersistedMemory[] = []
  const ctx2 = new ContextManager(
    async () => '已包含 SECRET_DONE_SC 的摘要',
    state => persistedSnapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  for (let i = 0; i < initial.summaryBatch + initial.contextTurns; i++) {
    const isTarget = i === 0
    ctx2.commit(
      {
        id: `t-done-${i}`,
        eventId: isTarget ? 'sc-done-revoke' : `done-clean-${i}`,
        ask: isTarget ? 'SECRET_DONE_SC' : `普通内容-${i}`,
        said: `正常回复-${i}`,
        ending: 'done',
      },
      String(500 + i)
    )
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ctx2.exportState().summary, '已包含 SECRET_DONE_SC 的摘要')
  assert.equal(ctx2.exportState().summarizedEventIds?.includes('sc-done-revoke'), true)

  const restarted = new ContextManager(
    async () => '',
    state => persistedSnapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  restarted.importState(JSON.parse(JSON.stringify(ctx2.exportState())))
  const removed = restarted.revoke(new Set(['sc-done-revoke']))
  assert.ok(removed > 0)
  assert.equal(restarted.exportState().summary, '')
  assert.equal(restarted.exportState().summarizedEventIds, undefined)
  assert.equal(persistedSnapshots[persistedSnapshots.length - 1]?.summary, '')
  const promptText = JSON.stringify(
    restarted.assemble(makeEvent({ id: 'next-q', uid: '999', text: '继续聊聊' }), [], baseSettings)
  )
  assert.equal(promptText.includes('SECRET_DONE_SC'), false)
})

test('R4-P2: Revoking an SC clears legacy or unattributed persisted memory.json summaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-legacy-mem-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const memoryPath = join(dir, 'memory.json')
  await writeFile(
    memoryPath,
    JSON.stringify({
      schemaVersion: 1,
      summary: '旧版摘要含 SECRET_LEGACY_SC',
      profiles: {},
    }),
    'utf8'
  )

  let diskWrites = Promise.resolve()
  const ctx = new ContextManager(
    async () => '',
    state => {
      diskWrites = diskWrites.then(() => saveMemory(state, dir))
    },
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  ctx.importState(JSON.parse(await readFile(memoryPath, 'utf8')))

  const removed = ctx.revoke(new Set(['sc-legacy-1']))
  assert.ok(removed > 0)
  await diskWrites

  const promptAfterRevoke = JSON.stringify(
    ctx.assemble(makeEvent({ id: 'after-legacy-revoke', uid: '8101', text: '继续' }), [], baseSettings)
  )
  assert.equal(promptAfterRevoke.includes('SECRET_LEGACY_SC'), false)

  const reloaded = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  reloaded.importState(JSON.parse(await readFile(memoryPath, 'utf8')))
  assert.equal(reloaded.exportState().summary, '')

  // Merging new clean turns on top of an unattributed legacy summary stays unattributed until revoked
  const chained = new ContextManager(
    async () => '合并了 SECRET_LEGACY_SC 与新对话',
    undefined,
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  chained.importState({ schemaVersion: 1, summary: '旧版摘要含 SECRET_LEGACY_SC', profiles: {} })
  for (let i = 0; i < initial.summaryBatch + initial.contextTurns; i++) {
    chained.commit(
      {
        id: `chain-${i}`,
        eventId: `chain-ev-${i}`,
        ask: `正常提问-${i}`,
        said: `正常回答-${i}`,
        ending: 'done',
      },
      String(700 + i)
    )
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(chained.exportState().summary, '合并了 SECRET_LEGACY_SC 与新对话')
  assert.equal(chained.exportState().summarizedEventIds, undefined)
  assert.ok(chained.revoke(new Set(['sc-legacy-2'])) > 0)
  assert.equal(chained.exportState().summary, '')
})
