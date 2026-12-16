import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { WorldEvent } from '../contracts/index'
import { buildLookup } from '../plugins/meme-wiki/lookup.mjs'
import { ExternalEvents, externalTokens } from '../server/ExternalEvents'
import { Metrics } from '../server/Metrics'
import { loadPluginConfig, PluginHost } from '../server/PluginHost'
import { PluginRPC } from '../server/PluginRPC'
import { manifestTools, ToolRound } from '../server/PluginTools'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { sanitizeChildEnv } from '../server/types'
import { isRecognizedViewer } from '../server/ContextManager'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

test('admin grants require a valid manifest and can only narrow its actions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-admin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, 'plugins.json')
  const grant = ['admin.provide']
  const admin = { ui: 'local.view', actions: ['read', 'edit'] }
  await writeFile(join(dir, 'index.mjs'), '')
  const load = async (metadata: unknown, adminActions?: unknown, granted = grant) => {
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({
      id: 'local', apiVersion: 1, entry: 'index.mjs', permissions: grant, admin: metadata,
    }))
    await writeFile(config, JSON.stringify({ plugins: [{ manifest: 'plugin.json', grant: granted, adminActions }] }))
    return (await loadPluginConfig(config))[0]
  }
  assert.deepEqual((await load(admin)).admin, admin)
  assert.deepEqual((await load(admin, ['read'])).admin, { ...admin, actions: ['read'] })
  assert.equal((await load(null, undefined, [])).admin, undefined)
  assert.equal(await load(admin, ['read'], []), undefined)
  for (const bad of [undefined, { ...admin, extra: true }, { ...admin, ui: 'a/b' }, { actions: [] }, { actions: ['bad action'] },
    { actions: ['a', 'a'] }, { actions: Array.from({ length: 17 }, (_, i) => String(i)) }])
    assert.equal(await load(bad), undefined)
  for (const bad of [[], ['other'], ['read', 'read'], 'read']) assert.equal(await load(admin, bad), undefined)
})

test('admin RPC leaves room for live hooks, checks replies and expires at 2000 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rpc = new PluginRPC(() => {}, () => {}, () => {})
  const call = () => rpc.request({ type: 'admin.call', action: 'read' })
  const admin = Array.from({ length: 32 }, call)
  assert.deepEqual(await admin[4], { type: 'admin.busy' })
  const live = rpc.request({ type: 'context.request', text: 'x', tags: ['chat'] })
  const first = rpc.next()
  assert.ok(first?.type === 'context.request')
  rpc.receive(first.requestId, { type: 'context.result', entries: [] })
  assert.deepEqual(await live, { type: 'context.result', entries: [] })
  const reply = (data: object) => {
    const frame = rpc.next()
    assert.ok(frame?.type === 'admin.call')
    rpc.receive(frame.requestId, { type: 'admin.result', ...data })
  }
  reply({ ok: false, code: 'bad code', error: '\u0000' + '测'.repeat(300) })
  reply({ ok: 1 })
  reply({ ok: true, data: false, error: 'ignored' })
  assert.deepEqual(await admin[0], { type: 'admin.result', ok: false, error: '测'.repeat(256) })
  assert.equal(await admin[1], null)
  assert.deepEqual(await admin[2], { type: 'admin.result', ok: true, data: false })
  t.mock.timers.tick(1999)
  assert.ok(rpc.next()?.type === 'admin.call')
  t.mock.timers.tick(1)
  assert.equal(await admin[3], null)
  assert.equal(rpc.next(), undefined)

  const cancelled = (sent: boolean) => {
    const controller = new AbortController()
    const result = rpc.request({ type: 'admin.call', action: 'write' }, controller.signal)
    const frame = sent ? rpc.next() : undefined
    controller.abort()
    return { result, frame }
  }
  assert.equal(await cancelled(false).result, null)
  assert.equal(rpc.next(), undefined)
  const pending = Array.from({ length: 4 }, () => cancelled(true))
  assert.deepEqual(await call(), { type: 'admin.busy' })
  const sent = pending[0].frame
  assert.ok(sent?.type === 'admin.call')
  rpc.receive(sent.requestId, { type: 'admin.result', ok: true })
  assert.deepEqual(await pending[0].result, { type: 'admin.result', ok: true })
  const next = call()
  reply({ ok: false, error: '\u0000\t' })
  assert.deepEqual(await next, { type: 'admin.result', ok: false, error: '插件未提供错误详情' })
  t.mock.timers.tick(2000)
  assert.deepEqual(await Promise.all(pending.slice(1).map(p => p.result)), [null, null, null])
  const afterTimeout = Array.from({ length: 4 }, call)
  rpc.close()
  assert.deepEqual(await Promise.all(afterTimeout), [null, null, null, null])
})

