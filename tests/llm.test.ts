import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeChunk, promptCacheRate } from '../contracts/wire'
import { sumUsage } from '../server/PluginTools'
import { summaryUpdate, SummaryFormatError } from '../server/Summary'
import { summaryText, supportsPlan } from '../server/SummaryFilter'
import { formatSummary, parseSummary } from '../contracts/summary'
import { LLMStreamWorker, makeSummarizer } from '../server/LLMStreamWorker'
import { baseSettings } from './fixtures'
import { loopback } from './fixtures/http'

test('summary prompts keep local identifiers out of model input without changing the revocation batch', async t => {
  const send = t.mock.method(LLMStreamWorker.prototype, 'summarize', async () =>
    JSON.stringify({ removeFacts: [], addFacts: ['旧事实'], facts: ['旧事实'], closePlans: {}, addPlans: {}, recent: '三点' }))
  const signal = new AbortController().signal
  const summarize = makeSummarizer('test', { url: '', model: 'test' }, () => baseSettings, signal)
  const data = { kind: 'sc', nickname: '甲', ask: '几点？', said: '三点。', delivery: 'spoken', ending: 'done' } as const
  const pair = { ...data, id: 'turn', eventId: 'raw', captionChars: 3 }
  const result = await summarize('旧摘要', [pair], signal)
  assert.deepEqual(parseSummary(result), { facts: '旧事实', plans: '', recent: '三点' })
  const [messages] = send.mock.calls[0].arguments
  assert.ok(messages)
  assert.deepEqual(JSON.parse(messages.at(-1)!.content), { old: '旧摘要', batch: [data] })
  await summarize('旧摘要', [pair], signal, true)
  const [compact] = send.mock.calls[1].arguments
  assert.ok(compact)
  assert.match(compact[0].content, /重新压缩/)
  assert.equal(compact.at(-1)!.content, messages.at(-1)!.content)
  assert.equal(pair.eventId, 'raw')
})

test('summary updates retain untouched entries and reject invalid replacements atomically', () => {
  const old = formatSummary({ facts: '猫叫奶糖\n周三赶集', plans: '周日寄信\n给猫喂水', recent: '去买邮票' })
  const update = summaryUpdate(old, false, [{ ask: '周日寄信的约定已完成。明天收信。', said: '' }])
  const delta = { removeFacts: [2], addFacts: ['周五赶集'], closePlans: { 1: '周日寄信的约定已完成' },
    addPlans: { 明天收信: '明天收信' }, recent: '信已寄出' }
  assert.deepEqual(parseSummary(update.apply(JSON.stringify(delta))), {
    facts: '猫叫奶糖\n周五赶集', plans: '给猫喂水\n明天收信', recent: '信已寄出',
  })
  assert.equal(update.apply(JSON.stringify({ ...delta, removeFacts: ['周三赶集'] })),
    update.apply(JSON.stringify(delta)))
  for (const patch of [{ closePlans: [1] }, { closePlans: { 0: '寄信已完成' } }, { removeFacts: [3] }, { recent: '鲸'.repeat(181) },
    { addFacts: ['甲\n乙'] }, { addPlans: ['【近期剧情】'] }, { recent: null }]) {
    assert.throws(() => update.apply(JSON.stringify({ ...delta, ...patch })), SummaryFormatError)
  }
})

test('reminders and proposals cannot duplicate or retire an outstanding commitment, including during compaction', () => {
  const first = '攒够钱给甲造玻璃温室'
  const reminder = '继续攒钱给甲造玻璃温室'
  const second = '下次给乙两瓶蜂蜜'
  const old = formatSummary({ facts: '', plans: [first, reminder, second].join('\n'), recent: '' })
  for (const compact of [false, true]) {
    const update = summaryUpdate(old, compact, [
      { ask: '继续攒钱给甲造玻璃温室。', said: '' },
      { ask: '我还没把蜂蜜交给乙了结这件事。', said: '蜂蜜已签收', delivery: 'spoken' },
      { ask: '给丙造玻璃温室', said: '' },
    ])
    assert.ok(typeof update.input !== 'string')
    assert.deepEqual(update.input.plans, [{ n: 1, text: first }, { n: 2, text: second }])
    for (const quote of ['蜂蜜交给乙了', '蜂蜜已签收', '蜂蜜已收到', '']) {
      const raw = { facts: [], removeFacts: [], addFacts: [], closePlans: { 2: quote }, recent: '',
        addPlans: { [reminder]: reminder, 给丙造玻璃温室: '给丙造玻璃温室' } }
      assert.equal(parseSummary(update.apply(JSON.stringify(raw)))?.plans, [first, second, '给丙造玻璃温室'].join('\n'))
    }
  }
})

