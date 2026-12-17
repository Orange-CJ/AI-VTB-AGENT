import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OperatorStatus, WorldEvent } from '../contracts/index'
import { budgetMs, initial, replyLimits } from '../contracts/index'
import { Window, priority } from '../server/Window'
import { ReplyQueue } from '../server/ReplyQueue'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { PlaybackSession } from '../server/PlaybackSession'
import { Metrics } from '../server/Metrics'
import { ContextManager } from '../server/ContextManager'
import { DanmakuClient, normalizeRevocations, normalizeWorld, Recorder, ReplayInput } from '../server/DanmakuClient'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

test('Window deduplicates IDs, enforces priority ordering, and compresses duplicate viewers', () => {
  const metrics = new Metrics()
  const decisions: ReturnType<typeof Array.prototype.push>[] = []
  const picked: WorldEvent[] = []
  const win = new Window(
    metrics,
    d => {
      decisions.push(d.priority)
      picked.push(d.selected)
    },
    () => false
  )

  const dup = makeEvent({ id: 'same-id', text: '第一条' })
  win.accept(dup)
  win.accept(dup)
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)

  const gift = makeEvent({ uid: '2002', tags: ['gift'], text: '送出 礼物 ×1' })
  const guard = makeEvent({ uid: '3003', tags: ['guard'], text: '开通舰长 1 个月' })
  assert.ok(priority(guard) > priority(gift))
  win.accept(gift)
  win.accept(guard)
  win.flush()
  win.close()

  assert.equal(picked.length, 1)
  assert.equal(picked[0].id, guard.id)
})

test('a viewer changing their message or sending SC does not erase another viewer asking the same question', () => {
  for (const uid of ['a', 'b']) for (const paid of [false, true]) {
    const result: { id: string; sameTextIds?: readonly string[] }[] = []
    const win = new Window(new Metrics(), d => result.push(d.selected, ...d.others), () => false)
    win.accept(makeEvent({ uid: 'host', id: 'mention', tags: ['mention'], text: '@主播 你好' }))
    for (const viewer of ['a', 'b'])
      win.accept(makeEvent({ uid: viewer, id: viewer, text: '小店几点打烊？' }))
    win.accept(makeEvent({ uid, id: 'next', tags: [paid ? 'sc' : 'chat'], text: '我先去吃饭啦' }))
    win.flush()
    assert.equal(result[0].id, paid ? 'next' : 'mention')
    assert.deepEqual(result.map(row => row.id).sort(), [uid === 'a' ? 'b' : 'a', 'mention', 'next'])
    assert.ok(result.every(row => !row.sameTextIds?.length))
    win.close()
  }
})

test('repeated questions retain one source per known viewer and discard counts every retained source', () => {
  const removed: string[] = []
  const win = new Window(new Metrics(), d => {
    assert.equal(d.selected.id, 'mention')
    assert.deepEqual(d.others.map(e => [e.id, e.sameTextIds]), [['preferred', ['peer']]])
  }, () => false)
  win.onActivity(() => false, undefined, (e, reason) => {
    assert.equal(reason, 'cancelled')
    removed.push(e.id)
  })
  win.accept(makeEvent({ uid: 'host', id: 'mention', text: '@主播 你好', tags: ['mention'] }))
  win.accept(makeEvent({ uid: 'peer', id: 'peer', text: '几点打烊？' }))
  win.accept(makeEvent({ uid: 'repeat', id: 'preferred', text: '几点打烊？', tags: ['keyword'] }))
  for (let i = 0; i <= initial.windowSize; i++)
    win.accept(makeEvent({ uid: 'repeat', id: 'retry-' + i, text: '几点打烊？' }))
  win.flush()
  for (const uid of ['a', 'b']) win.accept(makeEvent({ uid, id: uid, text: '几点关门？' }))
  win.accept(makeEvent({ uid: 'b', id: 'b2', text: '几点关门？' }))
  win.discard()
  assert.deepEqual(removed.sort(), ['a', 'b2'])
})

