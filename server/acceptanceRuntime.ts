import { execFile } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { AuditSession } from './AuditSession'
import { ContextManager } from './ContextManager'
import { CosyEngine, sha256File } from './CosyEngine'
import { DeviceSink } from './DeviceSink'
import { makeSummarizer, type LlmEndpoint } from './LLMStreamWorker'
import { makeLlmEndpoint, llmApiKey, llmKeyEnv } from './LlmEndpoint'
import { MemoryWriter } from './MemoryWriter'
import { Metrics } from './Metrics'
import { TurnCoordinator } from './TurnCoordinator'
import { Window } from './Window'
import { defaults, loadConfig, saveMemory, ttsWorkerPath, type Config } from './config'
import { validateModelAssets } from './modelAssets'
import { sanitizeChildEnv } from './types'
import type { AcceptanceReport } from './acceptance'
import { cosyLibraries, verifyLoadedWorker, verifyRuntime } from './acceptanceManifest'

// GGML matches backend names case-insensitively. The worker reports the original CLI spelling.
export const cudaBackendPattern = /^CUDA(0|[1-9]\d*)$/iu

export interface HardwareOptions {
  manifest?: string
  configPath?: string | null
  outPath?: string | null
  voice?: string | null
  live?: boolean
}

export interface HardwareRun {
  requestBudget?: LlmEndpoint['budget']
  manifest?: Awaited<ReturnType<typeof verifyRuntime>>
  config: Config
  voice: string
  root: string
  signal: AbortSignal
  llm: 'local-sse' | 'configured-local' | 'configured-remote'
}

// Classify literal loopbacks for reporting only. This must not broaden the HTTP allowance in loadConfig.
const loopbacks = new BlockList()
loopbacks.addSubnet('127.0.0.0', 8)
loopbacks.addAddress('::1', 'ipv6')

