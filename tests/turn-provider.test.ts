import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import childProcess, { ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdir, readFile, rmdir, stat, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { type ServerResponse } from 'node:http'
import { timing } from '../contracts/index'
import { parseRetryAfterMs } from '../server/TurnCoordinator'
import { Astra, astraOptions, astraProcess, gameRoute } from '../server/Astra'
import { loadAstraControl } from '../server/AstraControl'
import { WorkerProcess } from '../server/WorkerProcess'
import { fixtureDir } from './fixtures/workspace'
import { makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, secondSentence, setupTurn } from './fixtures/turn'

test('Astra routes chat, current game UI and changes separately', () => {
  assert.deepEqual(['午饭吃什么', '刚才说的暗号呢', '右上角有多少金币', 'ＮＰＣ 在哪', '画面有什么变化'].map(text => gameRoute(text)),
    [0, 0, 1, 1, 2])
  assert.deepEqual(['我在跑步机上看直播', '背包拉链坏了找店家换吗', '我家猫叫金币', '带薪摸鱼被抓了'].map(text => gameRoute(text)),
    [0, 0, 0, 0])
  assert.deepEqual(['这条鱼能卖多少钱', '这块地种什么最赚钱', '我又钓上来什么了', '背包里有啥', '刚刚那条鱼怎么跑了'].map(text => gameRoute(text)),
    [1, 1, 1, 1, 2])
})

test('Astra requires opt-in, an explicit model and literal game keywords', async t => {
  const env = { VTUBER_ASTRA_HOME: await fixtureDir(t), VTUBER_ASTRA_MODEL: 'fixture-vision',
    VTUBER_ASTRA_KEYWORDS: ' 星海，ＭＯＯＮ, a+b, ' }
  assert.equal(astraOptions(env), undefined)
  const opts = astraOptions({ ...env, VTUBER_ASTRA_ENABLED: '1' })!
  assert.equal(opts.model, 'fixture-vision')
  assert.equal(gameRoute('星海怎么样'), 0)
  assert.deepEqual(['星海怎么样', 'Moon', 'a+b', 'aaab', '画面里金币从多少变到多少'].map(s =>
    gameRoute(s, opts.keywords)), [1, 1, 1, 0, 2])
})

test('Astra rejects relative, active, nested and configured homes before spawning', async t => {
  const active = await fixtureDir(t), other = await fixtureDir(t)
  const nested = join(active, 'child')
  await mkdir(nested)
  await writeFile(join(other, 'config.toml'), '')
  const previous = process.env.CODEX_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  })
  process.env.CODEX_HOME = active
  const start = t.mock.method(WorkerProcess.prototype, 'start', () => { throw Error('unexpected spawn') })
  for (const home of ['.', active, nested, other, join(active, 'missing')]) {
    const metrics: string[] = []
    await new Astra({ home, model: 'fixture-vision', keywords: [] }, async () => null, key => metrics.push(key)).warm('host')
    assert.deepEqual(metrics, ['astra.unavailable'])
  }
  assert.equal(start.mock.callCount(), 0)
})

function useCliPath(t: TestContext, path: string) {
  const previous = process.env.PATH
  process.env.PATH = path
  t.after(() => {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  })
}

test('Astra finds the native Windows npm binary without executing the shim and prefers a direct exe', async t => {
  const home = await fixtureDir(t), npm = await fixtureDir(t, 'npm path '), native = await fixtureDir(t)
  useCliPath(t, ['.', '"' + npm + '"', native].join(delimiter))
  const scope = join(npm, 'node_modules', '@openai')
  const pkg = 'codex-win32-' + process.arch
  const target = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  await writeFile(join(npm, 'codex.cmd'), 'not a launcher')
  for (const root of [join(scope, pkg), join(scope, 'codex', 'node_modules', '@openai', pkg)]) {
    const bin = join(root, 'vendor', target, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'codex.exe'), '')
    assert.equal(astraProcess(home).executable, join(bin, 'codex.exe'))
  }
  await writeFile(join(native, 'codex.exe'), '')
  assert.equal(astraProcess(home).executable, join(native, 'codex.exe'))
})

