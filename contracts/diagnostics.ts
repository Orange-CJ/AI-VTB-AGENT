import type { DanmakuSource } from './wire'

// Durations in milliseconds. A missing endpoint leaves a gap, never a synthetic zero.
export const timingStages = [
  'window', 'queue', 'request', 'token', 'reasoning', 'sentence',
  'synthesis', 'buffer', 'submit', 'device', 'total',
] as const
export type TimingStage = typeof timingStages[number]
export interface TurnTiming {
  id: string
  outcome: 'ok' | 'interrupted' | 'incomplete'
  stages: Record<TimingStage, number | null>
}
export interface TimingHistory {
  turns: TurnTiming[]
  percentiles: Record<TimingStage, { n: number; p50: number | null; p95: number | null }>
}

export const llmStates = ['no_key', 'auth_failed', 'cooldown', 'requesting', 'receiving', 'idle', 'timeout', 'error'] as const
export const replyLimits = { pending: 6, chats: 3, history: 30, chatMs: 15_000, paidMs: 60_000 } as const
export const paidOutcomes = ['replied', 'failed', 'expired', 'cancelled', 'revoked', 'overflow', 'filtered', 'interrupted'] as const
export type PaidOutcome = typeof paidOutcomes[number]
export interface ReplyItem {
  id: string
  kind: 'chat' | 'sc' | 'gift' | 'guard'
  nickname: string
  text: string
}
export interface ReplyStatus {
  current: ReplyItem | null
  paused: boolean
  busy: boolean
  waiting: (ReplyItem & { remainingMs: number; pinned: boolean })[]
  recentPaid: (ReplyItem & { outcome: PaidOutcome; at: number })[]
}
export type QueueAction = { op: 'pause' | 'resume' } | { op: 'skip' | 'pin' | 'unpin' | 'reply'; id: string }
export const astraStates = ['off', 'warming', 'ready', 'fallback', 'quota'] as const
export const astraLoginStates = ['missing', 'stored', 'waiting', 'success', 'failed'] as const
export interface AstraStatus {
  login: typeof astraLoginStates[number]
  state: typeof astraStates[number]
  runningModel: string
  enabled: boolean
  model: string
  revision: number
  issue: string
}
export interface OperatorStatus extends ReplyStatus {
  astra?: AstraStatus
  llm: typeof llmStates[number]
  cooldownMs: number
  lastReplyAt: number | null
  failures: number
}

export interface OperatorDiagnostics {
  timing: TimingHistory
  llm: OperatorStatus['llm']
  tts: { ready: boolean; pid: number; restarts: number }
  device: { ready: boolean; pid: number; bufferedMs: number | null; underruns: number }
  input: { source: DanmakuSource; state: 'disabled' | 'offline' | 'receiving' | 'replay' | 'ended'; pending: number; drops: Record<string, number> }
  memory: { lastSavedAt: number | null; pending: boolean; failures: number }
  obsConnections: number
  modelUrl: string
}