test('only isolated idle messages use the short window, bursts retain the original deadline', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  t.mock.method(performance, 'now', () => now)
  let idle = true
  const picked: string[] = []
  const win = new Window(new Metrics(), d => picked.push(d.selected.id), () => false)
  win.onActivity(() => idle)
  win.accept(makeEvent({ id: 'single' }))
  tick(initial.idleWindowMs)
  win.accept(makeEvent({ id: 'paid', tags: ['sc'] }))
  tick(initial.idlePaidWindowMs)
  assert.deepEqual(picked, ['single', 'paid'])
  win.accept(makeEvent({ id: 'first', uid: '1' }))
  win.accept(makeEvent({ id: 'second', uid: '2', tags: ['guard'] }))
  tick(initial.idleWindowMs)
  tick(budgetMs.arrivalToDecision - initial.idleWindowMs - 1)
  assert.equal(picked.length, 2)
  tick(1)
  assert.equal(picked.at(-1), 'second')
  win.accept(makeEvent({ id: 'gift', tags: ['gift'] }))
  tick(budgetMs.arrivalToDecision - 1)
  assert.equal(picked.length, 3)
  tick(1)
  idle = false
  win.accept(makeEvent({ id: 'busy' }))
  tick(budgetMs.arrivalToDecision - 1)
  assert.equal(picked.at(-1), 'gift')
  win.close()
})

test('Window enforces short hard cooldown and soft-demotes recently replied viewers only under competition', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const picked: WorldEvent[] = []
  const win = new Window(
    metrics,
    d => picked.push(d.selected),
    () => false
  )

  const alice = makeEvent({ id: 'a1', uid: '1001', text: '第一句' })
  win.markReplied(alice)

  // Within 8s hard cooldown: ordinary chat dropped, higher-priority mention allowed
  now += initial.viewerCooldownMs - 100
  win.accept(makeEvent({ id: 'a2', uid: '1001', text: '太快了' }))
  win.flush()
  assert.equal(picked.length, 0)
  assert.equal(metrics.counters.get('drop.recent_viewer'), 1)

  const mention = makeEvent({ id: 'a3', uid: '1001', tags: ['mention'], text: '@主播 问个问题' })
  win.accept(mention)
  win.flush()
  assert.equal(picked.at(-1)?.id, mention.id)

  // After 8s cooldown, within 90s fairness window, no competition: Alice still gets replied to
  now += 500
  const solo = makeEvent({ id: 'a4', uid: '1001', text: '冷场时继续聊' })
  win.accept(solo)
  win.flush()
  assert.equal(picked.at(-1)?.id, solo.id)

  // With competition in the same window: fresh viewer Bob beats recently-replied Alice even when arriving second
  const aliceCompete = makeEvent({ id: 'a5', uid: '1001', text: '我又来了' })
  const bob = makeEvent({ id: 'b1', uid: '2002', text: '新人发言' })
  win.accept(aliceCompete)
  win.accept(bob)
  win.flush()
  assert.equal(picked.at(-1)?.id, bob.id)
  win.close()
})