test('Astra browser login isolates credentials, serializes attempts and never starts a model', async t => {
  const runtime = await fixtureDir(t), local = await fixtureDir(t)
  const signal = new AbortController()
  const publish = t.mock.fn()
  const launch = t.mock.method(childProcess, 'spawn', () => new ChildProcess())
  const home = join(local, 'vtuber-astra')
  const env = { LOCALAPPDATA: local }
  const control = await loadAstraControl(runtime, true, env, { signal: signal.signal, publish })
  const login = () => control.control({ action: 'login', requestId: 'auth', revision: 0 }, undefined, '', false)
  useCliPath(t, local)
  await writeFile(join(local, 'codex.cmd'), 'never execute this shim')
  assert.equal((await login()).ok, false)
  assert.equal(launch.mock.callCount(), 0)
  await assert.rejects(stat(home), { code: 'ENOENT' })
  const cli = join(local, 'codex.exe')
  await writeFile(cli, '')
  assert.equal(control.status().login, 'missing')
  assert.equal((await login()).ok, true)
  assert.equal(control.status().login, 'waiting')
  assert.equal((await login()).ok, false)
  assert.equal(launch.mock.callCount(), 1)
  const first = launch.mock.calls[0]
  const [exe, args, options] = first.arguments as unknown as [string, string[], SpawnOptions]
  assert.equal(exe, cli)
  assert.equal(args.at(-1), 'login')
  assert.ok(args.includes('cli_auth_credentials_store="file"'))
  assert.equal(options.env?.CODEX_HOME, home)
  assert.equal(options.env?.OPENAI_API_KEY, undefined)
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.signal, signal.signal)
  assert.equal(options.timeout, 240000)
  first.result!.emit('close', 1)
  assert.equal(control.status().login, 'failed')
  assert.equal((await login()).ok, true)
  const failed = launch.mock.calls[1].result!
  failed.emit('error', new Error('ENOENT'))
  assert.equal(control.status().login, 'failed')
  assert.equal(publish.mock.callCount(), 2)
  assert.equal((await login()).ok, true)
  failed.emit('close', -1)
  assert.equal(control.status().login, 'waiting')
  assert.equal(publish.mock.callCount(), 2)
  await writeFile(join(home, 'auth.json'), '{}')
  launch.mock.calls[2].result!.emit('close', 0)
  assert.equal(publish.mock.callCount(), 3)
  assert.equal(control.status().login, 'success')
  assert.equal(control.status().enabled, false)
  assert.equal(control.config, undefined)
  assert.equal((await loadAstraControl(runtime, true, env)).status().login, 'stored')
  signal.abort()
  assert.equal((await login()).ok, false)
})

test('Astra preferences fail closed on corrupt data and serialize direct saves without leaking startup warnings', async t => {
  const runtime = await fixtureDir(t), home = await fixtureDir(t)
  const path = join(runtime, 'astra.json')
  const env = { VTUBER_ASTRA_ENABLED: '1', VTUBER_ASTRA_MODEL: 'fixture', VTUBER_ASTRA_HOME: home }
  await writeFile(path, '{')
  const control = await loadAstraControl(runtime, true, env)
  assert.equal(control.config, undefined)
  assert.match(control.status().issue, /astra.json/)
  const save = { action: 'save', requestId: 'save', revision: 0, enabled: true, model: 'one' } as const
  const warn = t.mock.method(console, 'warn', () => {})
  await writeFile(join(home, 'config.toml'), '')
  assert.equal((await control.control(save, undefined, '', false)).ok, false)
  assert.equal(warn.mock.callCount(), 0)
  const valid = { ...env, VTUBER_ASTRA_HOME: await fixtureDir(t) }
  const other = await loadAstraControl(runtime, true, valid)
  const results = await Promise.all([other.control(save, undefined, '', false),
    other.control({ ...save, model: 'two' }, undefined, '', false)])
  assert.deepEqual(results.map(r => r.ok), [true, false])
  assert.equal(other.status().revision, 1)
  assert.equal(other.status().issue, '')
  assert.equal(other.config, undefined)
  assert.equal((await other.control(save, undefined, '', false)).ok, false)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { enabled: true, model: 'one' })
  assert.equal((await loadAstraControl(runtime, true, valid)).config?.model, 'one')
})

test('Astra failed save releases the writer without advancing the revision', async t => {
  const runtime = await fixtureDir(t)
  const control = await loadAstraControl(runtime, true, {})
  const path = join(runtime, 'astra.json')
  await mkdir(path)
  const save = () => control.control({ action: 'save', requestId: 'off', revision: 0, enabled: false, model: '' },
    undefined, '', false)
  await assert.rejects(save())
  assert.equal(control.status().revision, 0)
  await rmdir(path)
  assert.equal((await save()).ok, true)
  assert.equal(control.status().revision, 1)
})