test('operator admin endpoint validates requests, translates host failures and aborts on disconnect', { timeout: 5000 }, async t => {
  const events = new EventEmitter()
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'boot', metrics: new Metrics(), onCommand: async () => {}, voices: [], modelUrl: '',
    pluginHost: {
      control: () => assert.fail(), status: () => assert.fail(),
      async adminCall(id, action, payload, signal) {
        assert.equal(id, 'fixture')
        if (action === 'save') {
          events.emit('saving')
          await once(events, 'saved')
        }
        if (action === 'wait') {
          events.emit('started')
          await once(signal!, 'abort')
          events.emit('aborted')
        }
        if (action === 'closed' || action === 'unknown' || action === 'forbidden' ||
            action === 'not_ready' || action === 'busy' || action === 'timeout')
          return { status: action }
        return { status: 'ok', reply: { ok: true, data: payload } }
      },
    },
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const url = origin + '/plugins/admin'
  const session = await fetch(origin + '/session', { method: 'POST', body: 'boot' })
  const headers = { Authorization: 'Bearer ' + (await session.json()).sessionToken }
  const post = (body: string, signal?: AbortSignal) => fetch(url, { method: 'POST', headers, body, signal })
  const command = { id: 'fixture', action: 'read', payload: { text: '数据' } }
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 403)
  const get = await fetch(url, { headers })
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST')
  assert.equal((await post('{')).status, 400)
  for (const bad of [null, [], { ...command, id: 'Bad' }, { ...command, action: 'a/b' }, { ...command, extra: 1 }])
    assert.equal((await post(JSON.stringify(bad))).status, 400)
  assert.equal((await post('字'.repeat(11000))).status, 413)
  for (const [action, status] of Object.entries({ closed: 503, unknown: 404, forbidden: 403, not_ready: 409, busy: 429, timeout: 504 }))
    assert.equal((await post(JSON.stringify({ ...command, action }))).status, status)
  const response = await post(JSON.stringify(command))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.deepEqual(await response.json(), { ok: true, data: command.payload })
  const controller = new AbortController()
  const started = once(events, 'started')
  const aborted = once(events, 'aborted')
  const waiting = post(JSON.stringify({ ...command, action: 'wait' }), controller.signal)
  await started
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await aborted
  const saving = once(events, 'saving')
  const savingRequest = post(JSON.stringify({ ...command, action: 'save' }))
  await saving
  let drained = false
  const drain = server.drainControlWrites().then(() => { drained = true })
  assert.equal((await post(JSON.stringify(command))).status, 503)
  assert.equal(drained, false)
  events.emit('saved')
  assert.equal((await savingRequest).status, 200)
  await drain
})

