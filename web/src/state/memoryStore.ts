import type {
  MemoryChatPair,
  MemoryCounts,
  MemoryOp,
  MemorySnapshotPayload,
  MemoryViewerProfile,
} from '../../../contracts/index'
import { emptyParts, formatSummary, legacySummaryLimit, parseSummary, validSummary, validSummaryParts, type SummaryParts } from '../../../contracts/summary'
import { settingsWrite, trackRequest, type PanelContext } from '../panels/shared'
import type { AckState } from '../ui/primitives'

export type MemorySubTab = 'dialogue' | 'profiles' | 'governance'
export type MemoryPairFilter = 'all' | 'history' | 'pending'
export type MemoryProfileSort = 'recent' | 'hits' | 'expiring'

export interface MemoryViewSnapshot {
  readonly connected: boolean
  readonly loading: boolean
  readonly hasSnapshot: boolean
  readonly canExport: boolean
  readonly version: number
  readonly counts: MemoryCounts | null
  readonly viewerProfilesEnabled: boolean
  readonly viewerProfileTtlDays: number
  readonly summary: string
  readonly summarizedEventCount: number
  readonly hasUnattributedSummary: boolean
  readonly pairs: readonly MemoryChatPair[]
  readonly profiles: readonly MemoryViewerProfile[]
  readonly pendingOp: boolean
  readonly toggleProfilesPending: boolean
  readonly ack: AckState | null
  readonly lastAck: { readonly requestId: string; readonly ok: boolean } | null
  readonly subTab: MemorySubTab
  readonly pairFilter: MemoryPairFilter
  readonly profileQuery: string
  readonly profileSort: MemoryProfileSort
  readonly editingSummary: boolean
  readonly summaryDraft: string | SummaryParts
}

