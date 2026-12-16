import type { Bus, StageModel } from '../bus'
import type { BypassClient } from '../BypassClient'
import type { Calibration } from '../calibration'
import type { FrameStore } from '../FrameState'
import type { ServerPayloads, Settings, StageSync } from '../../../contracts/index'

export interface ModelSwitchResult {
  ok: boolean
  message: string
  loadFailed?: boolean
}

export interface PanelContext {
  bus: Bus
  client: BypassClient
  cfg: Calibration
  frames: FrameStore
  confirmed: ServerPayloads['settings'] | null
  stageState: StageSync
  stageModel?: StageModel | null
  connected: boolean
  switchModel?: (url: string) => Promise<ModelSwitchResult>
}

export function settingsWrite(
  ctx: PanelContext,
  patch: Partial<Omit<Settings, 'revision' | 'mood_baseline'>>
): string | null {
  if (!ctx.connected || ctx.confirmed === null) return null
  const requestId = crypto.randomUUID()
  ctx.client.send({
    type: 'SETTINGS_SET',
    requestId,
    revision: ctx.confirmed.settings.revision,
    patch,
  })
  return requestId
}

export class SettingsDraft<K extends string> {
  private readonly fields = new Set<K>()
  private submitted: string | null = null
  private submittedRevision = 0
  private submittedFields = new Set<K>()
  private editedSinceSubmit = false

  get pending(): boolean {
    return this.submitted !== null
  }
  disconnect(): void {
    this.submitted = null
  }
  dirty(field: K): boolean {
    return this.fields.has(field)
  }
  discard(field: K): void {
    this.fields.delete(field)
    this.submittedFields.delete(field)
  }
  edit(field: K): void {
    this.fields.add(field)
    this.submittedFields.delete(field)
    this.editedSinceSubmit = true
  }
  submit(id: string | null, revision: number): void {
    this.submitted = id
    this.submittedRevision = revision
    this.submittedFields = new Set(this.fields)
    this.editedSinceSubmit = false
  }
  acknowledge(id: string, ok: boolean, revision: number): boolean {
    if (this.submitted !== id) return false
    this.submitted = null
    if (ok || (!this.editedSinceSubmit && this.submittedRevision === revision)) {
      for (const field of this.submittedFields) this.fields.delete(field)
    }
    return true
  }
}

export function trackRequest(requests: Set<string>, requestId: string | null): void {
  if (requestId === null) return
  requests.add(requestId)
  if (requests.size > 64) {
    const oldest = requests.values().next().value
    if (oldest !== undefined) requests.delete(oldest)
  }
}
