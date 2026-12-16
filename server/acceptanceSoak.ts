import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { ServerPayloads, Usage } from '../contracts/index'
import { ReplayInput } from './DanmakuClient'
import { digest } from './Window'
import { normalizeEventId, sanitizeChildEnv } from './types'
import { computeQuantiles } from './acceptance'
import { openBench, withHardware, type HardwareOptions, type HardwareRun } from './acceptanceRuntime'

export interface SoakOptions extends HardwareOptions {
  input: string
  wallHours: number
  minTurns: number
  speed: number
}

const exec = promisify(execFile)
const minute = 60000
const cacheWindowMs = 15 * minute
const MiB = 1024 * 1024
async function resources(tts: number, device: number, audio: number, signal: AbortSignal) {
  const options = { windowsHide: true, timeout: 8000, env: sanitizeChildEnv(), signal }
  const rss: Record<number, number> = { [process.pid]: process.memoryUsage().rss }
  const errors: string[] = []
  let gpu: { index: number; usedMiB: number }[] = []
  const workers = new Set([tts, device, audio])
  try {
    const ids = [...workers].filter(pid => pid > 0).join(',')
    if (!ids) throw new Error('Missing worker PIDs')
    const windows = process.platform === 'win32'
    // A missing PID can give a pipeline exit code 1 even with SilentlyContinue.
    // Enumerate survivors, then explicitly account for every missing process below.
    const { stdout } = windows
      ? await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          'foreach ($p in (Get-Process -Id ' + ids + ' -ErrorAction SilentlyContinue)) { "$($p.Id) $($p.WorkingSet64)" }'], options)
      : await exec('ps', ['-o', 'pid=,rss=', '-p', ids], options)
    for (const row of stdout.trim().split(/\r?\n/)) {
      const [pid, bytes] = row.trim().split(/\s+/).map(Number)
      if (workers.has(pid) && bytes > 0) rss[pid] = bytes * (windows ? 1 : 1024)
    }
    for (const pid of workers) if (!rss[pid]) errors.push(pid ? 'Missing RSS for PID ' + pid : 'Missing worker PID')
  } catch (error) { errors.push(String(error)) }
  if (!signal.aborted) {
    try {
      const { stdout } = await exec('nvidia-smi', ['--query-gpu=index,memory.used', '--format=csv,noheader,nounits'], options)
      gpu = stdout.trim().split(/\r?\n/).map(line => {
        const [index, usedMiB] = line.split(',').map(Number)
        if (!Number.isInteger(index) || !(usedMiB >= 0)) throw new Error('Invalid GPU counters')
        return { index, usedMiB }
      })
    } catch (error) { errors.push(String(error)) }
  }
  const totalMiB = [...workers].every(pid => rss[pid]) ? Object.values(rss).reduce((sum, n) => sum + n, 0) / MiB : null
  return { nodePid: process.pid, rss, totalMiB, gpu, errors }
}

function memoryGrowth(samples: { elapsedMs: number; totalMiB: number | null }[], wallMs: number) {
  const median = (from: number, to: number) => computeQuantiles(samples.flatMap(s =>
    s.elapsedMs >= from && s.elapsedMs < to && s.totalMiB !== null ? [s.totalMiB] : []
  ))
  const first = median(15 * minute, 20 * minute)
  const last = median(wallMs - 5 * minute, wallMs)
  if (wallMs < 25 * minute || first.n < 4 || last.n < 4 || first.p50 === null || last.p50 === null) return null
  const deltaMiB = last.p50 - first.p50
  const withinBudget = deltaMiB * MiB < 300_000_000 || deltaMiB < first.p50 * 0.2
  return { first, last, deltaMiB, ratio: deltaMiB / first.p50, withinBudget }
}

type CacheBucket = { interval: number; hit: number; miss: number; missing: number; stoppedEarly: number }

export function recordCacheUsage(bucket: CacheBucket, usage: Usage | null, stoppedEarly: boolean) {
  if (usage === null && stoppedEarly) bucket.stoppedEarly++
  else if (usage?.prompt_cache_hit_tokens === undefined || usage.prompt_cache_miss_tokens === undefined) bucket.missing++
  else {
    bucket.hit += usage.prompt_cache_hit_tokens
    bucket.miss += usage.prompt_cache_miss_tokens
  }
}

export function cacheStability(buckets: readonly { interval: number; hitRate: number | null }[], measuredMs: number) {
  // Compare every complete quarter-hour after the first hour, including overruns.
  const end = Math.floor(measuredMs / cacheWindowMs)
  const complete = buckets.filter(b => b.interval >= 3 && b.interval < end)
  const baseline = complete.find(b => b.interval === 3)?.hitRate
  for (const { hitRate } of complete) {
    if (hitRate === 0 || (hitRate !== null && baseline != null &&
        Math.abs(hitRate - baseline) > 0.1 + Number.EPSILON)) return false
  }
  if (end < 16 || complete.length !== end - 3 || complete.some(b => b.hitRate === null)) return null
  return true
}

