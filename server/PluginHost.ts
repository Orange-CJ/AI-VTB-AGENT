import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Payload, ServerPayloads, WorldEvent } from '../contracts/index'
import { isPluginAdminInfo, pluginApiVersion, pluginCapabilities, pluginFeatureActions, pluginIdentifierPattern, pluginIdPattern } from '../contracts/plugin'
import type {
  PluginAction, PluginAdminInfo, PluginAdminResult, PluginCapability, PluginChat, PluginEvent, PluginHostFrame, PluginSnapshot,
  PluginStageEvent, PluginStageFrame, PluginStatus, PluginTool,
} from '../contracts/plugin'
import { writeJsonAtomic, type Config } from './config'
import { decodePluginChat, rewriteChat } from './DanmakuClient'
import { PluginRPC } from './PluginRPC'
import { manifestTools, type ModelTool } from './PluginTools'
import { WorkerProcess } from './WorkerProcess'
import { normalizeEventId, sanitizeChildEnv } from './types'

const maxStageQueue = 32
const maxReplyQueue = 64
const maxRestarts = 3

interface PluginDefinition {
  id: string
  root: string
  entry: string
  interpreter: string
  granted: PluginCapability[]
  tools?: PluginTool[]
  builtinInput?: 'voice' | 'vision'
  builtinTools?: PluginTool[]
  admin?: PluginAdminInfo
}

type AdminCallResult =
  | { status: 'closed' | 'unknown' | 'forbidden' | 'not_ready' | 'busy' | 'timeout' }
  | { status: 'ok'; reply: PluginAdminResult }

function object(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
}

function capabilities(raw: unknown): PluginCapability[] {
  if (!Array.isArray(raw) || !raw.every(value => pluginCapabilities.some(capability => capability === value)))
    throw new Error('invalid plugin capabilities')
  return [...new Set<PluginCapability>(raw)]
}

function manifestAdmin(raw: unknown, allow: unknown): PluginAdminInfo {
  if (!isPluginAdminInfo(raw)) throw new Error('invalid plugin admin definition')
  const { ui, actions } = raw
  if (allow !== undefined && (!Array.isArray(allow) || !allow.length || new Set(allow).size !== allow.length ||
      !allow.every(action => actions.includes(action)))) throw new Error('invalid adminActions allowlist')
  return { ...(ui ? { ui } : {}), actions: allow === undefined ? actions : actions.filter(action => allow.includes(action)) }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''))
}

// Keep native paths and JSON fragments in kernel logs only.
function configError(error: unknown): string {
  if (error instanceof SyntaxError) return 'JSON 格式错误'
  if (object(error) && typeof error.code === 'string') {
    const file = typeof error.path === 'string' ? basename(error.path) : '配置文件'
    return `${file} · ${error.code}`
  }
  return error instanceof Error && !/[\\/]/.test(error.message) ? error.message.slice(0, 256) : '插件配置无效'
}

function workerError(reason: string): string {
  if (reason.startsWith('invalid JSONL:')) return '插件输出的 JSONL 格式错误'
  if (reason.startsWith('Error: spawn ')) return '无法启动插件 · ' + (reason.match(/\bE[A-Z0-9]+$/)?.[0] ?? 'spawn')
  if (reason.startsWith('worker protocol/IO:')) reason = reason.slice('worker protocol/IO:'.length).trim()
  return /[\\/]/.test(reason) ? '插件进程异常，请查看内核日志' : reason
}

function stateStem(path: string): string {
  return 'plugins-' + createHash('sha256').update(path).digest('hex').slice(0, 16)
}

async function readOptOuts(runtime: string, stem: string): Promise<string[] | null> {
  const file = stem + '.json'
  let state: unknown
  try {
    state = await readJson(resolve(runtime, file))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.error('plugin.preferences', file, String(error))
    throw new Error(`无法读取 ${file} · ${configError(error)}`)
  }
  if (!object(state) || !Array.isArray(state.disabled) ||
      !state.disabled.every(id => typeof id === 'string' && pluginIdPattern.test(id)))
    throw new Error(`invalid disabled list in ${file}`)
  return state.disabled
}

export async function loadPluginConfig(
  path: string, options: { onError?: (index: number, error: unknown) => void } = {},
): Promise<PluginDefinition[]> {
  return parsePluginConfig(dirname(path), await readJson(path), options.onError)
}

