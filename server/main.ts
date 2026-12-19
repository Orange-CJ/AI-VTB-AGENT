import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { LiveDanmakuSource, Settings, StageSync, WorldEvent } from '../contracts/index'
import {
  loadDotEnv,
  loadConfig,
  resolveRuntimeDirectory,
  acquireRuntimeLock,
  readPersistedSettings,
  saveSettings,
  defaults,
  generateToken,
  writeTokenFile,
  saveMemory,
  loadMemory,
  writeStageReady,
} from './config'
import { parseLaunchArgs, portableDataDir } from './config-source.mjs'
import { modelAssetRoots, validateModelAssets } from './modelAssets'
import { decodeControl, decodeStageState, StandaloneWSServer } from './StandaloneWSServer'
import { Metrics } from './Metrics'
import { kernelGraceMs, shutdownMs } from '../contracts/shutdown.mjs'
import { ContextManager } from './ContextManager'
import { MemoryWriter } from './MemoryWriter'
import { makeSummarizer } from './LLMStreamWorker'
import { makeLlmEndpoint, llmApiKey, llmToolsEnabled } from './LlmEndpoint'
import { CosyEngine } from './CosyEngine'
import { DeviceSink } from './DeviceSink'
import { Window } from './Window'
import { normalizePluginChat, Recorder } from './DanmakuClient'
import { DanmakuInputManager } from './DanmakuInputManager'
import { BliveChatHostManager, resolveBliveChatExecutable } from './BliveChatHostManager'
import { AuditSession } from './AuditSession'
import { TurnCoordinator } from './TurnCoordinator'
import { Astra } from './Astra'
import { loadAstraControl } from './AstraControl'
import { PluginHost } from './PluginHost'
import { ExternalEvents, externalTokens } from './ExternalEvents'

const { options, explicitPort, danmakuSource, speed } = parseLaunchArgs(process.argv.slice(2))
const demoEnabled = options.has('--demo')
const managed = options.has('--managed')
const dev = options.has('--dev')
const manifest = options.get('--manifest')
const runtimeDir = options.get('--runtime-dir')
const inputPath = options.get('--input')
const replay = inputPath === undefined ? null : { path: inputPath, speed }
const recordPath = options.get('--record')
const pluginsConfig = options.get('--plugins-config')
process.chdir(fileURLToPath(new URL('..', import.meta.url)))

const shutdown = new AbortController()
let starting = true
let closing = false
let stdin: ReturnType<typeof createInterface> | null = null
function onSignal(): void {
  if (closing || shutdown.signal.aborted) process.exit(1)
  void close()
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)

if (demoEnabled || managed) {
  stdin = createInterface({ input: process.stdin })
  stdin.on('line', line => {
    if (line.trim() === 'stop') {
      void close()
    }
  })
  if (managed) {
    stdin.on('close', () => {
      void close()
    })
  }
}

const metrics = new Metrics()

const modelRoots = modelAssetRoots(dev)
await loadDotEnv()
const eventTokens = replay === null ? externalTokens(process.env.VTUBER_EVENT_TOKENS) : new Map<string, Buffer>()
const config = await loadConfig(options.get('--config'), explicitPort)
if (manifest) {
  const { verifyRuntime } = await import('./acceptanceManifest')
  const check = await verifyRuntime(manifest, config.ttsExecutable)
  if (!check.matched) throw new Error('运行文件与清单不符 ' + [...check.missing, ...check.changed, ...check.extra].join(', '))
  console.log(JSON.stringify({ type: 'runtime.verified', sha256: check.sha256, count: check.count }))
}
const runtimeDirectory = await resolveRuntimeDirectory(runtimeDir, replay === null ? undefined : config.room)
const runtimeLock = await acquireRuntimeLock(runtimeDirectory)
const blivechatConfigPath = options.get('--blivechat-config') ?? (config.blivechatConfig?.trim() || null)
const savedMemory = await loadMemory(runtimeDirectory)
if (savedMemory.corrupted) metrics.setFaultSource('config_io', 'memory_load')

const llmKey = llmApiKey(config)
if (!llmKey) metrics.faults.add('llm_http')

let initialSettings: Settings = defaults(config)
let settingsMigrated = false
try {
  const loaded = await readPersistedSettings(runtimeDirectory, initialSettings, decodeControl)
  initialSettings = loaded.settings
  settingsMigrated = loaded.migrated
} catch (error) {
  metrics.setFaultSource('config_io', 'settings_load')
  console.error('settings.load', String(error))
}

