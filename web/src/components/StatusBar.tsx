import { useSyncExternalStore } from 'react'
import { AlertTriangle, Moon, PanelRightClose, PanelRightOpen, RefreshCw, Smile, Square, Sun, Volume2 } from 'lucide-react'
import type { TelemetryStore } from '../state/telemetryStore'
import { llmLabels } from '../state/diagnostics'
import { cn, StatusPill, StudioButton } from '../ui/primitives'

export interface StatusBarProps {
  store: TelemetryStore
  desktopControl?: boolean
  drawerCollapsed?: boolean
  onToggleDrawer?: () => void
  dark: boolean
  onTheme: () => void
}

export function StatusBar({ store, desktopControl, drawerCollapsed, onToggleDrawer, dark, onTheme }: StatusBarProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const live = state.operator
  const blocked = live?.llm === 'no_key' || live?.llm === 'auth_failed'
  const failed = live?.llm === 'timeout' || live?.llm === 'error'
  const llm = live ? llmLabels[live.llm] + (live.cooldownMs ? ` ${Math.ceil(live.cooldownMs / 1000)}s` : '') : '待同步'
  return (
    <header className={cn('studio-header', !desktopControl && 'floating-header', !onToggleDrawer && !desktopControl && 'viewer-header')}>
      <div className="studio-bar">
        <div className="studio-brand">
          <span className="studio-mark" aria-hidden="true"><i /><i /><i /><i /></span>
          <span>Live2D Studio</span>
        </div>
        <button data-theme-toggle type="button" title={dark ? '切换浅色主题' : '切换深色主题'} onClick={onTheme}>
          {dark ? <Sun /> : <Moon />}
        </button>
        {state.canControl && (
          <>
            <button type="button" onClick={store.reconnect} title="重新连接内核"><RefreshCw /></button>
            <button type="button" className="stop-speech" disabled={state.ws.tone !== 'ok'} onClick={() => store.bargeIn('current')} title="只打断当前播报，保留待回复队列">
              <Square size={13} fill="currentColor" />打断
            </button>
          </>
        )}
        {onToggleDrawer && (
          <button type="button" title={drawerCollapsed ? '展开控制台 (Esc)' : '收起控制台 (Esc)'}
            onClick={onToggleDrawer} aria-expanded={!drawerCollapsed}>
            {drawerCollapsed ? <PanelRightOpen /> : <PanelRightClose />}
          </button>
        )}
      </div>
      <div className="studio-health">
        {[state.ws, state.tts, state.device, state.danmaku].map((badge, i) =>
          <StatusPill key={i} {...badge} pulse={i === 0 && badge.tone === 'ok'} />
        )}
      </div>
      {state.canControl && <div id="studio-listen-status" />}
      {state.canControl && (
        <div className="studio-replies">
          <StatusPill label={`LLM ${llm}`} tone={blocked || failed ? 'err' : !live || live.llm === 'cooldown' || live.cooldownMs ? 'warn' : 'ok'} />
          <span>待回复 {live?.waiting.length ?? '—'}</span>
          <span>上次成功 {live?.lastReplyAt ? new Date(live.lastReplyAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}</span>
          <button type="button" className="reply-toggle" disabled={!live} aria-pressed={live?.paused}
            onClick={() => store.controlQueue({ op: live?.paused ? 'resume' : 'pause' })}>
            {live?.paused ? '恢复接话' : '暂停接话'}
          </button>
        </div>
      )}
      {live && (blocked || live.failures >= 2) && (
        <div className="studio-error" role="alert"><AlertTriangle size={15} />
          {blocked ? '自动回复不可用，请检查模型密钥并重启内核' : `已连续 ${live.failures} 轮回复失败，请查看诊断`}
        </div>
      )}
      {state.queueError && <div className="studio-error" role="alert">
        <span>{state.queueError}</span>
        <StudioButton size="xs" variant="ghost" className="ml-auto" aria-label="关闭队列提示" onClick={store.clearQueueError}>关闭</StudioButton>
      </div>}
      <div className="studio-level">
        <Smile size={16} /><span>当前表情</span><strong>{state.emotionLabel}</strong>
        <Volume2 size={16} className="ml-auto" />
        <div role="meter" aria-label="音量" aria-valuenow={state.rmsPct} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${state.rmsPct}%` }} />
        </div>
        <span>{state.rmsPct}%</span>
      </div>
      {state.error && (
        <div role="alert" className="studio-error">
          <AlertTriangle size={16} className="shrink-0" />
          <span title={state.error}>{state.error}</span>
        </div>
      )}
    </header>
  )
}
