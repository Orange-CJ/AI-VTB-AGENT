import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import WebSocket from 'ws'
import {
  audioFormat,
  budgetMs,
  type AudioChunk,
  type Payload,
  type Sentence,
  type ServerPayloads,
  type Settings,
  type WorldEvent,
} from '../contracts/index'
import { DEFAULT_PERSONA, loadConfig, type Config } from './config'
import { llmApiKey, llmKeyEnv } from './LlmEndpoint'
import { ContextManager } from './ContextManager'
import { CosyEngine } from './CosyEngine'
import { DanmakuClient } from './DanmakuClient'
import { DEFAULT_EMOTION_GAIN_DB, DEFAULT_TARGET_RMS_DBFS } from './LoudnessNormalizer'
import { Metrics } from './Metrics'
import { StandaloneWSServer } from './StandaloneWSServer'
import { TTSPipeline } from './TTSPipeline'
import { TurnCoordinator, type CoordinatorDeps } from './TurnCoordinator'
import { Window } from './Window'
import type { HardwareOptions } from './acceptanceRuntime'

export type AcceptanceStatus = 'PASS' | 'FAIL' | 'INCOMPLETE'

export interface AcceptanceReport<TObserved = Record<string, unknown>> {
  case: string
  status: AcceptanceStatus
  observed: TObserved
  limit: string | null
  evidence: string | null
}

export interface QuantileStats {
  n: number
  p50: number | null
  p95: number | null
  max: number | null
}

export function computeQuantiles(values: readonly number[]): QuantileStats {
  if (values.length === 0) return { n: 0, p50: null, p95: null, max: null }
  const sorted = values.toSorted((a, b) => a - b)
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    max: sorted.at(-1) ?? null,
  }
}

async function finishReport(report: AcceptanceReport): Promise<AcceptanceReport> {
  if (report.evidence) {
    const resolved = resolve(report.evidence)
    await mkdir(dirname(resolved), { recursive: true })
    await writeFile(resolved, JSON.stringify(report, null, 2), 'utf8')
  }
  return report
}

function makeReplayConfig(llmUrl: string, overrides: Partial<Config> = {}): Config {
  return {
    ttsEngine: 'cosy',
    cosyPrompt: 'assets/tts/cosy/reference.gguf',
    cosyBufferSeconds: 3,
    cosyFirstBufferSeconds: 0.5,
    cosyBackend: 'CUDA0',
    cosyDiffusionSteps: 10,
    cosyThreads: 4,
    cosyChunkTokens: 25,
    port: 0,
    blivechatPort: 12450,
    python: process.execPath,
    room: '123456',
    mentions: ['小星', '主播'],
    keywords: ['为什么', '请问'],
    llmUrl,
    llmModel: 'deepseek-replay',
    llmDialect: 'deepseek',
    ttsExecutable: process.execPath,
    ttsModel: '',
    ttsSha256: '',
    voiceId: 'bench',
    viewerProfilesEnabled: false,
    viewerProfileTtlDays: 30,
    device: null,
    ttsPlaybackMode: 'adaptive',
    ttsBufferMarginMs: 0,
    ttsLoudnessNormalize: true,
    ttsTargetRmsDbfs: DEFAULT_TARGET_RMS_DBFS,
    ttsEmotionGainDb: { ...DEFAULT_EMOTION_GAIN_DB },
    fillerFiles: [],
    blockedWords: [],
    blockedReply: '唔，这个话题直播间不能展开聊哦，换个话题吧。',
    idleTopics: ['聊聊日常'],
    modelUrl: '',
    persona: DEFAULT_PERSONA,
    ...overrides,
  }
}

function makeBaselineSettings(): Settings {
  return {
    revision: 0,
    mood_baseline: { valence: 0, arousal: 0.2 },
    persona: DEFAULT_PERSONA,
    thinking: 'disabled',
    longQuestionLow: false,
    temperature: 0.7,
    top_p: 0.95,
    voice: 'bench',
    idleTalkEnabled: false,
    idleTalkIntervalSec: 75,
  }
}