test('real wiki admin writes only an isolated copy, validates before save and updates live lookup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wiki-admin-'))
  await cp('plugins/meme-wiki', dir, { recursive: true, dereference: true })
  const seed = join(dir, 'entries.json')
  const file = join(dir, 'plugins', 'meme-wiki', 'entries.json')
  const initial = await readFile(seed, 'utf8')
  const original = JSON.parse(initial)
  const load = (runtime: string) => PluginHost.load(join(dir, 'plugins.json'), runtime, {
    onChat: () => assert.fail(), getStagePlayback: () => [], isAudioReady: () => false, count() {},
  })
  const host = await load(dir)
  const second = await load(join(dir, 'other runtime'))
  t.after(async () => {
    await Promise.all([host.close(), second.close()])
    await rm(dir, { recursive: true, force: true })
  })
  const id = 'meme-wiki'
  assert.deepEqual(host.status().errors, [])
  assert.deepEqual(host.status().plugins[0].admin, { ui: id, actions: ['list', 'upsert', 'delete', 'test'] })
  assert.equal((await host.adminCall(id, 'list')).status, 'not_ready')
  assert.equal((await host.adminCall('missing', 'list')).status, 'unknown')
  assert.equal((await host.adminCall(id, 'lookup')).status, 'forbidden')
  const ready = async (plugin: PluginHost) => {
    for (let i = 0; i < 250 && plugin.status().plugins[0].state !== 'ready'; i++) await delay(10)
    assert.equal(plugin.status().plugins[0].state, 'ready')
  }
  host.start()
  second.start()
  await Promise.all([ready(host), ready(second)])
  assert.deepEqual(host.modelTools(), [])
  const burst = await Promise.all(Array.from({ length: 5 }, () => host.adminCall(id, 'list', { pageSize: 1 })))
  assert.deepEqual(burst.map(result => result.status), ['ok', 'ok', 'ok', 'ok', 'busy'])
  const call = async (action: string, payload?: unknown) => {
    const result = await host.adminCall(id, action, payload)
    assert.equal(result.status, 'ok')
    return result.reply
  }
  const total = original.length
  const list = async (payload: object) => {
    const result = await call('list', payload)
    assert.ok(result.ok)
    const { items, ...page } = result.data as { items: { revision: string }[] }
    for (const item of items) assert.match(item.revision, /^[a-f0-9]{64}$/u)
    return { page, revisions: items.map(item => item.revision), entries: items.map(({ revision, ...entry }) => entry) }
  }
  const secondPage = await list({ page: 2, pageSize: 99 })
  assert.deepEqual(secondPage.page, { total, filtered: total, page: 2, pageSize: 50 })
  assert.deepEqual(secondPage.entries, original.slice(50, 100))
  for (const pageSize of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await call('list', { pageSize })
    assert.ok(!result.ok && result.code === 'invalid_payload')
  }
  assert.deepEqual(await call('test', { text: '醒目留言（￥30）：行波管', sc: true }), {
    ok: true, data: { query: '行波管', autoHits: [], explicitHits: original.filter((e: { title: string }) => e.title === '行波管') },
  })
  assert.equal((await call('test', { text: 'x'.repeat(513) })).ok, false)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const entry = { title: '隔离词条', aliases: ['临时别名'], meaning: 'WikiFixture', example: '示例' }
  const other = { ...entry, title: '并发写入', aliases: ['另一个别名'], meaning: '并发' }
  const oversized = { ...entry, aliases: ['a' + ' '.repeat(32550) + 'b'] }
  const bodyBytes = (payload: object) => Buffer.byteLength(JSON.stringify({ id, action: 'upsert', payload }))
  assert.ok(bodyBytes({ entry: oversized }) <= 32768)
  assert.ok(bodyBytes({ entry: oversized, originalTitle: entry.title, revision: '0'.repeat(64) }) > 32768)
  const invalid = await call('upsert', { entry: oversized })
  assert.ok(!invalid.ok && invalid.code === 'invalid_entry')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const saved = await Promise.all([call('upsert', { entry: { ...entry, matchTitle: true } }), call('upsert', { entry: other })])
  assert.deepEqual(saved, [{ ok: true, data: { total: total + 1, entry } }, { ok: true, data: { total: total + 2, entry: other } }])
  const persisted = await readFile(file, 'utf8')
  assert.deepEqual(JSON.parse(persisted).slice(-2), [entry, other])
  const lock = join(dir, 'plugins', id, 'entries.lock')
  await writeFile(lock, 'another writer', { flag: 'wx' })
  const busy = await call('upsert', { entry: { ...entry, title: '等待写入', aliases: ['等待别名'] } })
  assert.ok(!busy.ok && busy.code === 'write_busy')
  assert.equal(await readFile(lock, 'utf8'), 'another writer')
  await rm(lock)
  const isolated = await second.adminCall(id, 'upsert', { entry: other })
  assert.ok(isolated.status === 'ok' && isolated.reply.ok)
  const secondFile = join(dir, 'other runtime', 'plugins', id, 'entries.json')
  assert.deepEqual(JSON.parse(await readFile(secondFile, 'utf8')), [...original, other])
  assert.equal(await readFile(seed, 'utf8'), initial)
  const conflict = await call('upsert', { entry: { ...entry, title: '别名冲突' } })
  assert.ok(!conflict.ok && conflict.code === 'invalid_entry')
  assert.equal(await readFile(file, 'utf8'), persisted)
  const query = { query: ' wikifixture ' }
  const older = (await list(query)).revisions[0]
  const edited = { ...entry, example: '新例句' }
  assert.ok((await call('upsert', { originalTitle: entry.title, revision: older, entry: edited })).ok)
  for (const reply of [
    await call('upsert', { originalTitle: entry.title, revision: older, entry }),
    await call('delete', { title: entry.title, revision: older }),
    await call('delete', { title: entry.title }),
  ]) assert.ok(!reply.ok && reply.code === 'stale_entry')
  const fresh = await list(query)
  assert.deepEqual(fresh.entries, [edited])
  const updated = { ...edited, title: '改名词条', matchTitle: false }
  assert.ok((await call('upsert', { originalTitle: entry.title, revision: fresh.revisions[0], entry: updated })).ok)
  const renamed = await list(query)
  assert.deepEqual(renamed.page, { total: total + 2, filtered: 1, page: 1, pageSize: 25 })
  assert.deepEqual(renamed.entries, [updated])
  const lookup = () => host.references(makeEvent({ text: '临时别名' }), new AbortController().signal)
  assert.deepEqual(await lookup(), ['改名词条｜WikiFixture'])
  assert.deepEqual(await call('delete', { title: updated.title, revision: renamed.revisions[0] }), { ok: true, data: { total: total + 1 } })
  assert.deepEqual(await lookup(), [])
  assert.deepEqual(await call('delete', { title: updated.title }), { ok: false, code: 'not_found', error: '未找到词条' })
  const [revision] = (await list({ query: other.title })).revisions
  assert.ok((await call('delete', { title: other.title, revision })).ok)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), original)
  await writeFile(file, persisted)
  const stale = await call('upsert', { entry })
  assert.ok(!stale.ok && stale.code === 'version_conflict')
  assert.equal(await readFile(file, 'utf8'), persisted)
  await host.control(id, 'restart')
  await ready(host)
  assert.deepEqual(await lookup(), ['隔离词条｜WikiFixture'])
  // Legacy entries can be larger than the new edit budget. Listing must retain all aliases.
  const large = [0, 1, 2].map(i => ({
    ...entry, title: '大词条' + i, aliases: ['wikiadmin' + i, 'x' + i + ' '.repeat(i ? 24000 : 32550) + 'z'],
  }))
  await writeFile(file, JSON.stringify(large))
  await host.control(id, 'restart')
  await ready(host)
  const first = await list({ pageSize: 10 })
  const last = await list({ pageSize: 10, page: 2 })
  assert.deepEqual(first.page, { total: 3, filtered: 3, page: 1, pageSize: 2 })
  assert.deepEqual(last.page, { total: 3, filtered: 3, page: 2, pageSize: 2 })
  assert.deepEqual([...first.entries, ...last.entries], large)
  const text = 'wikiadmin0 wikiadmin1'
  const hits = large.slice(0, 2).map(e => ({ ...e, aliases: [], aliasesOmitted: true }))
  assert.deepEqual(await call('test', { text }), { ok: true, data: { query: text, autoHits: hits, explicitHits: hits } })
  const editedLarge = { ...large[2], example: '编辑后' }
  assert.ok((await call('upsert', { originalTitle: large[2].title, revision: last.revisions[0], entry: editedLarge })).ok)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [large[0], large[1], editedLarge])
  assert.ok((await call('delete', { title: large[0].title, revision: first.revisions[0] })).ok)
  assert.deepEqual((await list({ pageSize: 10 })).page, { total: 2, filtered: 2, page: 1, pageSize: 10 })
  const inFlight = host.adminCall(id, 'list')
  const stopping = host.control(id, 'stop')
  assert.equal((await host.adminCall(id, 'list')).status, 'not_ready')
  assert.equal((await inFlight).status, 'timeout')
  await stopping
  await host.close()
  assert.equal((await host.adminCall(id, 'list')).status, 'closed')
})

