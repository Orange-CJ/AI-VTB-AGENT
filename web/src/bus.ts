import type { EmotionTag, FaultCode, GazeTarget, ServerPayloads, ViewportState } from '../../contracts/index'
import type { Calibration } from './calibration'
export interface StageModel {
  renderedUrl: string
  failedUrl?: string
}

export interface LocalEvents extends ServerPayloads {
  text: { id: string; delta: string }
  reasoning: { id: string; delta: string }
  gaze: { target: GazeTarget }
  playback_start: ServerPayloads['playback_start'] & { at: number }
  speech_end: ServerPayloads['speech_end'] & { at: number }
  expression_changed: { tag: EmotionTag }
  resource_error: { code: FaultCode; message: string }
  calibration: Calibration
  connection: { connected: boolean; operator: boolean }
  load_model: { url: string }
  stage_model: StageModel | null
  preview_request: undefined
  preview_stop: undefined
  stage_preview: { width: number; height: number; modelId: string; image: string; viewport: ViewportState }
  viewport: ViewportState & { modelId?: string }
  render_sample: import('../../contracts/index').RendererSample
}
export class Bus {
  private listeners = new Map<keyof LocalEvents, Set<(payload: any) => void>>()
  on<K extends keyof LocalEvents>(type: K, callback: (payload: LocalEvents[K]) => void): () => void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(callback)
    return () => {
      this.listeners.get(type)!.delete(callback)
    }
  }
  emit<K extends keyof LocalEvents>(type: K, payload: LocalEvents[K]): void {
    const callbacks = this.listeners.get(type)
    if (callbacks !== undefined) for (const callback of callbacks) callback(payload)
  }
}
