import { Component, lazy, Suspense, useEffect, useRef, useState, type ComponentType } from 'react'
import { Activity, PanelRightClose, Brain, Database, Frame, ListOrdered, Puzzle, Radio, SlidersHorizontal, UserRound } from 'lucide-react'
import { QueuePanel } from '../panels/QueuePanel'
import type { OperatorStores } from '../operatorEntry'
import type { PanelContext } from '../panels/shared'
import { ViewportPanel } from '../panels/ViewportPanel'
import { ModelPanel } from '../panels/ModelPanel'
import { RoutingPanel } from '../panels/RoutingPanel'
import { CalibrationPanel } from '../panels/CalibrationPanel'
import { ThinkingPanel } from '../panels/ThinkingPanel'
import { cn } from '../ui/primitives'

function lazyPanel<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  return class PanelBoundary extends Component<P> {
    state = { failed: false, Panel: lazy(load) }
    static getDerivedStateFromError() { return { failed: true } }
    render() {
      if (this.state.failed) return <p className="studio-error" role="alert">
        面板加载失败。若已更新版本，请刷新控制台。
        <button type="button" onClick={() => this.setState({ failed: false, Panel: lazy(load) })}>重试</button>
      </p>
      const Panel: ComponentType<P> = this.state.Panel
      return <Suspense fallback={null}><Panel {...this.props} /></Suspense>
    }
  }
}

const LazyMemoryPanel = lazyPanel(async () => ({ default: (await import('../panels/MemoryPanel')).MemoryPanel }))
const LazyDiagnosticsPanel = lazyPanel(async () => ({ default: (await import('../panels/DiagnosticsPanel')).DiagnosticsPanel }))
const LazyPluginsPanel = lazyPanel(async () => ({ default: (await import('../panels/PluginsPanel')).PluginsPanel }))
const LazyAstraVision = lazyPanel(async () => ({ default: (await import('../panels/PluginsPanel')).AstraVisionPanel }))

type TabId = 'viewport' | 'queue' | 'model' | 'routing' | 'calibration' | 'thinking' | 'memory' | 'plugins' | 'diagnostics'

interface TabDef {
  id: TabId
  title: string
  icon: React.ReactNode
}

export interface ControlCenterProps {
  ctx: PanelContext
  stores: OperatorStores
  sandbox: boolean
  desktopControl: boolean
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
}

export function ControlCenter({
  ctx,
  stores,
  sandbox,
  desktopControl,
  collapsed,
  onCollapsedChange,
}: ControlCenterProps) {
  const operatorTools = ctx.client.operator && !sandbox
  const tabs: TabDef[] = [
    { id: 'viewport', title: '视口', icon: <Frame className="w-5 h-5" /> },
    ...(operatorTools ? [{ id: 'queue' as const, title: '队列', icon: <ListOrdered className="w-5 h-5" /> }] : []),
    { id: 'model', title: '皮套', icon: <UserRound className="w-5 h-5" /> },
    { id: 'routing', title: '路由', icon: <Radio className="w-5 h-5" /> },
    { id: 'calibration', title: '校准', icon: <SlidersHorizontal className="w-5 h-5" /> },
    ...(stores.thinking !== null ? [{ id: 'thinking' as const, title: '思考', icon: <Brain className="w-5 h-5" /> }] : []),
    ...(stores.memory !== null ? [{ id: 'memory' as const, title: '记忆', icon: <Database className="w-5 h-5" /> }] : []),
    ...(operatorTools ? [
      { id: 'plugins' as const, title: '插件', icon: <Puzzle className="w-5 h-5" /> },
      { id: 'diagnostics' as const, title: '诊断', icon: <Activity className="w-5 h-5" /> },
    ] : []),
  ]

  const [active, setActiveTab] = useState<TabId>('viewport')
  const [modelVisited, setModelVisited] = useState(false)
  const [pluginsVisited, setPluginsVisited] = useState(false)
  const setActive = (id: TabId) => {
    if (id === 'model') setModelVisited(true)
    if (id === 'plugins') setPluginsVisited(true)
    setActiveTab(id)
  }
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => { if (panel.current) panel.current.scrollTop = 0 }, [active])
  const [diagnosticPin, setDiagnosticPin] = useState('')
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const activeIndex = Math.max(
    0,
    tabs.findIndex(t => t.id === active)
  )

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true
      if (target instanceof HTMLInputElement) {
        return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type)
      }
      return target instanceof HTMLElement && target.isContentEditable
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !desktopControl &&
        !e.defaultPrevented &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        !isEditableTarget(e.target)
      ) {
        onCollapsedChange(!collapsed)
      }
      if (e.key === 'Tab' && e.target === document.body) {
        e.preventDefault()
        if (!desktopControl && collapsed) onCollapsedChange(false)
        requestAnimationFrame(() => tabRefs.current[activeIndex]?.focus())
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [collapsed, desktopControl, onCollapsedChange, activeIndex])

  return (
    <aside
      inert={!desktopControl && collapsed}
      className={cn('studio-controls', desktopControl ? 'studio-docked' : 'studio-drawer', collapsed && 'is-closed')}
    >
      <nav className="studio-nav">
        <div role="tablist" aria-label="控制台面板">
          {tabs.map((tab, index) => {
            const selected = tab.id === active
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActive(tab.id)}
                onKeyDown={e => {
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                    e.preventDefault()
                    const next = (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                    setActive(tabs[next].id)
                    tabRefs.current[next]?.focus()
                  }
                }}
                id={`tab-${tab.id}`}
                aria-controls="studio-panel"
              >
                <span>{tab.icon}</span>
                <span>{tab.title}</span>
              </button>
            )
          })}
        </div>
        {!desktopControl && (
          <button type="button" className="drawer-close" data-collapse title="收起控制台 (Esc)" onClick={() => onCollapsedChange(true)}>
            <PanelRightClose size={19} />
          </button>
        )}
      </nav>

      <div
        id="studio-panel" ref={panel} role="tabpanel" tabIndex={0}
        aria-labelledby={`tab-${tabs[activeIndex].id}`}
        className="studio-panel studio-scroll" data-panel={active}
      >
        {active === 'viewport' && <ViewportPanel store={stores.viewport} ctx={ctx} visible={!collapsed} />}
        {active === 'queue' && operatorTools && <QueuePanel store={stores.telemetry} />}
        {modelVisited && (
          <div style={{ display: active === 'model' ? 'contents' : 'none' }}>
            <ModelPanel store={stores.model} client={operatorTools ? ctx.client : undefined} />
          </div>
        )}
        {active === 'routing' && <RoutingPanel store={stores.routing}>
          {operatorTools && !collapsed && <LazyAstraVision ctx={ctx} />}
        </RoutingPanel>}
        {active === 'calibration' && <CalibrationPanel store={stores.calibration} ctx={ctx} sandbox={sandbox} />}
        {active === 'thinking' && stores.thinking !== null && <ThinkingPanel store={stores.thinking} />}
        {active === 'memory' && stores.memory !== null && (
          <LazyMemoryPanel store={stores.memory} active={!collapsed || desktopControl} />
        )}
        {pluginsVisited && operatorTools && (
          <div style={{ display: active === 'plugins' && !collapsed ? 'contents' : 'none' }}>
            <LazyPluginsPanel ctx={ctx} active={active === 'plugins' && !collapsed} />
          </div>
        )}
        {active === 'diagnostics' && operatorTools && !collapsed && (
          <LazyDiagnosticsPanel ctx={ctx} pin={diagnosticPin} setPin={setDiagnosticPin} />
        )}
      </div>
    </aside>
  )
}
