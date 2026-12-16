import { createRoot } from 'react-dom/client'
import { OperatorApp, type OperatorAppProps } from './components/OperatorApp'
import type { PanelContext } from './panels/shared'
import { CalibrationStore, ModelStore, RoutingStore, ThinkingStore, ViewportStore } from './state/panelStores'
import type { MemoryStore } from './state/memoryStore'
import { SubtitleStore } from './state/subtitleStore'
import { TelemetryStore } from './state/telemetryStore'

export interface OperatorStores {
  telemetry: TelemetryStore
  viewport: ViewportStore
  model: ModelStore
  routing: RoutingStore
  calibration: CalibrationStore
  thinking: ThinkingStore | null
  memory: MemoryStore | null
  subtitle: SubtitleStore | null
  dispose(): void
}

export function createOperatorStores(
  ctx: PanelContext,
  operator: boolean,
  showEmbeddedSubtitle: boolean,
  memory: MemoryStore | null,
): OperatorStores {
  const telemetry = new TelemetryStore(ctx.bus, ctx.frames.emotionTag, ctx.client)
  const viewport = new ViewportStore(ctx)
  const model = new ModelStore(ctx)
  const routing = new RoutingStore(ctx)
  const calibration = new CalibrationStore(ctx)
  const thinking = operator ? new ThinkingStore(ctx) : null
  const subtitle = showEmbeddedSubtitle ? new SubtitleStore(ctx.bus) : null

  return {
    telemetry,
    viewport,
    model,
    routing,
    calibration,
    thinking,
    memory,
    subtitle,
    dispose() {
      telemetry.dispose()
      viewport.dispose()
      model.dispose()
      routing.dispose()
      calibration.dispose()
      if (thinking !== null) thinking.dispose()
      if (memory !== null) memory.dispose()
      if (subtitle !== null) subtitle.dispose()
    },
  }
}

export function mountOperatorApp(container: HTMLElement, props: OperatorAppProps): () => void {
  const root = createRoot(container)
  root.render(<OperatorApp {...props} />)
  return () => root.unmount()
}
