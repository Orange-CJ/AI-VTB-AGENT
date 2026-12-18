import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Mic } from 'lucide-react'
import { SegmentedControl, StatusPill, StudioButton, StudioCard, StudioSelect } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

const states = {
  loading: '加载模型中', error: '准备失败', ready: '麦克风关闭', opening: '正在打开',
  capturing: '正在采集', finishing: '整理定稿', closing: '正在关闭',
}
type Mode = 'talk' | 'listen'
type Engine = 'sensevoice' | 'vosk'
type Input = { index: number; name: string }
type Status = {
  state: keyof typeof states; message: string; preview: string; muted: boolean; devices: Input[]; senseVoiceError: string
}
type Outcome = 'ok' | 'failed' | 'ended' | 'stale'
type Capture = { session: string; mode: Mode; opened: Promise<Outcome>; ending: false | 'pending' | 'unconfirmed' }

export function isVoiceStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false
  const value = data as Partial<Status>
  return typeof value.state === 'string' && Object.hasOwn(states, value.state) &&
    typeof value.senseVoiceError === 'string' &&
    typeof value.message === 'string' && typeof value.preview === 'string' && typeof value.muted === 'boolean' &&
    Array.isArray(value.devices) && value.devices.length <= 64 && value.devices.every(device =>
      device && Number.isSafeInteger(device.index) && device.index >= 0 && typeof device.name === 'string')
}

