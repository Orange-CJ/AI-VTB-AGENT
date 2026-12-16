import { createRoot } from 'react-dom/client'
import { SubtitleOverlay } from './components/SubtitleOverlay'
import type { SubtitleStore } from './state/subtitleStore'

export function mountSubtitle(
  container: HTMLElement,
  options: { store: SubtitleStore; standalone: boolean; desktop: boolean; preview: boolean }
): () => void {
  const root = createRoot(container)
  root.render(
    <SubtitleOverlay
      store={options.store}
      standalone={options.standalone}
      desktop={options.desktop}
      preview={options.preview}
    />
  )
  return () => root.unmount()
}