async function parsePluginConfig(
  directory: string, config: unknown, onError?: (index: number, error: unknown) => void,
): Promise<PluginDefinition[]> {
  if (!object(config) || !Array.isArray(config.plugins)) throw new Error('plugin config requires a plugins array')
  const definitions = new Map<string, PluginDefinition>()
  for (const [index, item] of (config.plugins as unknown[]).entries()) {
    try {
      if (!object(item) || typeof item.manifest !== 'string')
        throw new Error('plugin config requires a manifest path')
      if (Object.keys(item).some(key => !['manifest', 'grant', 'interpreter', 'tools', 'adminActions'].includes(key)))
        throw new Error('unknown plugin config field')
      const manifestFile = item.manifest.trim()
      if (!manifestFile) throw new Error('plugin config requires a manifest path')
      const { interpreter = process.execPath } = item
      if (typeof interpreter !== 'string') throw new Error('invalid plugin interpreter')
      const command = interpreter.trim()
      if (!command) throw new Error('invalid plugin interpreter')
      const manifestPath = await realpath(resolve(directory, manifestFile))
      const manifest = await readJson(manifestPath)
      if (!object(manifest) || typeof manifest.id !== 'string' || !pluginIdPattern.test(manifest.id) ||
          manifest.apiVersion !== pluginApiVersion || typeof manifest.entry !== 'string')
        throw new Error('invalid V1 plugin manifest')
      const entryPath = manifest.entry.trim()
      if (!entryPath || isAbsolute(entryPath)) throw new Error('invalid V1 plugin manifest')
      const { id } = manifest
      if (definitions.has(id)) throw new Error(`duplicate plugin id ${id}`)
      const requested = capabilities(manifest.permissions)
      const granted = capabilities(item.grant)
      if (!granted.every(capability => requested.includes(capability))) throw new Error('plugin grant exceeds manifest')
      const root = dirname(manifestPath)
      const entry = await realpath(resolve(root, entryPath))
      const localEntry = relative(root, entry)
      if (isAbsolute(localEntry) || localEntry === '..' || localEntry.startsWith(`..${sep}`) || !(await stat(entry)).isFile())
        throw new Error('plugin entry must be a file inside the plugin directory')
      if (item.tools !== undefined && !granted.includes('tool.provide'))
        throw new Error('tool allowlist requires tool.provide')
      if (item.adminActions !== undefined && !granted.includes('admin.provide'))
        throw new Error('adminActions allowlist requires admin.provide')
      const tools = granted.includes('tool.provide') ? manifestTools(id, manifest.tools, item.tools) : undefined
      const admin = granted.includes('admin.provide') ? manifestAdmin(manifest.admin, item.adminActions) : undefined
      definitions.set(id, {
        id, root, entry, interpreter: command, granted, ...(tools ? { tools } : {}), ...(admin ? { admin } : {}),
      })
    } catch (error) {
      console.error(`plugin.config[${index}]`, String(error))
      onError?.(index, error)
    }
  }
  return [...definitions.values()]
}

const wikiId = 'meme-wiki'
const builtinStem = 'plugins-builtin'
const inputStems = new Map([['voice-input', 'plugins-voice'], ['vision-input', 'plugins-vision']])
const projectRoot = fileURLToPath(new URL('..', import.meta.url))

function pluginPython(python = 'python'): string {
  return /[\\/]/.test(python) ? resolve(projectRoot, python) : python
}