test('an explicit handover closes only the matching promise, retaining the other until receipt', () => {
  const old = formatSummary({ facts: '', plans: '给甲造温室\n给乙两瓶蜂蜜', recent: '' })
  const handover = '温室终于建好交给甲了'
  const reminder = '上次没带谢礼，下次还得补上'
  const first = summaryUpdate(old, true, [{ ask: handover, said: '' }, { ask: reminder, said: '' }])
  const next = first.apply(JSON.stringify({ facts: [], closePlans: { 1: handover, 2: handover },
    addPlans: { 下次补谢礼: reminder }, recent: handover }))
  assert.equal(parseSummary(next)?.plans, '给乙两瓶蜂蜜')
  const receipt = '乙收到两瓶蜂蜜了'
  const final = summaryUpdate(next, false, [{ ask: receipt, said: '' }])
  const result = final.apply(JSON.stringify({ removeFacts: [], addFacts: [], closePlans: { 1: receipt }, addPlans: {}, recent: receipt }))
  assert.equal(parseSummary(result)?.plans, '')
})

test('receipt for a different item or recipient and ambiguous cancellation cannot close a plan', () => {
  const plans = '下次带两瓶蜂蜜谢小满\n周日给甲寄包裹\n周日给乙寄包裹'
  const old = formatSummary({ facts: '', plans, recent: '' })
  const batch = ['小满收到了果酱', '乙收到包裹了', '包裹取消'].map(ask => ({ ask, said: '' }))
  const update = summaryUpdate(old, false, batch)
  const delta = { removeFacts: [], addFacts: [], closePlans: { 1: batch[0].ask, 2: batch[1].ask, 3: batch[2].ask },
    addPlans: {}, recent: '' }
  assert.equal(parseSummary(update.apply(JSON.stringify(delta)))?.plans, plans)
  delta.closePlans[3] = batch[1].ask
  assert.equal(parseSummary(update.apply(JSON.stringify(delta)))?.plans, plans.split('\n').slice(0, 2).join('\n'))
})

