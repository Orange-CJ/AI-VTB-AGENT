import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { budgetMs, type ServerPayloads, type TurnTiming, type WorldEvent } from '../contracts/index'
import { computeQuantiles, type LatencyAcceptanceOptions } from './acceptance'
import { cudaBackendPattern, openBench, withHardware, type Bench, type HardwareRun } from './acceptanceRuntime'
import { DEFAULT_PERSONA } from './config'

const interruptBudgetMs = 200
const interruptCount = 5
const pilotModes = ['disabled', 'low'] as const
type Example = Pick<WorldEvent, 'tags' | 'nickname' | 'text'>
const examples: Example[] = [
  { tags: ['chat'], nickname: '栗子', text: '晚上好！我给家里的小猫起名叫汤圆。' },
  { tags: ['gift'], nickname: '小桔', text: '送出 小花 ×3' },
  { tags: ['chat'], nickname: '阿蓝', text: '你看得出我现在手里的杯子是什么颜色吗？' },
  { tags: ['guard'], nickname: '青柠', text: '开通舰长' },
  { tags: ['sc'], nickname: '栗子', text: '醒目留言：还记得我刚才说的小猫叫什么吗？' },
]
const replayReplies = ['晚上好，汤圆这个名字好可爱。', '谢谢小桔送的三朵小花！', '我看不到你手里的杯子呀。',
  '欢迎青柠舰长上船！', '记得呀，你的小猫叫汤圆。']

type Trial = {
  example?: Example
  id: ServerPayloads['speak_done']['id'] | null
  mode: 'disabled' | 'low' | 'interrupt'
  arrived: number
  played: number | null
  finished: number
  cut: number | null
  ok: boolean
  stages: TurnTiming['stages'] | null
  failure?: 'timeout' | 'aborted' | 'missing_timing'
}

async function speak(bench: Bench, run: HardwareRun, mode: Trial['mode'], example?: Example): Promise<Trial> {
  const { coordinator, window, events, metrics } = bench
  const thinking = mode === 'interrupt' ? 'disabled' : mode
  if (coordinator.currentSettings.thinking !== thinking) {
    await coordinator.handleCommand({
      type: 'SETTINGS_SET', requestId: randomUUID(), revision: coordinator.currentSettings.revision, patch: { thinking },
    })
    if (coordinator.currentSettings.thinking !== thinking) throw new Error('思考档切换失败')
  }
  if (['auth_failed', 'cooldown'].includes(coordinator.llmState)) throw new Error('模型已阻断或限流')
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(90000)])
  const done = once(events, 'speak_done', { signal })
  let id: string | null = null
  const started = (event: ServerPayloads['STATE_THINKING']) => { id = event.id }
  let played: number | null = null
  let cut: number | null = null
  let timer: NodeJS.Timeout | undefined
  const playback = (event: ServerPayloads['playback_start']) => {
    if (played !== null) return
    played = event.ts
    if (mode === 'interrupt') timer = setTimeout(() => {
      cut = Date.now()
      coordinator.interrupt('operator')
    }, Math.max(0, played + 200 - Date.now()))
  }
  events.on('STATE_THINKING', started)
  events.on('playback_start', playback)
  try {
    const arrived = Date.now()
    window.accept({
      id: randomUUID(), source: 'bilibili', uid: example?.nickname ?? randomUUID(), nickname: '隔离验收',
      text: '今天直播效果怎么样呀？', ts: arrived, intensity: 0.2, tags: ['chat'],
      ...example,
    })
    const terminal = await done.then(([result]) => result as ServerPayloads['speak_done'], error => {
      if (!signal.aborted) throw error
      return null
    })
    const finished = Date.now()
    if (!terminal) {
      coordinator.interrupt('operator')
      return { id, mode, arrived, played, finished, cut, ok: false, stages: null,
        failure: run.signal.aborted ? 'aborted' : 'timeout' }
    }
    const timing = metrics.latestTurn
    if (!timing || terminal.id !== timing.id)
      return { id: terminal.id, mode, arrived, played, finished, cut, ok: false, stages: null, failure: 'missing_timing' }
    const ok = mode === 'interrupt' ? cut !== null && terminal.cancelled : terminal.ok
    return { id: terminal.id, mode, arrived, played, finished, cut, ok, stages: timing.stages }
  } finally {
    clearTimeout(timer)
    events.off('STATE_THINKING', started)
    events.off('playback_start', playback)
  }
}