export async function runInspectAcceptance(rootDir = process.cwd()): Promise<AcceptanceReport> {
  const [serverMain, coordinator, live2dHost, webMain, stageEntry, controlCenter, contractsIndex] = await Promise.all([
    readFile(join(rootDir, 'server', 'main.ts'), 'utf8'),
    readFile(join(rootDir, 'server', 'TurnCoordinator.ts'), 'utf8'),
    readFile(join(rootDir, 'web', 'src', 'Live2DHost.ts'), 'utf8'),
    readFile(join(rootDir, 'web', 'src', 'main.ts'), 'utf8'),
    readFile(join(rootDir, 'web', 'src', 'stageEntry.ts'), 'utf8'),
    readFile(join(rootDir, 'web', 'src', 'components', 'ControlCenter.tsx'), 'utf8'),
    readFile(join(rootDir, 'contracts', 'index.ts'), 'utf8'),
  ])

  const layers = ['Physiology', 'Emotion', 'GazeSpring', 'Mouth', 'Beat']
  const panels = ['ViewportPanel', 'ModelPanel', 'RoutingPanel', 'CalibrationPanel', 'ThinkingPanel', 'MemoryPanel']
  const checks = {
    input: serverMain.includes('DanmakuInputManager'),
    llm: coordinator.includes('new LLMStreamWorker') && serverMain.includes('makeSummarizer('),
    tts: serverMain.includes('new CosyEngine'),
    layers: layers.every(layer => live2dHost.includes(`new ${layer}`)),
    subscribers: webMain.includes('new Bus()') && stageEntry.includes('new Live2DHost'),
    panels: panels.every(panel => controlCenter.includes(panel)),
    contracts:
      contractsIndex.includes('./wire') &&
      contractsIndex.includes('./timing') &&
      contractsIndex.includes('./faults') &&
      contractsIndex.includes('./emotions'),
  }
  const allOk = Object.values(checks).every(Boolean)
  return {
    case: 'inspect',
    status: allOk ? 'INCOMPLETE' : 'FAIL',
    observed: {
      input: 'server/main.ts DanmakuInputManager',
      llm: 'server/TurnCoordinator.ts new LLMStreamWorker + server/main.ts makeSummarizer',
      tts: 'server/main.ts new CosyEngine',
      layers: 'web/src/Live2DHost.ts layers (Physiology, Emotion, GazeSpring, Mouth, Beat)',
      subscribers: 'web/src/main.ts bus + web/src/stageEntry.ts Live2DHost',
      panels: 'web/src/components/ControlCenter.tsx panels',
      checks,
      manualReviewPending: allOk,
    },
    limit: allOk
      ? '静态扩展缝已核对，但按 ARCHITECTURE.zh-CN.md 需人工施工审阅确认新增成员只增一个实现并登记一行，禁止自动脚本代签 PASS'
      : '静态扩展边界检查未通过',
    evidence: 'ARCHITECTURE.zh-CN.md',
  }
}

export interface LatencyAcceptanceOptions extends HardwareOptions {
  pilot?: boolean
  eligible?: number
  cold?: number
  loopback?: boolean
}

export async function runSoakAcceptance(options: import('./acceptanceSoak').SoakOptions): Promise<AcceptanceReport> {
  const { runSoak } = await import('./acceptanceSoak')
  return finishReport(await runSoak(options))
}

