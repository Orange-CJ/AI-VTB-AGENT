import type { Bus } from '../bus'

export interface SubtitleSnapshot {
  readonly id: string
  readonly text: string
  readonly visible: boolean
  readonly fading: boolean
}

export class SubtitleStore {
  private snapshot: SubtitleSnapshot = { id: '', text: '', visible: false, fading: false }
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: Array<() => void>

  constructor(bus: Bus) {
    this.unsubs = [
      bus.on('text', e => {
        globalThis.clearTimeout(this.timer)
        this.timer = undefined
        const nextText = e.id !== this.snapshot.id ? e.delta : this.snapshot.text + e.delta
        this.update({ id: e.id, text: nextText, visible: true, fading: false })
      }),
      bus.on('speak_done', e => {
        if (e.id !== this.snapshot.id) return
        if (e.cancelled || (!e.ok && !e.captionOnly)) {
          this.clear()
          return
        }
        globalThis.clearTimeout(this.timer)
        this.timer = globalThis.setTimeout(() => {
          this.timer = undefined
          this.update({ ...this.snapshot, fading: true })
        }, 2000)
      }),
      bus.on('BARGE_IN', e => {
        if (e.id !== this.snapshot.id) return
        this.clear()
      }),
      bus.on('connection', e => {
        if (!e.connected) this.clear()
      }),
    ]
  }

  getSnapshot = (): SubtitleSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clear(): void {
    globalThis.clearTimeout(this.timer)
    this.timer = undefined
    if (!this.snapshot.id && !this.snapshot.text && !this.snapshot.visible && !this.snapshot.fading) return
    this.update({ id: '', text: '', visible: false, fading: false })
  }

  dispose(): void {
    globalThis.clearTimeout(this.timer)
    this.timer = undefined
    this.unsubs.forEach(fn => fn())
    this.listeners.clear()
  }

  private update(next: SubtitleSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }
}