if (config.modelUrl) {
  const check = await validateModelAssets(config.modelUrl, modelRoots)
  if (!check.ok) {
    console.error('config.model_invalid', config.modelUrl, check.reason)
    config.modelUrl = ''
  }
}
let initialStageState: StageSync = {}
try {
  const disk = JSON.parse(await readFile(`${runtimeDirectory}/stage-state.json`, 'utf8'))
  initialStageState = decodeStageState(disk, config.modelUrl)
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    metrics.setFaultSource('config_io', 'stage_state_load')
    console.error('stage-state.load', String(error))
  }
}
if (initialStageState.modelUrl) {
  const check = await validateModelAssets(initialStageState.modelUrl, modelRoots)
  if (!check.ok) {
    console.error('stage-state.model_invalid', initialStageState.modelUrl, check.reason)
    if (initialStageState.calibration?.modelId !== config.modelUrl) {
      delete initialStageState.calibration
    }
    delete initialStageState.viewport
    delete initialStageState.modelUrl
  }
}

const voices = [config.voiceId, ...(config.cosyVoices ?? []).map(voice => voice.id)]
if (!voices.includes(initialSettings.voice)) initialSettings.voice = config.voiceId

const token = generateToken()
const attachToken = generateToken()
const llmEndpoint = makeLlmEndpoint(config)

const audit = new AuditSession(options.has('--demo-audit'), runtimeDirectory)
const memory = new MemoryWriter(state => saveMemory(state, runtimeDirectory), metrics)

const summarize = llmKey ? makeSummarizer(llmKey, llmEndpoint, () => coordinator.currentSettings, shutdown.signal) : null
const context = new ContextManager(summarize, memory.schedule, {
  enabled: initialSettings.viewerProfilesEnabled ?? config.viewerProfilesEnabled,
  ttlDays: config.viewerProfileTtlDays,
  persistHistory: true,
}, shutdown.signal, dirty => hub?.publish({ type: 'memory_dirty', ...dirty }, 'operator'))

const tts = new CosyEngine(config, metrics, event => audit.observe('tts', event))

const device = new DeviceSink(
  config,
  metrics,
  (event, audience) => coordinator.emit(event, audience),
  event => audit.observe('device', event),
  audit.renderTapPath,
  {
    onWorkerReady: (pid, count) => audit.onDeviceWorkerReady(pid, count),
    onSameEmotionStart: (id, index, ts) => coordinator.notePlayback(id, ts, index),
  }
)

let desiredSource: LiveDanmakuSource = 'web'
let allowPersistedFallback = false
if (danmakuSource !== undefined) {
  desiredSource = danmakuSource
} else if (initialSettings.danmakuSource !== undefined) {
  desiredSource = initialSettings.danmakuSource
  allowPersistedFallback = true
} else if (config.danmakuSource !== undefined) {
  desiredSource = config.danmakuSource
}

let recorder: Recorder | null = null
let window!: Window
let hub: StandaloneWSServer | null = null
const acceptEvent = (event: WorldEvent): void => {
  if (!shutdown.signal.aborted) window.accept(event)
}
const blivechatHost = new BliveChatHostManager({
  executablePath: resolveBliveChatExecutable(config.blivechatExecutable, blivechatConfigPath),
  port: config.blivechatPort,
  runtimeDirectory,
  onStatusChange: status => hub?.updateBlivechatHost(status),
})
const inputManager = new DanmakuInputManager({
  config,
  metrics,
  observe: audit.observe,
  get recorder() { return recorder },
  onEvent: acceptEvent,
  onRevoke: ids => {
    coordinator.revokeEvents(ids)
    void memory.force()
  },
  blivechatConfigPath,
  replay,
})
metrics.readDanmakuState = () => inputManager.state

const astraControl = replay === null ? await loadAstraControl(runtimeDirectory, !!llmKey, process.env, {
  signal: shutdown.signal, publish: () => coordinator.publishOperatorStatus(),
}) : undefined
const astraConfig = astraControl?.config
const pluginHost = replay !== null && pluginsConfig === undefined ? null : await PluginHost.load(pluginsConfig, runtimeDirectory, {
  astraEnabled: !!astraConfig,
  python: config.python,
  getToolBlock: () => {
    if (!llmKey) return 'no-key'
    if (astraConfig) return 'profile'
    if (llmToolsEnabled(llmEndpoint, coordinator.currentSettings.thinking)) return undefined
    return llmToolsEnabled(llmEndpoint, 'disabled') ? 'thinking' : 'profile'
  },
  onChat: (id, chat) => {
    if (replay !== null) return 'replay_read_only'
    const event = normalizePluginChat(chat, id, Date.now(), config)
    if (event === null) return 'invalid_chat'
    acceptEvent(event)
    return null
  },
  getStagePlayback: () => hub!.stagePlaybackSnapshot(),
  isAudioReady: () => tts.ready && device.ready,
  count: name => metrics.count(name),
  sample: (name, ms) => metrics.sample(name, ms),
})