test('a single promise still needs the named recipient and a definite result in the original ask', () => {
  for (const compact of [false, true]) {
    const check = (plan: string, ask: string, closed: boolean, quote = ask) => {
      const old = formatSummary({ facts: '', plans: plan, recent: '' })
      const update = summaryUpdate(old, compact, [{ ask, said: '' }])
      const delta = { removeFacts: [], addFacts: [], facts: [], closePlans: { 1: quote }, addPlans: {}, recent: '' }
      assert.equal(parseSummary(update.apply(JSON.stringify(delta)))?.plans, closed ? '' : plan, ask)
    }
    check('周日给甲寄包裹', '乙收到包裹了', false)
    check('周日给甲寄包裹', '甲收到包裹了', true)
    check('给小明寄包裹', '小红收到包裹了', false)
    check('给小明寄包裹', '小明哥收到包裹了', false)
    check('给小明寄包裹', '张小明收到包裹了', false, '小明收到包裹了')
    check('给小明寄包裹', '乙收到了给小明的包裹', false)
    check('给小明寄包裹', '给小明的朋友寄包裹已完成', false)
    check('给小明寄包裹', '小红收到包裹了', false, '收到包裹了')
    check('给小明寄包裹', '小明已签收包裹', true)
    check('给阿发寄包裹', '阿发已签收包裹', true)
    check('给阿发寄包裹', '阿已签收包裹', false)
    check('给阿发寄包裹', '包裹的快递单已经交给阿发了', false)
    check('给阿发寄包裹', '包裹已经交给阿发了', true)
    check('给阿送寄书', '给阿送寄书已完成', true)
    check('给阿送寄书', '给阿寄书已完成', false)
    check('寄书', '我完成了读书任务', false)
    check('寄书', '寄书签已完成', false)
    check('买苹果手机', '完成买苹果手机壳', false, '完成买苹果手机')
    check('给甲寄书', '给甲寄书签已完成', false)
    check('给小明寄发票', '小明已签收发票', true)
    check('给小明买发卡', '已经给小明买好发卡了', true)
    check('给阿发两瓶蜂蜜', '阿发收到两瓶蜂蜜了', true)
    check('给甲寄书', '甲收到消息，给乙寄书完成了', false)
    check('给甲寄书', '刚吃好饭，记得给甲寄书', false)
    check('给甲寄包裹', '甲收到了我寄的包裹', true)
    check('给小明寄包裹', '小明收到明信片了，包裹还在路上', false)
    check('给小明寄包裹', '给小明寄包裹的快递单号已经收到了', false)
    check('给小明寄包裹', '给小明的包裹已经寄出，小明也确认收到了', true)
    check('给小明买苹果手机', '给小明买华为手机完成了', false)
    check('给小明买苹果手机', '小明已签收苹果手机壳', false)
    check('给小明买苹果手机', '给小明买苹果手机完成了', true)
    check('给小明买苹果手机', '已经给小明买到苹果手机了', true)
    check('给小明买苹果手机', '给小明买的苹果手机取消了', true)
    check('给小明买苹果手机', '不取消给小明买苹果手机了', false, '取消给小明买苹果手机')
    check('给小明买苹果手机', '小明收到苹果手机了', true)
    check('给小明寄包裹', '给小明寄包裹的计划取消不了', false)
    check('给小明寄包裹', '给小明寄包裹的计划取消不了', false, '给小明寄包裹的计划取消')
    check('给小明寄包裹', '给小明寄包裹的计划取消了', true)
    check('给小明寄包裹', '给小红寄包裹的计划取消了', false)
    check('给甲送书', '我无法完成给甲送书', false)
    check('给甲送书', '我无法完成给甲送书', false, '完成给甲送书')
    check('给甲送书', '给甲送书差一点就完成了', false)
    for (const cue of ['未', '不可能', '几乎', '差点', '无\u200b法']) {
      check('给甲送书', cue + '完成给甲送书', false, '完成给甲送书')
    }
    check('给甲送书', '给甲送书已完成', true)
    check('给甲送书', '给甲的书已经送出了', true)
    check('给甲送书', '还没送，不用再给甲送书了', true)
  }
})

test('summary refresh excludes old speculation and rejects reintroduced backstage or instruction text', () => {
  const old = formatSummary({ facts: '后台道具代号保密\n剧院正式开张', plans: '给甲寄书', recent: '月港只是假设。戏班已到。' })
  for (const compact of [false, true]) {
    const update = summaryUpdate(old, compact, [])
    assert.doesNotMatch(JSON.stringify(update.input), /后台|代号|月港|假设/)
    const delta = { removeFacts: [], addFacts: [], facts: ['剧院正式开张'], closePlans: {}, addPlans: {}, recent: '戏班已到。' }
    const factsKey = compact ? 'facts' : 'addFacts'
    for (const unsafe of [{ [factsKey]: ['后台代号保密'] }, { recent: '假设戏班已离开。' }, { recent: '本轮只说橘子。' }]) {
      assert.throws(() => update.apply(JSON.stringify({ ...delta, ...unsafe })), SummaryFormatError)
    }
    assert.deepEqual(parseSummary(update.apply(JSON.stringify(delta))),
      { facts: '剧院正式开张', plans: '给甲寄书', recent: '戏班已到。' })
  }
})

test('summary cues tolerate invisible characters without rewriting statements or evidence', () => {
  assert.equal(summaryText('剧场 Ａ 开张。假\u200b设这里叫雾谷。书已经送完了。只是\u200b举例。夜市照常。'),
    '剧场 Ａ 开张。夜市照常。')
  assert.equal(summaryText('后台代号是什么？不方\u200b便就算了。'), '')
  assert.equal(supportsPlan('下周，要是下雨就去', '下雨就去'), false)
  assert.equal(supportsPlan('如\u200b果下雨就去', '下雨就去'), false)
  assert.equal(supportsPlan('约\u200b好如果下雨就去', '下雨就去'), true)
  assert.equal(supportsPlan('约好去Ａ区送书', '去A区送书'), false)

  const old = formatSummary({ facts: '', plans: '给甲送书', recent: '' })
  const update = summaryUpdate(old, false, [{ ask: '如\u200b果给甲送书已完成就回家', said: '' }])
  const delta = { removeFacts: [], addFacts: [], closePlans: { 1: '给甲送书已完成' }, addPlans: {}, recent: '' }
  assert.equal(parseSummary(update.apply(JSON.stringify(delta)))?.plans, '给甲送书')
})