async function setupAstra(t: TestContext, rotationMs = 0) {
  const home = await fixtureDir(t)
  const bin = await fixtureDir(t)
  useCliPath(t, bin)
  await writeFile(join(bin, 'codex.exe'), '')
  const start = t.mock.method(WorkerProcess.prototype, 'start', () => {})
  const close = t.mock.method(WorkerProcess.prototype, 'close')
  let now = 0, threads = 0
  const state = { scene: 'farm', fail: false, holdUnsubscribe: '', warmup: 'normal' as 'normal' | 'interleave' | 'limit' }
  let resumeUnsubscribe: (() => Promise<void>) | undefined
  let resumeWarmup: (() => Promise<void>) | undefined
  const calls: [string, number, number][] = [], metrics: string[] = []
  t.mock.method(WorkerProcess.prototype, 'send', async function (this: WorkerProcess, msg: {
    id: number; method: string; params: { model: string; threadId: string; input: { text: string }[] }
  }) {
    const { id, method, params } = msg
    const reply = (result: object) => this['onLine']({ id, result })
    if (method === 'initialized') return
    if (method === 'account/read') return reply({ account: { type: 'chatgpt' } })
    if (method === 'thread/start') {
      assert.equal(params.model, 'fixture-vision')
      now += rotationMs
      return reply({ model: params.model, thread: { id: String(++threads) } })
    }
    if (method === 'thread/unsubscribe') {
      if (params.threadId === '2') now += rotationMs
      if (params.threadId === state.holdUnsubscribe) {
        resumeUnsubscribe = () => reply({})
        return
      }
    }
    if (method !== 'turn/start') return reply({})
    assert.equal(params.model, 'fixture-vision')
    if (state.fail) return this['onLine']({ id, error: { message: 'transport failure' } })
    const { threadId, input } = params
    const live = input[0].text.startsWith('{')
    if (live) calls.push([threadId, input.length - 1, JSON.parse(input[0].text).frames])
    else assert.equal(input.length, 1)
    const turn = { id: String(id), status: 'completed' }
    const finish = async () => {
      if (live) {
        const item = { type: 'agentMessage', id: 'body' }
        await this['onLine']({ method: 'item/started', params: { threadId, item: { ...item, id: 'note', phase: 'commentary' } } })
        await this['onLine']({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'note', delta: 'ignored' } })
        await this['onLine']({ method: 'item/started', params: { threadId, item } })
        await this['onLine']({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'body', delta: 'o' } })
      }
      await this['onLine']({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: live ? 'ok' : 'warm' } } })
      await this['onLine']({ method: 'thread/tokenUsage/updated', params: {
        threadId, tokenUsage: { last: { inputTokens: 800, cachedInputTokens: 320, outputTokens: 3 } },
      } })
      await this['onLine']({ method: 'turn/completed', params: { threadId, turn } })
    }
    if (!live && state.warmup === 'limit') return this['onLine']({ id, error: { message: 'usageLimitExceeded' } })
    if (!live && state.warmup === 'interleave') {
      resumeWarmup = async () => {
        await reply({ turn })
        await finish()
      }
      return
    }
    await reply({ turn })
    // Reply to the newer RPC first, then stream the spare while both thread routes are active.
    if (live && resumeWarmup) {
      await resumeWarmup()
      resumeWarmup = undefined
    }
    await finish()
  })
  const changes: string[] = []
  const ready = { notify: () => {} }
  const astra = new Astra({ home, model: 'fixture-vision', keywords: [] }, async () => {
    const captured = now - 350
    return { scene: state.scene, images: ['jpeg'], valid: () => now - captured < 750 }
  }, key => metrics.push(key), next => {
    changes.push(next)
    if (next === 'ready') ready.notify()
  })
  t.after(() => astra.close())
  await astra.warm('host')
  const turn = async (persona = 'host', expected = state.fail ? 'backup' : 'ok') => {
    const stream = astra.stream([{ role: 'system', content: persona }], '画面', new AbortController().signal,
      () => {}, { async *stream() { yield { type: 'text', delta: 'backup' } } }, () => {})
    let text = ''
    for await (const event of stream) if (event.type === 'text') {
      if (!text && expected === 'ok') assert.equal(event.delta, 'o')
      text += event.delta
    } else if (event.type === 'done') {
      assert.equal(event.usage?.prompt_cache_hit_tokens, 320)
      assert.equal(event.usage?.prompt_cache_miss_tokens, 480)
    }
    assert.equal(text, expected)
  }
  return { astra, state, turn, start, close, calls, metrics, changes, home, ready,
    resumeWarmup: async () => {
      state.warmup = 'normal'
      const resume = resumeWarmup!
      resumeWarmup = undefined
      await resume()
    },
    get resumeUnsubscribe() { return resumeUnsubscribe } }
}