if (pluginHost) tts.onGpuBusy = busy => pluginHost.pauseVision(busy)
const astra = astraConfig && pluginHost ? new Astra(astraConfig, (pair, signal) => pluginHost.gameFrames(pair, signal),
  name => metrics.count(name), state => {
    if (state === 'ready' || state === 'fallback' || state === 'quota') coordinator.providerChanged()
    else coordinator.publishOperatorStatus()
  }) : undefined

const coordinator: TurnCoordinator = new TurnCoordinator({
  replyProvider: astra,
  getAstraStatus: astraControl && (() => astraControl.status(astra)),
  controlAstra: astraControl && (frame => astraControl.control(
    frame, astra, coordinator.currentSettings.persona, coordinator.operatorStatus.busy)),
  config,
  getLlmKey: () => llmKey,
  runtimeDirectory,
  metrics,
  context,
  plugins: replay === null ? pluginHost : null,
  flushMemory: memory.flush,
  tts,
  device,
  voices,
  initialSettings,
  initialStageState,
  shutdownSignal: shutdown.signal,
  observe: audit.observe,
  auditDirectory: audit.directory,
  validateModelUrl: url => validateModelAssets(url, modelRoots),
  switchDanmakuSource: replay !== null ? undefined : source => inputManager.switchTo(source),
  controlBlivechatHost:
    replay !== null
      ? undefined
      : async action => {
          if (action === 'start') {
            const outcome = await blivechatHost.start()
            if (outcome === 'external') return `检测到已有 BliveChat 正在运行（${blivechatHost.baseUrl}）`
            if (outcome === 'already_running') return `BliveChat 已在运行（${blivechatHost.baseUrl}）`
            return `已启动 BliveChat（${blivechatHost.baseUrl}），可在页面填写身份码`
          }
          const outcome = await blivechatHost.stop()
          return outcome === 'already_stopped' ? 'BliveChat 当前未运行' : '已停止 BliveChat 进程树'
        },
})

// Built-ins never subscribe to raw viewer events.
const eventPlugins = pluginsConfig === undefined ? null : pluginHost
window = new Window(
  metrics, coordinator.schedule, coordinator.canTriggerFiller, context.isEventRevoked,
  eventPlugins ? (event, signal) => eventPlugins.beforeEvent(event, config, replay !== null, signal) : undefined,
)
const ttsLabel = 'CosyVoice3 GGUF · 24k→48k FIR'
hub = new StandaloneWSServer({
  settings: initialSettings,
  token,
  metrics,
  onCommand: coordinator.handleCommand,
  voices,
  modelUrl: config.modelUrl,
  demo: demoEnabled ? coordinator.handleDemo : null,
  stageState: initialStageState,
  llmModel: astraConfig && astra ? astraConfig.model + ' low / 备用 ' + config.llmModel : config.llmModel,
  onStageReady: () => writeStageReady(runtimeDirectory),
  getMemoryDirty: () => context.getDirtyPayload(),
  getOperatorStatus: () => coordinator.operatorStatus,
  pluginHost,
  externalEvents: eventTokens.size ? new ExternalEvents(eventTokens, config, acceptEvent) : null,
  getDiagnostics: () => {
    const source = inputManager.source
    const drops = Object.fromEntries([...metrics.counters].filter(([name]) =>
      name.startsWith('drop.') || name === 'bili.dropped' || name === 'input.delivery_failed' ||
      name === 'input.blivechat_backpressure' || name === 'queue.discarded_inputs'))
    return {
      llm: coordinator.llmState,
      tts: { ready: tts.ready, pid: tts.pid, restarts: tts.restarts },
      device: {
        ready: device.ready, pid: device.pid, bufferedMs: device.bufferedMs,
        underruns: metrics.counters.get('audio.underrun') ?? 0,
      },
      input: { source, state: inputManager.state, pending: coordinator.pendingCount, drops },
      memory: memory.status,
    }
  },
  ttsLabel,
  desktopToken: attachToken,
  dev,
  blivechatAvailable: inputManager.blivechatAvailable,
  blivechatHost: blivechatHost.status,
  onStageEvent: pluginHost?.publishStage,
})
coordinator.attach(hub, window)