export async function runLatencyAcceptance(options: LatencyAcceptanceOptions = {}): Promise<AcceptanceReport> {
  if (options.pilot && (!options.loopback || !options.configPath || options.cold !== undefined || options.eligible !== undefined))
    throw new Error('--pilot requires --config and --loopback, with fixed trial counts')
  if (options.manifest && !options.loopback) throw new Error('--manifest requires --loopback for latency')
  if (options.loopback) {
    const { runLoopbackLatency } = await import('./acceptanceLoopback')
    return finishReport(await runLoopbackLatency(options))
  }
  // Validate explicit paths even in replay. Only live requests use the configured provider.
  const config = options.live || options.configPath != null ? await loadConfig(options.configPath ?? undefined) : null
  const liveCfg = options.live ? config : null
  const key = liveCfg ? llmApiKey(liveCfg) : 'accept-replay-key'
  if (liveCfg && !key) {
    const env = llmKeyEnv(liveCfg)
    return finishReport({
      case: 'latency',
      status: 'INCOMPLETE',
      observed: { reason: `缺少 ${env}，无法执行真实线上 LLM 验收` },
      limit: `请提供 ${env} 后重测 --live，或省略 --live 运行本地编排回放基准`,
      evidence: options.outPath ?? null,
    })
  }

  const eligible = Math.max(1, Math.trunc(options.eligible ?? 200))
  const cold = Math.max(0, Math.trunc(options.cold ?? 5))
  const preemptCount = 5
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-accept-latency-'))

  const sseWrite = (res: ServerResponse, delta: { content?: string; reasoning_content?: string }, finish?: string) => {
    res.write(
      'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish ?? null }] }) + '\n\n'
    )
  }

  let delayPreempt = true
  let mockServer: Server | null = null

  try {
    let llmUrl: string
    let llmModel: string
    let llmDialect: Config['llmDialect'] = 'deepseek'
    if (options.live && liveCfg) {
      llmUrl = liveCfg.llmUrl
      llmModel = liveCfg.llmModel
      llmDialect = liveCfg.llmDialect
    } else {
      mockServer = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(Buffer.from(chunk)))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            thinking?: { type?: string }
            messages?: Array<{ role: string; content: string }>
          }
          const userContent = body.messages?.at(-1)?.content ?? ''
          const isPreemptTarget = delayPreempt && userContent.includes('LATENCY_PREEMPT_BASE')
          const withThinking = body.thinking?.type === 'enabled'
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          if (withThinking) {
            sseWrite(res, { reasoning_content: '简短确认语气。' })
          }
          sseWrite(res, { content: '[emotion:happy]大家晚上好呀，欢迎来到今晚的直播间，' })
          if (isPreemptTarget) {
            const timer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) {
                sseWrite(res, { content: '继续说完后面的有趣故事。' })
                res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
              }
            }, 400)
            res.on('close', () => clearTimeout(timer))
          } else {
            sseWrite(res, { content: '我们一起来聊聊今天的话题吧！' })
            res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
          }
        })
      })
      await new Promise<void>(resolveListen => mockServer!.listen(0, '127.0.0.1', resolveListen))
      const addr = mockServer.address()
      if (!addr || typeof addr === 'string') throw new Error('failed to bind latency replay HTTP endpoint')
      llmUrl = `http://127.0.0.1:${addr.port}/v1/chat/completions`
      llmModel = 'deepseek-replay'
    }

    const metrics = new Metrics()
    const chunkSamples = new Float32Array(4800) // 0.10 s @ 48 kHz; 8 chunks = 0.80 s > 0.50 s openTargetSec
    for (let i = 0; i < chunkSamples.length; i++) {
      chunkSamples[i] = 0.05 * Math.sin((2 * Math.PI * 220 * i) / audioFormat.sampleRate)
    }

    interface TurnTrace {
      decisionAt: number
      firstTokenAt: number | null
      firstPcmAt: number | null
      audibleAt: number | null
      doneAt: number | null
    }
    type Stratum = {
      arrivalToDecisionMs: number[]
      decisionToFirstTokenMs: number[]
      firstTokenToPcmMs: number[]
      pcmToAudibleMs: number[]
      endToEndMs: number[]
    }

    const openReasons: Record<string, number> = {}
    const bargeLatencies: number[] = []
    const baseConfig = makeReplayConfig(llmUrl, {
      llmModel,
      llmDialect,
      llmProfile: liveCfg?.llmProfile,
      llmKeyEnv: liveCfg?.llmKeyEnv,
      blockedWords: ['测试违禁词'],
    })
    const turnTimeoutMs = options.live ? 30_000 : 5000

    const createIsolatedHarness = async (subDir: string) => {
      const instanceDir = join(dir, subDir)
      await mkdir(instanceDir, { recursive: true })
      // This benchmark has no summarizer. Returning the empty initial summary triggers retries.
      const context = new ContextManager(null)
      const notices = new EventEmitter()
      const traces = new Map<string, TurnTrace>()
      const targetOpenTurns = new Set<string>()
      const seenSubmit = new Set<string>()
      let coordinator!: TurnCoordinator

      const device: CoordinatorDeps['device'] = {
        ready: true,
        pid: process.pid,
        filler: () => false,
        async submit(_chunk, sentence) {
          const now = performance.now()
          if (!seenSubmit.has(sentence.id)) {
            seenSubmit.add(sentence.id)
            const trace = traces.get(sentence.id)
            if (trace && trace.firstPcmAt === null) trace.firstPcmAt = now
            if (trace && trace.audibleAt === null) trace.audibleAt = performance.now()
            coordinator.emit({
              type: 'playback_start',
              id: sentence.id,
              ts: Date.now(),
              latencyMs: 0,
              index: sentence.index,
              emotion: sentence.emotion,
            })
          }
          return true
        },
        async end(id) {
          coordinator.emit({ type: 'speech_end', id, ts: Date.now() })
          return true
        },
        async cutoff(id) {
          seenSubmit.add(id)
        },
      }

      coordinator = new TurnCoordinator({
        config: baseConfig,
        getLlmKey: () => key,
        runtimeDirectory: instanceDir,
        metrics,
        context,
        tts: {
          ready: true,
          voice: 'bench',
          productionRtf: 0.35,
          segmentText: true,
          firstBufferSec: baseConfig.cosyBufferSeconds,
          initialFirstBufferSec: baseConfig.cosyFirstBufferSeconds,
          async *synthesize(_sentence: Sentence): AsyncGenerator<AudioChunk> {
            for (let c = 0; c < 8; c++) {
              yield { samples: chunkSamples, sampleRate: audioFormat.sampleRate }
            }
          },
        },
        device,
        voices: ['bench'],
        initialSettings: makeBaselineSettings(),
        initialStageState: {},
        shutdownSignal: new AbortController().signal,
        observe: (_source, event) => {
          if (event.type === 'buffer_open' && typeof event.reason === 'string') {
            openReasons[event.reason] = (openReasons[event.reason] ?? 0) + 1
            if (event.reason === 'target' && typeof event.id === 'string') targetOpenTurns.add(event.id)
          }
        },
        auditDirectory: null,
      })

      const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
      coordinator.attach(
        {
          publish(event) {
            const now = performance.now()
            if (event.type === 'STATE_THINKING') {
              traces.set(String(event.id), {
                decisionAt: now,
                firstTokenAt: null,
                firstPcmAt: null,
                audibleAt: null,
                doneAt: null,
              })
            } else if (event.type === 'control' && (event.text_chunk !== undefined || event.reasoning_chunk !== undefined)) {
              const trace = traces.get(String(event.id))
              if (trace && trace.firstTokenAt === null) trace.firstTokenAt = now
            } else if (event.type === 'speak_done') {
              const trace = traces.get(String(event.id))
              if (trace && trace.doneAt === null) trace.doneAt = now
            }
            notices.emit(event.type, event)
          },
          updateSettings() {},
          updateStageState() {},
        },
        window
      )

      const recordTurn = async (idx: number, uid: string, thinking: 'disabled' | 'low', stratum: Stratum) => {
        if (coordinator.currentSettings.thinking !== thinking) {
          await coordinator.handleCommand({
            type: 'SETTINGS_SET',
            requestId: `think-${idx}`,
            revision: coordinator.currentSettings.revision,
            patch: { thinking },
          })
        }
        const acceptAt = performance.now()
        const donePromise = once(notices, 'speak_done', { signal: AbortSignal.timeout(turnTimeoutMs) })
        const decidedPromise = once(notices, 'STATE_THINKING', { signal: AbortSignal.timeout(turnTimeoutMs) })
        window.accept({
          source: 'bilibili',
          id: `lat-${idx}-${randomUUID()}`,
          ts: Date.now(),
          intensity: 0.2,
          tags: ['chat'],
          uid,
          nickname: `观众${idx}`,
          text: `第${idx}轮，今天直播效果怎么样呀？`,
        })
        window.flush()
        const [thinkingEvt] = (await decidedPromise) as [Payload<ServerPayloads, 'STATE_THINKING'>]
        const [doneEvt] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]
        if (!doneEvt.ok) throw new Error(`turn ${idx} failed during latency acceptance`)
        const trace = traces.get(String(thinkingEvt.id))
        if (!trace || trace.firstTokenAt === null || trace.firstPcmAt === null || trace.audibleAt === null) {
          throw new Error(`turn ${idx} missing timing markers`)
        }
        traces.delete(thinkingEvt.id)
        seenSubmit.delete(thinkingEvt.id)
        stratum.arrivalToDecisionMs.push(Math.max(0, trace.decisionAt - acceptAt))
        stratum.decisionToFirstTokenMs.push(Math.max(0, trace.firstTokenAt - trace.decisionAt))
        stratum.firstTokenToPcmMs.push(Math.max(0, trace.firstPcmAt - trace.firstTokenAt))
        stratum.pcmToAudibleMs.push(Math.max(0, trace.audibleAt - trace.firstPcmAt))
        stratum.endToEndMs.push(Math.max(0, trace.audibleAt - acceptAt))
        return targetOpenTurns.delete(thinkingEvt.id)
      }

      return { coordinator, window, notices, recordTurn }
    }

    const emptyStratum = (): Stratum => ({
      arrivalToDecisionMs: [],
      decisionToFirstTokenMs: [],
      firstTokenToPcmMs: [],
      pcmToAudibleMs: [],
      endToEndMs: [],
    })
    const coldStats = emptyStratum()
    const warmAll = emptyStratum()
    const warmDisabled = emptyStratum()
    const warmLow = emptyStratum()

    // True cold-start isolation: each cold turn runs in a freshly created harness & closed afterward
    for (let i = 0; i < cold; i++) {
      const coldHarness = await createIsolatedHarness(`cold-${i}`)
      try {
        await coldHarness.recordTurn(i, `cold-${i}`, 'disabled', coldStats)
      } finally {
        coldHarness.window.close()
        await coldHarness.coordinator.close()
      }
    }

    const warmHarness = await createIsolatedHarness('warm')
    let warmTargetTurns = 0
    try {
      for (let i = 0; i < eligible; i++) {
        const mode = i % 4 === 0 ? 'low' : 'disabled'
        const target = emptyStratum()
        if (await warmHarness.recordTurn(cold + i, `warm-${i}`, mode, target)) warmTargetTurns++
        warmAll.arrivalToDecisionMs.push(...target.arrivalToDecisionMs)
        warmAll.decisionToFirstTokenMs.push(...target.decisionToFirstTokenMs)
        warmAll.firstTokenToPcmMs.push(...target.firstTokenToPcmMs)
        warmAll.pcmToAudibleMs.push(...target.pcmToAudibleMs)
        warmAll.endToEndMs.push(...target.endToEndMs)
        const bucket = mode === 'low' ? warmLow : warmDisabled
        bucket.arrivalToDecisionMs.push(...target.arrivalToDecisionMs)
        bucket.decisionToFirstTokenMs.push(...target.decisionToFirstTokenMs)
        bucket.firstTokenToPcmMs.push(...target.firstTokenToPcmMs)
        bucket.pcmToAudibleMs.push(...target.pcmToAudibleMs)
        bucket.endToEndMs.push(...target.endToEndMs)
      }

      // Priority preemption (BARGE_IN) slice
      if (warmHarness.coordinator.currentSettings.thinking !== 'disabled') {
        await warmHarness.coordinator.handleCommand({
          type: 'SETTINGS_SET',
          requestId: 'preempt-think',
          revision: warmHarness.coordinator.currentSettings.revision,
          patch: { thinking: 'disabled' },
        })
      }
      for (let i = 0; i < preemptCount; i++) {
        const firstDone = once(warmHarness.notices, 'speak_done', { signal: AbortSignal.timeout(turnTimeoutMs) })
        const thinkingStarted = once(warmHarness.notices, 'STATE_THINKING', {
          signal: AbortSignal.timeout(turnTimeoutMs),
        })
        warmHarness.window.accept({
          source: 'bilibili',
          id: `lat-base-${i}-${randomUUID()}`,
          ts: Date.now(),
          intensity: 0.1,
          tags: ['chat'],
          uid: `pbase-${i}`,
          nickname: '普通观众',
          text: 'LATENCY_PREEMPT_BASE 慢慢讲个故事吧',
        })
        warmHarness.window.flush()
        await thinkingStarted
        await new Promise(resolveDelay => setTimeout(resolveDelay, 10))
        const preemptAt = performance.now()
        if (i === 0) {
          warmHarness.window.accept({
            source: 'bilibili',
            id: `lat-gift-${i}-${randomUUID()}`,
            ts: Date.now(),
            intensity: 0.9,
            tags: ['gift'],
            uid: `pgift-${i}`,
            nickname: '氪金观众',
            text: '送出 星愿 ×1',
          })
          warmHarness.window.flush()
          const [interrupted] = (await firstDone) as [Payload<ServerPayloads, 'speak_done'>]
          bargeLatencies.push(Math.max(0, performance.now() - preemptAt))
          assertCancelledTurn(interrupted)
          const [followUp] = (await once(warmHarness.notices, 'speak_done', {
            signal: AbortSignal.timeout(turnTimeoutMs),
          })) as [Payload<ServerPayloads, 'speak_done'>]
          if (!followUp.ok) throw new Error('expected preempting gift turn to complete cleanly')
        } else {
          await warmHarness.coordinator.handleCommand({ type: 'BARGE_IN', requestId: `accept-barge-${i}` })
          const [interrupted] = (await firstDone) as [Payload<ServerPayloads, 'speak_done'>]
          bargeLatencies.push(Math.max(0, performance.now() - preemptAt))
          assertCancelledTurn(interrupted)
        }
        await new Promise(resolveGap => setTimeout(resolveGap, 5))
      }

      delayPreempt = false
      const summarize = (s: Stratum) => ({
        arrivalToDecisionMs: computeQuantiles(s.arrivalToDecisionMs),
        decisionToFirstTokenMs: computeQuantiles(s.decisionToFirstTokenMs),
        firstTokenToPcmMs: computeQuantiles(s.firstTokenToPcmMs),
        pcmToAudibleMs: computeQuantiles(s.pcmToAudibleMs),
        endToEndMs: computeQuantiles(s.endToEndMs),
      })

      const warmSummary = summarize(warmAll)
      const orchestrationOk =
        (warmSummary.arrivalToDecisionMs.p95 ?? Infinity) <= budgetMs.arrivalToDecision &&
        (warmSummary.decisionToFirstTokenMs.p95 ?? Infinity) <= budgetMs.decisionToFirstToken &&
        (warmSummary.firstTokenToPcmMs.p95 ?? Infinity) <= budgetMs.firstTokenToPcm &&
        warmSummary.endToEndMs.n === eligible &&
        warmTargetTurns === eligible

      const report: AcceptanceReport = {
        case: 'latency',
        status: orchestrationOk ? 'INCOMPLETE' : 'FAIL',
        observed: {
          mode: options.live ? 'live-llm-replay-audio' : 'orchestration-replay',
          orchestrationOk,
          warmTargetTurns,
          excludedSegments: ['arrivalToDecision', 'pcmToAudible'],
          budgets: budgetMs,
          firstSentenceTargetSec: baseConfig.cosyFirstBufferSeconds,
          openReasons,
          warm: warmSummary,
          cold: summarize(coldStats),
          warmDisabled: summarize(warmDisabled),
          warmLow: summarize(warmLow),
          preempted: { count: bargeLatencies.length, interruptMs: computeQuantiles(bargeLatencies) },
          metricsSnapshot: metrics.snapshot(),
        },
        limit: options.live
          ? '已接入真实在线 LLM 请求，但合成引擎与声卡链路为内存回放且窗口即时 flush，arrivalToDecision 与端到端延迟不可用于签收真实聚合等待，需带 Cosy CUDA 与物理声卡 --loopback 的真机签收'
          : '仅完成本地编排回放基准（窗口即时 flush 且未接入真实在线 LLM、Cosy CUDA 与物理声卡 loopback，arrivalToDecision 与端到端延迟不可用于签收真实聚合等待，禁止代签硬件 PASS）',
        evidence: options.outPath ?? null,
      }
      return await finishReport(report)
    } finally {
      warmHarness.window.close()
      await warmHarness.coordinator.close()
    }
  } finally {
    if (mockServer) {
      mockServer.close()
      mockServer.closeAllConnections()
    }
    await rm(dir, { recursive: true, force: true })
  }
}