for (const status of [401, 403, 429]) test('Astra resumes paid replies after fallback HTTP ' + status, async t => {
  const fixture = await setupAstra(t)
  fixture.state.warmup = 'interleave'
  assert.equal(fixture.astra.reload('host'), true)
  let requests = 0
  const { coordinator, start, window, context, notices } = await setupTurn(t, (req, res) => {
    requests++
    req.resume()
    res.writeHead(status, { 'Retry-After': '60' })
    res.end('{}')
  }, { replyProvider: fixture.astra })
  fixture.ready.notify = () => coordinator.providerChanged()
  const paid = (id: string) => makeEvent({ id, uid: id, tags: ['sc'], text: '留言' + id })
  assert.equal((await start(paid('101'))).ok, false)
  assert.equal(fixture.astra.state, 'warming')
  window.accept(paid('102'))
  window.flush()
  assert.equal(coordinator.pendingCount, 2)
  assert.equal(coordinator.operatorStatus.recentPaid.length, 0)
  const resumed = once(notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  await fixture.resumeWarmup()
  assert.equal((await resumed)[0].ok, true)
  await coordinator.waitForActiveTurn()
  assert.equal((await start(paid('103'))).ok, true)
  assert.equal(coordinator.operatorStatus.cooldownMs, 0)
  assert.equal(coordinator.pendingCount, 0)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['101', '102', '103'])
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['replied', 'replied', 'replied'])
  assert.equal(fixture.calls.length, 3)
  fixture.state.fail = true
  assert.equal((await start(paid('104'))).ok, false)
  assert.equal(coordinator.pendingCount, 1)
  assert.equal(requests, 1)
})

test('Astra recovery never replays an accepted paid reply after a fallback tail error', async t => {
  const fixture = await setupAstra(t)
  fixture.state.warmup = 'interleave'
  assert.equal(fixture.astra.reload('host'), true)
  let tail!: ServerResponse
  const { coordinator, start, notices, submissions } = await setupTurn(t, (req, res) => {
    req.resume()
    tail = res
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  }, { replyProvider: fixture.astra })
  fixture.ready.notify = () => coordinator.providerChanged()
  const ended = once(notices, 'end', { signal: AbortSignal.timeout(2000) })
  const first = start(makeEvent({ tags: ['sc'] }))
  await ended
  tail.end('data: {"status":401,"error":{"code":401}}\n\ndata: [DONE]\n\n')
  assert.equal((await first).ok, false)
  await fixture.resumeWarmup()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fixture.astra.state, 'ready')
  assert.equal(coordinator.pendingCount, 0)
  assert.equal(fixture.calls.length, 0)
  assert.equal(submissions.length, 1)
})

test('Astra reports cold start and reload outcomes without any chat and rejects busy or quota reloads', async t => {
  const { astra, home, state, changes, start } = await setupAstra(t)
  const control = await loadAstraControl(await fixtureDir(t), true, {
    VTUBER_ASTRA_ENABLED: '1', VTUBER_ASTRA_MODEL: 'fixture-vision', VTUBER_ASTRA_HOME: home,
  })
  const reload = (busy = false) => control.control({ action: 'reload', requestId: 'reload', revision: 0 }, astra, 'host', busy)
  assert.deepEqual(changes, ['warming', 'ready'])
  assert.equal((await reload(true)).ok, false)
  state.fail = true
  assert.equal((await reload()).ok, true)
  assert.equal((await reload()).ok, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'fallback'])
  state.fail = false
  assert.equal((await reload()).ok, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'ready'])
  state.warmup = 'limit'
  assert.equal((await reload()).ok, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'quota'])
  assert.equal(control.status(astra).state, 'quota')
  assert.equal((await reload()).ok, false)
  assert.equal(start.mock.callCount(), 4)
  await astra.close()
  assert.equal(changes.at(-1), 'off')
})

test('Astra shutdown during rotation cannot start a fallback request', async t => {
  const fixture = await setupAstra(t)
  await fixture.turn()
  fixture.state.scene = 'new'
  fixture.state.holdUnsubscribe = '2'
  const pending = fixture.turn('host', '')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(fixture.resumeUnsubscribe)
  await fixture.astra.close()
  await pending
  assert.equal(fixture.calls.length, 1)
})