export function VoiceInputView({ locked, callAdmin, visible = true }: PluginAdminViewProps & { visible?: boolean }) {
  const [status, setStatus] = useState<Status>()
  const [selected, setSelected] = useState('')
  const [mode, setMode] = useState<Mode>('talk')
  const [preferred, setPreferred] = useState<Record<Mode, Engine>>({ talk: 'sensevoice', listen: 'sensevoice' })
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'idle' | 'held' | 'stopping' | 'unconfirmed'>('idle')
  const holding = phase !== 'idle'
  const polling = visible || holding
  const current = useRef<Capture | null>(null)
  const revision = useRef(0)
  const device = status?.devices.find(d => String(d.index) === selected)
  const engine = status?.senseVoiceError ? 'vosk' : preferred[mode]
  const ready = !locked && !holding && !!device && status?.state === 'ready' && !status.muted

  const request = useCallback(async (action: string, payload?: object): Promise<Outcome> => {
    const version = ++revision.current
    const result = await callAdmin(action, payload)
    if (version !== revision.current) return 'stale'
    if (!result.ok || !isVoiceStatus(result.data)) {
      const ended = !result.ok && result.code === 'session_ended'
      const message = result.ok ? '语音插件返回格式异常。' : result.error
      // A best-effort cancel may find no session after a rejected begin or a failed pulse.
      setError(previous => ended && action === 'cancel' && previous ? previous : message)
      return ended ? 'ended' : 'failed'
    }
    setStatus(result.data)
    if (action === 'status' && current.current?.ending === 'unconfirmed' && result.data.state === 'ready') {
      current.current = null
      setError('')
      setPhase('idle')
    }
    return 'ok'
  }, [callAdmin])

  const end = useCallback((action: 'finish' | 'cancel' | 'refresh') => {
    const capture = current.current
    if (!capture || capture.ending === 'pending') return
    // Keep the slot occupied so polling cannot supersede the release.
    if (capture.ending === 'unconfirmed') setError('')
    capture.ending = 'pending'
    setPhase('stopping')
    // A fast release must not overtake begin on a second HTTP connection.
    void capture.opened.then(async opened => {
      if (action !== 'refresh' && opened !== 'ended') {
        const result = await request(opened === 'ok' ? action : 'cancel', { session: capture.session })
        if (capture.mode === 'listen' && result === 'failed') {
          // Keep the stop control, but never renew a lease the operator tried to cancel.
          capture.ending = 'unconfirmed'
          setPhase('unconfirmed')
          return
        }
        if (result !== 'ended') return
      }
      // Keep device choices visible and block duplicate releases while refreshing.
      setStatus(previous => previous && { ...previous, state: 'closing', message: '', preview: '' })
      await request('status')
    }).finally(() => {
      if (capture.ending === 'unconfirmed') return
      current.current = null
      setPhase('idle')
    })
  }, [request])

  const begin = useCallback(() => {
    if (!ready || current.current || document.hidden) return
    setError('')
    setPhase('held')
    const session = crypto.randomUUID()
    const opened = request('begin', { session, device, mode, engine })
    const capture: Capture = { session, mode, opened, ending: false }
    current.current = capture
    void opened.then(result => {
      if (result !== 'ok' && current.current === capture) end('cancel')
    })
  }, [ready, device, mode, engine, request, end])

  useEffect(() => {
    if (!visible && current.current?.mode === 'talk') end('cancel')
  }, [visible, end])

  useEffect(() => {
    if (!polling) {
      // Forget the idle snapshot and ignore any status reply still in flight.
      revision.current++
      setStatus(undefined)
      return
    }
    let disposed = false
    let timer: number
    async function poll() {
      const capture = current.current
      if (capture && capture.ending !== 'unconfirmed') {
        if (await capture.opened === 'ok' && current.current === capture && !capture.ending && !disposed) {
          const result = await request('pulse', { session: capture.session })
          if (current.current === capture && !capture.ending && !disposed) {
            if (result === 'ended') end('refresh')
            else if (result === 'failed') end('cancel')
          }
        }
      } else await request('status')
      if (!disposed) timer = window.setTimeout(poll, 650)
    }
    void poll()
    const cancel = () => end('cancel')
    const blur = () => { if (current.current?.mode === 'talk') cancel() }
    const hide = () => { if (document.hidden) blur() }
    window.addEventListener('blur', blur)
    window.addEventListener('pagehide', cancel)
    document.addEventListener('visibilitychange', hide)
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('blur', blur)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', hide)
      cancel()
    }
  }, [polling, request, end])

  const state = status?.state ?? 'loading'
  const enginePending = state === 'loading' || state === 'error'
  const active = state === 'capturing'
  const frozen = holding || locked || state !== 'ready'
  const header = holding && mode === 'listen' && document.getElementById('studio-listen-status')
  const monitor = header && createPortal(<div className="studio-replies">
    <Mic size={15} aria-hidden="true" />
    <span role={phase === 'unconfirmed' ? 'alert' : 'status'}><StatusPill tone={phase === 'unconfirmed' ? 'err' : 'warn'}
      pulse={active && !status?.muted && phase === 'held'}
      label={phase === 'unconfirmed' ? '停止失败，麦克风可能仍在采集' : phase === 'stopping' ? '正在停止监听' : !active ? '正在打开麦克风' :
        status?.muted ? '语音监听 · 回放避让中' : '语音监听中'} /></span>
    <button type="button" className="reply-toggle" disabled={phase === 'stopping'}
      onClick={() => end('cancel')}>{phase === 'unconfirmed' ? '重试停止' : '停止监听'}</button>
  </div>, header)
  if (!visible) return monitor || null
  return <>{monitor}<StudioCard title="麦克风与对话" icon={<Mic />} badge={
    <StatusPill label={active && status?.muted ? '回放避让中' : states[state]}
      tone={state === 'error' ? 'err' : active ? 'warn' : 'muted'} />
  }>
    <StudioSelect aria-label="输入麦克风" value={selected} disabled={frozen}
      onChange={event => setSelected(event.currentTarget.value)}>
      <option value="">选择 WASAPI 麦克风</option>
      {status?.devices.map(d => <option key={d.index} value={d.index}>{d.name} · #{d.index}</option>)}
    </StudioSelect>
    <SegmentedControl<Mode> value={mode} onChange={setMode} options={[
      { value: 'talk', label: '按键对话', disabled: frozen },
      { value: 'listen', label: '仅监听', disabled: frozen },
    ]} />
    <StudioSelect aria-label={mode === 'talk' ? '按键识别引擎' : '监听识别引擎'}
      value={enginePending ? '' : engine} disabled={frozen || !!status?.senseVoiceError}
      onChange={event => setPreferred({ ...preferred, [mode]: event.currentTarget.value === 'vosk' ? 'vosk' : 'sensevoice' })}>
      {enginePending && <option value="">{state === 'loading' ? '正在检查识别引擎…' : '识别引擎不可用'}</option>}
      <option value="sensevoice" disabled={!!status?.senseVoiceError}>SenseVoice Small · INT8 + VAD</option>
      <option value="vosk">Vosk Small · 流式</option>
    </StudioSelect>
    {status?.senseVoiceError && <p className="plugin-help">{status.senseVoiceError}</p>}
    {mode === 'talk' ? <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={!ready && !holding}
        className="touch-none select-none" aria-pressed={holding}
        onPointerDown={e => {
          if (e.isPrimary && e.button === 0 && ready) {
            e.currentTarget.setPointerCapture(e.pointerId)
            begin()
          }
        }}
        onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) end('finish') }}
        onPointerCancel={() => end('cancel')} onLostPointerCapture={() => end('cancel')}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); end('cancel') }
          if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) begin() }
        }}
        onKeyUp={e => { if (e.code === 'Space') { e.preventDefault(); end('finish') } }}
        onBlur={() => end('cancel')}>
        {holding ? active ? '松开提交' : '准备中…' : '按住说话'}
      </StudioButton>
      <p className="plugin-help">按住按钮或聚焦后按住空格，显示「正在采集」后说话。松开按普通弹幕提交，Esc 取消，最长 30 秒。</p>
    </> : <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={phase === 'stopping' || (!ready && !holding)}
        onClick={() => holding ? end('cancel') : begin()}>{holding ? '停止监听' : '开始监听'}</StudioButton>
      <p className="plugin-help">{engine === 'sensevoice' ? '连续说话时合并最近四段。' : '只保留最近一句。'}
        定稿保留 15 秒，仅作回复背景，不触发接话。切换面板或最小化后仍会监听，点击控制台顶部「停止监听」可关闭并清空定稿。</p>
    </>}
    {error && <p role="alert" className="studio-error">{error}</p>}
    {status?.preview && <p className="plugin-help break-words">最近定稿 · {status.preview}</p>}
    {status?.message && status.message !== error && <p role="status" className={state === 'error' ? 'studio-error' : 'plugin-help'}>{status.message}</p>}
    <p className="plugin-help">请使用独立麦克风和耳机。角色播放时忽略输入。关闭或刷新控制台会停止采集。原始音频仅本地处理，转写文字可发送给当前回复模型。</p>
  </StudioCard></>
}