test('conditional speculation cannot become a promise via a spoken echo or legacy migration', () => {
  const ask = '如果晴天就去钓鱼'
  const old = formatSummary({ facts: '', plans: '如果下雨改周日送花', recent: '' })
  const delta = JSON.stringify({ facts: [], removeFacts: [], addFacts: [], closePlans: {},
    addPlans: { 去钓鱼: '去钓鱼' }, recent: '夜市开张' })
  for (const compact of [false, true]) {
    const echo = summaryUpdate(old, compact, [{ ask, said: '去钓鱼听着挺好。', delivery: 'spoken' }])
    assert.equal(parseSummary(echo.apply(delta))?.plans, '如果下雨改周日送花')
    assert.equal(parseSummary(summaryUpdate(ask, compact, []).apply(delta))?.plans, '')
  }
})

test('compaction can empty transient-only facts but cannot discard all durable facts', () => {
  const transient = ['当前有400金币', '提议选蓝色', '当\u200b前有４００金币']
  const old = { facts: transient.join('\n'), plans: '给甲送书', recent: '' }
  const update = summaryUpdate(formatSummary(old), true, [])
  const mixed = summaryUpdate(formatSummary({ ...old, facts: old.facts + '\n剧场已开张' }), true, [])
  for (const facts of [[], transient]) {
    const delta = JSON.stringify({ facts, closePlans: {}, addPlans: {}, recent: '当前有400金币' })
    assert.deepEqual(parseSummary(update.apply(delta)), { facts: '', plans: old.plans, recent: '当前有400金币' })
    assert.throws(() => mixed.apply(delta), SummaryFormatError)
  }
})

test('conditional arrangements, confirmed votes and stable game prices survive transient details', () => {
  const ask = '约好如果下雨就周日送花'
  const update = summaryUpdate('', false, [{ ask, said: '' }, { ask: '如果晴天就去钓鱼', said: '' }])
  const delta = { removeFacts: [], addFacts: ['游戏右上角四百金币', '游戏金币426枚', '游戏商店每束花售价8金币',
    '颜色提议粉色', '投票最终决定用红色'], closePlans: {}, addPlans: { 如果下雨就周日送花: ask, 去钓鱼: '去钓鱼' }, recent: '当前有四百金币。' }
  assert.deepEqual(parseSummary(update.apply(JSON.stringify(delta))), {
    facts: '游戏商店每束花售价8金币\n投票最终决定用红色', plans: '如果下雨就周日送花', recent: '当前有四百金币。',
  })
})

test('full plan lists require one shortened entry for every unresolved promise on retry', () => {
  const old = formatSummary({ facts: '周五赶集', plans: '寄信\n' + '长'.repeat(130) + '还书', recent: '' })
  const retry = summaryUpdate(old, true, [{ ask: '寄信已完成。明天收信。', said: '' }])
  const delta = { facts: ['周五赶集'], closePlans: { 1: '寄信已完成' }, shortPlans: ['周六还书'],
    addPlans: { 收信: '明天收信' }, recent: '信寄出了' }
  assert.equal(parseSummary(retry.apply(JSON.stringify(delta)))?.plans, '周六还书\n收信')
  assert.throws(() => retry.apply(JSON.stringify({ ...delta, shortPlans: [] })), SummaryFormatError)
  assert.throws(() => retry.apply(JSON.stringify({ ...delta, shortPlans: ['取消旅行'] })), SummaryFormatError)
})