async function exercise(run: HardwareRun, options: SoakOptions) {
  const { input, speed, wallHours, minTurns } = options
  const wallMs = wallHours * 60 * minute
  if (!Number.isFinite(wallMs) || wallMs <= 0 || wallMs > 0x7fffffff || !Number.isSafeInteger(minTurns) ||
      minTurns < 1 || !Number.isFinite(speed) || speed <= 0 || speed > 100) throw new Error('无效的长稳验收参数')
  const source = await stat(input)
  if (!source.isFile() || !source.size) throw new Error('回放文件为空或不是文件')
  const bench = await openBench(run, 'state', false)
  const { coordinator, events, window, metrics } = bench
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const counters = { cycles: 0, inputs: 0, revoked: 0, completed: 0, failed: 0, cancelled: 0 }
  const usageAt: Record<number, Usage | null> = {}
  const rawUsageAt: Record<number, object | null> = {}
  const promptTokens: (number | undefined)[] = []
  const last100: Record<number, ReturnType<typeof computeQuantiles>> = {}
  const cache: CacheBucket[] = []
  const samples: ({ elapsedMs: number } & Awaited<ReturnType<typeof resources>> & ReturnType<typeof bench.info>)[] = []
  const log = (file: string, data: unknown) => appendFileSync(join(run.root, file), JSON.stringify(data) + '\n')
  const end = new AbortController()
  const signal = AbortSignal.any([run.signal, end.signal])
  let atWall: Record<string, number> | null = null
  const reasons = new Set<string>()
  let playbackFailed = false
  const stop = (error: unknown, failed = false) => {
    reasons.add(error instanceof Error ? error.message : String(error))
    playbackFailed ||= failed
    end.abort()
  }
  const reached = () => atWall !== null && counters.completed >= minTurns
  const busy = () => window.hasCandidates || coordinator.pendingCount > 0 || coordinator.operatorStatus.busy
  // A revoked or rejected message can leave the replay idle until its next timestamp.
  let stalled: NodeJS.Timeout | undefined
  let lastSuccessMs = 0
  const stallLimit = 2 * minute
  const watchProgress = () => {
    if (!busy()) {
      clearTimeout(stalled)
      stalled = undefined
    } else stalled ??= setTimeout(() => {
      stalled = undefined
      if (busy()) stop('有待处理消息且连续两分钟无成功播报', true)
    }, stallLimit)
  }
  let usage: Usage | null = null
  let rawUsage: object | null = null
  let finishedId: string | undefined
  let blockedId: string | undefined
  events.on('content_finished', (id: string) => { finishedId = id })
  events.on('safety_blocked', (id: string) => { blockedId = id })
  events.on('provider_usage', (value: object) => { rawUsage = value })
  events.on('metrics', (e: ServerPayloads['metrics']) => { usage = e.usage })
  events.on('speak_done', (e: ServerPayloads['speak_done']) => {
    const ms = elapsed()
    if (e.ok) {
      clearTimeout(stalled)
      stalled = undefined
      lastSuccessMs = ms
      counters.completed++
      promptTokens.push(usage?.prompt_tokens)
      if (promptTokens.length > 100) promptTokens.shift()
      if ([500, 7000].includes(counters.completed)) {
        usageAt[counters.completed] = usage
        rawUsageAt[counters.completed] = rawUsage
        last100[counters.completed] = computeQuantiles(promptTokens.filter(v => v !== undefined))
      }
    } else if (e.cancelled) counters.cancelled++
    else counters.failed++
    const interval = Math.floor(ms / cacheWindowMs)
    if (cache.at(-1)?.interval !== interval) cache.push({ interval, hit: 0, miss: 0, missing: 0, stoppedEarly: 0 })
    // A cancellation after finish_reason still owes usage. A local safety reply can be ok.
    const stoppedEarly = (e.cancelled || blockedId === e.id) && finishedId !== e.id && rawUsage === null && usage === null
    recordCacheUsage(cache.at(-1)!, usage, stoppedEarly)
    try {
      const timing = metrics.latestTurn
      log('turns.jsonl', { elapsedMs: ms, ...e, usage, stoppedEarly, timing: timing?.id === e.id ? timing : null })
    } catch (error) { stop(error) }
    usage = null
    rawUsage = null
    finishedId = blockedId = undefined
    // speak_done is emitted immediately before the coordinator releases the active turn.
    queueMicrotask(watchProgress)
    if (reached()) end.abort()
    if (coordinator.llmState === 'auth_failed') stop('模型鉴权失败', true)
    else if (coordinator.operatorStatus.failures >= 5) stop('连续五轮回复失败', true)
  })
  const sample = async () => {
    if (run.signal.aborted) return
    const info = bench.info()
    const elapsedMs = elapsed()
    const counts = { ...counters }
    const row = { elapsedMs, ...counts, ...info, ...await resources(info.ttsPid, info.devicePid, info.audioPid, run.signal) }
    if (run.signal.aborted) return
    log('resources.jsonl', row)
    samples.push(row)
  }
  let sampling = sample().catch(stop)
  const interval = setInterval(() => { sampling = sampling.then(sample).catch(stop) }, minute)
  const deadline = setTimeout(() => {
    atWall = { elapsedMs: elapsed(), ...counters }
    if (reached()) end.abort()
  }, wallMs)
  console.error(JSON.stringify({ type: 'soak.started', directory: run.root, wallHours, minTurns }))
  let measuredMs: number
  let info
  try {
    while (!signal.aborted) {
      counters.cycles++
      const id = (raw: string) => counters.cycles + '-' + digest(normalizeEventId(raw))
      const previous = counters.inputs
      const completedBefore = counters.completed
      const replay = new ReplayInput(input, speed, run.config, ids => {
        counters.revoked += ids.length
        coordinator.revokeEvents(ids.map(id))
        watchProgress()
      })
      for await (const event of replay.events(signal)) {
        if (signal.aborted) break
        counters.inputs++
        window.accept({ ...event, ts: Date.now(), id: id(event.id) })
        watchProgress()
      }
      if (counters.inputs === previous && !signal.aborted) throw new Error('录制中没有可回放的消息')
      // Do not flush early or repeat a tiny recording faster than its turns can drain.
      while (busy()) {
        watchProgress()
        await delay(25, undefined, { signal })
      }
      // Replaying only cancellations or filtered inputs must not loop forever.
      if (!signal.aborted && counters.completed === completedBefore && elapsed() - lastSuccessMs >= stallLimit)
        throw new Error('整遍回放没有成功播报，且已连续两分钟无进展')
    }
  } catch (error) {
    if (!signal.aborted) stop(error)
  } finally {
    clearInterval(interval)
    clearTimeout(deadline)
    try {
      // The deadline stops input. Finish replies that were already admitted.
      if (reached()) while (busy() && !reasons.size && !run.signal.aborted) {
        watchProgress()
        await delay(25)
      }
      measuredMs = elapsed()
      info = bench.info()
      events.removeAllListeners()
      await sampling
      await sample().catch(stop)
    } finally {
      clearTimeout(stalled)
      await bench.close().catch(stop)
    }
  }
  // Keep partial results on interruption. Missing evidence alone is not a playback failure.
  if (run.signal.aborted) stop('验收被中止')
  const reason = [...reasons].join('。') || null
  const attempts = counters.completed + counters.failed + counters.cancelled
  const restarted = info.ttsRestarts > 0 || info.deviceRestarts > 0
  const growth = restarted || !atWall ? null : memoryGrowth(samples, wallMs)
  const samplingErrors = samples.filter(s => s.errors.length).length
  const cacheBuckets = cache.map(b => ({ ...b, hitRate: !b.missing && b.hit + b.miss ? b.hit / (b.hit + b.miss) : null }))
  const base = usageAt[500]?.prompt_tokens, later = usageAt[7000]?.prompt_tokens
  const bounded = base && later ? later <= base * 1.5 : null
  const cacheStable = cacheStability(cacheBuckets, measuredMs)
  const failed = playbackFailed || restarted || info.activeUnderruns > 0 || counters.failed > 0 ||
    growth?.withinBudget === false || bounded === false || cacheStable === false
  const limits = [reason ?? '仅测隔离内核、回放、Cosy 和设备。显存为整卡用量。外部弹幕进程、渲染器和人格盲评需另验，缺失的供应商用量不作推断']
  if (samplingErrors) limits.push(`${samplingErrors} 次资源采样不完整，详见 resources.jsonl`)
  if (atWall && wallMs >= 25 * minute && !growth)
    limits.push(restarted ? '进程重启，无法比较常驻内存' : '常驻内存基线或末段窗口不足 4 个完整样本')
  const missingUsage = [500, 7000].filter(n => n <= counters.completed && !usageAt[n]?.prompt_tokens)
  if (missingUsage.length) limits.push('第 ' + missingUsage.join('、') + ' 轮缺少有效 prompt_tokens，无法判定上下文有界')
  return {
    status: failed ? 'FAIL' as const : 'INCOMPLETE' as const,
    observed: {
      ...info, ...counters, wallHours, minTurns, elapsedMs: measuredMs, atWall, reached: reached(), reason,
      successRate: attempts > 0 ? counters.completed / attempts : null, metrics: metrics.snapshot(),
      usageAt, rawUsageAt, last100, bounded, cacheBuckets, cacheStable, memory: growth, samples: samples.length, samplingErrors,
      peakGpuUsedMiB: samples.length && samples.some(s => s.gpu.length)
        ? Math.max(...samples.flatMap(s => s.gpu.map(g => g.usedMiB))) : null,
      revision: coordinator.currentSettings.revision,
    },
    limit: limits.join('。'),
  }
}

export function runSoak(options: SoakOptions) {
  return withHardware('soak', options, run => exercise(run, options))
}
