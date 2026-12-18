import { useEffect, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import type { Bus } from '../bus'
import type { BypassClient } from '../BypassClient'
import type { OperatorStores } from '../operatorEntry'
import type { PanelContext } from '../panels/shared'
import { StatusBar } from './StatusBar'
import { ControlCenter } from './ControlCenter'
import { DemoPanel } from './DemoPanel'
import { SubtitleOverlay } from './SubtitleOverlay'

export interface OperatorAppProps {
  bus: Bus
  client: BypassClient
  ctx: PanelContext
  stores: OperatorStores
  operator: boolean
  sandbox: boolean
  desktopControl: boolean
  demo: boolean
}

export function OperatorApp({
  bus,
  client,
  ctx,
  stores,
  operator,
  sandbox,
  desktopControl,
  demo,
}: OperatorAppProps) {
  const [drawerCollapsed, setDrawerCollapsed] = useState(false)
  const [dark, setDark] = useState(() => {
    try { return localStorage.getItem('studio-theme') === 'dark' } catch { return false }
  })
  useEffect(() => {
    document.body.classList.toggle('studio-dark', dark)
    try { localStorage.setItem('studio-theme', dark ? 'dark' : 'light') } catch { /* storage unavailable */ }
    return () => document.body.classList.remove('studio-dark')
  }, [dark])
  const theme = { dark, onTheme: () => setDark(value => !value) }
  const hasDrawer = operator || sandbox

  useEffect(() => {
    document.body.classList.toggle('drawer-collapsed', hasDrawer && !desktopControl && drawerCollapsed)
    return () => {
      document.body.classList.remove('drawer-collapsed')
    }
  }, [hasDrawer, desktopControl, drawerCollapsed])

  if (desktopControl) {
    return (
      <div className="flex flex-col w-full h-full studio-shell overflow-hidden">
        <StatusBar {...theme} bus={bus} store={stores.telemetry} desktopControl />
        {demo && operator && <DemoPanel bus={bus} client={client} desktopControl />}
        {hasDrawer && (
          <ControlCenter
            ctx={ctx}
            stores={stores}
            sandbox={sandbox}
            desktopControl
            collapsed={false}
            onCollapsedChange={() => {}}
          />
        )}
      </div>
    )
  }

  return (
    <>
      <StatusBar
        {...theme}
        bus={bus}
        store={stores.telemetry}
        drawerCollapsed={drawerCollapsed}
        onToggleDrawer={hasDrawer ? () => setDrawerCollapsed(prev => !prev) : undefined}
      />

      {stores.subtitle !== null && (
        <SubtitleOverlay
          store={stores.subtitle}
          operatorDrawerOpen={hasDrawer && !drawerCollapsed}
        />
      )}

      {demo && operator && <DemoPanel bus={bus} client={client} />}

      {hasDrawer ? (
        <ControlCenter
          ctx={ctx}
          stores={stores}
          sandbox={sandbox}
          desktopControl={false}
          collapsed={drawerCollapsed}
          onCollapsedChange={setDrawerCollapsed}
        />
      ) : (
        <a
          href="/operator?mode=operator"
          target="_blank"
          rel="noopener"
          className="studio-launch"
        >
          <SlidersHorizontal className="w-3.5 h-3.5 text-sky-400" />
          <span>控制台</span>
        </a>
      )}
    </>
  )
}