test('prompt cache rates use input totals and reject missing, contradictory or partial tool reports', () => {
  const [event] = normalizeChunk({ choices: [], usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 350 } } })
  assert.ok(event.type === 'usage')
  assert.equal(event.usage.prompt_cache_miss_tokens, 650)
  assert.equal(promptCacheRate(event.usage), 0.35)
  assert.equal(promptCacheRate({ prompt_tokens: 100, prompt_cache_hit_tokens: 0 }), 0)
  assert.equal(promptCacheRate({ prompt_tokens: 100, prompt_cache_hit_tokens: 100 }), 1)
  assert.equal(promptCacheRate({ prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 1 }), 0.75)
  assert.equal(promptCacheRate({ prompt_cache_hit_tokens: 1 }), null)
  assert.equal(promptCacheRate({ prompt_tokens: 10, prompt_cache_hit_tokens: 11 }), null)
  assert.equal(promptCacheRate({ prompt_tokens: 10, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 1 }), null)
  assert.equal(promptCacheRate(sumUsage(event.usage, { prompt_tokens: 500 })!), null)
  const [counts] = normalizeChunk({ choices: [], usage: { prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 400 } })
  assert.ok(counts.type === 'usage')
  const combined = sumUsage(event.usage, counts.usage)!
  assert.equal(combined.prompt_tokens, 1500)
  assert.equal(promptCacheRate(combined), 0.3)
  assert.equal(promptCacheRate(sumUsage(event.usage, { prompt_tokens: 500, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 400 })!), 0.3)
})

