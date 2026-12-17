import { runFaultsAcceptance, runInspectAcceptance, runLatencyAcceptance, runSoakAcceptance } from '../server/acceptance'
import { parseArgs } from 'node:util'
import { stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { resolveBlivechatPort } from '../server/config-source.mjs'

const [command = '', ...args] = process.argv.slice(2)

function outputPath(value: string | undefined, flag = '--out') {
  if (value !== undefined && !value.trim()) throw new Error(flag + ' requires a non-empty path')
  return value
}

function getFlagValue(name: string): string | null {
  const index = args.indexOf(name)
  if (index === -1) return null
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return value
}

let report
if (command === 'inspect' && args.includes('--extensions')) {
  report = await runInspectAcceptance()
} else if (command === 'doctor') {
  const { values } = parseArgs({ args, options: {
    config: { type: 'string' }, voice: { type: 'string' }, stage: { type: 'boolean' }, loopback: { type: 'boolean' },
    manifest: { type: 'string' },
  } })
  if (!values.config) throw new Error('doctor requires --config')
  const { runDoctor } = await import('../server/acceptanceRuntime')
  report = await runDoctor({ configPath: values.config, voice: values.voice, stage: values.stage, loopback: values.loopback,
    manifest: outputPath(values.manifest, '--manifest') })
} else if (command === 'snapshot') {
  const { values } = parseArgs({ args, options: { out: { type: 'string' } } })
  const out = outputPath(values.out)
  if (!out) throw new Error('snapshot requires --out')
  const { snapshotRuntime } = await import('../server/acceptanceManifest')
  const observed = await snapshotRuntime(out)
  report = { case: 'snapshot', status: 'PASS', observed, evidence: out, limit: '仅生成文件清单，尚未验收' }
} else if (command === 'prepare') {
  const { values } = parseArgs({ args, options: {
    config: { type: 'string' }, device: { type: 'string' }, port: { type: 'string' }, out: { type: 'string' },
  } })
  const out = outputPath(values.out)
  if (!out || !values.config || !/^\d+$/.test(values.device ?? '') || !/^\d+$/.test(values.port ?? ''))
    throw new Error('prepare requires --config, --device, --port and --out')
  const { loadConfig } = await import('../server/config')
  await stat(values.config)
  const source = await loadConfig(values.config)
  const device = Number(values.device)
  const port = Number(values.port)
  if (!Number.isSafeInteger(device) || port < 1 || port > 65535 || port === source.port || port === source.blivechatPort)
    throw new Error('请选择有效声卡编号与独立端口')
  resolveBlivechatPort(undefined, port)
  const endpoint = new URL(source.llmUrl)
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new Error('测试配置不复制带凭据、查询参数或片段的模型地址')
  // Keep the candidate executable relative. Only the shared read-only inputs point outside it.
  const { ttsEngine, ttsSha256, ttsPlaybackMode, ttsBufferMarginMs, ttsLoudnessNormalize, ttsTargetRmsDbfs,
    ttsEmotionGainDb, cosyVoices, cosyBufferSeconds, cosyFirstBufferSeconds, cosyBackend, cosyDiffusionSteps,
    cosyThreads, cosyChunkTokens, voiceId, modelUrl, llmUrl, llmModel, llmDialect, llmProfile, llmKeyEnv } = source
  for (const voice of cosyVoices ?? [])
    for (const ref of [voice, ...Object.values(voice.emotions ?? {})]) ref.prompt = resolve(ref.prompt)
  const config = {
    device, port, room: '', fillerFiles: [], viewerProfilesEnabled: false,
    ttsEngine, ttsSha256, ttsPlaybackMode, ttsBufferMarginMs, ttsLoudnessNormalize, ttsTargetRmsDbfs,
    ttsEmotionGainDb, cosyVoices, cosyBufferSeconds, cosyFirstBufferSeconds, cosyBackend, cosyDiffusionSteps,
    cosyThreads, cosyChunkTokens, voiceId, modelUrl, llmUrl, llmModel, llmDialect, llmProfile, llmKeyEnv,
    ttsModel: resolve(source.ttsModel), cosyPrompt: resolve(source.cosyPrompt),
    python: /[\\/]/u.test(source.python) ? resolve(source.python) : source.python,
    cudaBin: resolve(source.cudaBin || 'dependencies/cuda-12.8/bin'),
  }
  await writeFile(out, JSON.stringify(config, null, 2), { flag: 'wx' })
  report = { case: 'prepare', status: 'PASS', observed: { device, port }, evidence: out, limit: '仅生成隔离配置，请再运行 doctor' }
} else if (command === 'latency') {
  const { values } = parseArgs({ args, options: {
    eligible: { type: 'string' }, cold: { type: 'string' }, out: { type: 'string' }, pilot: { type: 'boolean' },
    config: { type: 'string' }, voice: { type: 'string' }, live: { type: 'boolean' }, loopback: { type: 'boolean' },
    manifest: { type: 'string' },
  } })
  const eligible = Number(values.eligible ?? 200)
  const cold = Number(values.cold ?? 5)
  if (!Number.isSafeInteger(eligible) || eligible < 1) throw new Error('--eligible must be a positive integer')
  if (!Number.isSafeInteger(cold) || cold < 0 || values.cold?.trim() === '')
    throw new Error('--cold must be a non-negative integer')
  report = await runLatencyAcceptance({
    eligible: values.eligible === undefined ? undefined : eligible, cold: values.cold === undefined ? undefined : cold,
    pilot: values.pilot, outPath: outputPath(values.out), configPath: values.config,
    live: values.live, loopback: values.loopback, voice: values.voice, manifest: outputPath(values.manifest, '--manifest'),
  })
} else if (command === 'soak') {
  const { values } = parseArgs({ args, options: {
    input: { type: 'string' }, config: { type: 'string' }, voice: { type: 'string' }, out: { type: 'string' },
    'wall-hours': { type: 'string' }, 'min-turns': { type: 'string' }, speed: { type: 'string' },
    'live-llm': { type: 'boolean' }, 'offline-tts': { type: 'boolean' },
    manifest: { type: 'string' },
  } })
  if (!values.input || !values['offline-tts']) throw new Error('soak requires --input and --offline-tts')
  report = await runSoakAcceptance({
    input: values.input, wallHours: Number(values['wall-hours'] ?? 4), minTurns: Number(values['min-turns'] ?? 7000),
    speed: Number(values.speed ?? 1), live: values['live-llm'], configPath: values.config, voice: values.voice,
    outPath: outputPath(values.out), manifest: outputPath(values.manifest, '--manifest'),
  })
} else if (command === 'faults') {
  const netRaw = getFlagValue('--network-down')
  const networkDownSec = netRaw === null ? undefined : Number(netRaw)
  if (networkDownSec !== undefined && (!Number.isFinite(networkDownSec) || networkDownSec <= 0)) {
    throw new Error('--network-down must be positive seconds')
  }
  report = await runFaultsAcceptance({
    networkDownSec,
    killTts: args.includes('--kill-tts'),
    dropStage: args.includes('--drop-stage'),
    outPath: getFlagValue('--out'),
  })
} else {
  report = {
    case: command || 'unknown',
    status: 'INCOMPLETE',
    observed: { reason: '未实现的验收子命令或缺少必要硬件环境', arguments: args },
    limit: '按 ARCHITECTURE.zh-CN.md 的真实观测签收，禁止预设 PASS',
    evidence: 'IMPLEMENTATION.zh-CN.md',
  }
}

console.log(JSON.stringify(report))
process.exitCode = report.status === 'PASS' ? 0 : report.status === 'INCOMPLETE' ? 2 : 1