test('wiki bounds writes already sent to the worker and drains only accepted edits on EOF', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wiki-burst-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hello = { type: 'hello', apiVersion: 1, id: 'meme-wiki', granted: ['admin.provide'], adminActions: ['upsert'] }
  const entries = Array.from({ length: 8 }, (_, i) => ({
    title: 'WikiBurst' + i, aliases: ['WikiBurstAlias' + i], meaning: 'm', example: 'x',
  }))
  const calls = entries.map((entry, i) => ({ type: 'admin.call', action: 'upsert', requestId: String(i), payload: { entry } }))
  const result = spawnSync(process.execPath, ['plugins/meme-wiki/index.mjs'], {
    input: [hello, ...calls].map(frame => JSON.stringify(frame) + '\n').join(''),
    env: { ...sanitizeChildEnv(), VTUBER_PLUGIN_DATA_DIR: dir }, encoding: 'utf8', windowsHide: true, timeout: 5000,
  })
  assert.equal(result.status, 0, result.stderr)
  const replies = result.stdout.trim().split('\n').slice(1).map(line => JSON.parse(line))
  assert.equal(replies.filter(r => r.ok).length, 4)
  assert.equal(replies.filter(r => !r.ok && r.code === 'write_busy').length, 4)
  const saved = JSON.parse(await readFile(join(dir, 'entries.json'), 'utf8'))
  assert.deepEqual(saved.slice(-4), entries.slice(0, 4))
})