test('TurnCoordinator drops queued same-viewer turn after markReplied and protects fresh pending from demoted viewer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 200_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const runs: string[] = []
  let releaseFirst!: () => void
  const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
  const c = new TurnCoordinator({
    initialSettings: baseSettings,
    initialStageState: {},
    config: makeDummyConfig(),
    shutdownSignal: new AbortController().signal,
    metrics,
    observe() {},
  } as any)
  const win = new Window(metrics, c.schedule, () => false)
  const statuses: OperatorStatus[] = []
  c.attach({
    publish(event, audience) {
      if (event.type !== 'operator_status') return
      assert.equal(audience, 'operator')
      statuses.push(event)
    },
    updateSettings() {}, updateStageState() {},
  }, win)
  const internal = c as any
  internal.run = async (decision: any) => {
    runs.push(decision.selected.id)
    internal.active = { decision, started: now, abort: new AbortController(), playback: new PlaybackSession(decision.id, internal.deps.device) }
    try {
      if (decision.selected.id === 'a-first') {
        await firstDone
        win.markReplied(decision.selected)
      }
    } finally {
      internal.active = null
      internal.scheduleNextPending()
    }
  }

  // M2: Alice sends a second message while her first turn is still active; after markReplied it must be dropped.
  win.accept(makeEvent({ id: 'a-first', uid: '1001', text: '第一句' }))
  win.flush()
  assert.deepEqual(runs, ['a-first'])
  assert.equal(statuses.at(-1)?.current?.text, '第一句')
  win.accept(makeEvent({ id: 'a-second', uid: '1001', text: '播放中再发一句' }))
  win.flush()
  assert.equal(statuses.at(-1)?.waiting[0].text, '播放中再发一句')
  releaseFirst()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(runs, ['a-first'])
  assert.equal(metrics.counters.get('drop.recent_viewer'), 1)
  assert.equal(statuses.at(-1)?.busy, false)
  assert.equal(statuses.at(-1)?.waiting.length, 0)

  // A pin overrides the cooldown applied on dequeue, never the admission check.
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const followup = makeEvent({ id: 'pinned', uid: '2004', text: '补充一句' })
  win.accept(followup)
  win.flush()
  const id = c.operatorStatus.waiting[0].id
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
  win.markReplied(followup)
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  assert.deepEqual(runs, ['a-first', 'pinned'])

  // L1: After 8s cooldown (within 90s fairness window), demoted Alice (rank -1) must not overwrite fresh Bob (rank 0) in pending.
  now += initial.viewerCooldownMs + 500
  internal.mutedUntil = now + 500
  win.accept(makeEvent({ id: 'b-fresh', uid: '2002', text: '新观众排队' }))
  win.flush()
  win.accept(makeEvent({ id: 'a-demoted', uid: '1001', text: '旧观众再来' }))
  win.flush()
  assert.equal(internal.pending?.selected.id, 'b-fresh')
  assert.equal(metrics.counters.get('drop.pending_lower_priority'), 1)
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'hold' })
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', requestId: 'pin-expiring', id: c.operatorStatus.waiting[0].id })
  assert.equal(statuses.at(-1)?.waiting.length, 1)
  assert.equal(statuses.at(-1)?.waiting[0].pinned, true)
  now += replyLimits.chatMs
  t.mock.timers.tick(replyLimits.chatMs)
  assert.equal(statuses.at(-1)?.waiting.length, 0)
  c.close()
  win.close()
})

function webGift(id: string, uid: string, coins: object, giftName = '辣条') {
  return normalizeWorld({
    cmd: 'SEND_GIFT', data: { tid: id, uid, uname: '观众', giftName, num: 1, ...coins },
  }, 1, 'bilibili', '123', makeDummyConfig())!
}

test('only positive gold gifts receive paid priority and settlement on either input', () => {
  const bridgeGift = (coins: object) => normalizeWorld({
    kind: 'gift', id: 'g', open_id: 'viewer', nickname: '观众', giftName: '小心心', count: 1, ...coins,
  }, 1, 'blivechat-open', '123', makeDummyConfig())!
  const queue = new ReplyQueue(new Metrics())
  for (const gift of [
    webGift('silver', '1', { coin_type: 'silver', total_coin: 100 }),
    webGift('unknown', '1', { total_coin: 100 }),
    webGift('missing', '1', { coin_type: 'gold' }),
    webGift('keyword', '1', {}, '@主播请问'),
    bridgeGift({ totalFreeCoin: 100, totalCoin: 0 }), bridgeGift({}),
    ...[0, -1, Infinity, '100', true].flatMap(amount => [
      webGift('bad', '1', { coin_type: 'gold', total_coin: amount }), bridgeGift({ totalCoin: amount }),
    ]),
  ]) {
    assert.equal(priority(gift), 0)
    queue.settle(gift, 'replied')
  }
  assert.deepEqual(queue.snapshot(null, false).recentPaid, [])
  for (const gift of [
    webGift('gold', '1', { coin_type: 'gold', total_coin: 100 }), bridgeGift({ totalCoin: 100, totalFreeCoin: 0 }),
  ]) {
    assert.equal(priority(gift), 3)
    queue.settle(gift, 'replied')
  }
  assert.deepEqual(queue.snapshot(null, false).recentPaid.map(item => item.kind), ['gift', 'gift'])
})