function unmeasured(trial: Trial, measurementError: string | null = null) {
  return { ...trial, measurementError, gap: null, noiseRms: null, threshold: null, tailMs: null,
    arrivalToDecisionMs: null, decisionToFirstTokenMs: null, firstTokenToPcmMs: null,
    pcmToSubmitMs: null, submitToAudibleMs: null, pcmToAudibleMs: null, endToEndMs: null }
}

// process-loopback.cpp emits a fixed 44-byte PCM16 stereo header and a QPC-derived origin.
// Read just the relevant spans, including a quiet reference before each turn.
export async function measureLoopback(dir: string, trials: Trial[]) {
  const journal = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const loop = journal.filter(e => e.source === 'loopback')
  const ready = loop.find(e => e.type === 'ready')
  const clock = loop.find(e => e.type === 'clock')
  const captured = loop.find(e => e.type === 'captured')
  const gaps = loop.filter(e => e.type === 'capture_gap')
  if (!Number.isFinite(clock?.startedAt) || !captured || !ready || !Number.isInteger(ready.pid) ||
      ready.channels !== 2 || ready.sampleRate !== 48000 || loop.some(e => e.devicePid !== ready.pid) ||
      captured.discontinuities !== 0 || !Number.isSafeInteger(captured.samples) ||
      gaps.some(g => !Number.isSafeInteger(g.atSample) || g.atSample < 0 || !Number.isSafeInteger(g.samples) ||
        g.samples <= 0 || g.atSample + g.samples > captured.samples) ||
      captured.insertedSilenceSamples !== gaps.reduce((n, g) => n + g.samples, 0) ||
      loop.length !== 3 + gaps.length || journal.some(e => e.type === 'audit.limit'))
    throw new Error('回环时钟、连续性或日志不完整 ' + dir)
  const file = await open(join(dir, 'loopback.wav'), 'r')
  try {
    const frames = captured.samples
    const header = Buffer.alloc(44)
    await file.read(header, 0, 44, 0)
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
        header.readUInt16LE(20) !== 1 || header.readUInt16LE(22) !== 2 || header.readUInt32LE(24) !== 48000 ||
        header.readUInt16LE(34) !== 16 || header.toString('ascii', 36, 40) !== 'data' ||
        header.readUInt32LE(40) !== frames * 4 || (await file.stat()).size !== 44 + frames * 4)
      throw new Error('回环 WAV 格式或长度不符')
    const bins = async (from: number, until: number) => {
      const start = Math.round((from - clock.startedAt) * 48)
      const count = Math.floor((until - from) / 5)
      if (start < 0 || count <= 0 || start + count * 240 > frames) throw new Error('录音未覆盖测量区间')
      const data = Buffer.alloc(count * 960)
      const { bytesRead } = await file.read(data, 0, data.length, 44 + start * 4)
      if (bytesRead !== data.length) throw new Error('回环录音短读')
      const values = new Int16Array(data.buffer, data.byteOffset, data.length / 2)
      return Array.from({ length: count }, (_, i) => {
        let energy = 0
        for (let j = i * 480; j < (i + 1) * 480; j++) energy += values[j] ** 2
        return Math.sqrt(energy / 480) / 32768
      })
    }
    const rows = []
    for (const trial of trials) {
      const { arrived, finished, played, cut, stages } = trial
      if (!stages) {
        rows.push(unmeasured(trial))
        continue
      }
      // A cutoff acknowledgement can precede the end of the device buffer.
      const until = cut === null ? finished + 150 : Math.max(finished + 150, cut + interruptBudgetMs + 50)
      if (arrived - 180 < clock.startedAt || until > clock.startedAt + frames / 48) {
        rows.push(unmeasured(trial, '录音未覆盖测量区间'))
        continue
      }
      // The capture worker can insert silence at device shutdown, outside the final trial.
      const gap = gaps.some(g => clock.startedAt + g.atSample / 48 < until &&
        clock.startedAt + (g.atSample + g.samples) / 48 > arrived - 180)
      const noise = await bins(arrived - 180, arrived - 30)
      const noiseRms = Math.sqrt(noise.reduce((sum, value) => sum + value ** 2, 0) / noise.length)
      const threshold = Math.max(1 / 32768, noiseRms) * 10 ** (12 / 20)
      const pcm = journal.find(e => e.source === 'tts' && e.id === trial.id && e.type === 'pcm' && e.sampleCount > 0)
      const visible = trial.example ? journal.filter(e => e.source === 'hub' && e.id === trial.id &&
        e.type === 'control' && typeof e.text_chunk === 'string') : []
      const firstBody = visible.find(e => e.text_chunk.trim())
      const metrics = trial.example && journal.find(e => e.source === 'hub' && e.id === trial.id && e.type === 'metrics')
      const network = trial.example ? journal.filter(e => e.source === 'llm' && e.id === trial.id) : []
      const submit = journal.find(e => e.source === 'device' && e.id === trial.id && e.type === 'first_submit')
      // Process loopback can precede the estimated DAC time. Never include audio before the first write.
      const from = Math.max(arrived, submit?.observedAt ?? pcm?.observedAt ?? played ?? finished)
      const audio = gap || played === null || from + 5 > until ? [] : await bins(from, until)
      const first = audio.findIndex(value => value > threshold)
      const heard = first < 0 ? null : from + first * 5
      const last = audio.findLastIndex(value => value > threshold)
      const end = last < 0 ? null : from + (last + 1) * 5
      const measurementError = cut === null || heard === null || end === null ? null :
        end < cut ? '打断前可听音频已结束' : heard > cut ? '打断前未检测到起音' : null
      const tail = cut === null || end === null || measurementError ? null : end - cut
      rows.push({ ...trial, measurementError, gap, noiseRms, threshold, tailMs: tail,
        ...(trial.example && {
          reply: visible.map(e => e.text_chunk).join(''),
          usage: metrics?.usage ?? null,
          attempts: network.filter(e => e.type === 'request').length,
          reused: network.findLast(e => e.type === 'socket')?.reused ?? null,
          tlsReadyMs: network.findLast(e => e.type === 'tls_ready')?.elapsedMs ?? null,
          firstBytesMs: network.findLast(e => e.type === 'first_bytes')?.elapsedMs ?? null,
          // Count visible text after emotion markers and filtering, on the same clock as the recording.
          arrivalToBodyMs: firstBody ? firstBody.observedAt - arrived : null,
          arrivalToPcmMs: pcm ? pcm.observedAt - arrived : null,
          arrivalToTokenMs: metrics?.firstTokenMs == null || stages.window === null || stages.queue === null
            ? null : Math.round(stages.window + stages.queue + metrics.firstTokenMs),
        }),
        arrivalToDecisionMs: stages.window,
        decisionToFirstTokenMs: stages.queue === null || stages.request === null || stages.token === null
          ? null : stages.queue + stages.request + stages.token,
        firstTokenToPcmMs: stages.reasoning === null || stages.sentence === null || stages.synthesis === null
          ? null : stages.reasoning + stages.sentence + stages.synthesis,
        pcmToSubmitMs: !submit || !pcm ? null : Math.round(submit.observedAt - pcm.observedAt),
        submitToAudibleMs: heard === null || !submit ? null : Math.round(heard - submit.observedAt),
        pcmToAudibleMs: heard === null || !pcm ? null : Math.round(heard - pcm.observedAt),
        endToEndMs: heard === null ? null : Math.round(heard - arrived),
      })
    }
    return { trials: rows, gaps: gaps.map(g => ({ atSample: g.atSample, samples: g.samples })) }
  } finally {
    await file.close()
  }
}