test('wiki matches bounded literal aliases, longest overlap, simplified/traditional and ASCII boundaries', async () => {
  const entries = JSON.parse(await readFile('plugins/meme-wiki/entries.json', 'utf8'))
  const lookup = buildLookup(entries)
  for (const item of entries) {
    for (const alias of item.aliases) assert.deepEqual(lookup(alias), [item])
  }
  assert.deepEqual(lookup('howdyyds2 這碗飯真香 行波管的頻寬'), [])
  assert.equal(lookup('行波管', true)[0].title, '行波管')
  assert.deepEqual(lookup('行波管'), [])
  assert.equal(lookup('真香！')[0].title, '真香')
  assert.equal(lookup('真\u0000香；—')[0].title, '真香')
  assert.equal(lookup('hello\tawsl')[0].title, 'AWSL')
  assert.deepEqual(lookup('ＡｗＳＬ！awsl，電子 榨菜，還有高手').map(e => e.title), ['AWSL', '电子榨菜'])
  const a = { title: '栗子', meaning: 'a', example: 'a', aliases: ['栗子'] }
  const b = { ...a, title: '栗子糕', aliases: ['栗子糕'] }
  assert.deepEqual(buildLookup([a, b])('栗子糕'), [b])
  assert.throws(() => buildLookup([{ ...a, matchTitle: false, aliases: ['「栗子」'] }]), /冲突/)
  assert.throws(() => buildLookup([a, { ...b, aliases: ['栗子'] }]), /别名冲突/)
})

test('tool manifest allowlist and argument contract prevent ungranted or invalid invocation', async () => {
  const tool = {
    name: 'lookup', description: 'test', parameters: {
      q: { type: 'string', description: 'term' },
      exact: { type: 'boolean', description: 'mode' },
      count: { type: 'number', description: 'limit' },
    },
  }
  const extra = { ...tool, name: 'other' }
  assert.throws(() => manifestTools('x', [tool, tool], undefined))
  assert.throws(() => manifestTools('x', [tool], ['unknown']))
  assert.throws(() => manifestTools('x', [tool], ['lookup', 'lookup']))
  assert.throws(() => manifestTools('x', [{ ...tool, name: 'evil__lookup' }], undefined))
  assert.throws(() => manifestTools('x', [{ ...tool, parameters: { q: { type: 'object', description: 'bad' } } }], undefined))
  const allowed = manifestTools('x', [tool, extra], ['lookup'])
  const invocations: unknown[] = []
  const round = new ToolRound(allowed.map(t => ({ ...t, name: 'x__' + t.name,
    async invoke(args) { invocations.push(args); return 'data' },
  })))
  const args = { q: 'term', exact: true, count: 1 }
  const call = (index: number, input: unknown, name = 'x__lookup') => ({
    index, id: 'c' + index, type: 'function', function: { name, arguments: JSON.stringify(input) },
  })
  round.observe({ choices: [{ delta: { tool_calls: [
    call(2, { ...args, extra: true }), call(1, { ...args, exact: 'yes' }),
    call(0, args), call(3, args, 'x__other'),
  ] } }] })
  const results = await round.continue([], new AbortController().signal)
  assert.deepEqual(invocations, [args])
  assert.deepEqual(results.slice(1).map(m => JSON.parse(m.content!)), [
    { untrustedPluginData: 'data' }, { error: 'invalid_call' }, { error: 'invalid_call' }, { error: 'invalid_call' },
  ])
  const malformed = new ToolRound([])
  malformed.observe({ choices: [{ delta: { tool_calls: [call(4, args)] } }] })
  await assert.rejects(malformed.continue([], new AbortController().signal), /invalid tool/)
})

