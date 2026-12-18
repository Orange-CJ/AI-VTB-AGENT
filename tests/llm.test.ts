import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeChunk, promptCacheRate } from '../contracts/wire'
import { sumUsage } from '../server/PluginTools'
import { LLMStreamWorker, makeSummarizer } from '../server/LLMStreamWorker'
import { baseSettings } from './fixtures'
import { loopback } from './fixtures/http'

test('summary prompts keep local identifiers out of model input without changing the revocation batch', async t => {
  const send = t.mock.method(LLMStreamWorker.prototype, 'summarize', async () => '已摘要')
  const signal = new AbortController().signal
  const summarize = makeSummarizer('test', { url: '', model: 'test' }, () => baseSettings, signal)
  const data = { kind: 'sc', nickname: '甲', ask: '几点？', said: '三点。', delivery: 'spoken', ending: 'done' } as const
  const pair = { ...data, id: 'turn', eventId: 'raw', captionChars: 3 }
  await summarize('旧摘要', [pair], signal)
  const [messages] = send.mock.calls[0].arguments
  assert.ok(messages)
  assert.deepEqual(JSON.parse(messages.at(-1)!.content), { old: '旧摘要', batch: [data] })
  assert.equal(pair.eventId, 'raw')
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
