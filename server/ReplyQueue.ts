import { randomUUID } from 'node:crypto'
import { replyLimits, type PaidOutcome, type ReplyItem, type ReplyStatus, type WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { normalizeEventId, viewerKind } from './types'
import { mergeGiftEvent, priority, recentViewerRank, selectionRank, type Decision } from './Window'

const rank = (d: Decision) => selectionRank(d.selected, d.rank ?? d.priority)
const firstArrival = (d: Decision) => d.firstArrived ?? d.arrived
const expires = (d: Decision) => d.arrived + (d.priority >= 3 ? replyLimits.paidMs : replyLimits.chatMs)
function describe(event: WorldEvent, id: string): ReplyItem {
  return { id, kind: viewerKind(event), nickname: event.nickname, text: event.text }
}

/** Only the operator sees these snapshots. Never expose the platform ID or viewer UID. */
export class ReplyQueue {
  private items: Decision[] = []
  private pinned: Decision | null = null
  private readonly paidOrder = new WeakMap<WorldEvent, number>()
  private nextPaidOrder = 0
  private recent: { eventId: string; row: ReplyStatus['recentPaid'][number] }[] = []
  paused = false

  constructor(private readonly metrics: Metrics) {}

  get head(): Decision | null { return this.items[0] ?? null }
  get count(): number { return this.items.length }
  get nextExpiry(): number { return Math.min(...this.items.map(expires)) }

  snapshot(active: Decision | null, busy: boolean): ReplyStatus {
    const now = performance.now()
    return {
      paused: this.paused, busy,
      current: active && !active.proactive ? describe(active.selected, active.id) : null,
      waiting: this.items.map(d => ({
        ...describe(d.selected, d.id), pinned: this.isPinned(d), remainingMs: Math.max(0, Math.ceil(expires(d) - now)),
      })),
      recentPaid: this.recent.map(entry => entry.row),
    }
  }

  settle(event: WorldEvent, outcome: PaidOutcome): void {
    if (priority(event) < 3) return
    const row = { ...describe(event, randomUUID()), outcome, at: Date.now() }
    if (outcome === 'revoked') row.nickname = row.text = ''
    this.recent.unshift({ eventId: normalizeEventId(event.id), row })
    if (this.recent.length > replyLimits.history) this.recent.pop()
  }

  // A window shares one arrival timestamp. Retries change the playback ID but keep the event.
  rememberPaidOrder(event: WorldEvent): void {
    if (!this.paidOrder.has(event)) this.paidOrder.set(event, this.nextPaidOrder++)
  }

  private comparePaid(a: Decision, b: Decision): number {
    return firstArrival(a) - firstArrival(b) || this.paidOrder.get(a.selected)! - this.paidOrder.get(b.selected)!
  }

  private sort(): void {
    // Paid events always take precedence. Within a group, keep paid FIFO and prefer fresh chat.
    this.items.sort((a, b) => Number(b.priority >= 3) - Number(a.priority >= 3) ||
      Number(b === this.pinned) - Number(a === this.pinned) || rank(b) - rank(a) ||
      (a.priority >= 3 ? this.comparePaid(a, b) : b.arrived - a.arrived))
  }

  find(id: string): Decision | undefined { return this.items.find(item => item.id === id) }
  isPinned(item: Decision): boolean { return this.pinned === item }

  pin(item: Decision, enabled: boolean): void {
    if (enabled) this.pinned = item
    else if (this.pinned === item) this.pinned = null
    this.sort()
  }

  take(item: Decision): void {
    const index = this.items.indexOf(item)
    if (index < 0) throw new Error('decision no longer pending')
    this.items.splice(index, 1)
    if (this.pinned === item) this.pinned = null
  }

  discard(item: Decision, reason: 'pending_replaced' | 'pending_lower_priority' | 'pending_expired' | 'operator' | 'llm_auth' | 'recent_viewer'): void {
    this.take(item)
    this.metrics.count('drop.' + reason)
    this.metrics.count('queue.discarded_inputs', 1 + item.others.length)
    this.settle(item.selected, reason === 'pending_expired' ? 'expired' : reason === 'operator' ? 'cancelled'
      : reason === 'llm_auth' ? 'failed' : 'overflow')
  }

  clear(reason: 'operator' | 'llm_auth'): void {
    for (const item of this.items.slice()) this.discard(item, reason)
  }

  expire(now: number): void {
    for (const item of this.items.slice()) if (expires(item) <= now) this.discard(item, 'pending_expired')
  }

  revoke(ids: Set<string>): number {
    for (const { eventId, row } of this.recent) {
      if (!ids.has(eventId)) continue
      row.outcome = 'revoked'
      row.text = row.nickname = ''
    }
    let removed = 0
    for (const item of this.items.slice()) {
      if (!ids.has(normalizeEventId(item.selected.id))) continue
      this.take(item)
      this.settle(item.selected, 'revoked')
      removed++
    }
    return removed
  }

  enqueue(decision: Decision): boolean {
    const incoming = decision.selected
    const paid = decision.priority >= 3
    if (paid) {
      this.rememberPaidOrder(incoming)
      const chat = this.items.find(item => item.priority < 3 && incoming.uid !== null && item.selected.uid === incoming.uid)
      if (chat) this.discard(chat, 'pending_replaced')
      for (const item of this.items) {
        const queued = item.selected
        const older = incoming.ts < queued.ts || (incoming.ts === queued.ts && decision.arrived < item.arrived)
        const merged = older ? mergeGiftEvent(incoming, queued) : mergeGiftEvent(queued, incoming)
        if (!merged) continue
        const first = this.comparePaid(decision, item) < 0 ? incoming : queued
        this.paidOrder.set(merged, this.paidOrder.get(first)!)
        item.selected = merged
        item.firstArrived = Math.min(firstArrival(item), firstArrival(decision))
        if (decision.arrived >= item.arrived) {
          item.decidedAt = decision.decidedAt
          item.others = decision.others
        }
        item.arrived = Math.max(item.arrived, decision.arrived)
        this.metrics.count('queue.gift_merged')
        this.sort()
        return true
      }
    } else {
      const chats = this.items.filter(item => item.priority < 3)
      const conflicts = chats.filter(item => item.selected.text === incoming.text ||
        (incoming.uid !== null && item.selected.uid === incoming.uid))
      if (conflicts.some(item => item === this.pinned || rank(item) > rank(decision)) ||
          (rank(decision) === recentViewerRank && chats.some(item => rank(item) >= 0))) {
        this.metrics.count('drop.pending_lower_priority')
        this.metrics.count('queue.discarded_inputs', 1 + decision.others.length)
        return false
      }
      for (const item of conflicts) this.discard(item, 'pending_replaced')
    }
    this.items.push(decision)
    this.sort()
    if (this.items.length > replyLimits.pending ||
        this.items.filter(item => item.priority < 3).length > replyLimits.chats) {
      const last = this.items[this.items.length - 1]
      this.discard(last, !paid && last !== decision ? 'pending_replaced' : 'pending_lower_priority')
      return last !== decision
    }
    return true
  }
}