test('backpressure on final content does not consume the SSE tail budget', async t => {
  const raw: object[] = []
  let tail!: ServerResponse
  const server = createServer((req, res) => {
    req.resume()
    tail = res
    res.write('data: {"choices":[{"delta":{"content":"末句"},"finish_reason":"stop"}]}\n\n')
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const worker = new LLMStreamWorker('test', baseSettings, AbortSignal.timeout(3000), {
    url: 'http://127.0.0.1:' + address.port, model: 'fixture', onProviderUsage: value => raw.push(value),
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stream = worker.stream([])
  assert.deepEqual((await stream.next()).value, { type: 'text', delta: '末句' })
  t.mock.timers.tick(10000)
  tail.end('data: {"choices":[],"usage":{"completion_tokens":5,"total_tokens":13,"prompt_tokens_details":{"cached_tokens":3}}}\n\ndata: [DONE]\n\n')
  assert.deepEqual((await stream.next()).value, { type: 'done', finishReason: 'stop', usage: { completion_tokens: 5 } })
  assert.deepEqual(raw, [{ completion_tokens: 5, total_tokens: 13, prompt_tokens_details: { cached_tokens: 3 } }])
  assert.equal((await stream.next()).done, true)
})

test('trusted content with an open object can exceed the raw limit and collect a usage-only tail', async t => {
  const body = '{"a":' + '文'.repeat(1100000)
  const server = createServer((_req, res) => {
    for (let i = 0; i < body.length; i += 64000) {
      res.write('data: ' + JSON.stringify({ error: null, choices: [{ delta: { content: body.slice(i, i + 64000) } }] }) + '\n\n')
    }
    res.end('data: {"error":null,"choices":[{"finish_reason":"stop"}]}\n\ndata: {"id":"tail","error":null,"usage":{"completion_tokens":15}}\n\n')
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => new Promise<void>(ok => server.close(() => ok())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const worker = new LLMStreamWorker('test', baseSettings, AbortSignal.timeout(10000), {
    url: 'http://127.0.0.1:' + address.port, model: 'fixture',
  })
  const chunks: string[] = []
  const terminal = []
  for await (const e of worker.stream([])) {
    if (e.type === 'text') chunks.push(e.delta)
    else terminal.push(e)
  }
  assert.deepEqual(terminal, [{ type: 'done', finishReason: 'stop', usage: { completion_tokens: 15 } }])
  assert.equal(chunks.join('') === body, true)
})

test('normalizeChunk extracts only explicit content and ignores unknown API metadata', () => {
  for (const emptyError of [null, false, '']) {
    const events = normalizeChunk({
      error: emptyError,
      choices: [
        {
          delta: {
            role: 'assistant',
            refusal: 'internal refusal text',
            service_tier: 'scale',
            annotations: [{ title: 'secret', url: 'https://example.com' }],
            reasoning_content: '推理片段',
            content: '你好世界',
          },
        },
      ],
    })
    assert.deepEqual(events, [
      { type: 'reasoning', delta: '推理片段' },
      { type: 'text', delta: '你好世界' },
    ])
  }

  const multi = normalizeChunk({
    choices: [
      {
        delta: {
          content: [
            { type: 'text', text: '第一段' },
            { type: 'image_url', url: 'https://example.com/a.png' },
            { type: 'text', text: '第二段' },
          ],
        },
      },
    ],
  })
  assert.deepEqual(multi, [{ type: 'text', delta: '第一段第二段' }])

  const metadataOnly = normalizeChunk({
    choices: [{ delta: { refusal: 'cannot comply', extra_meta: 'do not speak' } }],
  })
  assert.deepEqual(metadataOnly, [])
  assert.deepEqual(normalizeChunk({ choices: [], usage: { prompt_tokens: '1' } }), [])
  assert.deepEqual(normalizeChunk({ choices: [], usage: { prompt_tokens: -1, prompt_cache_hit_tokens: 2.5 } }), [])
  assert.deepEqual(normalizeChunk({ choices: [{ finish_reason: 'stop' }], usage: {} }), [
    { type: 'done', finishReason: 'stop' },
  ])

  for (const status of ['401', '403', '429']) {
    const [event] = normalizeChunk({ status, error: { code: 'provider_failure' } })
    assert.ok(event.type === 'error')
    assert.equal(event.status, Number(status))
    assert.equal(event.retriable, status === '429')
  }
  const [nested] = normalizeChunk({ status: '401junk', error: { status: '403', code: '429' } })
  assert.ok(nested.type === 'error')
  assert.equal(nested.status, 403)
  const err = normalizeChunk({ status: 429, error: { code: 'rate_limit', message: 'slow down' } })
  assert.deepEqual(err, [{ type: 'error', status: 429, code: 'rate_limit', message: 'slow down', retriable: true }])
  assert.deepEqual(normalizeChunk({ status: 0, error: { code: 'invalid', message: 'bad' } }), [
    { type: 'error', status: null, code: 'invalid', message: 'bad', retriable: false },
  ])
})

test('M22 quoted SSE strings end before a split raw emotion marker', async t => {
  const server = createServer((_req, res) => {
    res.end('data: "开头"\n\ndata: [emot\n\ndata: ion:happy]你好\n\ndata: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const worker = new LLMStreamWorker('fixture', baseSettings, AbortSignal.timeout(3000), {
    url: 'http://127.0.0.1:' + address.port, model: 'test',
  })
  const events = []
  for await (const event of worker.stream([])) events.push(event)
  assert.equal(events.flatMap(e => e.type === 'text' ? e.delta : []).join(''), '开头[emotion:happy]你好')
  assert.equal(events.at(-1)?.type, 'done')
})

test('an explicit attempt budget is shared across turns and caps the requested completion', async t => {
  const limits: number[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', bytes => { body += bytes })
    req.on('end', () => {
      limits.push(JSON.parse(body).max_tokens)
      res.end('data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = { url: 'http://127.0.0.1:' + address.port, model: 'test', budget: { remaining: 1, maxTokens: 384 } }
  const run = async () => {
    const worker = new LLMStreamWorker('test', baseSettings, AbortSignal.timeout(3000), endpoint)
    let last
    for await (const event of worker.stream([{ role: 'user', content: 'hi' }])) last = event.type
    return last
  }
  assert.equal(await run(), 'done')
  assert.equal(await run(), 'error')
  assert.deepEqual(limits, [384])
})

test('LLMStreamWorker supports configurable loopback endpoint and model name', async () => {
  let receivedModel = ''
  const mockLlm = createServer((req, res) => {
    let body = ''
    req.on('data', c => {
      body += c
    })
    req.on('end', () => {
      receivedModel = JSON.parse(body).model
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data:  [\r\rdata: emot\r\rdata: {"choices":[{"delta":{}}]}\r\r')
      res.write('data: {"choices":[{"delta":{"content":"ion:hap"}}]}\r\rdata: py]你好！\r\r')
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  mockLlm.listen(0, '127.0.0.1')
  await once(mockLlm, 'listening')
  try {
    const address = mockLlm.address()
    assert.ok(address && typeof address === 'object')
    const ac = new AbortController()
    const worker = new LLMStreamWorker('test-key', { ...baseSettings, thinking: 'disabled' }, ac.signal, {
      url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      model: 'local-qwen-test',
    })
    const texts: string[] = []
    let sawDone = false
    for await (const ev of worker.stream([{ role: 'user', content: 'hi' }])) {
      if (ev.type === 'text') texts.push(ev.delta)
      if (ev.type === 'done') sawDone = true
    }
    assert.equal(receivedModel, 'local-qwen-test')
    assert.equal(texts.join(''), ' [emotion:happy]你好！')
    assert.equal(sawDone, true)
  } finally {
    await new Promise<void>(resolve => mockLlm.close(() => resolve()))
  }
})

test('tool selection releases a direct answer once at stop before waiting for usage', async t => {
  let tail!: ServerResponse
  let waiting = false
  const server = createServer((req, res) => {
    req.resume()
    tail = res
    res.write('data: {"choices":[{"delta":{"content":"直接"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\n')
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const worker = new LLMStreamWorker('test', { ...baseSettings, thinking: 'disabled' }, AbortSignal.timeout(3000), {
    url: 'http://127.0.0.1:' + address.port, model: 'fixture',
  }, undefined, [{ name: 'test__find', description: 'find', parameters: {}, async invoke() { assert.fail() } }])
  const stream = worker.stream([], () => {
    waiting = true
    tail.end('data: {"choices":[],"usage":{"completion_tokens":5}}\n\ndata: [DONE]\n\n')
  })
  assert.deepEqual((await stream.next()).value, { type: 'text', delta: '直接回答' })
  assert.equal(waiting, false)
  assert.deepEqual((await stream.next()).value, { type: 'done', finishReason: 'stop', usage: { completion_tokens: 5 } })
  assert.equal(waiting, true)
  assert.equal((await stream.next()).done, true)
})

test('invalid tool selection never executes a call or leaks unfinished text on EOF', async t => {
  let invocations = 0
  const tool_calls = [{ id: 'a', type: 'function', function: { name: 'test__find', arguments: '{}' } }]
  const frame = (content: string, finish_reason: string) =>
    'data: ' + JSON.stringify({ choices: [{ delta: { content, tool_calls }, finish_reason }] }) + '\n\ndata: [DONE]\n\n'
  const cases = ['data: "只说半句"\n\n', frame('未完成', 'stop'), frame('字'.repeat(8193), 'tool_calls')]
  const fragment = 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls } }] }) + '\n\n'
  cases.push('data: "我查一下。"\n\n' + fragment + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  cases.push('data: "前言\n\ndata: ' + JSON.stringify({ choices: [{ delta: {
    content: '结束"。', tool_calls: [{ ...tool_calls[0], id: 'first' }],
  } }] }) + '\n\n' + frame('', 'tool_calls'))
  cases.push(fragment + 'data: {"finish_\n\ndata: reason":"tool_calls"}\n\n',
    fragment + 'data: {"finish_reason":"tool_calls"}\n\n')
  for (const stop of ['{"finish_\n\ndata: reason":"stop"}', '{"finish_reason":"stop"}']) {
    cases.push('data: {"choices":[{"delta":{"content":"我查一下。"}}]}\n\ndata: ' + stop + '\n\n' + frame('', 'tool_calls'))
  }
  const server = createServer((req, res) => { req.resume(); res.end(cases.shift()) })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const worker = new LLMStreamWorker('test', { ...baseSettings, thinking: 'disabled' }, AbortSignal.timeout(3000), {
    url: 'http://127.0.0.1:' + address.port, model: 'fixture',
  }, undefined, [{ name: 'test__find', description: 'find', parameters: {}, async invoke() { invocations++; return 'ok' } }])
  while (cases.length) {
    const events = []
    for await (const event of worker.stream([])) events.push(event.type)
    assert.deepEqual(events, ['error'])
    assert.equal(invocations, 0)
  }
})

const prompt = [{ role: 'user', content: 'fixture' }] as const

test('Chat profiles preserve generic defaults and translate disabled thinking for known models', async t => {
  const bodies: Record<string, unknown>[] = []
  const port = await loopback(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(JSON.parse(body))
    res.end(sse({ content: 'ok' }, 'stop'))
  })
  for (const model of ['gateway', 'gemini-4-hydrogen', 'gpt-6-luna']) {
    const worker = new LLMStreamWorker('fixture', { ...baseSettings, thinking: 'disabled' },
      AbortSignal.timeout(3000), { url: 'http://127.0.0.1:' + port, model, dialect: 'openai' })
    assert.equal(await worker.summarize(prompt), 'ok')
  }
  assert.deepEqual(bodies.map(b => b.reasoning_effort), [undefined, 'low', 'none'])
  assert.deepEqual(bodies.map(b => 'temperature' in b), [true, false, false])
  assert.ok(bodies.every(b => !('thinking' in b)))
})

test('native tools reject a truncated terminal, replaced final arguments and unsigned thinking', async t => {
  const frame = (data: object) => 'data: ' + JSON.stringify(data) + '\n\n'
  const call = { type: 'function_call', id: 'i', call_id: 'c', name: 'lookup', arguments: '{}' }
  const done = frame({ type: 'response.completed', response: { status: 'completed', output: [call] } })
  const empty = frame({ type: 'response.function_call_arguments.done', item_id: 'i', output_index: 0, arguments: '' })
  const unsigned = [
    { type: 'message_start', message: {} },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: ' ' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c', name: 'lookup', input: {} } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ].map(frame).join('')
  let calls = 0
  for (const [dialect, data] of [['responses', done.trimEnd()], ['responses', empty + done], ['anthropic', unsigned]] as const) {
    const port = await loopback(t, (req, res) => { req.resume(); res.end(data) })
    const worker = new LLMStreamWorker('fixture', baseSettings, AbortSignal.timeout(3000),
      { url: 'http://127.0.0.1:' + port, model: 'fixture', dialect }, undefined,
      [{ name: 'lookup', description: 'lookup', parameters: {}, async invoke() { calls++; return 'ok' } }])
    const events = []
    for await (const e of worker.stream(prompt)) events.push(e.type)
    assert.deepEqual(events, ['error'])
    assert.equal(calls, 0)
  }
})

const sse = (delta: object, finish_reason: string | null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`

test('B04 original upstream finish reasons survive transport along with usage', async t => {
  for (const reason of ['length', 'insufficient_system_resource', 'content_filter', 'stop']) {
    const port = await loopback(t, (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(sse({ content: '前缀' }, null) + sse({}, reason) +
        'data: {"choices":[],"usage":{"completion_tokens":5}}\n\ndata: [DONE]\n\n')
    })
    const worker = new LLMStreamWorker('fixture-only', baseSettings, AbortSignal.timeout(2000), {
      url: `http://127.0.0.1:${port}`, model: 'fixture',
    })
    const actual = []
    for await (const event of worker.stream(prompt)) actual.push(event)
    assert.deepEqual(actual, [
      { type: 'text', delta: '前缀' },
      { type: 'done', finishReason: reason, usage: { completion_tokens: 5 } },
    ])
    t.diagnostic(`${reason} preserved; usage=5`)
  }
})

test('B05 original [DONE] on an open response closes without a second chunk', async t => {
  let transportClosed = false
  const port = await loopback(t, (request, response) => {
    request.resume()
    response.on('close', () => { transportClosed = true })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(sse({ content: '完成' }, null) + sse({}, 'stop') + 'data: [DONE]\n\n')
  })
  const worker = new LLMStreamWorker('fixture-only', baseSettings, AbortSignal.timeout(3000), {
    url: `http://127.0.0.1:${port}`, model: 'fixture',
  })
  const iterator = worker.stream(prompt)
  assert.deepEqual((await iterator.next()).value, { type: 'text', delta: '完成' })
  const next = await Promise.race([iterator.next(), delay(250, 'waiting')])
  assert.deepEqual(next, { done: false, value: { type: 'done', finishReason: 'stop' } })
  assert.equal((await iterator.next()).done, true)
  const deadline = performance.now() + 750
  while (!transportClosed && performance.now() < deadline) await delay(10)
  assert.equal(transportClosed, true)
  t.diagnostic('same open HTTP fixture delivered done with no additional bytes, and the transport closed')
})

test('R6 LLMStreamWorker strips only one optional SSE space on final unterminated chunk', async t => {
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"A"},"finish_reason":null}]}\n\n')
    res.end('data:  {"choices":[{"delta":{"content":"B"},"finish_reason":"stop"}]}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as AddressInfo).port

  const worker = new LLMStreamWorker('fixture-key', baseSettings, AbortSignal.timeout(2000), {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'deepseek-flash',
  })
  const events = []
  for await (const event of worker.stream([{ role: 'user', content: 'hi' }])) events.push(event)
  assert.deepEqual(events, [
    { type: 'text', delta: 'A' },
    { type: 'text', delta: 'B' },
    { type: 'done', finishReason: 'stop' },
  ])
})
