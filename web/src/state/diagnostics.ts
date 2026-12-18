import { astraLoginStates, astraStates, llmStates, paidOutcomes, replyLimits, timingStages, type OperatorDiagnostics, type OperatorStatus } from '../../../contracts/diagnostics'
import { astraModelPattern } from '../../../contracts/wire'
import { decodeModelPath } from '../../../contracts/modelAssets.mjs'
import { watchOperatorResource, type OperatorContext, type ReadStatus } from './operatorPolling'

type Input = OperatorDiagnostics['input']
const inputLabels: Record<Input['state'], string> = {
  disabled: '未配置房间', offline: '离线', receiving: '已启用', replay: '回放中', ended: '读取完毕',
}
export function isInputState(value: unknown): value is Input['state'] {
  return typeof value === 'string' && Object.hasOwn(inputLabels, value)
}
export function inputStateLabel(state: Input['state'], source?: Input['source']) {
  return source === 'replay' && state === 'offline' ? '读取失败' : inputLabels[state]
}

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const timestamp = (n: unknown) => count(n) && Number.isFinite(new Date(n).getTime())
const duration = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const validLlm = (v: unknown) => llmStates.some(state => state === v)
export const llmLabels: Record<OperatorStatus['llm'], string> = {
  no_key: '未配置密钥', auth_failed: '鉴权失败', cooldown: '限流冷却', requesting: '请求中',
  receiving: '接收中', idle: '空闲', timeout: '响应超时', error: '请求失败',
}

function isAstraStatus(v: unknown) {
  return record(v) && astraStates.some(state => state === v.state) && count(v.revision) &&
    astraLoginStates.some(login => login === v.login) &&
    typeof v.enabled === 'boolean' && typeof v.issue === 'string' &&
    [v.model, v.runningModel].every(id => id === '' || (typeof id === 'string' && astraModelPattern.test(id)))
}

export function isOperatorStatus(v: unknown): v is OperatorStatus {
  const item = (x: unknown): x is Record<string, unknown> => record(x) &&
    typeof x.id === 'string' && x.id.length > 0 && x.id.length <= 80 &&
    typeof x.kind === 'string' && ['chat', 'sc', 'gift', 'guard'].includes(x.kind) &&
    typeof x.nickname === 'string' && typeof x.text === 'string'
  return record(v) && validLlm(v.llm) && count(v.cooldownMs) && count(v.failures) &&
    (v.astra === undefined || isAstraStatus(v.astra)) &&
    typeof v.paused === 'boolean' && typeof v.busy === 'boolean' && (v.current === null || item(v.current)) &&
    Array.isArray(v.waiting) && v.waiting.length <= replyLimits.pending &&
    v.waiting.every(x => item(x) && typeof x.pinned === 'boolean' && count(x.remainingMs)) &&
    Array.isArray(v.recentPaid) && v.recentPaid.length <= replyLimits.history &&
    v.recentPaid.every(x => item(x) && x.kind !== 'chat' && timestamp(x.at) && paidOutcomes.some(o => o === x.outcome)) &&
    (v.lastReplyAt === null || timestamp(v.lastReplyAt))
}

export function isOperatorDiagnostics(value: unknown): value is OperatorDiagnostics {
  if (!record(value)) return false
  const { timing, llm, tts, device, input, memory, obsConnections, modelUrl } = value
  if (!record(timing) || !Array.isArray(timing.turns) || timing.turns.length > 100 || !record(timing.percentiles))
    return false
  const ids = new Set<string>()
  for (const turn of timing.turns) {
    if (!record(turn) || typeof turn.id !== 'string' || !turn.id || ids.has(turn.id) ||
        typeof turn.outcome !== 'string' || !['ok', 'interrupted', 'incomplete'].includes(turn.outcome)) return false
    ids.add(turn.id)
    const { stages } = turn
    if (!record(stages) || !timingStages.every(k => stages[k] === null || duration(stages[k]))) return false
  }
  for (const key of timingStages) {
    const stats = timing.percentiles[key]
    if (!record(stats) || !count(stats.n) || stats.n !== timing.turns.filter(t => t.stages[key] !== null).length)
      return false
    if (stats.n === 0 ? stats.p50 !== null || stats.p95 !== null
      : !duration(stats.p50) || !duration(stats.p95) || stats.p50 > stats.p95) return false
  }
  return validLlm(llm) &&
    record(tts) && typeof tts.ready === 'boolean' && count(tts.pid) && count(tts.restarts) &&
    record(device) && typeof device.ready === 'boolean' && count(device.pid) && count(device.underruns) &&
    (device.bufferedMs === null || duration(device.bufferedMs)) &&
    record(input) && typeof input.source === 'string' && ['web', 'blivechat', 'replay'].includes(input.source) &&
    isInputState(input.state) &&
    count(input.pending) && record(input.drops) &&
    Object.entries(input.drops).every(([key, n]) => key.length > 0 && key.length <= 100 && count(n)) &&
    record(memory) && typeof memory.pending === 'boolean' && count(memory.failures) &&
    (memory.lastSavedAt === null || (count(memory.lastSavedAt) && Number.isFinite(new Date(memory.lastSavedAt).getTime()))) &&
    count(obsConnections) && typeof modelUrl === 'string' && (!modelUrl || decodeModelPath(modelUrl) !== null)
}

export type DiagnosticsState = OperatorDiagnostics | ReadStatus

export function watchDiagnostics(ctx: OperatorContext, publish: (state: DiagnosticsState) => void): () => void {
  return watchOperatorResource(ctx, '/metrics?diagnostics=1', isOperatorDiagnostics, publish).dispose
}
