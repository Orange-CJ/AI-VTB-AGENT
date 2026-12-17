import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

export async function loopback(t: TestContext, listener: RequestListener): Promise<number> {
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}
