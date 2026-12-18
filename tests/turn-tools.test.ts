import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginHost } from '../server/PluginHost'
import { normalizeWorld } from '../server/DanmakuClient'
import { makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, deferred, setupTurn } from './fixtures/turn'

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
      send({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, prompt_cache_hit_tokens: 1, prompt_cache_miss_tokens: 2 } })
      response.end('data: [DONE]\n\n')
    } else {
      writeDelta(response, firstSentence)
      response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":3}}}\n\ndata: [DONE]\n\n')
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
  const metrics = turn.events.find(e => e.type === 'metrics')
  assert.deepEqual(metrics?.usage, { prompt_tokens: 7, completion_tokens: 7, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 3 })
  assert.equal(metrics?.cacheHitRate, 4 / 7)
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