test('free gift bursts cannot displace questions within a window or across queued windows', () => {
  const metrics = new Metrics()
  const queue = new ReplyQueue(metrics)
  const win = new Window(metrics, d => queue.enqueue(d), () => false)
  const free = (i: number, uid = String(i + 100)) =>
    webGift('free-' + i, uid, { coin_type: 'silver', total_coin: 100 }, '小心心' + i)
  const question = makeEvent({ uid: '42', text: '明天几点开播？' })
  win.accept(free(0))
  win.accept(question)
  win.accept(free(1, '42'))
  win.flush()
  assert.equal(queue.head?.selected.id, question.id)
  for (let i = 2; i < replyLimits.pending + 5; i++) {
    win.accept(free(i, i === 2 ? '42' : undefined))
    win.flush()
  }
  assert.equal(queue.head?.selected.id, question.id)
  assert.equal(queue.count, replyLimits.chats)
  const waiting = queue.snapshot(null, false).waiting
  assert.equal(waiting[0].kind, 'chat')
  assert.ok(waiting.slice(1).every(item => item.kind === 'gift'))
  queue.clear('operator')
  assert.deepEqual(queue.snapshot(null, false).recentPaid, [])
  win.close()
})

test('free gifts expire as chat and never count towards a paid combo from the same viewer', () => {
  const queue = new ReplyQueue(new Metrics())
  const free = webGift('free', '42', { coin_type: 'silver', total_coin: 100 })
  const paid = webGift('paid', '42', { coin_type: 'gold', total_coin: 100 })
  const enqueue = (selected: WorldEvent) =>
    queue.enqueue({ id: selected.id, selected, priority: priority(selected), arrived: 10, others: [] })
  assert.ok(enqueue(free))
  assert.equal(queue.nextExpiry, 10 + replyLimits.chatMs)
  assert.ok(enqueue(paid))
  enqueue(webGift('next', '42', { coin_type: 'silver', total_coin: 100 }))
  queue.expire(10 + replyLimits.chatMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.selected.text, '送出 辣条 ×1')
  assert.equal(queue.nextExpiry, 10 + replyLimits.paidMs)
  queue.clear('operator')
  assert.deepEqual(queue.snapshot(null, false).recentPaid.map(item => item.outcome), ['cancelled'])
})

test('gift combos retain their FIFO position and take the latest peer window and expiry', () => {
  const queue = new ReplyQueue(new Metrics())
  const gift = (id: string, uid: string, arrived: number) => ({
    id, arrived, decidedAt: arrived + 1, priority: 3,
    selected: makeEvent({ id, uid, ts: arrived, tags: ['gift'], text: '送出 玫瑰 ×1' }),
    others: [makeEvent({ id: 'peer-' + id })],
  })
  queue.enqueue(gift('first', 'a', 100))
  queue.enqueue(gift('second', 'b', 200))
  queue.enqueue(gift('combo', 'a', 300))
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.id), ['first', 'second'])
  assert.equal(queue.head?.selected.text, '送出 玫瑰 ×2')
  assert.equal(queue.head?.arrived, 300)
  assert.equal(queue.head?.decidedAt, 301)
  assert.equal(queue.head?.others[0].id, 'peer-combo')
  queue.expire(200 + replyLimits.paidMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.id, 'first')
  queue.expire(300 + replyLimits.paidMs)
  assert.equal(queue.count, 0)

  // Retrying a taken gift can merge it into a later combo after a same-window peer.
  const original = gift('old', 'a', 400)
  const peer = gift('peer', 'b', 400)
  queue.enqueue(original)
  queue.enqueue(peer)
  queue.take(original)
  queue.enqueue(gift('new', 'a', 500))
  queue.enqueue({ ...original, id: 'retry' })
  assert.equal(queue.head?.selected.id, 'new')
  assert.equal(queue.head?.selected.text, '送出 玫瑰 ×2')
  queue.pin(peer, true)
  assert.equal(queue.head?.id, 'peer')
  queue.pin(peer, false)
  assert.equal(queue.head?.id, 'new')
  queue.expire(400 + replyLimits.paidMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.others[0].id, 'peer-new')
  queue.expire(500 + replyLimits.paidMs)
  assert.equal(queue.count, 0)
})