export function isLoopbackEndpoint(url: string): boolean {
  const host = new URL(url).hostname.replace(/\.$/u, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ip = host.startsWith('[') ? host.slice(1, -1) : host
  const family = isIP(ip)
  return family !== 0 && loopbacks.check(ip, family === 6 ? 'ipv6' : 'ipv4')
}

async function readPrefix(path: string, length: number) {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await file.read(buffer)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

function hasWindowsHeader(image: Buffer, dll: boolean) {
  // IMAGE_DOS_HEADER.e_lfanew points to the PE signature and the 20-byte COFF header.
  if (image.length < 64 || image.toString('latin1', 0, 2) !== 'MZ') return false
  const pe = image.readUInt32LE(60)
  if (pe < 64 || pe + 24 > image.length || image.readUInt32LE(pe) !== 0x4550) return false
  const flags = image.readUInt16LE(pe + 22)
  return Boolean(flags & 0x0002) && Boolean(flags & 0x2000) === dll
}

async function checkWindowsWorker(config: Config, issues: string[]) {
  // Use the child process PATH, including CosyEngine's library fallback for standalone candidates.
  const path = ttsWorkerPath(config, resolve('build/cosy-native/bin'))
  const search = ['.', ...path.split(delimiter).map(dir => dir.replace(/^"|"$/gu, ''))]
  const locate = async (dirs: string[], names: string[]) => {
    let inaccessible: unknown
    for (const dir of dirs) for (const name of names) {
      const file = resolve(dir, name)
      try {
        const info = await stat(file)
        if (info.isFile()) return { file, size: info.size }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') inaccessible ??= error
      }
    }
    if (inaccessible) throw inaccessible
  }
  const exe = config.ttsExecutable
  const explicit = /[\\/]/u.test(exe)
  if (explicit) search.unshift(dirname(resolve(exe)))
  // Hardware checks use literal paths. For bare commands libuv tries a dotted name before .com and .exe.
  const names = explicit || /\.[^\\/]+$/u.test(exe) ? [exe] : []
  if (!explicit) names.push(exe + '.com', exe + '.exe')
  let cuda = /^CUDA/iu.test(config.cosyBackend)
  for (const name of ['ttsExecutable', ...cosyLibraries]) {
    if (name === 'ggml-cuda.dll' && !cuda) continue
    const worker = name === 'ttsExecutable'
    try {
      const found = worker ? await locate(explicit ? ['.'] : search, names) : await locate(search, [name])
      if (!found) {
        issues.push(worker ? '找不到 ttsExecutable ' + exe : '在 Worker 目录和运行时搜索路径缺少 ' + name)
        continue
      }
      if (worker && !explicit) search.unshift(dirname(found.file))
      const image = await readPrefix(found.file, Math.min(found.size, 1024 * 1024))
      if (!hasWindowsHeader(image, !worker)) issues.push(name + ' 文件头无效或类型不符。' + found.file)
      else if (worker && (!image.includes('cosyvoice.dll') || !image.includes('promptPath')))
        issues.push('ttsExecutable ' + found.file + ' 未识别到 Cosy Worker 的 DLL 和协议标记，请核对程序')
      // A CUDA build may link the CUDA backend even with CPU selected.
      if (name === 'ggml.dll' && image.includes('ggml-cuda.dll')) cuda = true
    } catch (error) {
      issues.push(name + ' 无法检查。' + String(error))
    }
  }
}

function hasGgufHeader(header: Buffer, size: number, model: boolean) {
  // The pinned loader requires GGUF v3. A prompt needs feat, embedding, tokens and text.
  if (header.length !== 24 || header.toString('latin1', 0, 4) !== 'GGUF' || header.readUInt32LE(4) !== 3) return false
  const tensors = header.readBigInt64LE(8)
  const metadata = header.readBigInt64LE(16)
  // Minimum bytes per tensor descriptor and metadata entry, excluding names and tensor data.
  return tensors >= (model ? 1n : 4n) && metadata >= (model ? 1n : 0n) &&
    tensors * 24n + metadata * 13n <= BigInt(size - 24)
}

async function checkAssets(config: Config, voice: string, loopback: boolean, doctor?: { stage?: boolean }) {
  const issues: string[] = []
  const requireFile = async (path: string, hint: string) => {
    try {
      const file = await stat(path)
      if (file.isFile()) return file
      issues.push(path + ' 不是文件。' + hint)
    } catch (error) {
      issues.push(path + ' 无法访问 (' + (error as NodeJS.ErrnoException).code + ')。' + hint)
    }
    return null
  }
  const requireGguf = async (path: string, hint: string, model = false) => {
    const file = await requireFile(path, hint)
    if (!file) return false
    if (doctor) {
      try {
        if (!hasGgufHeader(await readPrefix(path, 24), file.size, model))
          issues.push(path + ' 的 Cosy GGUF v3 文件头无效。' + hint)
      } catch (error) {
        issues.push(path + ' 的 GGUF 文件头读取失败。' + hint + ' ' + String(error))
      }
    }
    return true
  }
  const profile = config.cosyVoices?.find(v => v.id === voice)
  if (voice !== config.voiceId && !profile) issues.push('音色不在配置中，请核对 --voice')
  if (loopback) {
    if (process.platform !== 'win32') issues.push('进程回环需要 Windows WASAPI')
    else await requireFile('build/process-loopback.exe', '运行 tools/build-loopback.ps1')
  }
  if (doctor && process.platform === 'win32') {
    try {
      await checkWindowsWorker(config, issues)
    } catch (error) {
      issues.push('检查 ttsExecutable 和配套 DLL 失败。' + String(error))
    }
  } else if (/[\\/]/u.test(config.ttsExecutable))
    await requireFile(config.ttsExecutable, '核对 ttsExecutable 或运行 tools/build-cosy-worker.ps1')
  const modelAvailable = await requireGguf(config.ttsModel, '核对 ttsModel 和对应的 ttsSha256', true)
  await requireGguf(config.cosyPrompt, '核对基础参考音频 cosyPrompt')
  if (profile) {
    await requireGguf(profile.prompt, '核对 ' + voice + ' 的参考音频')
    for (const [emotion, ref] of Object.entries(profile.emotions ?? {}))
      await requireGguf(ref.prompt, '核对 ' + voice + ' 的 ' + emotion + ' 参考音频')
  }
  if (doctor?.stage) {
    await requireFile('web/dist/index.html', '运行 npm run build')
    await requireFile('web/dist/live2dcubismcore.min.js', '运行 tools/prepare-assets.mjs 后重新构建')
    const result = await validateModelAssets(config.modelUrl)
    if (!result.ok) issues.push('modelUrl ' + result.reason + '，请部署模型并重新构建')
  }
  return { issues, modelAvailable }
}

export async function runDoctor(options: { configPath: string; voice?: string; loopback?: boolean; stage?: boolean; manifest?: string }): Promise<AcceptanceReport> {
  const exec = promisify(execFile)
  const child = { windowsHide: true, timeout: 10000, env: sanitizeChildEnv() }
  const issues: string[] = []
  const observed: Record<string, unknown> = { node: process.version, issues, manifest: null }
  try {
    await stat(options.configPath)
    const config = await loadConfig(options.configPath)
    const voice = options.voice ?? config.voiceId
    Object.assign(observed, { voice, backend: config.cosyBackend, python: config.python })
    if (options.manifest) {
      const manifest = await verifyRuntime(options.manifest, config.ttsExecutable)
      observed.manifest = manifest
      if (!manifest.matched) throw new Error('运行文件与指定清单不符，已跳过设备和 GPU 探测，详见 manifest')
    }
    const assets = await checkAssets(config, voice, Boolean(options.loopback), options)
    issues.push(...assets.issues)
    if (process.platform !== 'win32' && !/[\\/]/u.test(config.ttsExecutable)) {
      try {
        const env = { ...child.env, PATH: ttsWorkerPath(config, resolve('build/cosy-native/bin')) }
        await exec('which', [config.ttsExecutable], { ...child, env })
      } catch {
        issues.push('找不到 ttsExecutable，请使用可执行文件的完整路径')
      }
    }
    if (assets.modelAvailable) {
      try {
        observed.modelSha256 = await sha256File(config.ttsModel)
        if (observed.modelSha256 !== config.ttsSha256) issues.push('GGUF SHA-256 不匹配，请核对 ttsModel 的版本和 ttsSha256')
      } catch (error) {
        issues.push('GGUF SHA-256 校验失败。' + String(error))
      }
    }
    try {
      const audio = { device: config.device, fillers: config.fillerFiles }
      const { stdout } = await exec(config.python, ['-B', '-X', 'utf8', 'workers/device.py', '--check', JSON.stringify(audio)], child)
      const device = JSON.parse(stdout)
      if (typeof device?.name !== 'string' || !Number.isInteger(device.index) || !(device.max_output_channels > 0))
        throw new Error('无效的输出设备信息')
      observed.device = device
    } catch (error) {
      const detail = String(error).trim().split('\n').at(-1)!
      let pythonIssue: string | undefined
      if (!config.python.trim()) pythonIssue = '未配置 Python 解释器'
      else if ((error as NodeJS.ErrnoException).code === 'ENOENT') pythonIssue = '找不到 Python 解释器'
      else if (detail.startsWith('No Python at ')) pythonIssue = '虚拟环境找不到基础 Python 解释器，请核对 pyvenv.cfg 中的 home'
      else if (/ModuleNotFoundError|ImportError|PortAudio library is unavailable/u.test(detail))
        pythonIssue = '音频依赖不完整，请核对 workers/requirements-audio.txt'
      const venv = '.venv/Scripts/python.exe'
      const hint = pythonIssue && !/[\\/]/u.test(config.python) && existsSync(venv)
        ? '。检测到 ' + venv + '，请核对配置的解释器是否指向该环境' : ''
      const reason = pythonIssue ?? '音频探测失败，请核对 device 和 fillerFiles'
      issues.push('python=' + config.python + ' ' + reason + '。' + detail + hint)
    }
    if (/^CUDA/i.test(config.cosyBackend)) {
      try {
        const { stdout } = await exec('nvidia-smi', ['--query-gpu=index,name,compute_cap', '--format=csv,noheader'], child)
        const gpus = stdout.trim().split(/\r?\n/).filter(line => /^\d+,/u.test(line))
        observed.gpus = gpus
        const ordinal = cudaBackendPattern.exec(config.cosyBackend)
        // The pinned GGML exposes CUDA0..N-1 and can explicitly emulate virtual devices.
        const requested = Number.parseInt(child.env.GGML_CUDA_DEVICES ?? '', 10)
        const count = Math.min(16, requested > 0 ? requested : gpus.length)
        if (!gpus.length || !ordinal || Number(ordinal[1]) >= count)
          issues.push('无法匹配 ' + config.cosyBackend + '，请核对 cosyBackend 和 NVIDIA 设备列表')
      } catch (error) {
        issues.push('无法查询 NVIDIA 设备，请检查驱动和 nvidia-smi。' + String(error))
      }
    }
  } catch (error) {
    issues.push(String(error))
  }
  return {
    case: 'doctor', status: issues.length ? 'FAIL' : 'PASS', observed, evidence: null,
    limit: '仅检查本地文件、文件头、设备格式与 GPU 枚举。Windows 程序标记最多读取前 1 MiB。未加载 Worker 和 DLL、执行推理、播放声音、打开舞台或访问模型服务。',
  }
}

// Same short replies on each run. Never manufacture provider usage or contact a room.
function replayServer(soak: boolean, scripted?: readonly string[]) {
  const replies = scripted ?? (soak ? ['你好呀。', '收到。', '好呀！', '没问题。'] : ['欢迎来到直播间。', '今天的阳光真好。'])
  let cursor = 0
  return createServer((req, res) => {
    req.resume()
    req.once('end', () => {
      const index = cursor++ % replies.length
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '[emotion:happy]' + replies[index] } }] }) + '\n\n')
      const finish = () => res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      if (!soak && !scripted && index === 1) {
        const timer = setTimeout(finish, 1100)
        res.once('close', () => clearTimeout(timer))
      } else finish()
    })
  })
}

