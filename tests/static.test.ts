import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Metrics } from '../server/Metrics'
import { modelAssetRoots, validateModelAssets } from '../server/modelAssets'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { serveStatic, serveStaticWithCanonicalPath } from '../server/static'
import { baseSettings } from './fixtures'
import { temporaryProject } from './fixtures/workspace'

test('static service keeps model ETag and rejects traversal and linked files outside dist', async t => {
  const root = await temporaryProject(t)
  const directory = join(root, 'web/dist/models/fixture')
  const external = join(root, 'external')
  await mkdir(directory, { recursive: true })
  await mkdir(external)
  await writeFile(join(directory, 'model.json'), '{"model":"fixture"}')
  await writeFile(join(external, 'outside.json'), '{"private":true}')
  let canonicalPath: ((path: string) => Promise<string>) | null = null
  let simulatedResolutions = 0
  const link = join(directory, 'linked')
  try {
    await symlink(external, link, 'junction')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('Windows denied junction creation. Simulating link resolution to the real external file.')
    canonicalPath = path => {
      if (path !== join(link, 'outside.json')) return realpath(path)
      simulatedResolutions++
      return realpath(join(external, 'outside.json'))
    }
  }
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(req.url!)
    const handled = canonicalPath === null
      ? serveStatic(req, res, pathname)
      : serveStaticWithCanonicalPath(req, res, pathname, canonicalPath)
    void handled.catch(error => {
      res.writeHead(500).end(String(error))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const path = '/models/fixture'
  const response = await fetch(origin + path + '/model.json')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { model: 'fixture' })
  assert.equal((await fetch(origin + path + '/model.json', {
    headers: { 'If-None-Match': response.headers.get('etag')! },
  })).status, 304)
  assert.equal((await fetch(origin + '/alias%2f..%2f' + path.slice(1) + '/model.json', {
    headers: { 'If-None-Match': response.headers.get('etag')! },
  })).status, 304)
  assert.equal((await fetch(origin + path + '/model.json/child')).status, 404)
  assert.equal((await fetch(origin + path + '/linked/outside.json')).status, 404)
  if (canonicalPath !== null) assert.equal(simulatedResolutions, 1)
  assert.equal((await fetch(origin + '/..%2f..%2foutside.json')).status, 403)
})

test('development serves the same complete model directory it validates, preferring newly imported files', async t => {
  const root = await temporaryProject(t)
  const server = new StandaloneWSServer({
    dev: true, settings: baseSettings, token: 'bootstrap', metrics: new Metrics(),
    onCommand: async () => {}, voices: [], modelUrl: '',
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const get = (path: string) => fetch(origin + path)
  const roots = modelAssetRoots(true)
  const write = async (tree: string, id: string) => {
    const dir = join(root, 'web', tree, 'models', id)
    await mkdir(join(dir, 'textures'), { recursive: true })
    await writeFile(join(dir, 'a.model3.json'), JSON.stringify({
      Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['textures/a.png'] },
    }))
    await writeFile(join(dir, 'a.moc3'), tree)
    await writeFile(join(dir, 'textures/a.png'), tree)
  }
  await write('dist', 'old')
  await write('public', 'new')
  for (const [id, tree] of [['old', 'dist'], ['new', 'public']]) {
    const url = '/models/' + id + '/a.model3.json'
    assert.deepEqual(await validateModelAssets(url, roots), { ok: true })
    assert.equal((await get(url)).status, 200)
    assert.equal(await (await get('/models/' + id + '/a.moc3')).text(), tree)
  }
  assert.equal((await validateModelAssets('/models/new/a.model3.json')).ok, false)
  await writeFile(join(root, 'web/public/private.txt'), 'private')
  assert.equal((await get('/private.txt')).status, 404)
  await write('dist', 'new')
  assert.equal(await (await get('/models/new/textures/a.png')).text(), 'public')
  // An incomplete new import must not silently mix with a stale build.
  await writeFile(join(root, 'web/public/models/new/a.model3.json'), JSON.stringify({
    Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['old.png'] },
  }))
  await writeFile(join(root, 'web/dist/models/new/old.png'), 'old')
  assert.equal((await validateModelAssets('/models/new/a.model3.json', roots)).ok, false)
  assert.equal((await get('/models/new/old.png')).status, 404)
})