test('TurnCoordinator rate limits preemption without changing gift and guard reply priority', async t => {
  let now = 200_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const cutoffs: string[] = []
  const coordinator = new TurnCoordinator({
    initialSettings: baseSettings,
    initialStageState: {},
    config: makeDummyConfig(),
    shutdownSignal: new AbortController().signal,
    metrics,
    observe() {},
    device: { async cutoff(id: string) { cutoffs.push(id) } },
  } as any)
  const window = new Window(metrics, coordinator.schedule, () => false)
  const statuses: OperatorStatus[] = []
  coordinator.attach({
    publish(event) { if (event.type === 'operator_status') statuses.push(event) },
    updateSettings() {}, updateStageState() {},
  }, window)
  t.after(() => { coordinator.close(); window.close() })
  const internal = coordinator as any
  const runs: string[] = []
  internal.run = async (decision: { id: string }) => { runs.push(decision.id) }

  const active = (id: string) => {
    internal.active = { decision: { id, priority: 0, selected: makeEvent({ id }) }, started: now,
      abort: new AbortController(), playback: new PlaybackSession(id, internal.deps.device) }
  }
  const schedule = (id: string, uid: string, tag: WorldEvent['tags'][number]) => {
    const event = makeEvent({ id, uid, tags: [tag], text: id })
    coordinator.schedule({ id, arrived: now, selected: event, others: [], priority: priority(event) })
  }

  active('first')
  schedule('mention', '1001', 'mention')
  schedule('guard-upgrade', '1001', 'guard')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.id, 'guard-upgrade')

  internal.queue.clear('operator')
  now += 1000
  active('second')
  schedule('keyword', '1003', 'keyword')
  schedule('gift', '1002', 'gift')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.id, 'gift')
  internal.active = null
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift'])

  now += 8000
  active('third')
  schedule('guard', '1001', 'guard')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.id, 'guard')
  internal.active = null
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift', 'guard'])

  active('fourth')
  schedule('fresh-mention', '1002', 'mention')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(metrics.counters.get('priority.interrupt_rate_limited'), 3)
  internal.active = null
  assert.deepEqual(coordinator.operatorStatus.waiting.map(item => item.id), ['fresh-mention', 'keyword'])
  now += 15_000
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift', 'guard'])
  assert.equal(metrics.counters.get('drop.pending_expired'), 2)
  assert.equal(coordinator.pendingCount, 0)

  // M24: a lower-ranked gift must not spend its UID's quota for a rate-limited SC.
  active('fifth')
  schedule('old-sc', '1002', 'sc')
  schedule('new-gift', '1004', 'gift')
  assert.equal(internal.pending.id, 'old-sc')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(internal.viewerPriorityInterrupts.has('1004'), false)

  internal.queue.clear('operator')
  internal.mutedUntil = now + 30000
  schedule('during-backoff', '1005', 'sc')
  assert.equal(internal.pending.id, 'during-backoff')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(internal.viewerPriorityInterrupts.has('1005'), false)
  assert.equal(statuses.at(-1)?.current?.id, 'fifth')
  await coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'cut', scope: 'current' })
  assert.equal(statuses.at(-1)?.current, null)
  assert.equal(statuses.at(-1)?.busy, true)
  assert.equal(statuses.at(-1)?.waiting[0].id, 'during-backoff')
})

test('Web SC creation and deletion share one business key and retain the token and digest fallbacks', () => {
  const cfg = makeDummyConfig({ room: '777' })
  const create = (id: unknown, token?: string) => normalizeWorld({
    cmd: 'SUPER_CHAT_MESSAGE:1', data: { id, token, uid: 33, uname: 'viewer', message: 'hello' },
  }, 1, 'bilibili', cfg.room, cfg)!.id
  const revoke = (id: unknown) => normalizeRevocations({
    cmd: 'SUPER_CHAT_MESSAGE_DELETE:1', data: { ids: [id] },
  }, 'bilibili', cfg.room)
  for (const id of [9981, ' 9981 ', ' 00123 ', 'a_b.c:d-1', 'x'.repeat(160), '9007199254740993123']) {
    const expected = 'bilibili:777:sc:' + String(id).trim()
    assert.equal(create(id, 'token'), expected)
    assert.deepEqual(revoke(id), [expected])
  }
  const digest = create(undefined)
  assert.match(digest, /^bilibili:777:[a-f0-9]{64}$/u)
  for (const id of [undefined, null, '', '  ', 'x'.repeat(161), 'a/b', '1 2', NaN, Infinity, {}, false]) {
    assert.equal(create(id, 'token'), 'bilibili:777:token')
    assert.equal(create(id), digest)
    assert.deepEqual(revoke(id), [])
  }
})