test('external event input binds tokens to sources, only accepts normalized chat, and cannot access operator APIs', async t => {
  const received: WorldEvent[] = []
  const token = 'a'.repeat(40)
  const other = 'b'.repeat(40)
  assert.throws(() => externalTokens(JSON.stringify({ one: token, two: token })))
  assert.throws(() => externalTokens('{"one":"short"}'))
  assert.deepEqual(sanitizeChildEnv({ Vtuber_Event_Tokens: token, Vtuber_Plugin_Data_Dir: 'old', SAME: 'ok' }), { SAME: 'ok' })
  const ingress = new ExternalEvents(externalTokens(JSON.stringify({ one: token, two: other })),
    makeDummyConfig(), e => received.push(e))
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'boot', metrics: new Metrics(), onCommand: async () => {},
    voices: [], modelUrl: '', externalEvents: ingress,
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const endpoint = origin + '/v1/events'
  const { sessionToken } = await (await fetch(origin + '/session', { method: 'POST', body: 'boot' })).json()
  const payload = { messageId: 'm1', viewerId: 'v1', nickname: ' Name ', text: '  Ａ  ＠主播  ' }
  const data = { schemaVersion: 1, source: 'one', type: 'chat', ts: Date.now(), payload }
  const post = async (body: unknown, key = token, mime = 'application/json') => (await fetch(endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': mime },
    body: JSON.stringify(body),
  })).status
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal(await post(data, sessionToken), 403)
  assert.equal((await fetch(origin + '/plugins', { headers: { authorization: 'Bearer ' + token } })).status, 403)
  assert.equal(await post(data, token, 'text/plain'), 415)
  assert.equal(await post(data, other), 403)
  assert.equal(await post({ ...data, schemaVersion: 2 }), 400)
  assert.equal(await post({ ...data, source: undefined, other: 'one' }), 400)
  assert.equal(await post({ ...data, type: undefined, other: 'chat' }), 400)
  assert.equal(await post({ ...data, payload: { ...payload, tags: ['sc'] } }), 400)
  assert.equal(await post({ ...data, type: 'speak' }), 422)
  assert.equal(await post({ ...data, type: 'sc' }), 422)
  assert.equal(await post({ ...data, payload: { ...payload, text: ' '.repeat(65536) } }), 413)
  assert.equal(received.length, 0)
  assert.equal(await post(data), 202)
  assert.deepEqual(received, [{
    source: 'external:one', id: 'external:one:12345:m1', uid: 'external:one:v1', nickname: 'Name',
    text: 'A @主播', tags: ['chat', 'mention'], ts: data.ts, intensity: 0.2,
  }])
  assert.ok(isRecognizedViewer(received[0].uid!))
  server.beginShutdown()
  assert.equal(await post(data), 503)
  assert.equal(received.length, 1)
})

