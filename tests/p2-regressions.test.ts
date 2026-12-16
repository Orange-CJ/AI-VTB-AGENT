import assert from 'node:assert/strict'
import { once, EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BliveChatHostManager } from '../server/BliveChatHostManager'
import { loadConfig } from '../server/config'
import { CosyEngine } from '../server/CosyEngine'
import { normalizeWorld } from '../server/DanmakuClient'
import { LLMStreamWorker } from '../server/LLMStreamWorker'
import { Metrics } from '../server/Metrics'
import { loadStoredCalibration } from '../web/src/calibration'
import { baseSettings, makeDummyConfig } from './fixtures'

const prompt = [{ role: 'user', content: 'fixture' }] as const
const sse = (delta: object, finish_reason: string | null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`

async function loopback(t: TestContext, listener: RequestListener): Promise<number> {
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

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

test('B06 original omitted port and 404 fixture reject collision and identify only BliveChat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p2-blivechat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'fixture.json')
  for (const config of [{ port: 12450 }, { port: 12450, blivechatPort: 12450 }]) {
    await writeFile(configPath, JSON.stringify(config))
    await assert.rejects(loadConfig(configPath), /cannot match/u)
  }
  await writeFile(configPath, JSON.stringify({ port: 12450, blivechatPort: 12451 }))
  assert.equal((await loadConfig(configPath)).blivechatPort, 12451)

  let payload: object | null = null
  const port = await loopback(t, (request, response) => {
    if (payload === null || request.url !== '/api/plugin/plugins') response.writeHead(404).end()
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, port,
    spawnProcess: () => assert.fail('a listener occupied by another service must not spawn a host'),
  })
  t.after(() => manager.close())
  assert.equal((await manager.refreshProbe()).state, 'stopped')
  await assert.rejects(manager.start(), /已被其他 HTTP 服务占用/u)
  payload = { plugins: [{ id: 'unrelated' }] }
  assert.equal((await manager.refreshProbe()).state, 'stopped')
  payload = { plugins: [{ id: 'fixture', enabled: true, isStarted: true, isConnected: false }] }
  assert.equal((await manager.refreshProbe()).state, 'external')
  await assert.rejects(manager.stop(), /外部/u)
  t.diagnostic('default and explicit collisions rejected, 404 and unrelated JSON rejected, BliveChat schema recognized')
})

test('B07 original throwing storage getter falls back cleanly', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('fixture', 'SecurityError') },
  })
  t.after(() => {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
    else Object.defineProperty(globalThis, 'localStorage', original)
  })
  assert.equal(loadStoredCalibration('default'), null)
  assert.equal(loadStoredCalibration('default', null), null)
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

test('CosyEngine rejects negative activeGenerationMs without poisoning productionRtf', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p2-cosy-rtf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workerScript = join(dir, 'fake-cosy-rtf.mjs')
  const script = `
import { createInterface } from 'node:readline'
console.log(JSON.stringify({type:'ready', sampleRate:24000, channels:1}))
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'synth') {
    console.log(JSON.stringify({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(32 * 4).toString('base64')}))
    console.log(JSON.stringify({type:'end',id,index,samples:32,activeGenerationMs:-5}))
  }
}`
  await writeFile(workerScript, script)
  const config = makeDummyConfig({
    ttsModel: workerScript,
    ttsSha256: createHash('sha256').update(script).digest('hex'),
    cosyPrompt: join(dir, 'prompt'),
    ttsPlaybackMode: 'stream',
  })
  const metrics = new Metrics()
  const events = new EventEmitter()
  const engine = new CosyEngine(config, metrics, raw => events.emit(String(raw.type), raw))
  t.after(() => engine.close())
  const ready = once(events, 'ready', { signal: AbortSignal.timeout(4000) })
  await engine.start()
  await ready
  const failures: string[] = []
  for await (const _chunk of engine.synthesize(
    { id: 'bad-ms', index: 0, text: '测试。', emotion: 'neutral' },
    new AbortController().signal,
    reason => failures.push(reason)
  )) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 1)
  assert.equal(metrics.faults.has('tts_sentence'), true)
})