export async function withHardware(
  name: 'latency' | 'soak',
  options: HardwareOptions & { replayReplies?: readonly string[] },
  exercise: (run: HardwareRun) => Promise<Pick<AcceptanceReport, 'status' | 'observed' | 'limit'>>
): Promise<AcceptanceReport> {
  const local = options.live ? null : replayServer(name === 'soak', options.replayReplies)
  const abort = new AbortController()
  const stop = () => abort.abort()
  let root: string | null = null
  const unavailable = (reason: string): AcceptanceReport => ({
    case: name, status: 'INCOMPLETE', observed: { reason, root }, limit: reason,
    evidence: options.outPath ?? (root && join(root, 'report.json')),
  })
  try {
    if (!options.live && !options.configPath) return unavailable('离线硬件验收需通过 --config 选择声卡与本机模型')
    // A missing, explicitly supplied config.local.json must not fall back to default audio hardware.
    if (options.configPath != null) await stat(options.configPath)
    const config = await loadConfig(options.configPath ?? undefined)
    if (options.live && !llmApiKey(config)) return unavailable(`在线验收缺少 ${llmKeyEnv(config)}`)
    const manifest = options.manifest ? await verifyRuntime(options.manifest, config.ttsExecutable) : undefined
    if (manifest && !manifest.matched)
      return { ...unavailable('运行文件与指定清单不符'), status: 'FAIL', observed: { manifest } }
    const voice = options.voice ?? config.voiceId
    const { issues } = await checkAssets(config, voice, name === 'latency')
    if (issues.length) return unavailable(issues.join('\n'))
    const parent = resolve(process.env.LIVE2D_ACCEPTANCE_EVIDENCE || 'artifacts/acceptance')
    await mkdir(parent, { recursive: true })
    root = await mkdtemp(join(parent, name + '-'))
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    if (local) {
      local.listen(0, '127.0.0.1')
      await once(local, 'listening')
      const addr = local.address()
      if (!addr || typeof addr === 'string') throw new Error('Cannot start local SSE')
      config.llmUrl = 'http://127.0.0.1:' + addr.port + '/v1/chat/completions'
      config.llmDialect = 'openai'
      config.llmProfile = 'generic'
      delete config.llmKeyEnv
      config.llmModel = 'accept-replay'
    }
    const llm = local ? 'local-sse' : isLoopbackEndpoint(config.llmUrl)
      ? 'configured-local' : 'configured-remote'
    const result = await exercise({ root, config, voice, signal: abort.signal, llm, manifest })
    return { case: name, ...result, observed: { root, voice, llm, manifest: manifest ?? null, ...result.observed }, evidence: options.outPath ?? join(root, 'report.json') }
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error))
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    local?.closeAllConnections()
    local?.close()
  }
}

