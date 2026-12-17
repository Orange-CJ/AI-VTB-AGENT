import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { serveStatic, serveStaticWithCanonicalPath } from '../server/static'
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