export class MemoryStore {
  private snapshot: MemoryViewSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>
  private readonly ownedRequests = new Set<string>()
  private pendingOpId: string | null = null
  private pendingToggleId: string | null = null
  private pendingReadId: string | null = null
  private readTimeout: ReturnType<typeof setTimeout> | undefined
  private summaryEditSeq = 0
  private baseSummary = ''
  private summarySaveReq: { id: string; editSeq: number; summary: string } | null = null
  private lastFullSnapshot: MemorySnapshotPayload | null = null
  private active = false
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private expiryTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly ctx: PanelContext) {
    this.snapshot = {
      connected: ctx.connected,
      loading: false,
      hasSnapshot: false,
      canExport: false,
      version: 0,
      counts: null,
      viewerProfilesEnabled: Boolean(ctx.confirmed?.settings.viewerProfilesEnabled),
      viewerProfileTtlDays: 30,
      summary: '',
      summarizedEventCount: 0,
      hasUnattributedSummary: false,
      pairs: [],
      profiles: [],
      pendingOp: false,
      toggleProfilesPending: false,
      ack: null,
      lastAck: null,
      subTab: 'dialogue',
      pairFilter: 'all',
      profileQuery: '',
      profileSort: 'recent',
      editingSummary: false,
      summaryDraft: '',
    }

    this.unsubs = [
      ctx.bus.on('connection', e => {
        if (!e.connected) {
          globalThis.clearTimeout(this.refreshTimer)
          globalThis.clearTimeout(this.expiryTimer)
          this.refreshTimer = undefined
          const interrupted = this.pendingOpId !== null || this.pendingToggleId !== null
          this.ownedRequests.clear()
          this.pendingOpId = null
          this.pendingToggleId = null
          this.clearRead()
          this.summarySaveReq = null
          this.lastFullSnapshot = null
          this.patch({
            connected: false,
            lastAck: null,
            ...(interrupted ? { ack: { tone: 'err' as const, text: '连接中断，操作结果未知。重连后请核对记忆状态。' } } : {}),
            profiles: [],
            counts: null,
            version: 0,
            loading: false,
            pendingOp: false,
            toggleProfilesPending: false,
          })
          return
        }
        this.patch({ connected: true })
        if (this.active) this.refresh()
      }),
      ctx.bus.on('settings', e => {
        if (e.settings.viewerProfilesEnabled !== undefined) {
          this.patch({ viewerProfilesEnabled: e.settings.viewerProfilesEnabled })
        }
      }),
      ctx.bus.on('memory_dirty', e => {
        if (!this.snapshot.connected || e.version < this.snapshot.version) return
        this.patch({
          version: e.version,
          counts: e.counts,
          viewerProfilesEnabled: e.viewerProfilesEnabled,
          viewerProfileTtlDays: e.viewerProfileTtlDays,
        })
        if (this.active && !this.snapshot.canExport) {
          this.scheduleRefresh()
        }
      }),
      ctx.bus.on('memory_snapshot', e => {
        if (!this.snapshot.connected) return
        if (!e.requestId || e.requestId === this.pendingReadId) this.clearRead()
        if (e.version < this.snapshot.version) {
          this.patch({ loading: this.pendingReadId !== null })
          if (this.active && !this.snapshot.canExport) this.scheduleRefresh()
          return
        }
        globalThis.clearTimeout(this.refreshTimer)
        this.refreshTimer = undefined
        this.lastFullSnapshot = e
        this.patch({
          loading: this.pendingReadId !== null,
          hasSnapshot: true,
          version: e.version,
          counts: e.counts,
          viewerProfilesEnabled: e.viewerProfilesEnabled,
          viewerProfileTtlDays: e.viewerProfileTtlDays,
          summary: e.summary,
          summarizedEventCount: e.summarizedEventCount,
          hasUnattributedSummary: e.hasUnattributedSummary,
          pairs: e.pairs,
          profiles: e.profiles,
        })
        this.expireProfiles()
      }),
      ctx.bus.on('ack', e => {
        if (!this.ownedRequests.delete(e.requestId)) return
        if (this.pendingOpId === e.requestId) this.pendingOpId = null
        if (this.pendingToggleId === e.requestId) this.pendingToggleId = null
        let editingSummary = this.snapshot.editingSummary
        if (this.summarySaveReq !== null && e.requestId === this.summarySaveReq.id) {
          if (e.ok) {
            this.baseSummary = this.summarySaveReq.summary
            if (this.summaryEditSeq === this.summarySaveReq.editSeq) editingSummary = false
          }
          this.summarySaveReq = null
        }
        this.patch({
          pendingOp: this.pendingOpId !== null,
          toggleProfilesPending: this.pendingToggleId !== null,
          editingSummary,
          ...(!editingSummary && { summaryDraft: '' }),
          ack: {
            tone: e.ok ? 'ok' : 'err',
            text: `${e.ok ? '已确认' : '已拒绝'} · ${e.message}`,
          },
          lastAck: { requestId: e.requestId, ok: e.ok },
        })
      }),
    ]
  }

  getSnapshot = (): MemoryViewSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setActive = (active: boolean): void => {
    this.active = active
    this.expireProfiles()
    if (!active) {
      globalThis.clearTimeout(this.refreshTimer)
      this.refreshTimer = undefined
      return
    }
    if (this.snapshot.connected && !this.snapshot.canExport) {
      this.refresh()
    }
  }

  refresh = (): void => {
    if (!this.ctx.connected || this.pendingReadId !== null) return
    const requestId = crypto.randomUUID()
    this.pendingReadId = requestId
    this.readTimeout = globalThis.setTimeout(() => {
      this.clearRead()
      this.patch({ loading: false })
    }, 5000)
    this.patch({ loading: true })
    this.ctx.client.send({ type: 'MEMORY_READ', requestId })
  }

  runOp = (op: MemoryOp): string | null => {
    if (!this.ctx.connected || this.pendingOpId !== null) return null
    const requestId = crypto.randomUUID()
    this.pendingOpId = requestId
    trackRequest(this.ownedRequests, requestId)
    this.patch({
      pendingOp: true,
      ack: { tone: 'pending', text: '正在执行记忆操作…' },
    })
    this.ctx.client.send({ type: 'MEMORY_OP', requestId, ...op })
    return requestId
  }

  toggleViewerProfiles = (enabled: boolean): void => {
    if (!this.ctx.connected || this.ctx.confirmed === null || this.pendingToggleId !== null) return
    const id = settingsWrite(this.ctx, { viewerProfilesEnabled: enabled })
    if (id === null) return
    this.pendingToggleId = id
    trackRequest(this.ownedRequests, id)
    this.patch({
      toggleProfilesPending: true,
      ack: { tone: 'pending', text: enabled ? '正在开启观众画像记录…' : '正在关闭观众画像记录…' },
    })
  }

  setSubTab = (subTab: MemorySubTab): void => this.patch({ subTab })
  setPairFilter = (pairFilter: MemoryPairFilter): void => this.patch({ pairFilter })
  setProfileQuery = (profileQuery: string): void => this.patch({ profileQuery })
  setProfileSort = (profileSort: MemoryProfileSort): void => this.patch({ profileSort })

  startEditSummary = (): void => {
    this.baseSummary = this.snapshot.summary
    this.summaryEditSeq++
    this.patch({
      editingSummary: true,
      summaryDraft: this.baseSummary ? parseSummary(this.baseSummary) ?? this.baseSummary : { ...emptyParts },
    })
  }

  cancelEditSummary = (): void => {
    this.summarySaveReq = null
    this.summaryEditSeq++
    this.patch({
      editingSummary: false,
      summaryDraft: '',
    })
  }

  setSummaryDraft = (value: string | SummaryParts): void => {
    this.summaryEditSeq++
    this.patch({ summaryDraft: typeof value === 'string' ? Array.from(value).slice(0, legacySummaryLimit).join('') : value })
  }

  saveSummaryDraft = (): void => {
    const editSeq = this.summaryEditSeq
    const draft = this.snapshot.summaryDraft
    if (typeof draft === 'string' ? !validSummary(draft) : !validSummaryParts(draft)) return
    const summary = typeof draft === 'string' ? draft.trim()
      : Object.values(draft).some(s => s.trim()) ? formatSummary(draft).trimEnd() : ''
    const id = this.runOp({ op: 'set_summary', baseSummary: this.baseSummary, summary })
    if (id !== null) this.summarySaveReq = { id, editSeq, summary }
  }

  // TTL can expire without a new memory version. Hidden tabs may also throttle timers.
  private expireProfiles = (now = Date.now()): void => {
    globalThis.clearTimeout(this.expiryTimer)
    const full = this.lastFullSnapshot
    if (!full) return
    const profiles = full.profiles.filter(profile => profile.expiresAt > now)
    if (profiles.length !== full.profiles.length) {
      const counts = { ...full.counts, profileCount: profiles.length }
      this.lastFullSnapshot = { ...full, profiles, counts }
      this.patch({ profiles, ...(full.version === this.snapshot.version ? { counts } : {}) })
    }
    if (this.active && profiles.length) {
      const next = Math.min(...profiles.map(profile => profile.expiresAt))
      this.expiryTimer = globalThis.setTimeout(this.expireProfiles, Math.min(next - now, 2_147_483_647))
    }
  }

  getExportPayload = () => {
    const now = Date.now()
    this.expireProfiles(now)
    if (!this.snapshot.canExport) return null
    const snapshot = this.lastFullSnapshot!
    return {
      exportedAt: new Date(now).toISOString(),
      version: snapshot.version,
      viewerProfilesEnabled: snapshot.viewerProfilesEnabled,
      viewerProfileTtlDays: snapshot.viewerProfileTtlDays,
      counts: snapshot.counts,
      summary: snapshot.summary,
      summarizedEventCount: snapshot.summarizedEventCount,
      hasUnattributedSummary: snapshot.hasUnattributedSummary,
      pairs: snapshot.pairs,
      profiles: snapshot.profiles,
    }
  }

  exportSnapshot = (): void => {
    const payload = this.getExportPayload()
    if (payload === null) return
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = 'vtuber-memory-snapshot.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  dispose(): void {
    globalThis.clearTimeout(this.refreshTimer)
    globalThis.clearTimeout(this.expiryTimer)
    this.refreshTimer = undefined
    this.clearRead()
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private clearRead(): void {
    globalThis.clearTimeout(this.readTimeout)
    this.readTimeout = undefined
    this.pendingReadId = null
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== undefined) return
    this.refreshTimer = globalThis.setTimeout(() => {
      this.refreshTimer = undefined
      if (this.active && this.ctx.connected) this.refresh()
    }, 250)
  }

  private patch(partial: Partial<MemoryViewSnapshot>): void {
    const next = { ...this.snapshot, ...partial }
    const full = this.lastFullSnapshot
    next.canExport = next.connected && full !== null && full.version === next.version
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }
}