function assertCancelledTurn(event: Payload<ServerPayloads, 'speak_done'>): void {
  if (event.ok || !event.cancelled) throw new Error(`expected preempted turn ${event.id} to end cancelled`)
}

export interface FaultsAcceptanceOptions {
  networkDownSec?: number | null
  killTts?: boolean
  dropStage?: boolean
  outPath?: string | null
}

export async function runFaultsAcceptance(options: FaultsAcceptanceOptions = {}): Promise<AcceptanceReport> {
  const runAll =
    options.networkDownSec === undefined && options.killTts !== true && options.dropStage !== true
  const doNetwork = runAll || (options.networkDownSec !== undefined && options.networkDownSec !== null)
  const doKillTts = runAll || options.killTts === true
  const doDropStage = runAll || options.dropStage === true

  const results: Record<string, { ok: boolean; recoveryMs: number; detail?: string }> = {}

  if (doNetwork) {
    const downMs = Math.max(20, Math.round((options.networkDownSec ?? 0.5) * 1000))
    const dir = await mkdtemp(join(tmpdir(), 'vtuber-accept-net-'))
    const stateFile = join(dir, 'spawn-count.txt')
    const workerScript = join(dir, 'fault-bili-worker.mjs')
    const workerBody = [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      'const [statePath, downMsRaw] = process.argv.slice(2)',
      'const downMs = Number(downMsRaw)',
      'let count = 0',
      "try { count = Number(readFileSync(statePath, 'utf8')) || 0 } catch {}",
      'count += 1',
      "writeFileSync(statePath, String(count), 'utf8')",
      'if (count === 1) {',
      "  console.log(JSON.stringify({ type: 'authenticated' }))",
      "  console.log(JSON.stringify({ type: 'heartbeatReply' }))",
      '  console.log(JSON.stringify({ type: "raw", ts: Date.now(), raw: { cmd: "DANMU_MSG", info: [[0, 1, 25, 16777215, Date.now(), "fault-net-pre"], "断网前弹幕", [10001, "测试观众"]] } }))',
      "  setTimeout(() => { console.log(JSON.stringify({ type: 'disconnected' })); process.exit(1) }, 25)",
      '} else {',
      '  setTimeout(() => {',
      "    console.log(JSON.stringify({ type: 'authenticated' }))",
      "    console.log(JSON.stringify({ type: 'heartbeatReply' }))",
      '    console.log(JSON.stringify({ type: "raw", ts: Date.now(), raw: { cmd: "DANMU_MSG", info: [[0, 1, 25, 16777215, Date.now(), "fault-net-recovered"], "网络恢复弹幕", [10001, "重连观众"]] } }))',
      '    process.stdin.resume()',
      '  }, downMs)',
      '}',
    ].join('\n')
    await writeFile(workerScript, workerBody, 'utf8')

    const stop = new AbortController()
    const metrics = new Metrics()
    const cfg = makeReplayConfig('http://127.0.0.1:18804/v1/chat/completions', {
      room: '123456',
      python: process.execPath,
    })
    const client = new DanmakuClient(cfg, metrics, null, [workerScript, stateFile, String(downMs)], 40)
    const events = client.events(stop.signal)
    const nextWithTimeout = async (timeoutMs: number) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        return await Promise.race([
          events.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('networkDown event timeout')), timeoutMs)
          }),
        ])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    try {
      const first = (await nextWithTimeout(3000)) as IteratorResult<WorldEvent>
      if (first.done || first.value.text !== '断网前弹幕') {
        throw new Error('expected initial danmaku before simulated disconnect')
      }

      const waitFaultUntil = Date.now() + 3000
      while (!metrics.faults.has('bili_down') && Date.now() < waitFaultUntil) {
        await new Promise(r => setTimeout(r, 10))
      }
      const sawFaultRaised = metrics.faults.has('bili_down')
      const recoveryWindowStart = performance.now() + downMs

      const recovered = (await nextWithTimeout(Math.max(6000, downMs + 5000))) as IteratorResult<WorldEvent>
      const recoveryMs = Math.max(0, Math.round(performance.now() - recoveryWindowStart))
      const spawnCount = Number(await readFile(stateFile, 'utf8').catch(() => '0'))

      results.networkDown = {
        ok:
          sawFaultRaised &&
          !metrics.faults.has('bili_down') &&
          spawnCount >= 2 &&
          !recovered.done &&
          recovered.value.id.includes('fault-net-recovered') &&
          recovered.value.text === '网络恢复弹幕' &&
          recoveryMs <= 30_000,
        recoveryMs,
        detail: `spawnCount=${spawnCount}, faultCleared=${!metrics.faults.has('bili_down')}`,
      }
    } finally {
      stop.abort()
      await events.return(undefined).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  }

  if (doKillTts) {
    const dir = await mkdtemp(join(tmpdir(), 'vtuber-accept-tts-'))
    const workerScript = join(dir, 'fault-tts-worker.mjs')
    const scriptBody = [
      "import { createInterface } from 'node:readline'",
      "console.log(JSON.stringify({ type: 'ready', sampleRate: 24000, channels: 1 }))",
      'const rl = createInterface({ input: process.stdin })',
      'for await (const line of rl) {',
      '  const m = JSON.parse(line)',
      "  if (m.type === 'synth') {",
      '    const buf = Buffer.alloc(64 * 4)',
      '    for (let i = 0; i < 64; i++) buf.writeFloatLE(0.2, i * 4)',
      "    console.log(JSON.stringify({ type: 'pcm', id: m.id, index: m.index, sampleCount: 64, data: buf.toString('base64') }))",
      "    console.log(JSON.stringify({ type: 'end', id: m.id, index: m.index, samples: 64, activeGenerationMs: 5 }))",
      '  }',
      '}',
    ].join('\n')
    await writeFile(workerScript, scriptBody, 'utf8')
    const { createHash } = await import('node:crypto')
    const sha = createHash('sha256').update(scriptBody, 'utf8').digest('hex')

    const engine = new CosyEngine(
      makeReplayConfig('http://127.0.0.1:18804/v1/chat/completions', {
        ttsExecutable: process.execPath,
        ttsModel: workerScript,
        ttsSha256: sha,
        cosyBufferSeconds: 1,
        cosyFirstBufferSeconds: 0.2,
      }),
      new Metrics()
    )
    try {
      await engine.start()
      const waitReady = async () => {
        const until = Date.now() + 10_000
        while (!engine.ready && Date.now() < until) await new Promise(r => setTimeout(r, 15))
        if (!engine.ready) throw new Error('TTS worker failed to become ready')
      }
      await waitReady()

      // Baseline synthesis before killing daemon
      const p0 = new TTSPipeline(engine, new AbortController().signal, () => {}, {
        ttsPlaybackMode: 'adaptive',
        ttsBufferMarginMs: 0,
        cosyFirstBufferSeconds: 0.2,
      })
      for await (const _chunk of p0.run(
        (async function* (): AsyncGenerator<Sentence> {
          yield { id: 'pre-kill', index: 0, text: '击杀前正常输出一句。', emotion: 'neutral' }
        })()
      )) {
        break
      }

      const oldPid = engine.pid
      if (!oldPid) throw new Error('expected live worker pid')
      const killStart = performance.now()
      process.kill(oldPid, 'SIGKILL')

      const waitDown = Date.now() + 5000
      while (engine.ready && Date.now() < waitDown) await new Promise(r => setTimeout(r, 10))
      await waitReady()

      const p1 = new TTSPipeline(engine, new AbortController().signal, () => {}, {
        ttsPlaybackMode: 'adaptive',
        ttsBufferMarginMs: 0,
        cosyFirstBufferSeconds: 0.2,
      })
      let recoveredSamples = 0
      for await (const chunk of p1.run(
        (async function* (): AsyncGenerator<Sentence> {
          yield { id: 'post-kill', index: 0, text: '故障恢复后第一句合成。', emotion: 'happy' }
        })()
      )) {
        recoveredSamples += chunk.samples.length
        if (recoveredSamples > 0) break
      }
      const recoveryMs = Math.round(performance.now() - killStart)
      results.killTts = {
        ok: recoveredSamples > 0 && engine.pid !== oldPid && recoveryMs <= 30_000,
        recoveryMs,
      }
    } finally {
      await engine.close()
      await rm(dir, { recursive: true, force: true })
    }
  }

  if (doDropStage) {
    const server = new StandaloneWSServer({
      settings: makeBaselineSettings(),
      token: 'fault-stage-tok',
      metrics: new Metrics(),
      onCommand: async () => {},
      voices: ['bench'],
      modelUrl: '',
    })
    await server.listen(0)
    const port = server.boundPort
    const origin = `http://127.0.0.1:${port}`

    let ws1: WebSocket | null = null
    let ws2: WebSocket | null = null
    try {
      const ctrlBase = {
        valence: 0,
        arousal: 0.2,
        mood_baseline: { valence: 0, arousal: 0.2 },
        gaze_target: 'camera' as const,
        half_life_ms: 60000,
      }
      server.publish({ type: 'control', id: 'old-turn', ...ctrlBase, emotion_tag: 'sad', text_chunk: '旧句。' })
      server.publish({ type: 'playback_start', id: 'old-turn', ts: Date.now() - 100, latencyMs: 0, index: 0, emotion: 'sad' })
      server.publish({ type: 'speech_end', id: 'old-turn', ts: Date.now() })
      server.publish({ type: 'speak_done', id: 'old-turn', ok: true, cancelled: false, firstAudioMs: 50 })

      ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, { headers: { Origin: origin } })
      await once(ws1, 'open', { signal: AbortSignal.timeout(3000) })
      ws1.close()
      await once(ws1, 'close', { signal: AbortSignal.timeout(3000) })

      server.publish({ type: 'control', id: 'new-turn', ...ctrlBase, emotion_tag: 'happy', text_chunk: '恢复后新句。' })
      const dropStart = performance.now()
      ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws?role=stage`, { headers: { Origin: origin } })
      const replayed = await new Promise<{ snapshotOk: boolean; envelopeOk: boolean }>((resolveFrames, rejectFrames) => {
        let sawSnapshot = false
        let sawEnvelope = false
        let sawOldPlayback = false
        let settled = false
        let settleDelay: ReturnType<typeof setTimeout> | null = null
        const deadline = setTimeout(() => {
          if (settled) return
          settled = true
          if (settleDelay !== null) clearTimeout(settleDelay)
          rejectFrames(new Error('dropStage timed out waiting for snapshot + envelope'))
        }, 5000)
        const cleanup = () => {
          clearTimeout(deadline)
          if (settleDelay !== null) clearTimeout(settleDelay)
        }
        const maybeResolve = () => {
          if (settled || !sawSnapshot || !sawEnvelope || settleDelay !== null) return
          settleDelay = setTimeout(() => {
            if (settled) return
            settled = true
            cleanup()
            resolveFrames({ snapshotOk: sawSnapshot && !sawOldPlayback, envelopeOk: sawEnvelope })
          }, 15)
        }
        ws2!.on('open', () => {
          server.publish({ type: 'envelope', id: 'new-turn', frames: [0.3], high: [0.2], ts: Date.now(), hopMs: 20, latencyMs: 0 })
        })
        ws2!.on('message', raw => {
          const msg = JSON.parse(raw.toString())
          if (msg.type === 'playback_start' && msg.id === 'old-turn') sawOldPlayback = true
          if (msg.type === 'control' && msg.id === 'new-turn') sawSnapshot = true
          if (msg.type === 'envelope' && msg.id === 'new-turn') sawEnvelope = true
          maybeResolve()
        })
        ws2!.on('error', err => {
          if (settled) return
          settled = true
          cleanup()
          rejectFrames(err)
        })
      })
      const recoveryMs = Math.round(performance.now() - dropStart)
      results.dropStage = {
        ok: replayed.snapshotOk && replayed.envelopeOk && recoveryMs <= 30_000,
        recoveryMs,
      }
    } finally {
      ws1?.terminate()
      ws2?.terminate()
      await server.close()
    }
  }

  const allOk = Object.keys(results).length > 0 && Object.values(results).every(item => item.ok)
  const report: AcceptanceReport = {
    case: 'faults',
    status: allOk ? 'PASS' : 'FAIL',
    observed: results,
    limit: '隔离进程故障演练（未断开物理网卡或外部直播间真实推流）',
    evidence: options.outPath ?? null,
  }
  return finishReport(report)
}