type Measured = Awaited<ReturnType<typeof measureLoopback>>['trials']
function summarize(rows: Measured) {
  const times = (key: keyof Measured[number]) => computeQuantiles(
    rows.flatMap(row => row.ok && typeof row[key] === 'number' ? [row[key]] : [])
  )
  return {
    attempted: rows.length, missed: rows.filter(r => !r.ok || r.endToEndMs === null || r.measurementError).length,
    timeouts: rows.filter(r => r.failure === 'timeout').length,
    aborted: rows.filter(r => r.failure === 'aborted').length,
    within800Ms: rows.filter(r => r.ok && r.endToEndMs !== null && r.endToEndMs <= 800).length,
    arrivalToDecisionMs: times('arrivalToDecisionMs'), decisionToFirstTokenMs: times('decisionToFirstTokenMs'),
    firstTokenToPcmMs: times('firstTokenToPcmMs'), pcmToAudibleMs: times('pcmToAudibleMs'),
    pcmToSubmitMs: times('pcmToSubmitMs'), submitToAudibleMs: times('submitToAudibleMs'),
    endToEndMs: times('endToEndMs'), interruptTailMs: times('tailMs'),
  }
}

export function summarizeWarmLoopback(rows: Measured) {
  const warm = summarize(rows.filter(t => t.mode !== 'interrupt'))
  const warmDisabled = summarize(rows.filter(t => t.mode === 'disabled'))
  const warmLow = summarize(rows.filter(t => t.mode === 'low'))
  // Only normal turns with thinking disabled count toward the hardware latency budgets.
  const disabledWithinBudget = (warmDisabled.endToEndMs.p95 ?? Infinity) <= 800 &&
    (warmDisabled.arrivalToDecisionMs.p95 ?? Infinity) <= budgetMs.arrivalToDecision &&
    (warmDisabled.decisionToFirstTokenMs.p95 ?? Infinity) <= budgetMs.decisionToFirstToken &&
    (warmDisabled.firstTokenToPcmMs.p95 ?? Infinity) <= budgetMs.firstTokenToPcm &&
    (warmDisabled.pcmToAudibleMs.p95 ?? Infinity) <= budgetMs.pcmToAudible
  return { warm, warmDisabled, warmLow, disabledWithinBudget }
}