async function close(): Promise<void> {
  if (closing) return
  if (starting) {
    shutdown.abort()
    return
  }
  closing = true
  const started = performance.now()
  const graceMs = kernelGraceMs(audit.directory !== null)
  const phasesMs: Record<string, number> = {}
  const pending = new Set<string>()
  const report = (type: 'kernel.stopping' | 'kernel.stopped') => {
    console.log(JSON.stringify({
      type, elapsedMs: Math.round(performance.now() - started), graceMs, phasesMs,
      ...(type === 'kernel.stopped' ? { exitCode: process.exitCode ?? 0 } : { pending: [...pending] }),
    }))
  }
  // Leave a trace of unfinished phases before the parent may force termination.
  const warning = setTimeout(() => report('kernel.stopping'), graceMs - shutdownMs.finalWrites).unref()
  memory.beginShutdown()
  hub?.beginShutdown()
  if (stdin !== null) {
    stdin.close()
    process.stdin.pause()
  }
  const clean = async (name: string, action: () => Promise<unknown>) => {
    const start = performance.now()
    pending.add(name)
    try {
      await action()
    } catch (error) {
      console.error(`${name}.shutdown`, String(error))
      process.exitCode = 1
    } finally {
      phasesMs[name] = Math.round(performance.now() - start)
      pending.delete(name)
    }
  }
  try {
    shutdown.abort()
    window.close()
    coordinator.close()
    const activeHub = hub
    const drained = activeHub === null ? Promise.resolve() : clean('hub.drain', () => activeHub.drainControlWrites())
    const pluginsClosed = pluginHost === null ? Promise.resolve() : drained.then(() => clean('plugins', () => pluginHost.close()))
    const blivechatClosed = clean('blivechat', () => blivechatHost.close())
    const input = drained.then(async () => {
      await clean('input', () => inputManager.close())
      const activeRecorder = recorder
      if (activeRecorder !== null) await clean('recorder', () => activeRecorder.close())
    })
    await clean('turn', () => coordinator.waitForActiveTurn(shutdownMs.turn))
    await clean('memory.force', () => memory.force())
    await Promise.all([
      clean('tts', () => tts.close()),
      clean('device', () => device.close()),
      blivechatClosed,
      input,
      pluginsClosed,
      astra && clean('astra', () => astra.close()),
    ])
    if (activeHub !== null) await clean('hub', () => activeHub.closeTransport())
    await clean('audit', () => audit.close())
  } finally {
    await clean('memory.drain', async () => {
      if (!await memory.drain()) process.exitCode = 1
    })
    runtimeLock.close()
    clearTimeout(warning)
    report('kernel.stopped')
  }
  if (managed) process.exit(process.exitCode ?? 0)
}

try {
  const signal = shutdown.signal
  signal.throwIfAborted()
  hub.setTokensReady(false)
  await hub.listen(config.port)
  signal.throwIfAborted()
  // Reserve the port before creating audit/recording files or replacing shared settings and credentials.
  await audit.open()
  signal.throwIfAborted()
  if (settingsMigrated && coordinator.currentSettings.revision === initialSettings.revision) {
    await saveSettings(coordinator.currentSettings, runtimeDirectory).then(
      () => metrics.clearFaultSource('config_io', 'settings_load'),
      error => console.error('settings.migrate', String(error))
    )
  }
  signal.throwIfAborted()
  context.importState(savedMemory.state, { autoDrain: false })
  if (recordPath !== undefined) recorder = new Recorder(recordPath, metrics)
  const activeDanmakuSource = await inputManager.start(desiredSource, allowPersistedFallback)
  signal.throwIfAborted()
  await writeTokenFile(runtimeDirectory, 'operator-token', token)
  signal.throwIfAborted()
  await writeTokenFile(runtimeDirectory, 'desktop-token', attachToken)
  signal.throwIfAborted()
  void blivechatHost.refreshProbe()
  context.resumePendingSummary()
  hub.setTokensReady(true)
  // The optional audio package may be absent. Don't restart a missing interpreter forever.
  if (portableDataDir && config.python === '.venv/Scripts/python.exe' && !existsSync(config.python)) {
    metrics.faults.add('device_down')
    console.error('device.disabled', '未安装便携版 Python 音频包，安装后重启 CueTori。')
  } else device.start()
  void astra?.warm(coordinator.currentSettings.persona)
  void tts.start().catch(error => {
    metrics.setFaultSource('config_io', 'tts_start')
    console.error('tts.start', String(error))
  })
  coordinator.resetIdleTimer()

  console.log(
    JSON.stringify({
      type: 'kernel.ready',
      danmakuSource: activeDanmakuSource,
      url: `http://127.0.0.1:${config.port}`,
      operator: `http://127.0.0.1:${config.port}/operator?mode=operator${runtimeDir === undefined ? `#${token}` : ''}`,
      health: metrics.health(),
      tts: 'CosyVoice3 GGUF / native 24000 mono -> 48000 mono',
    })
  )
  if (pluginHost !== null) pluginHost.start()
} catch (error) {
  if (error !== shutdown.signal.reason) {
    console.error('kernel.start', error)
    process.exitCode = 1
    shutdown.abort()
  }
} finally {
  starting = false
  if (shutdown.signal.aborted) await close()
}
