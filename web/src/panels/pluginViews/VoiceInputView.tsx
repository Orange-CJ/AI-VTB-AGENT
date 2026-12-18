import { useCallback, useEffect, useRef, useState } from 'react'
import { Mic } from 'lucide-react'
import { SegmentedControl, StatusPill, StudioButton, StudioCard, StudioSelect } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

const states = {
  loading: '加载模型中', error: '准备失败', ready: '麦克风关闭', opening: '正在打开',
  capturing: '正在采集', finishing: '整理定稿', closing: '正在关闭',
}
type Mode = 'talk' | 'listen'
type Input = { index: number; name: string }
type Status = { state: keyof typeof states; message: string; preview: string; muted: boolean; devices: Input[] }
type Capture = { session: string; mode: Mode; opened: Promise<boolean> }

export function isVoiceStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false
  const value = data as Partial<Status>
  return typeof value.state === 'string' && Object.hasOwn(states, value.state) &&
    typeof value.message === 'string' && typeof value.preview === 'string' && typeof value.muted === 'boolean' &&
    Array.isArray(value.devices) && value.devices.length <= 64 && value.devices.every(device =>
      device && Number.isSafeInteger(device.index) && device.index >= 0 && typeof device.name === 'string')
}

export function VoiceInputView({ locked, callAdmin }: PluginAdminViewProps) {
  const [status, setStatus] = useState<Status>()
  const [selected, setSelected] = useState('')
  const [mode, setMode] = useState<Mode>('talk')
  const [error, setError] = useState('')
  const [holding, setHolding] = useState(false)
  const current = useRef<Capture | null>(null)
  const revision = useRef(0)
  const device = status?.devices.find(d => String(d.index) === selected)
  const ready = !locked && !holding && !!device && status?.state === 'ready' && !status.muted

  const request = useCallback(async (action: string, payload?: object) => {
    const version = ++revision.current
    const result = await callAdmin(action, payload)
    if (version !== revision.current) return false
    if (!result.ok || !isVoiceStatus(result.data)) {
      setError(result.ok ? '语音插件返回格式异常。' : result.error)
      return false
    }
    setStatus(result.data)
    return true
  }, [callAdmin])

  const end = useCallback((submit: boolean) => {
    const capture = current.current
    if (!capture) return
    current.current = null
    // A fast release must not overtake begin on a second HTTP connection.
    void capture.opened.then(ok => request(submit && ok ? 'finish' : 'cancel', { session: capture.session }))
      .finally(() => setHolding(false))
  }, [request])

  const begin = useCallback(() => {
    if (!ready || current.current || document.hidden) return
    setError('')
    setHolding(true)
    const session = crypto.randomUUID()
    const opened = request('begin', { session, device, mode })
    const capture = { session, mode, opened }
    current.current = capture
    void opened.then(ok => {
      if (!ok && current.current === capture) end(false)
    })
  }, [ready, device, mode, request, end])

  useEffect(() => {
    let disposed = false
    let timer: number
    async function poll() {
      const capture = current.current
      if (capture) {
        if (await capture.opened && current.current === capture && !disposed) {
          const ok = await request('pulse', { session: capture.session })
          if (!ok && current.current === capture) end(false)
        }
      } else await request('status')
      if (!disposed) timer = window.setTimeout(poll, 650)
    }
    void poll()
    const cancel = () => end(false)
    const hide = () => { if (document.hidden) cancel() }
    const blur = () => { if (current.current?.mode === 'talk') cancel() }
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
  }, [request, end])

  const state = status?.state ?? 'loading'
  const active = state === 'capturing'
  const frozen = holding || locked || state !== 'ready'
  return <StudioCard title="麦克风与对话" icon={<Mic />} badge={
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
    {mode === 'talk' ? <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={!ready && !holding}
        className="touch-none select-none" aria-pressed={holding}
        onPointerDown={e => {
          if (e.isPrimary && e.button === 0 && ready) {
            e.currentTarget.setPointerCapture(e.pointerId)
            begin()
          }
        }}
        onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) end(true) }}
        onPointerCancel={() => end(false)} onLostPointerCapture={() => end(false)}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); end(false) }
          if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) begin() }
        }}
        onKeyUp={e => { if (e.code === 'Space') { e.preventDefault(); end(true) } }}
        onBlur={() => end(false)}>
        {holding ? active ? '松开提交' : '准备中…' : '按住说话'}
      </StudioButton>
      <p className="plugin-help">按住按钮或聚焦后按住空格，显示「正在采集」后说话。松开按普通弹幕提交，Esc 取消，最长 30 秒。</p>
    </> : <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={!ready && !holding}
        onClick={() => holding ? end(false) : begin()}>{holding ? '停止监听' : '开始监听'}</StudioButton>
      <p className="plugin-help">最近一句定稿保留 15 秒，仅作回复背景，不触发接话。停止监听立即清空。</p>
    </>}
    {error && <p role="alert" className="studio-error">{error}</p>}
    {status?.preview && <p className="plugin-help break-words">最近定稿 · {status.preview}</p>}
    {status?.message && <p role="status" className={state === 'error' ? 'studio-error' : 'plugin-help'}>{status.message}</p>}
    <p className="plugin-help">请使用独立麦克风和耳机。角色播放时忽略输入。离开本页停止采集。原始音频仅本地处理，转写文字可发送给当前回复模型。</p>
  </StudioCard>
}
