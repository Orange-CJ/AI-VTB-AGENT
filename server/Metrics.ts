import { timingStages, type DanmakuSource, type FaultCode, type Health, type TimingHistory, type TurnTiming } from '../contracts/index'
export class Metrics {
  readonly counters = new Map<string, number>()
  readonly faults = new Set<FaultCode>()
  danmakuSource?: DanmakuSource
  readDanmakuState?: () => NonNullable<Health['danmakuState']>
  private readonly faultSources = new Map<FaultCode, Set<string>>()
  private samples = new Map<string, number[]>()
  private turns: TurnTiming[] = []
  recordTurn(turn: TurnTiming): void {
    if (this.turns.length === 100) this.turns.shift()
    this.turns.push(turn)
  }
  get latestTurn(): TurnTiming | undefined { return this.turns.at(-1) }
  timings(): TimingHistory {
    const percentiles = {} as TimingHistory['percentiles']
    for (const key of timingStages) {
      const values = this.turns.map(t => t.stages[key]).filter(v => v !== null).sort((a, b) => a - b)
      const n = values.length
      percentiles[key] = { n, p50: values[Math.ceil(n * 0.5) - 1] ?? null, p95: values[Math.ceil(n * 0.95) - 1] ?? null }
    }
    return { turns: this.turns.slice(), percentiles }
  }
  setFaultSource(code: FaultCode, source: string): void {
    const sources = this.faultSources.get(code) ?? new Set<string>()
    sources.add(source)
    this.faultSources.set(code, sources)
    this.faults.add(code)
  }
  clearFaultSource(code: FaultCode, source: string): void {
    const sources = this.faultSources.get(code)
    if (sources === undefined || !sources.delete(source) || sources.size !== 0) return
    this.faultSources.delete(code)
    this.faults.delete(code)
  }
  count(name: string, amount = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount)
  }
  sample(name: string, value: number): void {
    const items = this.samples.get(name) ?? []
    if (items.length === 2048) items.shift()
    items.push(value)
    this.samples.set(name, items)
  }
  health(): Health {
    return {
      ok: this.faults.size === 0,
      status: this.faults.size ? 'degraded' : 'ready',
      faults: [...this.faults],
      ...(this.danmakuSource !== undefined ? { danmakuSource: this.danmakuSource } : {}),
      ...(this.readDanmakuState && { danmakuState: this.readDanmakuState() }),
    }
  }
  p95(name: string): number | null {
    const values = this.samples.get(name)
    if (values === undefined || values.length === 0) return null
    const sorted = values.toSorted((a, b) => a - b)
    return sorted[Math.ceil(sorted.length * 0.95) - 1]
  }
  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      samples: Object.fromEntries(
        [...this.samples].map(([key, values]) => {
          const sorted = values.toSorted((a, b) => a - b)
          return [
            key,
            {
              n: sorted.length,
              p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
              p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
              max: sorted.at(-1),
            },
          ]
        })
      ),
    }
  }
}