test('Astra drops a frame expiring during lane rotation without losing either lane or tripping cooldown', async t => {
  const { state, turn, start, close, calls, metrics } = await setupAstra(t, 400)
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.scene = 'mine'
  await turn()
  await turn()
  assert.deepEqual(calls, [['2', 1, 1], ['1', 0, 0], ['3', 1, 1]])
  assert.deepEqual(metrics.filter(key => key.startsWith('astra.frames.')), ['astra.frames.1', 'astra.frames.0', 'astra.frames.1'])
  // The discarded image did not consume one of the ten turns on thread 3.
  for (let i = 0; i < 9; i++) await turn()
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.scene = 'beach'
  await turn()
  assert.deepEqual(calls.slice(-3), [['3', 1, 1], ['4', 1, 1], ['5', 1, 1]])
  assert.equal(metrics.filter(k => k === 'astra.scene.warm').length, 3)
  assert.ok(!metrics.includes('astra.scene.cold'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(close.mock.callCount(), 0)
  state.fail = true
  await turn()
  await turn()
  assert.equal(metrics.at(-1), 'astra.unavailable')
  assert.equal(close.mock.callCount(), 1)
  assert.equal(start.mock.callCount(), 1)
})

test('Astra cannot reclaim a spare while a persona change is unsubscribing it', async t => {
  const fixture = await setupAstra(t)
  const { state, turn, calls, metrics } = fixture
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.holdUnsubscribe = '3'
  await turn('guest')
  assert.ok(fixture.resumeUnsubscribe)
  await turn('host')
  await fixture.resumeUnsubscribe()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(([id]) => id), ['2', '4', '5'])
  assert.equal(metrics.filter(k => k === 'astra.scene.cold').length, 2)
})

test('Astra routes a delayed warmup separately and reuses it only after completion', async t => {
  const { state, turn, calls, metrics } = await setupAstra(t)
  state.warmup = 'interleave'
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!metrics.includes('astra.spare.ready'))
  state.warmup = 'normal'
  await turn()
  assert.ok(metrics.includes('astra.spare.ready'))
  state.scene = 'mine'
  await turn()
  assert.deepEqual(calls.map(([id]) => id), ['2', '2', '3'])
  assert.ok(metrics.includes('astra.scene.warm'))
})

test('Astra backs off on a background warmup limit without losing the finished reply', async t => {
  const { state, turn, start, calls, metrics, changes } = await setupAstra(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  state.warmup = 'limit'
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(metrics.at(-1), 'astra.spare.failed')
  assert.equal(changes.at(-1), 'quota')
  now += 299_999
  await turn('host', 'backup')
  await turn('host', 'backup')
  assert.equal(metrics.at(-1), 'astra.quota')
  assert.equal(calls.length, 1)
  assert.equal(start.mock.callCount(), 1)
})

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
  const done = await turn.start(makeEvent({ tags: ['sc'] }))
  assert.equal(done.ok, false)
  assert.equal(turn.coordinator.llmState, status === 401 ? 'auth_failed' : 'cooldown')
  assert.equal(turn.coordinator.pendingCount, 0)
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

test('TurnCoordinator retries the unplayed SC before the pending gift after real HTTP 429 cooldown', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    if (++requests === 1) {
      turn.window.accept(makeEvent({ id: 'gift', uid: '2002', tags: ['gift'] }))
      turn.window.flush()
      response.writeHead(429, { 'Retry-After': '1' })
      response.end('rate limited')
    } else {
      writeDelta(response, firstSentence)
      finishStream(response)
    }
  })
  const first = await turn.start(makeEvent({ id: 'sc', tags: ['sc'] }))
  assert.equal(first.ok, false)
  assert.equal(first.firstAudioMs, null)
  const { waiting, recentPaid } = turn.coordinator.operatorStatus
  assert.deepEqual(waiting.map(row => row.kind), ['sc', 'gift'])
  assert.notEqual(waiting[0].id, first.id)
  assert.equal(recentPaid.length, 0)
  const [retry] = await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  assert.equal(retry.id, waiting[0].id)
  assert.equal(retry.ok, true)
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => p.eventId), ['sc', 'gift'])
  assert.equal(turn.coordinator.operatorStatus.failures, 0)
  assert.ok(turn.coordinator.operatorStatus.lastReplyAt)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['replied', 'replied'])
  assert.equal(requests, 3)
})

for (const prefix of ['你好', '[emotion:happy]']) {
  test('HTTP 429 checks final caption delivery before retrying paid input: ' + prefix, async t => {
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      writeDelta(res, prefix)
      res.end('data: {"status":429,"error":{"code":429}}\n\n')
    }, { async *synthesize() {}, blockedWords: ['你好呀'] })
    const done = await turn.start(makeEvent({ tags: ['guard'] }))
    const visible = prefix === '你好'
    assert.equal(done.captionOnly, visible ? true : undefined)
    assert.equal(turn.coordinator.pendingCount, visible ? 0 : 1)
    assert.equal(turn.context.getMemorySnapshot().pairs[0]?.delivery, visible ? 'caption_only' : undefined)
  })
}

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
