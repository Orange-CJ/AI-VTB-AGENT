import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkerProcess } from '../server/WorkerProcess'

test('B1 close without drain must reject a blocked send', async () => {
  const worker = new WorkerProcess('', [], async () => {}, () => {})
  const stdin = new Writable({ highWaterMark: 1, write() {} })
  worker.child = Object.assign(new EventEmitter(), { stdin }) as any
  const result = worker.send({ data: 'blocked' }).then(() => 'resolved', () => 'rejected')
  stdin.destroy()
  assert.equal(await Promise.race([result, delay(150).then(() => 'hung')]), 'rejected')
})

test('B1 actual non-reading child killed under backpressure settles send', async () => {
  const worker = new WorkerProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], async () => {}, () => {})
  worker.start()
  try {
    const result = worker.send({ data: 'x'.repeat(8 * 1024 * 1024) }).then(() => 'resolved', () => 'rejected')
    worker.child.kill()
    assert.notEqual(await Promise.race([result, delay(1000).then(() => 'hung')]), 'hung')
  } finally { await worker.close() }
})
