import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import test, { type TestContext } from 'node:test'
import { controlExternalUrl, createOperatorHeaderFilter, exchangeVerifiedSession, probeKernelHealth, verifyHealthProof } from '../desktop/auth.mjs'
import { Metrics } from '../server/Metrics'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { baseSettings } from './fixtures'

const service = 'local-live2d-vtuber'

test('D01 control opens only the local subtitle preview, BliveChat home and official Live2D links', () => {
  const origin = 'http://127.0.0.1:8787'
  const chat = 'http://127.0.0.1:12450'
  const preview = origin + '/subtitle?preview=1'
  for (const link of ['https://www.live2d.com/zh-CHS/sdk/download/web/',
    'https://www.live2d.com/eula/live2d-open-software-license-agreement_cn.html']) {
    assert.equal(controlExternalUrl(link, origin, chat), link)
    assert.equal(controlExternalUrl(link + '?other', origin, chat), null)
  }
  assert.equal(controlExternalUrl(preview, origin, chat), preview)
  assert.equal(controlExternalUrl(chat, origin, chat), chat + '/')
  assert.equal(controlExternalUrl(chat + '/', origin, chat), chat + '/')
  for (const url of [preview + '&x=1', preview + '#x', chat + '/subtitle?preview=1', origin + '/operator', chat + '/other']) {
    assert.equal(controlExternalUrl(url, origin, chat), null)
  }
})

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

test('foreign HTTP responses stop desktop attach before reading or posting any token', async t => {
  let status = 200
  let body = ''
  let posts = 0
  let reads = 0
  const origin = await listen(t, (req, res) => {
    if (req.method === 'POST') posts++
    res.writeHead(status, status === 302 ? { Location: '/login' } : undefined).end(body)
  })
  const readToken = async () => {
    reads++
    return 'desktop-fixture'
  }
  for (const [statusCode, text] of [
    [200, '<html></html>'],
    [200, '{"ok":true,"faults":[]}'],
    [302, ''],
    [503, '{"ok":false,"status":"starting"}'],
    [404, JSON.stringify({ service, ok: true, faults: [] })],
    [200, JSON.stringify({ service, ok: true })],
  ] as const) {
    status = statusCode
    body = text
    assert.equal((await probeKernelHealth(fetch, origin)).status, 'foreign')
    await assert.rejects(exchangeVerifiedSession({
      fetchFn: fetch, origin, tokenFiles: ['desktop-token', 'operator-token'], readToken,
      isKernelExited: () => false,
    }), /端口 \d+ 已被其他服务占用，无法连接 CueTori 内核/)
  }
  assert.deepEqual([reads, posts], [0, 0])
})

test('a spoofed kernel cannot authorize a session exchange with a MAC for an old nonce', async t => {
  const token = 'desktop-fixture'
  const issued = randomBytes(16).toString('hex')
  const stale = createHmac('sha256', token).update(issued).digest('hex')
  const nonces: string[] = []
  let posts = 0
  let reads = 0
  const origin = await listen(t, (req, res) => {
    if (req.method === 'POST') {
      posts++
      res.writeHead(200).end(JSON.stringify({ sessionToken: 'spoofed-session' }))
      return
    }
    const nonce = new URL(req.url!, 'http://localhost').searchParams.get('nonce')
    if (nonce !== null) nonces.push(nonce)
    const proof = nonces.length === 1 ? '0'.repeat(64) : stale
    res.writeHead(200).end(JSON.stringify({ service, ok: true, faults: [], proof }))
  })
  await assert.rejects(exchangeVerifiedSession({
    fetchFn: fetch, origin, tokenFiles: ['desktop-token', 'desktop-token'],
    readToken: async () => {
      reads++
      return token
    },
    isKernelExited: () => false, deadlineMs: 500,
  }), /无法验证内核身份/)
  assert.ok(nonces.length >= 2)
  assert.ok(nonces.every(nonce => /^[0-9a-f]{32}$/.test(nonce) && nonce !== issued))
  assert.equal(new Set(nonces).size, nonces.length)
  assert.ok(reads > 0 && reads <= nonces.length)
  assert.equal(posts, 0)
})