test('Web SC recording and replay revoke only the matching room, source and exact 19-digit key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-sc-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'sc.jsonl')
  const id = '9007199254740993123'
  const next = '9007199254740993124'
  const sc = (key: string) => ({ cmd: 'SUPER_CHAT_MESSAGE', data: { id: key, uname: 'viewer', message: 'hello' } })
  const del = { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [id] } }
  const recorder = new Recorder(path, new Metrics())
  recorder.record(sc(` ${id} `), 1, 'bilibili', '777')
  recorder.record(sc(next), 2, 'bilibili', '777')
  recorder.record(sc(id), 3, 'bilibili', '888')
  recorder.record({ kind: 'sc', id, open_id: 'viewer', nickname: 'viewer', text: 'hello' }, 4, 'blivechat-open', '777')
  recorder.record(del, 5, 'bilibili', '777')
  await recorder.close()

  const cfg = makeDummyConfig({ room: '888' })
  const options = { enabled: false, ttlDays: 30, persistHistory: true }
  const context = new ContextManager(async () => '', undefined, options)
  const replay = new ReplayInput(path, 100, cfg, ids => context.revoke(new Set(ids)))
  for await (const event of replay.events(new AbortController().signal)) {
    context.commit({ id: String(event.ts), eventId: event.id, ask: event.text, said: 'reply', ending: 'done' })
  }
  const restored = new ContextManager(async () => '', undefined, options)
  restored.importState(JSON.parse(JSON.stringify(context.exportState())))
  const state = restored.exportState()
  assert.deepEqual(state.revokedEventIds, [`bilibili:777:sc:${id}`])
  assert.deepEqual(state.history?.map(row => row.eventId), [
    `bilibili:777:sc:${next}`, `bilibili:888:sc:${id}`, `blivechat-open:777:${id}`,
  ])
})

for (const source of ['bilibili', 'blivechat-open']) {
  test('Recorder reserves FIFO space for valid SC deletions under backpressure from ' + source, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vtuber-sc-reserve-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'events.jsonl')
    const metrics = new Metrics()
    const recorder = new Recorder(path, metrics)
    const record = (raw: object) => recorder.record(raw, Date.now(), source, '777')
    const web = source === 'bilibili'
    const sc = web
      ? { cmd: 'SUPER_CHAT_MESSAGE', data: { id: '0', uname: 'viewer', message: 'hello' } }
      : { kind: 'sc', id: '0', open_id: 'viewer', nickname: 'viewer', text: 'hello' }
    const chat = (id: string) => record(web
      ? { cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, 0, id], 'hello', [123, 'viewer']] }
      : { kind: 'chat', id, open_id: 'viewer', nickname: 'viewer', text: 'hello' })
    const revoke = (id: string) => record(web
      ? { cmd: 'SUPER_CHAT_MESSAGE_DELETE:1', data: { ids: [id] } }
      : { kind: 'sc_del', ids: [id] })

    // Keep the first SC in the real file stream while subsequent rows queue in Recorder.
    const stream = recorder['stream']
    stream.cork()
    record({ ...sc, padding: 'x'.repeat(stream.writableHighWaterMark) })
    for (let i = 0; i < 1024; i++) chat('chat-' + i)
    chat('overflow')
    revoke('invalid/id')
    revoke('0')
    chat('inside-reserve')
    for (let i = 1; i < 64; i++) revoke(String(i))
    const beforeOverflow = metrics.counters.get('recording.dropped')
    revoke('64')
    stream.uncork()
    await recorder.close()

    const seen: string[] = []
    const replay = new ReplayInput(path, 1000, makeDummyConfig(), ids => seen.push(...ids.map(id => '-' + id)))
    for await (const event of replay.events(new AbortController().signal)) seen.push(event.id)
    const prefix = source + ':777:'
    const scPrefix = prefix + (web ? 'sc:' : '')
    assert.equal(beforeOverflow, 3)
    assert.equal(metrics.counters.get('recording.dropped'), 4)
    assert.ok(metrics.faults.has('recording_io'))
    assert.deepEqual(seen, [
      scPrefix + '0',
      ...Array.from({ length: 1024 }, (_, i) => prefix + 'chat-' + i),
      ...Array.from({ length: 64 }, (_, i) => '-' + scPrefix + i),
    ])
  })
}

