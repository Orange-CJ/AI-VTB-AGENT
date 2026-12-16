import { setTimeout as delay } from 'node:timers/promises'
import type { PersistedMemory } from './ContextManager'
import type { Metrics } from './Metrics'

const saveDelayMs = 500
const maxFailures = 5

export class MemoryWriter {
  private revision = 0
  private saved = 0
  private pending: PersistedMemory | null = null
  private active: { revision: number; done: Promise<boolean> } | null = null
  private queued: Promise<boolean> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private closing = false
  private lastSavedAt: number | null = null

  constructor(private readonly save: (state: PersistedMemory) => Promise<void>, private readonly metrics: Metrics) {}

  get status() {
    return { lastSavedAt: this.lastSavedAt, pending: this.pending !== null, failures: this.failures }
  }

  schedule = (state: PersistedMemory): void => {
    this.revision++
    this.pending = state
    if (this.failures >= maxFailures) this.failures = 0
    this.scheduleTimer()
  }

  private scheduleTimer(): void {
    if (this.closing || this.timer || this.active || this.queued || !this.pending || this.failures >= maxFailures) return
    this.timer = setTimeout(() => void this.write(), saveDelayMs * 2 ** Math.max(0, this.failures - 1))
  }

  // An ACK belongs to the first write covering this command, even if another snapshot arrives.
  flush = (): Promise<boolean> => {
    if (this.saved === this.revision) return Promise.resolve(true)
    if (this.active?.revision === this.revision) return this.active.done
    return this.force()
  }

  // Repeated revoke events must still retry a failed in-flight save, even without a new snapshot.
  force(): Promise<boolean> {
    if (this.queued) return this.queued
    if (!this.active) return this.write()
    this.queued = this.active.done.then(() => {
      this.queued = null
      return this.write()
    })
    return this.queued
  }

  private write(): Promise<boolean> {
    this.clearTimer()
    if (!this.pending) return Promise.resolve(true)
    const revision = this.revision
    const done = this.save(this.pending).then(
      () => {
        this.saved = revision
        this.lastSavedAt = Date.now()
        if (this.revision === revision) this.pending = null
        this.failures = 0
        this.metrics.clearFaultSource('config_io', 'memory_save')
        this.metrics.clearFaultSource('config_io', 'memory_load')
        return true
      },
      error => {
        this.failures++
        this.metrics.setFaultSource('config_io', 'memory_save')
        console.error('memory.save', String(error))
        return false
      }
    ).finally(() => {
      this.active = null
      this.scheduleTimer()
    })
    this.active = { revision, done }
    return done
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  beginShutdown(): void {
    this.closing = true
    this.clearTimer()
  }

  // After input closes, drain any last snapshot, with one delayed retry on persistent IO failure.
  async drain(): Promise<boolean> {
    let retried = false
    for (;;) {
      const target = this.revision
      await this.force()
      // A revoke arriving during either attempt can already have started its own follow-up.
      while (this.queued || this.active) await (this.queued ?? this.active?.done)
      if (this.saved === this.revision) return true
      if (this.revision !== target) continue
      if (retried) return false
      retried = true
      await delay(saveDelayMs)
    }
  }
}
