import { createHash, randomUUID } from 'node:crypto'
import { budgetMs, initial } from '../contracts/index'
import type { WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { normalizeEventId } from './types'
const tagPriority = { chat: 0, free_gift: 0, keyword: 1, mention: 2, gift: 3, guard: 4, sc: 5 }
export const priority = (event: WorldEvent): number =>
  event.tags.reduce((rank, tag) => Math.max(rank, tagPriority[tag]), 0)

export const recentViewerRank = -1
// Free gifts use chat TTL and cooldowns, but never replace a chat, even a recent viewer's.
export const selectionRank = (event: WorldEvent, rank = priority(event)): number =>
  event.tags.includes('free_gift') ? recentViewerRank - 1 : rank

const GIFT_TEXT_PATTERN = /^送出 (.+) ×(\d+)$/u

export function mergeGiftEvent(prev: WorldEvent, next: WorldEvent): WorldEvent | null {
  if (prev.uid === null || prev.uid !== next.uid) return null
  if (!prev.tags.includes('gift') || !next.tags.includes('gift')) return null
  const prevMatch = prev.text.match(GIFT_TEXT_PATTERN)
  const nextMatch = next.text.match(GIFT_TEXT_PATTERN)
  if (!prevMatch || !nextMatch || prevMatch[1] !== nextMatch[1]) return null
  const count = Number(prevMatch[2]) + Number(nextMatch[2])
  if (!Number.isSafeInteger(count) || count <= 0) return null
  return {
    ...next,
    tags: [...new Set([...prev.tags, ...next.tags])],
    text: `送出 ${prevMatch[1]} ×${count}`,
  }
}

export type WindowCandidate = WorldEvent & { sameTextIds?: readonly string[] }
export interface Decision {
  id: string
  selected: WorldEvent
  others: WindowCandidate[]
  arrived: number
  /** Gift combos keep FIFO position while arrival, TTL and peers follow the latest window. */
  firstArrived?: number
  decidedAt?: number
  priority: number
  rank?: number
  proactive?: boolean
  idleTopic?: string
}
interface PendingInput {
  abort: AbortController
  original: WorldEvent
  arrived: number
  result?: WorldEvent | null
}
/** 输入已通过清洗边界；此类独占窗口、去重和旁路资格。 */
export class Window {
  private ids = new Map<string, true>()
  private replied = new Map<string, number>()
  // One slot per distinct text. Its representative is first, followed by bounded
  // alternatives in case one viewer changes their message before the window closes.
  private candidates: WorldEvent[][] = []
  private filtering: PendingInput[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private arrived = 0
  private id = ''
  private lastFiller = -Infinity
  private filled = new Set<string>()
  // A true result permits a short window for an isolated message.
  private activityListener: (() => boolean | void) | null = null
  private filtersEmpty?: () => void
  private onRemoved?: (event: WorldEvent, reason: 'cancelled' | 'revoked' | 'filtered') => void
  constructor(
    private readonly metrics: Metrics,
    private readonly decide: (d: Decision) => void,
    private readonly filler: (id: string) => boolean,
    private readonly isEventRevoked: (id: string) => boolean = () => false,
    private readonly beforeEvent?: (event: WorldEvent, signal: AbortSignal) => Promise<WorldEvent | null> | undefined,
  ) {}
  onActivity(listener: () => boolean | void, onFiltersEmpty?: () => void, onRemoved?: Window['onRemoved']): void {
    this.activityListener = listener
    this.filtersEmpty = onFiltersEmpty
    this.onRemoved = onRemoved
  }
  get hasCandidates(): boolean {
    return this.candidates.length > 0 || this.filtering.length > 0
  }
  private rememberId(id: string): void {
    this.ids.delete(id)
    this.ids.set(id, true)
    if (this.ids.size > initial.dedupLimit) this.ids.delete(this.ids.keys().next().value!)
  }
  accept(event: WorldEvent): void {
    if (event.tags.includes('sc') && this.isEventRevoked(event.id)) {
      this.metrics.count('drop.revoked')
      return
    }
    const id = normalizeEventId(event.id)
    if (this.ids.has(id)) {
      this.rememberId(id)
      this.metrics.count('drop.duplicate_id')
      return
    }
    this.rememberId(id)
    const arrived = performance.now()
    if (!this.beforeEvent) return this.admit(event, arrived)

    // Dispatch concurrently but admit in input order. Bound the queue even during bursts.
    if (this.filtering.length >= 64) {
      this.metrics.count('plugin.filter.overflow')
      this.filtering[0].abort.abort()
      this.filtering[0].result = this.filtering[0].original
      this.drainFilters()
    }
    const abort = new AbortController()
    const check = this.beforeEvent(event, abort.signal)
    if (!check && this.filtering.length === 0) return this.admit(event, arrived)
    const slot: PendingInput = { original: event, arrived, abort }
    this.filtering.push(slot)
    const finish = (result: WorldEvent | null) => {
      if (abort.signal.aborted) return
      slot.result = result
      this.drainFilters()
      if (!this.hasCandidates) this.filtersEmpty?.()
    }
    if (check) void check.then(finish, error => {
      if (!abort.signal.aborted) console.error('plugin.filter', String(error))
      finish(event)
    })
    else finish(event)
  }
  private drainFilters(): void {
    while (this.filtering[0]?.result !== undefined) {
      const { result, original, arrived } = this.filtering.shift()!
      if (result) this.admit(result, arrived)
      else this.onRemoved?.(original, 'filtered')
    }
  }
  private admit(event: WorldEvent, arrived: number): void {
    const now = performance.now()
    const eventPrio = priority(event)
    if (
      event.uid !== null &&
      eventPrio === 0 &&
      now - (this.replied.get(event.uid) ?? -Infinity) < initial.viewerCooldownMs
    ) {
      this.metrics.count('drop.recent_viewer')
      return
    }
    const idle = this.activityListener?.() === true
    if (eventPrio >= 3) {
      for (const slot of this.candidates) {
        const merged = mergeGiftEvent(slot[0], event)
        if (!merged) continue
        slot[0] = merged
        this.metrics.count('window.gift_merged')
        this.metrics.count('window.compressed')
        return
      }
    } else if (event.uid !== null && this.candidates.some(([x]) => x.uid === event.uid && priority(x) >= 3)) {
      this.metrics.count('window.compressed')
      return
    }
    const same = eventPrio < 3 && this.candidates.find(([x]) => priority(x) < 3 && x.text === event.text)
    if (event.uid !== null) {
      for (const [index, slot] of this.candidates.entries()) {
        if (priority(slot[0]) >= 3) continue
        const previous = slot.findIndex(x => x.uid === event.uid)
        if (previous === -1) continue
        if (selectionRank(slot[previous]) > selectionRank(event, eventPrio)) {
          this.metrics.count('window.compressed')
          return
        }
        // One vote per known viewer, including retries of the exact same text.
        slot.splice(previous, 1)
        if (slot.length || slot === same) break
        if (same) {
          this.candidates.splice(index, 1)
          break
        }
        slot.push(event)
        // A paid event cannot inherit the FIFO position of an earlier chat.
        // Move the slot without restarting the window, its deadline or its filler.
        if (eventPrio >= 3 && index !== this.candidates.length - 1) {
          this.candidates.splice(index, 1)
          this.candidates.push(slot)
        }
        this.metrics.count('window.compressed')
        return
      }
    }
    if (same) {
      same.unshift(event)
      same.sort((a, b) => selectionRank(b) - selectionRank(a))
      if (same.length > initial.windowSize) same.pop()
      this.metrics.count('window.compressed')
      return
    }
    if (this.candidates.length === 0) {
      this.id = randomUUID()
      this.arrived = arrived
      this.tryFiller(this.id)
      const remaining = (ms: number) => Math.max(0, ms - Math.floor(performance.now() - arrived))
      const normal = () => setTimeout(() => this.flush(), remaining(budgetMs.arrivalToDecision)).unref()
      // Keep the original deadline for bursts, in-flight filters and mergeable gifts.
      if (idle && !event.tags.includes('gift')) {
        this.timer = setTimeout(() => {
          if (this.candidates.length === 1 && !this.filtering.length && !this.candidates[0][0].tags.includes('gift'))
            this.flush()
          else this.timer = normal()
        }, remaining(eventPrio >= 3 ? initial.idlePaidWindowMs : initial.idleWindowMs)).unref()
      } else this.timer = normal()
    }
    this.candidates.push([event])
    if (this.candidates.length === initial.windowSize) this.flush()
  }
  revoke(ids: readonly string[], onEmptied?: (id: string) => void): number {
    const idSet = new Set(ids.map(normalizeEventId))
    for (const id of idSet) this.rememberId(id)
    const before = this.filtering.length
    this.filtering = this.filtering.filter(slot => {
      if (!idSet.has(normalizeEventId(slot.original.id))) return true
      slot.abort.abort()
      this.onRemoved?.(slot.original, 'revoked')
      return false
    })
    let removed = before - this.filtering.length
    this.candidates = this.candidates.map(slot => slot.filter(candidate => {
      if (!idSet.has(normalizeEventId(candidate.id))) return true
      removed++
      this.onRemoved?.(candidate, 'revoked')
      return false
    })).filter(slot => slot.length > 0)
    if (this.candidates.length === 0 && this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
      // Draining filters can immediately create a new window with a different ID.
      onEmptied?.(this.id)
    }
    this.drainFilters()
    return removed
  }
  detachFiller(id: string): void {
    // DeviceSink and the stage permanently reject a stopped playback ID.
    if (this.id === id && this.candidates.length) this.id = randomUUID()
  }
  tryFiller(id: string): boolean {
    const now = performance.now()
    if (this.filled.has(id) || now - this.lastFiller < initial.fillerCooldownMs || !this.filler(id))
      return false
    this.lastFiller = now
    this.filled.add(id)
    if (id === this.id) this.metrics.sample('arrivalToFiller', now - this.arrived)
    if (this.filled.size > 128) this.filled.delete(this.filled.values().next().value!)
    return true
  }
  private effectivePriority(event: WorldEvent, now: number): number {
    const base = selectionRank(event)
    if (
      base === 0 &&
      event.uid !== null &&
      now - (this.replied.get(event.uid) ?? -Infinity) < initial.dedupMs
    ) {
      return recentViewerRank
    }
    return base
  }
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (!this.candidates.length) return
    const now = performance.now()
    const [winner, ...others] = this.candidates.sort(
      ([a], [b]) => this.effectivePriority(b, now) - this.effectivePriority(a, now)
    )
    this.candidates = []
    this.metrics.sample('arrivalToDecision', now - this.arrived)
    this.decide({
      id: this.id,
      selected: winner[0],
      others: others.map(([first, ...same]) => same.length ? { ...first, sameTextIds: same.map(e => e.id) } : first),
      arrived: this.arrived,
      decidedAt: now,
      priority: priority(winner[0]),
      rank: this.effectivePriority(winner[0], now),
    })
  }
  isCoolingDown(uid: string | null, now = performance.now()): boolean {
    return uid !== null && now - (this.replied.get(uid) ?? -Infinity) < initial.viewerCooldownMs
  }
  markReplied(event: WorldEvent): void {
    if (event.uid === null) return
    this.replied.delete(event.uid)
    this.replied.set(event.uid, performance.now())
    if (this.replied.size > initial.profileLimit) this.replied.delete(this.replied.keys().next().value!)
  }
  discard(): string | null {
    for (const slot of this.filtering) {
      slot.abort.abort()
      this.onRemoved?.(slot.original, 'cancelled')
    }
    for (const slot of this.candidates)
      for (const candidate of slot) this.onRemoved?.(candidate, 'cancelled')
    this.filtering = []
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.candidates.length === 0) return null
    this.candidates = []
    const discardedId = this.id
    this.id = ''
    return discardedId
  }
  close(): void {
    this.discard()
  }
}
export const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
