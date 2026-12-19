// @ts-check
import { constants, copyFile, mkdir, realpath } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { checkedFile, runtimeSources, sourceDirectories, supportFiles } from '../server/runtimeFiles.mjs'

// Windows may retain an 8.3 name in the module URL even when the target uses the long path.
const root = await realpath(new URL('..', import.meta.url))
const target = await realpath(process.argv[2])
// A destination beneath a source root would recursively copy itself.
const parent = relative(root, target).split(sep, 1)[0]
const folders = new Set([...sourceDirectories, ...supportFiles.filter(key => key.includes('/')).map(key => key.split('/')[0])])
if (folders.has(parent.toLowerCase())) throw new Error('候选目录不能放在源码目录内')
// Never merge with a stale source tree or follow a junction at the destination.
for (const folder of folders) await mkdir(join(target, folder))
async function* candidateFiles() {
  yield* runtimeSources(root)
  for (const key of supportFiles) yield { key, file: await checkedFile(root, key) }
}
for await (const { key, file } of candidateFiles()) {
  const out = join(target, key)
  await mkdir(dirname(out), { recursive: true })
  await copyFile(file, out, constants.COPYFILE_EXCL)
}