async function loadBuiltinInput(kind: 'voice' | 'vision', runtime: string, disabled: Set<string>, python: string): Promise<PluginDefinition> {
  const root = await realpath(projectRoot)
  const id = kind + '-input'
  const [input] = await parsePluginConfig(root, { plugins: [{
    manifest: `plugins/${id}/plugin.json`, interpreter: pluginPython(python),
    grant: kind === 'voice' ? ['context.provide', 'chat.publish', 'admin.provide'] : ['context.provide', 'admin.provide'],
    adminActions: kind === 'voice' ? ['status', 'begin', 'pulse', 'finish', 'cancel'] : ['status', 'windows', 'begin', 'stop'],
  }] }, (_, error) => { throw error })
  if (input.id !== id || relative(root, input.entry) !== ['plugins', id, 'index.py'].join(sep))
    throw new Error(`内置插件 ${id} 入口无效`)
  disabled.add(id)
  const file = inputStems.get(id) + '.json'
  try {
    const state = await readJson(resolve(runtime, file))
    if (!object(state) || typeof state.enabled !== 'boolean') throw new Error(`invalid settings in ${file}`)
    if (state.enabled) disabled.delete(id)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { ...input, builtinInput: kind }
}

async function loadBuiltinWiki(runtime: string, disabled: Set<string>): Promise<PluginDefinition> {
  // Pin the entry and permission ceiling in the host. Never discover scripts or read a user launch list here.
  const root = await realpath(projectRoot)
  const [wiki] = await parsePluginConfig(root, { plugins: [{
    manifest: 'plugins/meme-wiki/plugin.json',
    grant: ['context.provide', 'tool.provide', 'admin.provide'],
    tools: ['lookup', 'example'], adminActions: ['list', 'test', 'upsert', 'delete'],
  }] }, (_, error) => { throw error })
  if (wiki.id !== wikiId || !wiki.tools || relative(root, wiki.entry) !== ['plugins', wikiId, 'index.mjs'].join(sep))
    throw new Error('内置梗百科入口无效')
  const file = builtinStem + '.json'
  let state: unknown
  try {
    state = await readJson(resolve(runtime, file))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    state = { enabled: false, context: true, tools: false }
  }
  if (!object(state) || typeof state.enabled !== 'boolean' || typeof state.context !== 'boolean' ||
      typeof state.tools !== 'boolean') throw new Error(`invalid settings in ${file}`)
  if (!state.enabled) disabled.add(wikiId)
  wiki.builtinTools = wiki.tools
  if (!state.context) wiki.granted = wiki.granted.filter(g => g !== 'context.provide')
  if (!state.tools) {
    wiki.granted = wiki.granted.filter(g => g !== 'tool.provide')
    wiki.tools = undefined
  }
  return wiki
}

const supervisorError = '无法启动 Windows 插件监督进程，请检查内核 Python 配置'
async function supervisorPython(options: PluginHostOptions): Promise<string | undefined> {
  try {
    // A venv redirector can retain copies of the pipes after shutdown.
    const { stdout } = await promisify(execFile)(pluginPython(options.python),
      ['-I', '-S', '-c', 'import sys;sys.stdout.buffer.write(sys._base_executable.encode("utf-8"))'],
      { windowsHide: true, timeout: 3000, env: sanitizeChildEnv() })
    if (!isAbsolute(stdout)) throw new Error('invalid plugin supervisor interpreter')
    return stdout
  } catch (error) {
    options.count('plugin.supervisor.failed')
    console.error('plugin.supervisor', String(error))
    return undefined
  }
}

function projectStage(event: Payload<ServerPayloads>): PluginStageEvent | null {
  switch (event.type) {
    case 'control':
      return { type: 'caption', turnId: event.id, emotion: event.emotion_tag, text: event.text_chunk }
    case 'playback_start':
      return { type: 'playback_start', turnId: event.id, at: event.ts, emotion: event.emotion }
    case 'speech_end':
      return { type: 'playback_end', turnId: event.id, at: event.ts }
    case 'BARGE_IN':
    case 'speak_done':
      return { type: 'turn_end', turnId: String(event.id) }
    default:
      return null
  }
}

interface PluginRun {
  worker: WorkerProcess
  rpc: PluginRPC
  eventQueue: PluginHostFrame[]
  handshake: NodeJS.Timeout | null
  stability: NodeJS.Timeout | null
  ready: boolean
  eof: boolean
  audioReadySent: boolean
  pendingVoicePlayback?: boolean
  pendingVisionPause?: boolean
  voiceStartPending?: boolean
  stageQueue: PluginStageFrame[]
  replyQueue: PluginHostFrame[]
  writing: boolean
}

interface PluginInstance extends PluginDefinition {
  run: PluginRun | null
  stopping: Promise<void>
  restart: NodeJS.Timeout | null
  restarts: number
  failed: boolean
  events: PluginStatus['events']
  context: NonNullable<PluginStatus['context']>
}

interface PluginPreferences {
  name: string
  errors: string[]
  disabled: Set<string>
  save: (disabled: string[], granted: PluginCapability[], id: string) => Promise<void>
}

interface PluginHostOptions {
  astraEnabled?: boolean
  python?: string
  getToolBlock?: () => PluginStatus['toolBlock']
  onChat: (id: string, chat: PluginChat) => 'invalid_chat' | 'replay_read_only' | null
  getStagePlayback: () => Payload<ServerPayloads, 'control' | 'playback_start'>[]
  isAudioReady: () => boolean
  count: (name: string) => void
  sample?: (name: string, ms: number) => void
  writeTimeoutMs?: number
  restartResetMs?: number
}

export class PluginHost {
  private visionRevision = 0
  private visionPaused = true
  private readonly plugins: PluginInstance[]
  private started = false
  private closed = false
  private seq = 0
  private pending: { id: string; done: Promise<void> } | null = null

  static async load(path: string | undefined, runtime: string, options: PluginHostOptions): Promise<PluginHost> {
    const errors: string[] = []
    const disabled = new Set<string>()
    let definitions: PluginDefinition[] = []
    if (path === undefined) {
      for (const [name, load] of [
        [wikiId, () => loadBuiltinWiki(runtime, disabled)],
        ['voice-input', () => loadBuiltinInput('voice', runtime, disabled, options.python ?? 'python')],
        ['vision-input', () => loadBuiltinInput('vision', runtime, disabled, options.python ?? 'python')],
      ] as const) {
        try {
          definitions.push(await load())
        } catch (error) {
          options.count('plugin.config.failed')
          console.error('plugin.builtin', name, String(error))
          errors.push(name + ' · ' + configError(error))
        }
      }
      return PluginHost.prepare(definitions, runtime, options, {
        name: '内置插件', errors, disabled,
        save: (ids, granted, id) => {
          const stem = inputStems.get(id) ?? builtinStem
          const enabled = !ids.includes(id)
          return writeJsonAtomic(runtime, stem + '.json', stem, stem !== builtinStem ? { enabled } : {
            enabled, context: granted.includes('context.provide'), tools: granted.includes('tool.provide'),
          }, 'plugin.temp_cleanup')
        },
      })
    }
    const absolute = resolve(path)
    let stem = ''
    const save = (ids: string[]) => writeJsonAtomic(runtime, stem + '.json', stem, { disabled: ids }, 'plugin.temp_cleanup')
    try {
      const physical = await realpath(absolute)
      const canonical = process.platform === 'win32' ? physical.toLowerCase() : physical
      stem = stateStem(canonical)
      const entries = await loadPluginConfig(physical, {
        onError(index, error) {
          options.count('plugin.config.failed')
          errors.push(`第 ${index + 1} 项 · ${configError(error)}`)
        },
      })
      const current = await readOptOuts(runtime, stem)
      if (current) {
        for (const id of current) disabled.add(id)
      } else {
        // Only import legacy keys attributable to this file. The new file wins on subsequent starts.
        const legacy = new Set([stateStem(absolute), stateStem(physical)])
        legacy.delete(stem)
        let found = false
        for (const key of legacy) {
          const ids = await readOptOuts(runtime, key)
          if (!ids) continue
          found = true
          for (const id of ids) disabled.add(id)
        }
        if (found) await save([...disabled])
        else {
          const files = await readdir(runtime).catch(error => {
            if (error.code === 'ENOENT') return []
            throw error
          })
          if (files.some(name => /^plugins-[0-9a-f]{16}\.json$/.test(name)))
            console.warn('plugin.preferences: 未匹配本清单的停用记录，其他清单记录已保留。请核对启用状态。')
        }
      }
      definitions = entries
    } catch (error) {
      // Never silently re-enable all plugins on a corrupt preferences file.
      options.count('plugin.config.failed')
      console.error('plugin.config', String(error))
      errors.push(configError(error))
    }
    return PluginHost.prepare(definitions, runtime, options, { name: basename(path), errors, disabled, save })
  }

  private static async prepare(
    definitions: PluginDefinition[], runtime: string, options: PluginHostOptions, preferences: PluginPreferences,
  ) {
    let jobPython: string | undefined
    if (process.platform === 'win32' && definitions.some(p => !(p.builtinTools || p.builtinInput) || !preferences.disabled.has(p.id))) {
      jobPython = await supervisorPython(options)
      if (!jobPython) {
        preferences.errors.push(supervisorError)
        definitions = []
      }
    }
    return new PluginHost(definitions, options, preferences, resolve(runtime, 'plugins'), jobPython)
  }

  private constructor(
    definitions: PluginDefinition[], private readonly options: PluginHostOptions,
    private readonly preferences: PluginPreferences,
    private readonly dataRoot: string,
    private jobPython?: string,
  ) {
    this.plugins = definitions.map(definition => ({
      ...definition, run: null, stopping: Promise.resolve(), restart: null, restarts: 0, failed: false, events: [],
      context: { hits: 0, misses: 0, timeouts: 0 },
    }))
  }

  status(): PluginSnapshot {
    const toolBlock = this.options.getToolBlock?.()
    return {
      config: this.preferences.name, errors: this.preferences.errors, busy: this.pending?.id ?? null,
      plugins: this.plugins.map(p => ({
        id: p.id, enabled: !this.preferences.disabled.has(p.id), granted: p.granted.slice(),
        ...(p.builtinTools ? { builtin: true as const, ...(toolBlock ? { toolBlock } : {}) } : {}),
        ...(p.builtinInput ? { builtin: true as const } : {}),
        state: p.run ? (p.run.ready ? 'ready' : p.run.eof ? 'stopped' : 'starting') : p.restart ? 'retrying' : p.failed ? 'failed' : 'stopped',
        ...(p.tools ? { tools: p.tools.map(tool => tool.name) } : {}),
        ...(p.admin ? { admin: { ...(p.admin.ui ? { ui: p.admin.ui } : {}), actions: p.admin.actions.slice() } } : {}),
        ...(p.granted.includes('context.provide') ? { context: { ...p.context } } : {}),
        pid: p.run && !p.run.eof ? p.run.worker.pid : null, restarts: p.restarts, events: p.events.slice(),
      })),
    }
  }

  private record(plugin: PluginInstance, message: string): void {
    plugin.events.unshift({ at: Date.now(), message: message.slice(0, 256) })
    if (plugin.events.length > 8) plugin.events.pop()
  }

  // Internal read only. Never grant this action to operator RPC or model tools.
  async gameFrames(pair: boolean, signal: AbortSignal) {
    const plugin = this.plugins.find(p => p.builtinInput === 'vision')
    const run = plugin?.run
    if (!this.options.astraEnabled || this.closed || !plugin || !run?.ready) return null
    const revision = this.visionRevision
    const started = performance.now()
    const result = await run.rpc.request({ type: 'admin.call', action: 'astraFrames', payload: pair }, signal)
    if (result?.type !== 'admin.result' || !result.ok || !object(result.data)) return null
    const { images, scene, age } = result.data
    if (typeof scene !== 'string' || !/^[a-f0-9]{32}-\d+$/.test(scene) ||
        typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0 ||
        !Array.isArray(images) || !images.length || images.length > (pair ? 2 : 1) ||
        images.some(s => typeof s !== 'string' || s.length > 600000 || !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(s))) return null
    const valid = () => !this.closed && !signal.aborted && plugin.run === run && run.ready &&
      revision === this.visionRevision && performance.now() - started + age < 750
    return valid() ? { images, scene, valid } : null
  }

  async adminCall(id: string, action: string, payload?: unknown, signal?: AbortSignal): Promise<AdminCallResult> {
    if (this.closed) return { status: 'closed' }
    const plugin = this.plugins.find(p => p.id === id)
    if (!plugin) return { status: 'unknown' }
    if (!plugin.admin?.actions.includes(action)) return { status: 'forbidden' }
    const { run } = plugin
    if (!run?.ready || this.pending?.id === id) return { status: 'not_ready' }
    if (plugin.builtinInput === 'vision' && (action === 'begin' || action === 'stop')) {
      if (action === 'begin' && object(payload) && payload.backend === 'astra' && !this.options.astraEnabled)
        return { status: 'ok', reply: { ok: false, error: '请先启用实验性 Astra 并配置模型和独立登录目录。' } }
      this.visionRevision++
    }
    const result = await run.rpc.request({ type: 'admin.call', action, payload }, signal)
    if (this.closed) return { status: 'closed' }
    if (result?.type === 'admin.busy') return { status: 'busy' }
    if (result?.type !== 'admin.result' || plugin.run !== run || !run.ready) return { status: 'timeout' }
    const { type, ...reply } = result
    if (plugin.builtinInput === 'vision' && action === 'status' && reply.ok) {
      const backends = this.options.astraEnabled ? ['cpu', 'gpu', 'astra'] : ['cpu', 'gpu']
      return { status: 'ok', reply: { ok: true, data: { session: reply.data, backends } } }
    }
    return { status: 'ok', reply }
  }

  async control(id: string, action: PluginAction): Promise<'ok' | 'unknown' | 'busy' | 'disabled' | 'closed' | 'forbidden'> {
    if (this.closed) return 'closed'
    const plugin = this.plugins.find(p => p.id === id)
    if (!plugin) return 'unknown'
    // One writer for the shared preferences file, including requests from other operator sessions.
    if (this.pending) return 'busy'
    const disabled = this.preferences.disabled.has(id)
    if (action === 'disable' && disabled || action === 'enable' && !disabled) return 'ok'
    const feature = pluginFeatureActions.find(value => value === action)
    if (feature && !plugin.builtinTools) return 'forbidden'
    if (!feature && disabled && action !== 'enable') return 'disabled'
    const done = feature ? this.setFeature(plugin, feature) : this.apply(plugin, action)
    this.pending = { id, done }
    try {
      await done
      return this.closed ? 'closed' : 'ok'
    } finally {
      this.pending = null
    }
  }

  private async setFeature(plugin: PluginInstance, action: typeof pluginFeatureActions[number]): Promise<void> {
    const capability = action === 'enableTools' || action === 'disableTools' ? 'tool.provide' : 'context.provide'
    const enable = action === 'enableTools' || action === 'enableContext'
    if (plugin.granted.includes(capability) === enable) return
    const granted: PluginCapability[] = enable ? [...plugin.granted, capability] : plugin.granted.filter(g => g !== capability)
    await this.preferences.save([...this.preferences.disabled], granted, plugin.id)
    plugin.granted = granted
    plugin.tools = granted.includes('tool.provide') ? plugin.builtinTools : undefined
    // Grants travel in hello. Retire the old RPC generation, but never wake a stopped plugin.
    if (plugin.run || plugin.restart) await this.apply(plugin, 'restart')
  }

  private async apply(plugin: PluginInstance, action: PluginAction): Promise<void> {
    if (action === 'enable' || action === 'disable') {
      const prefs = this.preferences
      const next = new Set(prefs.disabled)
      if (action === 'enable') {
        if (process.platform === 'win32' && !this.jobPython) {
          this.jobPython = await supervisorPython(this.options)
          if (!this.jobPython) {
            this.record(plugin, supervisorError)
            throw new Error(supervisorError)
          }
          if (this.closed) return
        }
        next.delete(plugin.id)
      } else next.add(plugin.id)
      // Commit first so a failed save leaves both the current run and next startup unchanged.
      await prefs.save([...next], plugin.granted, plugin.id)
      prefs.disabled = next
    }
    if (this.closed || (action === 'start' && plugin.run && !plugin.run.eof)) return
    await this.stop(plugin)
    if (this.closed) return
    plugin.restarts = 0
    plugin.failed = false
    if (action === 'stop' || action === 'disable') {
      this.record(plugin, action === 'stop' ? '已停止本次运行' : '已停用')
      return
    }
    this.launch(plugin)
  }

  start(): void {
    // Boot once. Later starts go through the serialized operator controls.
    if (this.closed || this.started) return
    this.started = true
    for (const plugin of this.plugins) {
      if (this.pending?.id === plugin.id || plugin.run || plugin.restart || this.preferences.disabled.has(plugin.id)) continue
      this.launch(plugin)
    }
  }

  private launch(plugin: PluginInstance): void {
    this.record(plugin, '正在启动')
    const worker = new WorkerProcess(
      plugin.interpreter, [plugin.entry],
      raw => this.receive(plugin, run, raw),
      reason => this.fail(plugin, run, reason),
      { VTUBER_PLUGIN_DATA_DIR: resolve(this.dataRoot, plugin.id) }, {
        cwd: plugin.root, maxFrameBytes: plugin.builtinInput === 'vision' && this.options.astraEnabled
          ? 1250000 : plugin.granted.includes('admin.provide') ? 65536 : 8192,
        writeTimeoutMs: this.options.writeTimeoutMs ?? 3000,
        pluginJobPython: this.jobPython,
        stderrMaxBytesPerSec: 65536,
      },
    )
    const run: PluginRun = {
      worker, handshake: null, stability: null, ready: false, eof: false, audioReadySent: false,
      stageQueue: [], replyQueue: [], eventQueue: [], writing: false,
      rpc: new PluginRPC(
        () => void this.flushWrites(plugin, run),
        name => {
          if (name === 'context.request.timeout') plugin.context.timeouts++
          this.options.count(`plugin.${plugin.id}.${name}`)
        },
        (name, ms) => this.options.sample?.(`plugin.${plugin.id}.${name}.ms`, ms),
      ),
    }
    plugin.run = run
    try {
      worker.start()
      void worker.stdoutDrained.then(() => {
        if (plugin.run !== run) return
        run.ready = false
        run.eof = true
        run.rpc.close()
        // Windows can deliver EOF just before the exit event. Prefer the actual exit code.
        setTimeout(() => this.fail(plugin, run, 'worker stdout closed'), 100).unref()
      })
    } catch (error) {
      this.fail(plugin, run, String(error))
      return
    }
    run.handshake = setTimeout(() => this.fail(plugin, run, 'handshake timeout'), 3000)
    const hello: PluginHostFrame = { type: 'hello', apiVersion: pluginApiVersion, id: plugin.id, granted: plugin.granted }
    if (plugin.tools) hello.tools = plugin.tools.map(tool => tool.name)
    if (plugin.admin) hello.adminActions = plugin.admin.actions
    run.replyQueue.push(hello)
    void this.flushWrites(plugin, run)
  }

  private async receive(plugin: PluginInstance, run: PluginRun, raw: unknown): Promise<void> {
    if (this.closed || plugin.run !== run) return
    if (!object(raw)) throw new Error('invalid plugin frame')
    if (raw.type === 'ready') {
      if (raw.apiVersion !== pluginApiVersion) throw new Error('invalid plugin API version')
      if (run.ready) throw new Error('duplicate plugin ready')
      clearTimeout(run.handshake!)
      run.handshake = null
      run.ready = true
      this.record(plugin, '握手成功')
      run.stability = setTimeout(() => {
        plugin.restarts = 0
        run.stability = null
      }, this.options.restartResetMs ?? 30_000).unref()
      console.error(`plugin.${plugin.id} ready`)
      if (plugin.granted.includes('stage.read')) run.stageQueue.push(this.snapshot())
      if (plugin.builtinInput === 'vision') run.pendingVisionPause = this.visionPaused
      if (plugin.builtinInput === 'voice')
        run.pendingVoicePlayback = this.options.getStagePlayback().some(event => event.type === 'playback_start')
      if (this.options.isAudioReady()) this.notifyAudioReady(plugin, run)
      void this.flushWrites(plugin, run)
      return
    }
    if (!run.ready) throw new Error('plugin handshake incomplete')
    const { requestId } = raw
    if (typeof requestId !== 'string' || !pluginIdentifierPattern.test(requestId))
      throw new Error('invalid V1 plugin frame')
    if (raw.type === 'event.result' || raw.type === 'context.result' || raw.type === 'tool.result' || raw.type === 'admin.result') {
      run.rpc.receive(requestId, raw)
      return
    }
    if (raw.type !== 'chat.publish') throw new Error('invalid V1 plugin frame')
    if (run.replyQueue.length >= maxReplyQueue) {
      this.fail(plugin, run, 'reply queue overflow')
      return
    }
    let error: 'forbidden' | 'invalid_chat' | 'replay_read_only' | null = 'forbidden'
    if (plugin.granted.includes('chat.publish')) {
      const chat = decodePluginChat(raw)
      error = chat === null ? 'invalid_chat' : this.options.onChat(plugin.id, chat)
    }
    const reply: PluginHostFrame = error === null
      ? { type: 'chat.result', requestId, ok: true }
      : { type: 'chat.result', requestId, ok: false, error }
    run.replyQueue.push(reply)
    void this.flushWrites(plugin, run)
  }

  // Observers and filters see the same original input. The scheduler owns arrival order.
  beforeEvent(
    input: WorldEvent, config: Pick<Config, 'mentions' | 'keywords'>, replay = false, signal?: AbortSignal,
  ): Promise<WorldEvent | null> | undefined {
    if (this.closed) return
    const { source, id, ts, nickname, text, tags, intensity } = input
    // A Web SC may use an upstream token as its fallback business ID.
    const publicId = tags.includes('sc') ? createHash('sha256').update(id).digest('hex') : normalizeEventId(id)
    const event: PluginEvent = { source: source.slice(0, 64), id: publicId, ts, nickname, text, tags, intensity }
    const filters = []
    for (const plugin of this.plugins) {
      const { run, granted } = plugin
      if (!run?.ready) continue
      if (granted.includes('event.read') && source !== 'plugin:' + plugin.id) {
        if (run.eventQueue.length >= 64) this.options.count(`plugin.${plugin.id}.event.overflow`)
        else {
          run.eventQueue.push({ type: 'event.received', event })
          void this.flushWrites(plugin, run)
        }
      }
      if (!replay && granted.includes('event.filter')) {
        filters.push(run.rpc.request({ type: 'event.filter', event }, signal).then(result => ({ id: plugin.id, result })))
      }
    }
    if (!filters.length) return
    return Promise.all(filters).then(results => {
      if (signal?.aborted) return null
      let replacement: WorldEvent | null = null
      let dropped = false
      for (const { id, result } of results) {
        if (result?.type !== 'event.result') continue
        if (result.action === 'drop') dropped = true
        if (result.action === 'replace') {
          const rewritten = rewriteChat(input, result.text, config)
          if (!rewritten) this.options.count('plugin.' + id + '.event.filter.ignored')
          replacement ??= rewritten
        }
      }
      if (dropped) {
        this.options.count('drop.plugin_filter')
        return null
      }
      return replacement ?? input
    })
  }

  async references(input: WorldEvent, signal: AbortSignal): Promise<string[] | undefined> {
    const lookups = []
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (!run?.ready || !plugin.granted.includes('context.provide')) continue
      // Both input plugins read only their short-lived caches, without viewer data.
      if (plugin.builtinInput === 'voice' && input.source === 'plugin:' + plugin.id) continue
      lookups.push(run.rpc.request({ type: 'context.request', text: plugin.builtinInput ? '' : input.text,
        tags: plugin.builtinInput ? [] : input.tags }, signal)
        .then(result => {
          if (result?.type !== 'context.result' || plugin.run !== run) return []
          if (result.entries.length) plugin.context.hits++
          else plugin.context.misses++
          this.options.count(`plugin.${plugin.id}.context.${result.entries.length ? 'hit' : 'miss'}`)
          return plugin.builtinInput ? { kind: plugin.builtinInput, text: result.entries[0] ?? '' } : result.entries
        }))
    }
    if (!lookups.length) return undefined
    const entries: string[] = []
    let voice = '', vision = ''
    for (const result of await Promise.all(lookups)) {
      if (Array.isArray(result)) entries.push(...result)
      else if (result.kind === 'voice') voice = result.text
      else vision = result.text
    }
    if (vision) {
      const screen = Array.from(vision).slice(0, 70)
      const prefix = voice ? Array.from(voice).slice(0, 159 - screen.length).join('') + '｜' : ''
      entries.splice(2, 0, prefix + screen.join(''))
    } else if (voice) entries.push(voice)
    return [...new Set(entries)].slice(0, 3)
  }

  pauseVision(active: boolean): void {
    this.visionPaused = active
    const plugin = this.plugins.find(p => p.builtinInput === 'vision')
    if (!plugin?.run?.ready) return
    plugin.run.pendingVisionPause = active
    void this.flushWrites(plugin, plugin.run)
  }

  modelTools(): ModelTool[] {
    const tools: ModelTool[] = []
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (!run?.ready || !plugin.tools) continue
      for (const tool of plugin.tools) {
        tools.push({
          ...tool, name: plugin.id + '__' + tool.name,
          invoke: async (args, signal) => {
            if (plugin.run !== run || !run.ready || this.closed) return null
            const reply = await run.rpc.request({ type: 'tool.call', name: tool.name, arguments: args }, signal)
            return reply?.type === 'tool.result' ? reply.text : null
          },
        })
        if (tools.length === 16) return tools
      }
    }
    return tools
  }

  publishStage = (source: Payload<ServerPayloads>): void => {
    if (this.closed) return
    if (source.type === 'health' && this.options.isAudioReady()) {
      for (const plugin of this.plugins) {
        const { run } = plugin
        if (run !== null && run.ready) this.notifyAudioReady(plugin, run)
      }
    }
    const event = projectStage(source)
    if (event === null) return
    const frame: PluginStageFrame = { type: 'stage.event', seq: ++this.seq, event }
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (run === null || !run.ready) continue
      if (plugin.builtinInput === 'voice' && event.type !== 'caption') {
        // Preserve a brief start even if playback ends before a blocked write completes.
        if (run.pendingVoicePlayback) run.voiceStartPending = true
        run.pendingVoicePlayback = event.type === 'playback_start'
        void this.flushWrites(plugin, run)
      }
      if (!plugin.granted.includes('stage.read')) continue
      if (run.stageQueue.length === maxStageQueue) {
        run.stageQueue.length = 0
        run.stageQueue.push(this.snapshot())
        this.options.count(`plugin.${plugin.id}.stage_resync`)
      } else run.stageQueue.push(frame)
      void this.flushWrites(plugin, run)
    }
  }

  private notifyAudioReady(plugin: PluginInstance, run: PluginRun): void {
    if (run.audioReadySent || !plugin.granted.includes('chat.publish')) return
    run.audioReadySent = true
    run.replyQueue.push({ type: 'chat.audio_ready' })
    void this.flushWrites(plugin, run)
  }

  private snapshot(): PluginStageFrame {
    const events = this.options.getStagePlayback().map(projectStage).filter(event => event !== null)
    return { type: 'stage.snapshot', seq: this.seq, events }
  }

  private async flushWrites(plugin: PluginInstance, run: PluginRun): Promise<void> {
    if (run.writing) return
    run.writing = true
    try {
      while (plugin.run === run) {
        if (run.pendingVisionPause !== undefined) {
          const active = run.pendingVisionPause
          run.pendingVisionPause = undefined
          await run.worker.send({ type: 'vision.pause', active })
          continue
        }
        // Playback gates must reach the voice worker before a queued push-to-talk release.
        if (run.pendingVoicePlayback !== undefined) {
          const active = run.voiceStartPending || run.pendingVoicePlayback
          run.voiceStartPending = false
          if (active === run.pendingVoicePlayback) run.pendingVoicePlayback = undefined
          await run.worker.send({ type: 'voice.playback', active })
          continue
        }
        const frame = run.rpc.next() ?? run.stageQueue.shift() ?? run.replyQueue.shift() ?? run.eventQueue.shift()
        if (frame === undefined) break
        await run.worker.send(frame)
      }
    } catch (error) {
      this.fail(plugin, run, String(error))
    } finally {
      run.writing = false
    }
  }

  private fail(plugin: PluginInstance, run: PluginRun, reason: string): void {
    if (plugin.run !== run) return
    this.options.count(`plugin.${plugin.id}.failed`)
    const stopping = this.stop(plugin)
    const stopped = stopping.catch(error => {
      console.error('plugin.stop', plugin.id, String(error))
      if (plugin.stopping === stopping) {
        if (plugin.restart !== null) clearTimeout(plugin.restart)
        plugin.restart = null
        plugin.failed = true
        this.record(plugin, '停止失败，已取消自动重启')
      }
    })
    if (plugin.restarts === maxRestarts) {
      plugin.failed = true
      this.record(plugin, '重试已耗尽 · ' + workerError(reason))
      console.error(`plugin.${plugin.id} stopped after ${maxRestarts} restarts`, reason)
      return
    }
    this.record(plugin, '启动或运行失败 · ' + workerError(reason))
    console.error(`plugin.${plugin.id} failed`, reason)
    const delay = 500 * 2 ** plugin.restarts++
    const restart = setTimeout(() => {
      void stopped.then(() => {
        if (this.closed || plugin.restart !== restart) return
        plugin.restart = null
        this.launch(plugin)
      }).catch(error => console.error('plugin.restart', plugin.id, String(error)))
    }, delay)
    plugin.restart = restart
  }

  private stop(plugin: PluginInstance): Promise<void> {
    if (plugin.restart !== null) clearTimeout(plugin.restart)
    plugin.restart = null
    const { run } = plugin
    if (run === null) return plugin.stopping
    plugin.run = null
    if (run.handshake !== null) clearTimeout(run.handshake)
    if (run.stability !== null) clearTimeout(run.stability)
    run.stageQueue.length = 0
    run.replyQueue.length = 0
    run.eventQueue.length = 0
    run.rpc.close()
    plugin.stopping = run.worker.close()
    return plugin.stopping
  }

  async close(): Promise<void> {
    this.closed = true
    // The managed kernel exits explicitly. A failed preference write must not cut off worker shutdown.
    const results = await Promise.allSettled([this.pending?.done, ...this.plugins.map(plugin => this.stop(plugin))])
    const errors = results.filter(item => item.status === 'rejected').map(item => item.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'plugin shutdown failed')
  }
}