test('Web input drains SC deletions emitted on stdin EOF before returning', async () => {
  const revoked: string[] = []
  const metrics = new Metrics()
  const script = `
    process.stdin.resume()
    for (const count of [37, 2, -1, 'bad', Number.MAX_SAFE_INTEGER]) console.log(JSON.stringify({ type: 'dropped', count }))
    process.stdin.once('end', () => console.log(JSON.stringify({
      type: 'raw', ts: 2, raw: { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: ['12'] } }
    })))
    console.log(JSON.stringify({ type: 'raw', ts: 1, raw: { cmd: 'DANMU_MSG', info: [[], '开场', [123, '观众']] } }))
  `
  const client = new DanmakuClient(makeDummyConfig(), metrics, null, ['-e', script], 30, ids => revoked.push(...ids))
  const ac = new AbortController()
  const events = client.events(ac.signal)
  assert.equal((await events.next()).value.text, '开场')
  ac.abort()
  assert.equal((await events.next()).done, true)
  assert.deepEqual(revoked, ['bilibili:12345:sc:12'])
  assert.equal(metrics.counters.get('bili.dropped'), 39)
  assert.equal(metrics.counters.get('input.invalid'), 3)
})

test('DanmakuClient automatically restarts worker after unexpected exit and resumes events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-bili-restart-'))
  const counterFile = join(dir, 'runs.txt')
  const scriptPath = join(dir, 'fake-bili.mjs')
  await writeFile(
    scriptPath,
    [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      `const file = ${JSON.stringify(counterFile)}`,
      'let run = 0',
      'try { run = Number(readFileSync(file, "utf8")) || 0 } catch {}',
      'run++',
      'writeFileSync(file, String(run), "utf8")',
      "console.log(JSON.stringify({ type: 'heartbeatReply', ts: Date.now() }))",
      "console.log(JSON.stringify({ type: 'raw', ts: Date.now(), source: 'bilibili', raw: { cmd: 'DANMU_MSG', info: [[0,0,0,0, Date.now(), `msg-${run}`], `弹幕消息${run}`, [100 + run, `观众${run}`]] } }))",
      'if (run === 1) process.exit(1)',
      'await new Promise(r => setTimeout(r, 5000))',
    ].join('\n'),
    'utf8'
  )

  const metrics = new Metrics()
  const client = new DanmakuClient(makeDummyConfig({ python: process.execPath }), metrics, null, [scriptPath], 30)
  const ac = new AbortController()
  const received: string[] = []
  try {
    for await (const ev of client.events(ac.signal)) {
      received.push(ev.text)
      if (received.length >= 2) {
        ac.abort()
        break
      }
    }
    assert.deepEqual(received, ['弹幕消息1', '弹幕消息2'])
  } finally {
    ac.abort()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B09 original GUARD_BUY fixture preserves the same tiers on Web and BliveChat', () => {
  const config = makeDummyConfig()
  const guard = (level?: number) => normalizeWorld({
    cmd: 'GUARD_BUY', data: { uid: 123, username: 'fixture', num: 2, guard_level: level, gift_name: '总督' },
  }, 1, 'bilibili', config.room, config)
  for (const [level, name] of [[1, '总督'], [2, '提督'], [3, '舰长']] as const) {
    const bridge = normalizeWorld({ kind: 'guard', id: 'fixture', open_id: 'fixture', nickname: 'fixture', level }, 1, 'blivechat-open', config.room, config)
    assert.equal(guard(level)!.text, `开通${name} 2 个月`)
    assert.equal(bridge!.text, `开通${name}`)
    assert.deepEqual(bridge!.tags, guard(level)!.tags)
  }
  assert.equal(guard()!.text, '开通大航海 2 个月')
})