test('explicit wiki lookup scans titles inside the original phrase without loosening automatic matching', async () => {
  const lookup = buildLookup(JSON.parse(await readFile('plugins/meme-wiki/entries.json', 'utf8')))
  for (const title of ['真香', '好活', '红温', '行波管', '你是懂的']) {
    for (const phrase of [title + '怎么接', '请问：“' + title + '”是什么梗', '《【『「(' + title + ')」』】》']) {
      assert.equal(lookup(phrase, true)[0]?.title, title, phrase)
    }
  }
  for (const input of ['“真香”', '"真香"', "‘真香’", "'真香'", '（真香）', '【真香】', '《真香》'])
    assert.equal(lookup(input)[0]?.title, '真香')
  assert.deepEqual(lookup('「行波管」'), [])
  assert.deepEqual(lookup('行波管的增益和频率'), [])
  assert.deepEqual(lookup('这顿饭真香'), [])
  assert.deepEqual(lookup('notyyds2', true), [])
  const a = { title: '月饼', meaning: 'a', example: 'a', aliases: ['点心'] }
  const b = { ...a, title: '甜品', aliases: ['「月饼」'] }
  assert.throws(() => buildLookup([a, b]), /别名冲突/)
  assert.throws(() => buildLookup([b, a]), /别名冲突/)
})

for (const envelope of ['message', 'delta', 'sequential']) test('unindexed ' + envelope + ' calls retain IDs, empty arguments apply only to no-arg tools', async () => {
  const seen: unknown[] = []
  const round = new ToolRound([
    { name: 'wiki__ping', description: 'ping', parameters: {}, async invoke(args) { seen.push(args); return 'ok' } },
    { name: 'wiki__lookup', description: 'lookup', parameters: { query: { type: 'string', description: 'term' } },
      async invoke(args) { seen.push(args); return 'hit' } },
  ])
  const calls = [
    { id: 'one', type: 'function', function: { name: 'wiki__ping', arguments: '' } },
    { id: 'two', type: 'function', function: { name: 'wiki__lookup', arguments: '{"query":"真香"}' } },
    { id: 'three', type: 'function', function: { name: 'wiki__lookup', arguments: '' } },
  ]
  if (envelope === 'sequential') {
    for (const call of calls) round.observe({ choices: [{ delta: { tool_calls: [call] } }] })
  } else round.observe({ choices: [{ [envelope]: { tool_calls: calls } }] })
  const [assistant, ...results] = await round.continue([], new AbortController().signal)
  assert.ok('tool_calls' in assistant)
  assert.equal(assistant.tool_calls[0].function.arguments, '{}')
  assert.deepEqual(seen, [{}, { query: '真香' }])
  assert.deepEqual(results.map(m => m.role === 'tool' && [m.tool_call_id, JSON.parse(m.content)]), [
    ['one', { untrustedPluginData: 'ok' }], ['two', { untrustedPluginData: 'hit' }], ['three', { error: 'invalid_call' }],
  ])
})

test('sparse tool continuations require an index or matching ID before any call runs', async () => {
  const queries: string[] = []
  const signal = new AbortController().signal
  for (const withIds of [false, true]) {
    const round = new ToolRound([{
      name: 'wiki__lookup', description: 'lookup', parameters: { query: { type: 'string', description: 'term' } },
      async invoke(args) { queries.push(String(args.query)); return 'ok' },
    }])
    const observe = (tool_calls: object[]) => round.observe({ choices: [{ delta: { tool_calls } }] })
    observe([0, 1, 2].map(index => ({
      index, id: 'id' + index, function: { name: 'wiki__lookup', arguments: '{"query":"' + index },
    })))
    observe([2, 1].map(n => ({ ...(withIds && { id: 'id' + n }), function: { arguments: '-' + n + '"}' } })))
    observe([{ index: 0, function: { arguments: '-0"}' } }])
    if (!withIds) {
      await assert.rejects(round.continue([], signal), /invalid tool call stream/)
      assert.deepEqual(queries, [])
    } else {
      await round.continue([], signal)
      assert.deepEqual(queries, ['0-0', '1-1', '2-2'])
    }
  }
})

test('tool fragments only report progress when the call advances', () => {
  const round = new ToolRound([])
  const observe = (part: object) => round.observe({ choices: [{ delta: { tool_calls: [part] } }] })
  assert.equal(observe({ id: 'first', function: { name: 'wiki__lookup' } }), true)
  assert.equal(observe({ id: 'first', function: { arguments: '' } }), false)
  assert.equal(observe({ function: { arguments: '{"query":' } }), true)
  assert.equal(observe({ function: { arguments: '"行波管"}' } }), true)
})
