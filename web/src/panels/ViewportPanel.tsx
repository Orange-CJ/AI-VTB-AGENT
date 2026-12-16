import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, Copy, ExternalLink, Scan, Layers, SlidersHorizontal, RotateCcw, Grid3X3 } from 'lucide-react'
import {
  MAX_ZOOM,
  MIN_ZOOM,
  PAN_LIMIT,
  STAGE_REF_HEIGHT,
  VIEWPORT_PRESETS,
  type ViewportStore,
} from '../state/panelStores'
import type { PanelContext } from './shared'
import type { LocalEvents } from '../bus'
import { cn, SegmentedControl, StudioButton, StudioCard, StudioSlider } from '../ui/primitives'

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

type Preview = LocalEvents['stage_preview']
const lastFrame = new WeakMap<PanelContext['bus'], Preview>()

export function frameLabel(width: number, height: number) {
  let a = width, b = height
  while (b > 0) [a, b] = [b, a % b]
  return width / a <= 32 && height / a <= 32
    ? (width / a) + ':' + (height / a)
    : width + ' × ' + height
}

export function ViewportPanel({ store, ctx, visible }: { store: ViewportStore; ctx: PanelContext; visible: boolean }) {
  const [preview, setPreview] = useState<Preview | null>(() => lastFrame.get(ctx.bus) ?? null)
  const [guides, setGuides] = useState(true)
  const [copyError, setCopyError] = useState('')
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  const { viewport, readout } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const padRef = useRef<HTMLDivElement | null>(null)
  const [padHeight, setPadHeight] = useState(180)
  const [dragging, setDragging] = useState(false)
  const [copiedKey, setCopiedKey] = useState<'stage' | 'subtitle' | null>(null)

  const dragRef = useRef({
    active: false,
    pointerId: -1,
    modelId: '',
    startX: 0,
    startY: 0,
    originPanX: 0,
    originPanY: 0,
  })
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport

  useEffect(() => {
    const pad = padRef.current
    if (!pad) return
    const updateSize = () => {
      const rect = pad.getBoundingClientRect()
      if (rect.height > 0) setPadHeight(rect.height)
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(pad)
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = pad.getBoundingClientRect()
      const factor = STAGE_REF_HEIGHT / Math.max(rect.height, 1)
      const mx = (event.clientX - rect.left - rect.width / 2) * factor
      const my = (event.clientY - rect.top - rect.height / 2) * factor
      const cur = viewportRef.current
      const nextZoom = clamp(cur.zoom * Math.exp(-event.deltaY * 0.0012), MIN_ZOOM, MAX_ZOOM)
      const ratio = nextZoom / cur.zoom
      store.commit({
        panX: mx - (mx - cur.panX) * ratio,
        panY: my - (my - cur.panY) * ratio,
        zoom: nextZoom,
      })
    }
    pad.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      observer.disconnect()
      pad.removeEventListener('wheel', onWheel)
    }
  }, [store])

  useEffect(() => {
    if (!visible) return
    let timer = 0
    let attempts = 0
    const request = () => {
      if (++attempts < 12) timer = window.setTimeout(request, 900)
      ctx.bus.emit('preview_request', undefined)
    }
    const refresh = () => {
      clearTimeout(timer)
      attempts = 0
      timer = window.setTimeout(request, 180)
    }
    const off = ctx.bus.on('stage_preview', frame => {
      if (frame.modelId !== ctx.cfg.modelId) return
      clearTimeout(timer)
      lastFrame.set(ctx.bus, frame)
      setPreview(frame)
    })
    const offLoad = ctx.bus.on('load_model', ({ url }) => {
      const drag = dragRef.current
      if (drag.active && drag.modelId !== url) {
        drag.active = false
        setDragging(false)
        if (padRef.current?.hasPointerCapture(drag.pointerId)) padRef.current.releasePointerCapture(drag.pointerId)
      }
      lastFrame.delete(ctx.bus)
      setPreview(null)
      refresh()
    })
    const offChange = ctx.bus.on('viewport', refresh)
    request()
    return () => {
      off()
      offLoad()
      offChange()
      clearTimeout(timer)
      ctx.bus.emit('preview_stop', undefined)
    }
  }, [ctx, visible])

  const frame = preview?.modelId === ctx.cfg.modelId ? preview : null
  const ratio = viewport.zoom / (frame?.viewport.zoom ?? 1)
  const pxScale = padHeight / STAGE_REF_HEIGHT
  const dx = (viewport.panX - (frame?.viewport.panX ?? 0) * ratio) * pxScale
  const dy = (viewport.panY - (frame?.viewport.panY ?? 0) * ratio) * pxScale
  const reset = () => store.commit({ panX: 0, panY: 0, zoom: 1 })

  const matchedPreset =
    VIEWPORT_PRESETS.slice(0, 3).find(
      p => p.value.panX === viewport.panX && p.value.panY === viewport.panY && p.value.zoom === viewport.zoom
    )?.id ?? null

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787'
  const stageObsUrl = `${origin}/?mode=obs`
  const subtitleObsUrl = `${origin}/subtitle`

  const copyUrl = async (key: 'stage' | 'subtitle', url: string) => {
    clearTimeout(copyTimer.current)
    setCopyError('')
    setCopiedKey(null)
    try {
      await navigator.clipboard.writeText(url)
      setCopiedKey(key)
      copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1600)
    } catch {
      setCopyError(url)
    }
  }

  return (
    <>
      <StudioCard
        title="舞台构图"
        icon={<Scan />}
        badge={
          <div className="pad-actions">
            <button type="button" title="构图辅助线" aria-pressed={guides} onClick={() => setGuides(!guides)}>
              <Grid3X3 size={16} />
            </button>
            <button type="button" title="重置位置和缩放" onClick={reset}><RotateCcw size={15} />回中</button>
          </div>
        }
      >
        <div
          ref={padRef}
          style={frame ? {
            aspectRatio: frame.width / frame.height,
            maxWidth: (frame.width / frame.height * 55) + 'vh',
            marginInline: 'auto',
          } : undefined}
          onPointerDown={e => {
            if (e.button !== 0) return
            dragRef.current = {
              active: true,
              pointerId: e.pointerId,
              modelId: ctx.cfg.modelId,
              startX: e.clientX,
              startY: e.clientY,
              originPanX: viewport.panX,
              originPanY: viewport.panY,
            }
            e.currentTarget.setPointerCapture(e.pointerId)
            setDragging(true)
          }}
          onPointerMove={e => {
            const d = dragRef.current
            if (!d.active || e.pointerId !== d.pointerId || d.modelId !== ctx.cfg.modelId) return
            const rect = e.currentTarget.getBoundingClientRect()
            const factor = STAGE_REF_HEIGHT / Math.max(rect.height, 1)
            store.commit({
              ...viewport,
              panX: d.originPanX + (e.clientX - d.startX) * factor,
              panY: d.originPanY + (e.clientY - d.startY) * factor,
            })
          }}
          onPointerUp={e => {
            const d = dragRef.current
            if (!d.active || e.pointerId !== d.pointerId) return
            d.active = false
            if (e.currentTarget.hasPointerCapture(d.pointerId)) {
              e.currentTarget.releasePointerCapture(d.pointerId)
            }
            setDragging(false)
          }}
          onPointerCancel={e => {
            const d = dragRef.current
            if (!d.active || e.pointerId !== d.pointerId) return
            d.active = false
            setDragging(false)
          }}
          onLostPointerCapture={event => {
            if (dragRef.current.pointerId === event.pointerId) {
              dragRef.current.active = false
              setDragging(false)
            }
          }}
          onDoubleClick={reset}
          className={cn('framing-pad', dragging && 'dragging')}
        >
          <div className="frame-image" style={{ transform: `translate(${dx}px, ${dy}px) scale(${ratio})` }}>
            {frame && <img draggable={false} alt="舞台构图参考" src={frame.image} />}
          </div>
          {guides && <div className="thirds" />}
          <span className="pad-ratio">{frame ? frameLabel(frame.width, frame.height) : '等待舞台画面'}</span>
          <span className="viewport-readout">{readout}</span>
        </div>
        <div className="pad-hint">拖动平移 · 滚轮缩放 · 双击回中</div>
        <SegmentedControl
          options={VIEWPORT_PRESETS.slice(0, 3).map(p => ({ value: p.id, label: p.label }))}
          value={matchedPreset}
          onChange={id => {
            const preset = VIEWPORT_PRESETS.find(p => p.id === id)
            if (preset) store.commit(preset.value)
          }}
        />
      </StudioCard>

      <StudioCard title="位置与缩放" icon={<SlidersHorizontal />}>
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="水平偏移 X"
            value={viewport.panX}
            min={-PAN_LIMIT}
            max={PAN_LIMIT}
            step={1}
            unit="px"
            defaultValue={0}
            onChange={v => store.commit({ ...viewport, panX: v })}
          />
          <StudioSlider
            label="垂直偏移 Y"
            value={viewport.panY}
            min={-PAN_LIMIT}
            max={PAN_LIMIT}
            step={1}
            unit="px"
            defaultValue={0}
            onChange={v => store.commit({ ...viewport, panY: v })}
          />
          <StudioSlider
            label="缩放倍率"
            value={viewport.zoom}
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step={0.01}
            unit="×"
            defaultValue={1}
            onChange={v => store.commit({ ...viewport, zoom: v })}
          />
        </div>
      </StudioCard>

      <StudioCard
        title="OBS 浏览器源"
        icon={<Layers className="w-3.5 h-3.5" />}
        hint="在 OBS 中分别添加舞台和字幕，独立调整位置与层级。"
      >
        {copyError && <p role="alert" className="text-rose-300 text-xs">复制失败，请手动复制 <code className="select-all break-all">{copyError}</code></p>}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 rounded-lg bg-studio-well border border-white/[0.07] px-2.5 py-2">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-slate-300">Live2D 舞台</div>
              <div className="font-mono text-[10.5px] text-slate-500 truncate">{stageObsUrl}</div>
            </div>
            <StudioButton size="xs" onClick={() => copyUrl('stage', stageObsUrl)}>
              {copiedKey === 'stage' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{copiedKey === 'stage' ? '已复制' : '复制'}</span>
            </StudioButton>
          </div>

          <div className="flex items-center justify-between gap-2 rounded-lg bg-studio-well border border-white/[0.07] px-2.5 py-2">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-slate-300">透明字幕</div>
              <div className="font-mono text-[10.5px] text-slate-500 truncate">{subtitleObsUrl}</div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <StudioButton size="xs" onClick={() => copyUrl('subtitle', subtitleObsUrl)}>
                {copiedKey === 'subtitle' ? (
                  <Check className="w-3 h-3 text-emerald-400" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                <span>{copiedKey === 'subtitle' ? '已复制' : '复制'}</span>
              </StudioButton>
              <StudioButton
                size="xs"
                variant="ghost"
                title="新标签页预览独立字幕"
                onClick={() => window.open(`${subtitleObsUrl}?preview=1`, '_blank', 'noopener,noreferrer')}
              >
                <ExternalLink className="w-3 h-3" />
              </StudioButton>
            </div>
          </div>
        </div>
      </StudioCard>
    </>
  )
}
