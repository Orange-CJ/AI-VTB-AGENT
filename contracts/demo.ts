import type { EmotionTag } from './wire'

export const MAX_DEMO_SAMPLES = 30
export const MAX_DEMO_BODY_BYTES = 32768
/** Local operator-only demonstration HTTP protocol; enabled explicitly by --demo. */
export interface RendererSample {
  at: number
  frame: number
  rms: number
  speech: boolean
  mouthOpen: number
  mouthForm: number
  model: string
  canvasWidth: number
  canvasHeight: number
  envelopeQueued: number
  envelopeActive: boolean
  face: Record<string, number>
  masks: { contexts: number; highPrecision: boolean; bufferSize: number; webgl: string }
  resolution: number
  logicalWidth: number
  logicalHeight: number
  devicePixelRatio: number
  fps: number
}
export type DemoRequest =
  | { type: 'speak'; text: string; emotion: EmotionTag }
  | { type: 'stop_demo'; id: string }
  /** Explicit global interruption used by the hardware harness. */
  | { type: 'interrupt' }
  | { type: 'status' }
  | { type: 'observe'; connected: boolean; samples: RendererSample[] }
/** Retain the newest complete samples that fit both HTTP limits. */
export function demoObservation(samples: readonly RendererSample[]): Extract<DemoRequest, { type: 'observe' }> {
  const request = { type: 'observe' as const, connected: true, samples: [] as RendererSample[] }
  const encoder = new TextEncoder()
  let remaining = MAX_DEMO_BODY_BYTES - encoder.encode(JSON.stringify(request)).length
  for (let i = samples.length - 1; i >= 0 && request.samples.length < MAX_DEMO_SAMPLES; i--) {
    remaining -= encoder.encode(JSON.stringify(samples[i])).length + (request.samples.length ? 1 : 0)
    if (remaining < 0) break
    request.samples.unshift(samples[i])
  }
  return request
}
export interface DemoReply {
  ok: boolean
  message: string
  id: string | null
  devicePid: number
  directory: string | null
}
export type DemoHandler = (request: DemoRequest) => Promise<DemoReply>