test('desktop verifies genuine kernel proofs and attaches without consuming the browser bootstrap token', async t => {
  const desktop = 'desktop-fixture'
  const operator = 'operator-fixture'
  const metrics = new Metrics()
  metrics.danmakuSource = 'web'
  const server = new StandaloneWSServer({
    settings: baseSettings, metrics, token: operator, desktopToken: desktop, voices: [], modelUrl: '',
    onCommand: async () => {},
  })
  server.setTokensReady(false)
  await server.listen(0)
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.boundPort}`
  const nonce = randomBytes(16).toString('hex')
  assert.deepEqual(await probeKernelHealth(fetch, origin, { nonce }), {
    status: 'starting', danmakuSource: null, proofs: {},
  })
  server.setTokensReady(true)
  assert.equal((await fetch(origin + '/health?nonce=invalid')).status, 400)
  assert.deepEqual((await probeKernelHealth(fetch, origin)).proofs, {})
  const probe = await probeKernelHealth(fetch, origin, { nonce })
  assert.equal(probe.status, 'ready')
  assert.equal(probe.danmakuSource, 'web')
  assert.ok(probe.proofs.desktop && probe.proofs.proof === probe.proofs.desktop)
  assert.ok(verifyHealthProof(desktop, nonce, { desktop: probe.proofs.desktop }, server.boundPort))
  assert.ok(verifyHealthProof(operator, nonce, { operator: probe.proofs.operator }, server.boundPort))
  assert.equal(verifyHealthProof(desktop, nonce, { desktop: probe.proofs.desktop }, server.boundPort + 1), false)
  assert.equal(verifyHealthProof(desktop, randomBytes(16).toString('hex'), probe.proofs, server.boundPort), false)

  const files: string[] = []
  const sessionToken = await exchangeVerifiedSession({
    fetchFn: fetch, origin, tokenFiles: ['desktop-token', 'operator-token'],
    readToken: async file => {
      files.push(file)
      return file === 'desktop-token' ? desktop : operator
    },
    isKernelExited: () => false,
  })
  assert.deepEqual(files, ['desktop-token'])
  const response = await fetch(origin + '/metrics', { headers: { Authorization: `Bearer ${sessionToken}` } })
  assert.equal(response.status, 200)
  const csp = response.headers.get('content-security-policy') ?? ''
  assert.match(csp, /frame-ancestors 'none'/)
  assert.equal(csp.split('; ').find(rule => rule.startsWith('connect-src ')),
    `connect-src 'self' ws://127.0.0.1:${server.boundPort} ws://localhost:${server.boundPort}`)
  assert.equal((await fetch(origin + '/session', { method: 'POST', body: operator })).status, 200)
  assert.equal((await probeKernelHealth(fetch, origin, { nonce })).proofs.operator, undefined)
})

test('operator header injection is limited to the control webContents and exact kernel origin', () => {
  const control = 23
  const port = 8787
  let reads = 0
  const filter = createOperatorHeaderFilter({
    controlWebContentsId: control, port,
    getSessionToken: () => {
      reads++
      return 'session-fixture'
    },
  })
  const requestHeaders = { authorization: 'old', AUTHORIZATION: 'duplicate', Accept: '*/*' }
  for (const [webContentsId, url] of [
    [24, `http://127.0.0.1:${port}/demo`],
    [24, `http://127.0.0.1:${port}/metrics?diagnostics=1`],
    [24, `http://127.0.0.1:${port}/plugins`],
    [24, `http://127.0.0.1:${port}/plugins/admin`],
    [24, `http://127.0.0.1:${port}/live2d/core`],
    [24, `http://127.0.0.1:${port}/live2d/adapter`],
    [control, `http://127.0.0.1:${port}/live2d/core.js`],
    [control, `http://127.0.0.1:${port}/live2d/status`],
    [control, `http://127.0.0.1:${port}/plugins/other`],
    [control, `http://127.0.0.1:${port}/plugins-other`],
    [control, `http://127.0.0.1:${port}/metrics-other`],
    [undefined, `ws://127.0.0.1:${port}/ws?role=operator`],
    [control, `http://127.0.0.1:${port}/assets/app.js`],
    [control, `http://127.0.0.1:${port}/stage-config`],
    [control, `http://127.0.0.1:${port + 1}/demo`],
    [control, `ws://127.0.0.1:${port + 1}/ws?role=operator`],
    [control, `http://localhost:${port}/demo`],
    [control, `http://127.0.0.2:${port}/demo`],
    [control, `https://127.0.0.1:${port}/demo`],
    [control, `wss://127.0.0.1:${port}/ws?role=operator`],
    [control, 'invalid URL'],
  ] as const) {
    filter({ webContentsId, url, requestHeaders }, result => assert.deepEqual(result, {}))
  }
  assert.equal(reads, 0)
  for (const url of [
    `http://127.0.0.1:${port}/demo`,
    `http://127.0.0.1:${port}/metrics`,
    `http://127.0.0.1:${port}/metrics?diagnostics=1`,
    `http://127.0.0.1:${port}/plugins`,
    `http://127.0.0.1:${port}/plugins/admin`,
    `http://127.0.0.1:${port}/live2d/core`,
    `http://127.0.0.1:${port}/live2d/adapter`,
    `ws://127.0.0.1:${port}/ws?role=operator`,
  ]) {
    filter({ webContentsId: control, url, requestHeaders }, result => {
      assert.deepEqual(Object.keys(result.requestHeaders!), ['Accept', 'Authorization'])
      assert.ok(result.requestHeaders!.Authorization === 'Bearer session-fixture')
    })
  }
  assert.equal(reads, 8)
  assert.deepEqual(requestHeaders, { authorization: 'old', AUTHORIZATION: 'duplicate', Accept: '*/*' })
})

test('operator headers accept the canonical HTTP and WS URLs for port 80', () => {
  const filter = createOperatorHeaderFilter({ controlWebContentsId: 23, port: 80, getSessionToken: () => 'session-fixture' })
  for (const url of ['http://127.0.0.1/metrics', 'ws://127.0.0.1/ws']) {
    filter({ webContentsId: 23, url, requestHeaders: {} }, result => {
      assert.deepEqual(result.requestHeaders, { Authorization: 'Bearer session-fixture' })
    })
  }
})