export function runLoopbackLatency(options: LatencyAcceptanceOptions) {
  return withHardware('latency', { ...options, replayReplies: options.pilot ? replayReplies : undefined }, async run => {
    run.config.fillerFiles = []
    const pilot = options.pilot
    const eligible = pilot ? examples.length : options.eligible ?? 200
    const cold = pilot ? 0 : options.cold ?? 5
    const attempts = examples.length * pilotModes.length
    if (pilot) {
      run.config.persona = DEFAULT_PERSONA
      run.config.viewerProfilesEnabled = false
      run.requestBudget = { remaining: attempts, maxTokens: 384 }
    }
    const sessions = []
    let stopped: string | null = null
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
    for (let i = 0; i < (pilot ? pilotModes.length : cold + 1); i++) {
      const warm = i >= cold
      // Each capture has one wall-clock origin. Check the gaps between trials too.
      const origin = Date.now() - performance.now()
      let previous = origin
      let maxClockDriftMs = 0
      const checkClock = () => {
        const offset = Date.now() - performance.now()
        maxClockDriftMs = Math.max(maxClockDriftMs, Math.abs(offset - origin), Math.abs(offset - previous))
        previous = offset
        if (maxClockDriftMs > 20) throw new Error(`回环期间系统时钟偏移 ${maxClockDriftMs.toFixed(1)} ms`)
      }
      let bench: Bench
      try { bench = await openBench(run, pilot ? pilotModes[i] : warm ? 'warm' : 'cold-' + i, true) }
      catch (error) { stopped = reason(error); break }
      const trials: Trial[] = []
      let info
      let closeError: string | undefined
      try {
        for (let n = 0; n < (pilot ? eligible : warm ? eligible + interruptCount : 1); n++) {
          await bench.audit.waitForLoopback(run.signal)
          const mode = pilot ? pilotModes[i] : n >= eligible ? 'interrupt' : warm && n % 4 === 0 ? 'low' : 'disabled'
          checkClock()
          const example = pilot ? examples[n] : undefined
          const trial = await speak(bench, run, mode, example)
          if (example) trial.example = example
          // A clock jump invalidates the capture, but the attempt still counts.
          trials.push(trial)
          checkClock()
          if (trial.failure) {
            stopped = { timeout: '轮次超过 90 秒', aborted: '验收被中止', missing_timing: '轮次计时缺失' }[trial.failure]
            break
          }
          await delay(350, undefined, { signal: run.signal })
          if (pilot && !trial.ok) { stopped = '小样轮次失败，停止后续调用'; break }
        }
      } catch (error) {
        stopped = reason(error)
      } finally {
        info = bench.info()
        try { await bench.close() }
        catch (error) {
          closeError = reason(error)
          stopped ??= closeError
        }
      }
      const directory = bench.audit.directory!
      const session = { directory, ...info, warm, ...(closeError !== undefined && { closeError }) }
      try {
        checkClock()
        sessions.push({ ...session, maxClockDriftMs, ...await measureLoopback(directory, trials) })
      } catch (error) {
        const measurementError = reason(error)
        stopped ??= measurementError
        sessions.push({ ...session, maxClockDriftMs, measurementError, trials: trials.map(t => unmeasured(t, measurementError)), gaps: null })
      }
      if (stopped) break
    }
    const all = sessions.filter(s => s.warm).flatMap(s => s.trials)
    const { warm, warmDisabled, warmLow, disabledWithinBudget } = summarizeWarmLoopback(all)
    const preempted = summarize(all.filter(t => t.mode === 'interrupt'))
    const invalid = sessions.flatMap(s => s.trials).find(t => t.measurementError)?.measurementError
    const complete = stopped === null && !invalid && sessions.every(s => s.trials.every(t => t.ok && t.endToEndMs !== null &&
      t.pcmToAudibleMs !== null && t.pcmToAudibleMs >= 0 && t.arrivalToDecisionMs !== null &&
      t.decisionToFirstTokenMs !== null && t.firstTokenToPcmMs !== null))
    const gap = sessions.some(s => s.trials.some(t => t.gap))
    const continuous = sessions.every(s => !s.activeUnderruns && !s.deviceRestarts && !s.ttsRestarts)
    // A restart can invalidate the recording too. Keep the observed failure even if measurement stops.
    const failed = !continuous || sessions.some(s => s.trials.some(t => !t.ok && t.failure !== 'aborted'))
    if (pilot && run.requestBudget) {
      const measured = complete && !gap && all.length === attempts && all.every(row =>
        'arrivalToBodyMs' in row && row.arrivalToBodyMs != null && row.arrivalToTokenMs != null && row.arrivalToPcmMs != null)
      return {
        status: failed ? 'FAIL' : 'INCOMPLETE',
        observed: {
          mode: 'pilot', model: run.config.llmModel, requestLimit: attempts, requests: attempts - run.requestBudget.remaining,
          maxTokens: run.requestBudget.maxTokens, measured, continuous, stopped, sessions,
          disabled: warmDisabled, low: warmLow,
        },
        limit: !continuous ? '播放期欠载或进程重启' : stopped ?? invalid ?? (!measured ? '小样测量缺失'
          : '仅供小样对照，未覆盖全量、冷启动及打断门槛'),
      }
    }
    const interruptWithinBudget = preempted.interruptTailMs.n === interruptCount &&
      (preempted.interruptTailMs.max ?? Infinity) <= interruptBudgetMs
    const met = complete && continuous && interruptWithinBudget && disabledWithinBudget
    const full = run.llm === 'configured-remote' && eligible >= 200 && cold >= 5 &&
      sessions.every(s => cudaBackendPattern.test(s.worker?.backend ?? ''))
    return {
      status: failed ? 'FAIL' : stopped || gap || invalid ? 'INCOMPLETE' : !complete || !interruptWithinBudget ? 'FAIL'
        : !full ? 'INCOMPLETE' : met ? 'PASS' : 'FAIL',
      observed: {
        mode: 'wasapi-process-loopback', budgets: { ...budgetMs, endToEnd: 800, interruptTail: interruptBudgetMs },
        binMs: 5, noiseMarginDb: 12, complete, continuous, interruptWithinBudget, met, warm, preempted,
        stopped, cold: summarize(sessions.filter(s => !s.warm).flatMap(s => s.trials)),
        warmDisabled, warmLow,
        sessions,
      },
      limit: !continuous ? '播放期欠载或声卡、合成进程重启' : stopped ?? invalid ?? (gap ? '回环采集缺口覆盖了测量区间'
        : !complete ? '正文波形或计时缺失、轮次失败'
        : !interruptWithinBudget ? '打断尾音缺失或超过 200 ms'
        : !full ? '仅签收实测范围。线上全量需要真实远端模型、CUDA、至少 200 轮暖机及 5 轮独立冷启'
        : met ? null : '实测超过延迟预算'),
    }
  })
}
