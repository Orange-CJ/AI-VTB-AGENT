import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AuditSession } from '../server/AuditSession'
import { temporaryProject } from './fixtures/workspace'

test('B8 real spawn ENOENT closes AuditSession after the terminal event', { timeout: 3000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-review-audit-'))
  const cwd = process.cwd()
  try {
    process.chdir(dir)
    const session = new AuditSession(true, dir)
    await session.open()
    session.onDeviceWorkerReady(1, 1)
    const child = (session as any).capture.child
    const closed = new Promise<void>(resolve => child.once('close', resolve))
    const failed = new Promise<NodeJS.ErrnoException>(resolve => child.once('error', resolve))
    assert.equal((await failed).code, 'ENOENT')
    await closed
    await assert.rejects(session.waitForLoopback(AbortSignal.timeout(500)), /回环采集进程已退出/)
    Object.defineProperty(child, 'exitCode', { value: null })
    session.observe('device', { type: 'tap_end' })
    assert.equal(await Promise.race([session.close().then(() => 'closed'), delay(200).then(() => 'hung')]), 'closed')
    assert.match(await readFile(join(session.directory!, 'events.jsonl'), 'utf8'), /ENOENT/)
  } finally {
    process.chdir(cwd)
    await rm(dir, { recursive: true, force: true })
  }
})

test('AuditSession rejects reopening before creating directories and checks concurrent opens', async t => {
  const name = await temporaryProject(t)
  t.mock.method(Date, 'now', () => 12345)
  const closed = new AuditSession(true, name)
  await closed.close()
  await assert.rejects(closed.open(), /cannot be reopened/)
  await assert.rejects(stat(closed.directory!), { code: 'ENOENT' })

  const audit = new AuditSession(true, name)
  assert.notEqual(audit.directory, closed.directory)
  const opened = await Promise.allSettled([audit.open(), audit.open()])
  await audit.close()
  assert.equal(opened.filter(result => result.status === 'fulfilled').length, 1)
  const failure = opened.find(result => result.status === 'rejected')
  assert.match(failure?.reason.message, /cannot be reopened/)
})

test('AuditSession caps event JSONL and keeps a visible truncation marker', async t => {
  const root = await temporaryProject(t)
  const audit = new AuditSession(true, root)
  await audit.open()
  const directory = audit.directory!
  audit.observe('device', { type: 'tap_end' })
  const payload = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 40; i++) audit.observe('device', { type: 'bulk', payload })
  await audit.close()
  assert.ok((await stat(join(directory, 'events.jsonl'))).size <= 32 * 1024 * 1024)
  const events = (await readFile(join(directory, 'events.jsonl'), 'utf8')).trim().split('\n')
  assert.equal(JSON.parse(events.at(-1)!).type, 'audit.limit')
})
