import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

export async function fixtureDir(t: TestContext, prefix = 'vtuber-p1-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export async function temporaryProject(t: TestContext) {
  const root = await fixtureDir(t, 'vtuber-review-')
  // Both static and audit paths use path.resolve(). Leave the OS working directory alone.
  t.mock.method(process, 'cwd', () => root)
  return root
}