export async function openBench(run: HardwareRun, name: string, capture: boolean) {
  const { config, voice, signal } = run
  const key = run.llm === 'local-sse' ? 'local-replay' : llmApiKey(config)
  if (!key) throw new Error(`在线验收缺少 ${llmKeyEnv(config)}`)
  const state = join(run.root, name)
  await mkdir(state)
  const metrics = new Metrics()
  const events = new EventEmitter()
  const audit = new AuditSession(capture, state, process.env.LIVE2D_ACCEPTANCE_EVIDENCE ? join(run.root, 'audits') : undefined)
  // Keep full audio and timing evidence. Per-frame meters and credits otherwise
  // exhaust the 32 MiB journal before the last turn of a long latency run.
  const observe = (source: string, event: Record<string, unknown>) => {
    if (!capture && source === 'llm' && event.type === 'content_finished') events.emit('content_finished', event.id)
    if (!capture && source === 'safety' && event.type === 'blocked') events.emit('safety_blocked', event.id)
    if (source === 'hub' && event.type === 'envelope') return
    if (source === 'device' && (event.type === 'envelope' || event.type === 'capacity')) return
    audit.observe(source, event)
  }
  const tts = new CosyEngine(config, metrics, e => audit.observe('tts', e))
  const shutdown = new AbortController()
  let deviceInfo: unknown
  let audioPid = 0
  let launches = 0
  const device = new DeviceSink(config, metrics, (e, audience) => coordinator.emit(e, audience),
    e => {
      if (e.type === 'ready') {
        deviceInfo = e.device
        // On Windows the venv launcher can own a separate Python process that opens the device.
        audioPid = typeof e.audioPid === 'number' && Number.isSafeInteger(e.audioPid) && e.audioPid > 0 ? e.audioPid : 0
      }
      observe('device', e)
    }, audit.renderTapPath, {
      onWorkerReady(pid, count) {
        launches = count
        audit.onDeviceWorkerReady(pid, count)
      },
      onSameEmotionStart: (id, index, ts) => coordinator.notePlayback(id, ts, index),
    })
  const memory = new MemoryWriter(data => saveMemory(data, state), metrics)
  const summarize = run.requestBudget ? null : run.llm === 'local-sse'
    ? async () => '本机语音回放。'
    : makeSummarizer(key, makeLlmEndpoint(config),
      () => coordinator.currentSettings, shutdown.signal)
  const context = new ContextManager(summarize, memory.schedule, {
    enabled: config.viewerProfilesEnabled, ttlDays: config.viewerProfileTtlDays, persistHistory: true,
  }, shutdown.signal)
  const coordinator: TurnCoordinator = new TurnCoordinator({
    config, runtimeDirectory: state, metrics, context, flushMemory: memory.flush,
    getLlmKey: () => key,
    requestBudget: run.requestBudget,
    onProviderUsage: capture ? undefined : usage => events.emit('provider_usage', usage),
    tts, device, voices: [voice], initialSettings: { ...defaults(config), voice },
    initialStageState: {}, shutdownSignal: shutdown.signal, observe, auditDirectory: audit.directory,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller, context.isEventRevoked)
  coordinator.attach({
    publish(event) { events.emit(event.type, event) },
    updateSettings() {}, updateStageState() {},
  }, window)
  const close = async () => {
    memory.beginShutdown()
    shutdown.abort()
    coordinator.close()
    await coordinator.waitForActiveTurn()
    try {
      const [, , saved] = await Promise.all([device.close(), tts.close(), memory.drain()])
      if (!saved) throw new Error('验收记忆保存失败')
    } finally {
      await audit.close()
    }
  }
  try {
    await audit.open()
    await tts.start()
    signal.throwIfAborted()
    device.start()
    const devicePid = device.pid
    const started = performance.now()
    while (true) {
      signal.throwIfAborted()
      if (!tts.pid || tts.restarts > 0) throw new Error('合成进程在启动期间退出或重启，请核对模型和 CUDA')
      if (!device.pid || device.pid !== devicePid || launches > 1)
        throw new Error('声卡进程在启动期间退出或重启，请核对 Python 和声卡')
      if (tts.ready && device.ready) break
      if (performance.now() - started >= 125000)
        throw new Error((tts.ready ? '声卡' : '合成') + '进程就绪超时')
      await delay(40, undefined, { signal })
    }
    const loadedModules = run.manifest
      ? await verifyLoadedWorker(run.manifest, config.ttsExecutable, tts.pid, tts.workerInfo, signal) : undefined
    const info = () => ({
      loadedModules,
      worker: tts.workerInfo, device: deviceInfo, ttsPid: tts.pid, devicePid: device.pid, audioPid,
      ttsRestarts: tts.restarts, deviceRestarts: launches - 1,
      activeUnderruns: metrics.counters.get('audio.underrun') ?? 0,
    })
    return { coordinator, window, events, metrics, audit, info, close }
  } catch (error) {
    await close()
    throw error
  }
}
export type Bench = Awaited<ReturnType<typeof openBench>>
