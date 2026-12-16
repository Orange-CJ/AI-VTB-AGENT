import { useEffect, useRef, useSyncExternalStore } from 'react'
import { GripHorizontal } from 'lucide-react'
import type { SubtitleStore } from '../state/subtitleStore'
import { cn } from '../ui/primitives'

export interface SubtitleOverlayProps {
  store: SubtitleStore
  standalone?: boolean
  desktop?: boolean
  preview?: boolean
  operatorDrawerOpen?: boolean
}

export function SubtitleOverlay({
  store,
  standalone = false,
  desktop = false,
  preview = false,
  operatorDrawerOpen = false,
}: SubtitleOverlayProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const boxRef = useRef<HTMLDivElement | null>(null)
  const stickBottomRef = useRef(true)

  useEffect(() => { stickBottomRef.current = true }, [state.id])

  useEffect(() => {
    const el = boxRef.current
    if (!el || !stickBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [state.id, state.text])

  const displayText =
    state.text || (preview ? '你好呀～这是独立透明字幕源预览效果，可以在 OBS 里单独缩放和排版。' : '')
  const isVisible = state.visible || preview
  const isFading = state.fading && !preview

  if (standalone) {
    return (
      <div className="relative w-full h-full flex flex-col justify-end p-3 select-none">
        {desktop && (
          <>
            <div className="subtitle-drag-chrome pointer-events-none absolute inset-1.5 rounded-2xl border border-white/15" />
            <div className="subtitle-drag-chrome absolute top-2.5 left-1/2 -translate-x-1/2 z-20">
              <div className="desktop-drag inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#0d1016]/85 border border-white/15 text-[11px] text-slate-300 backdrop-blur">
                <GripHorizontal className="w-3.5 h-3.5 text-sky-400" />
                <span>拖动调整字幕位置</span>
              </div>
            </div>
          </>
        )}

        <div
          ref={boxRef}
          aria-live="polite"
          data-caption-id={state.id}
          onScroll={e => {
            const el = e.currentTarget
            stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
          }}
          className={cn(
            'subtitle-card relative z-10 w-full max-h-full overflow-y-auto studio-scroll rounded-2xl px-6 py-4',
            'text-[clamp(18px,2.8vw,30px)] leading-[1.6] font-medium tracking-[0.01em] text-slate-50 whitespace-pre-wrap break-words',
            'transition-all duration-250 ease-out',
            isVisible && !isFading
              ? 'opacity-100 translate-y-0 pointer-events-auto'
              : 'opacity-0 translate-y-2 pointer-events-none'
          )}
        >
          {displayText}
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'fixed bottom-[5%] left-0 z-10 flex justify-center px-6 pointer-events-none transition-[right] duration-220 ease-out',
        operatorDrawerOpen ? 'right-[456px] max-[820px]:right-0' : 'right-0'
      )}
    >
      <div
        ref={boxRef}
        aria-live="polite"
        data-caption-id={state.id}
        onScroll={e => {
          const el = e.currentTarget
          stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
        }}
        className={cn(
          'subtitle-card w-full max-w-[920px] max-h-[25vh] overflow-y-auto studio-scroll rounded-2xl px-7 py-5',
          'text-[clamp(18px,2.2vw,28px)] leading-[1.6] font-medium tracking-[0.01em] text-slate-50 whitespace-pre-wrap break-words',
          'transition-all duration-250 ease-out',
          isVisible && !isFading
            ? 'opacity-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 translate-y-2 pointer-events-none'
        )}
      >
        {displayText}
      </div>
    </div>
  )
}
