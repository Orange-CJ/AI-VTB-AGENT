import { createHash, randomUUID } from 'node:crypto'
import { constants, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { buildLookup } from './lookup.mjs'

const maxFrameBytes = 65536
const maxAdminBytes = 32768
const maxWrites = 4
// On Windows the OS releases the exclusive file even on forced process exit.
const temporaryLock = process.platform === 'win32' && constants.UV_FS_O_TEMPORARY
const lockFlags = temporaryLock ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | temporaryLock : 'wx'
const seed = new URL('./entries.json', import.meta.url)
const dataDir = process.env.VTUBER_PLUGIN_DATA_DIR
if (dataDir && !isAbsolute(dataDir)) throw new Error('词库运行目录必须是绝对路径')
const file = dataDir && join(dataDir, 'entries.json')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const readDictionary = async path => utf8.decode(await readFile(path))
async function readUserFile() {
  if (!file) return null
  try {
    return await readDictionary(file)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
// Copy on first edit. A broken user file must never fall back to a fresh seed.
let version = await readUserFile()
let entries = JSON.parse((version ?? await readDictionary(seed)).replace(/^\uFEFF/u, ''))
let lookup = buildLookup(entries)
let pageLimit
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
let pluginId
let grants = new Set()
let tools = new Set()
let adminActions = new Set()
let writes = Promise.resolve()
let pendingWrites = 0

// Keep the original SC envelope for the model. Only look up its message here.
const queryText = (text, sc) => sc ? text.replace(/^醒目留言(?:[(（][¥￥]\d+(?:(?:\.\d+)?e\+\d+)?[)）])?[:：]/u, '') : text
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = { ok: false, code: 'invalid_payload', error: '请求参数无效' }
const revision = entry => createHash('sha256').update(JSON.stringify(entry)).digest('hex')
const stale = { ok: false, code: 'stale_entry', error: '词条已更新或缺少版本。请保留草稿，重新检索后再操作。' }

// Bound every page by the largest items. Shrinking only the requested page would skip entries.
function safePageSize() {
  const sizes = entries.map(e => Buffer.byteLength(JSON.stringify(e))).sort((a, b) => b - a)
  let bytes = 512 // response envelope and pagination
  for (let i = 0; i < Math.min(50, sizes.length); i++) {
    bytes += sizes[i] + 80 // revision field and comma
    if (bytes > maxFrameBytes) return Math.max(1, i)
  }
  return 50
}

function read(action, payload) {
  if (action === 'list') {
    const { query = '', page = 1, pageSize = 25 } = payload
    if (typeof query !== 'string' || !Number.isSafeInteger(page) || page < 1 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1) return invalid
    const size = Math.min(pageSize, pageLimit ??= safePageSize())
    const term = query.trim().toLowerCase()
    const matched = term ? entries.filter(e =>
      [e.title, ...e.aliases, e.meaning, e.example].some(text => text.toLowerCase().includes(term))) : entries
    const start = (page - 1) * size
    return { ok: true, data: {
      total: entries.length, filtered: matched.length, page, pageSize: size,
      items: matched.slice(start, start + size).map(e => ({ ...e, revision: revision(e) })),
    } }
  }
  if (action === 'test') {
    const { text, sc = false } = payload
    if (typeof text !== 'string' || text.length > 512 || typeof sc !== 'boolean') return invalid
    const query = queryText(text, sc)
    return { ok: true, data: { query, autoHits: lookup(query, false), explicitHits: lookup(query, true) } }
  }
  return invalid
}

function normalizeEntry(entry) {
  if (!record(entry) || ![entry.title, entry.meaning, entry.example].every(s => typeof s === 'string') ||
      (entry.matchTitle !== undefined && typeof entry.matchTitle !== 'boolean') ||
      !Array.isArray(entry.aliases) || !entry.aliases.every(s => typeof s === 'string')) throw new Error('词条格式错误')
  const normalized = {
    title: entry.title.trim(), ...(entry.matchTitle === false ? { matchTitle: false } : {}),
    aliases: entry.aliases.map(s => s.trim()), meaning: entry.meaning.trim(), example: entry.example.trim(),
  }
  // The next edit has to fit the HTTP limit with the escaped title and revision.
  const payload = { originalTitle: normalized.title, revision: '0'.repeat(64), entry: normalized }
  if (Buffer.byteLength(JSON.stringify({ id: pluginId, action: 'upsert', payload })) > maxAdminBytes)
    throw new Error('词条过大，请缩短别名或减少别名数量，确保后续可编辑。')
  return normalized
}

async function retryBusy(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      await delay(20 * 2 ** attempt)
    }
  }
}

async function replaceFile(content) {
  const temp = join(dataDir, 'entries.' + randomUUID() + '.tmp')
  const handle = await open(temp, 'wx')
  let renamed = false
  try {
    await handle.writeFile(content).finally(() => handle.close())
    return await retryBusy(async () => {
      // A writer outside the plugin may change the file during a retry delay.
      if (await readUserFile() !== version)
        return { ok: false, code: 'version_conflict', error: '词库已被修改，请重启插件，重新核对后再编辑。' }
      await rename(temp, file)
      renamed = true
    })
  } finally {
    if (!renamed)
      await retryBusy(() => rm(temp, { force: true })).catch(err => console.error('清理词库临时文件失败', err))
  }
}

async function save(nextEntries) {
  if (!file) return { ok: false, code: 'read_only', error: '未指定插件数据目录，内置词库只读。' }
  await mkdir(dataDir, { recursive: true })
  // A custom runtime or a junction must not turn the plugin directory into its own data directory.
  const [data, source] = await Promise.all([dataDir, import.meta.dirname].map(dir => stat(dir, { bigint: true })))
  const sameDirectory = data.ino !== 0n && source.ino !== 0n
    ? data.dev === source.dev && data.ino === source.ino
    : relative(await realpath(dataDir), await realpath(import.meta.dirname)) === ''
  if (sameDirectory)
    return { ok: false, code: 'read_only', error: '插件目录与数据目录重合，请使用独立的运行目录。' }
  const lock = join(dataDir, 'entries.lock')
  let handle
  try {
    handle = await open(lock, lockFlags)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return { ok: false, code: 'write_busy', error: '词库正在写入，请稍后重试。如一直失败，请检查运行目录的 entries.lock。' }
  }
  try {
    await handle.writeFile(String(process.pid))
    const content = JSON.stringify(nextEntries, null, 2) + '\n'
    const conflict = await replaceFile(content)
    if (conflict) return conflict
    version = content
  } finally {
    await handle.close().catch(error => console.error('关闭词库写锁失败', error))
    // After delete-on-close another writer may already own the same path.
    if (!temporaryLock)
      await retryBusy(() => rm(lock, { force: true })).catch(error => console.error('释放词库写锁失败', error))
  }
}

async function write(action, payload) {
  const nextEntries = entries.slice()
  let entry, nextLookup
  try {
    if (action === 'upsert') {
      const { originalTitle } = payload
      if (originalTitle !== undefined && typeof originalTitle !== 'string') return invalid
      const index = originalTitle === undefined ? entries.length : entries.findIndex(e => e.title === originalTitle)
      if (index < 0) return { ok: false, code: 'not_found', error: '未找到原词条' }
      if (originalTitle !== undefined && payload.revision !== revision(entries[index])) return stale
      entry = normalizeEntry(payload.entry)
      nextEntries[index] = entry
    } else {
      if (typeof payload.title !== 'string') return invalid
      const index = entries.findIndex(e => e.title === payload.title)
      if (index < 0) return { ok: false, code: 'not_found', error: '未找到词条' }
      if (payload.revision !== revision(entries[index])) return stale
      if (entries.length <= 1) return { ok: false, code: 'last_entry', error: '词库至少需要保留一条词条' }
      nextEntries.splice(index, 1)
    }
    nextLookup = buildLookup(nextEntries)
  } catch (err) {
    return { ok: false, code: 'invalid_entry', error: err.message }
  }
  try {
    const conflict = await save(nextEntries)
    if (conflict) return conflict
  } catch (err) {
    console.error('保存词库失败', err)
    return { ok: false, code: 'save_failed', error: '保存失败，请检查词库目录的写入权限和插件日志。' }
  }
  entries = nextEntries
  lookup = nextLookup
  pageLimit = undefined
  return { ok: true, data: { total: entries.length, ...(entry ? { entry } : {}) } }
}

function admin({ requestId, action, payload = {} }) {
  const reply = result => {
    const frame = { type: 'admin.result', requestId, ...result }
    let line = JSON.stringify(frame)
    if (action === 'test' && result.ok && Buffer.byteLength(line) > maxFrameBytes) {
      // Match previews need both hit lists. Only list supplies entries for editing.
      const preview = ({ title, meaning, example, matchTitle }) =>
        ({ title, meaning, example, matchTitle, aliases: [], aliasesOmitted: true })
      const { query, autoHits, explicitHits } = result.data
      frame.data = { query, autoHits: autoHits.map(preview), explicitHits: explicitHits.map(preview) }
      line = JSON.stringify(frame)
    }
    if (Buffer.byteLength(line) <= maxFrameBytes) process.stdout.write(line + '\n')
    else send({ type: 'admin.result', requestId, ok: false, code: 'too_large', error: '结果过大，请缩小查询范围。' })
  }
  if (!grants.has('admin.provide') || !adminActions.has(action))
    return reply({ ok: false, code: 'forbidden', error: '未授权该操作' })
  if (!record(payload)) return reply(invalid)
  if (action === 'upsert' || action === 'delete') {
    // Serialize the entire read-modify-write without blocking live requests on disk I/O.
    if (pendingWrites >= maxWrites)
      return reply({ ok: false, code: 'write_busy', error: '词库写入队列已满，请稍后重试。' })
    pendingWrites++
    writes = writes.then(() => write(action, payload)).then(reply)
      .catch(err => console.error('管理写入队列异常', err))
      .finally(() => { pendingWrites-- })
  } else reply(read(action, payload))
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const frame = JSON.parse(line)
  const { type, requestId } = frame
  if (type === 'hello' && frame.apiVersion === 1) {
    pluginId = frame.id
    grants = new Set(frame.granted)
    tools = new Set(frame.tools)
    adminActions = new Set(frame.adminActions)
    send({ type: 'ready', apiVersion: 1 })
  } else if (type === 'admin.call') {
    admin(frame)
  } else if (type === 'context.request' && grants.has('context.provide')) {
    const sc = frame.tags.includes('sc')
    const query = queryText(frame.text, sc)
    const hits = sc || frame.tags.includes('chat') ? lookup(query) : []
    send({ type: 'context.result', requestId, entries: hits.map(e => e.title + '｜' + e.meaning) })
  } else if (type === 'tool.call' && grants.has('tool.provide') && tools.has(frame.name)) {
    const [hit] = lookup(frame.arguments.query, true)
    const text = hit ? (frame.name === 'example' ? hit.example : hit.meaning) : '本地词库没有匹配项'
    send({ type: 'tool.result', requestId, text })
  }
}
await writes
