import { useEffect, useState } from 'react'
import { Monitor } from 'lucide-react'
import { StatusPill, StudioButton, StudioCard, StudioSelect } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

type WindowChoice = { id: string; name: string }
type Backend = 'cpu' | 'gpu' | 'astra'
type Status = {
  backend: Backend
  window: string; stopping: boolean; paused: boolean; message: string
  preview: string; ageMs: number | null; count: number
}

function isStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false
  const s = data as Partial<Status>
  return (s.backend === 'cpu' || s.backend === 'gpu' || s.backend === 'astra') &&
    typeof s.window === 'string' && typeof s.stopping === 'boolean' && typeof s.paused === 'boolean' &&
    typeof s.message === 'string' && typeof s.preview === 'string' && Number.isSafeInteger(s.count) &&
    (s.ageMs === null || Number.isSafeInteger(s.ageMs))
}

type VisionProps = Pick<PluginAdminViewProps, 'locked' | 'callAdmin'> & { cloud?: boolean }

export function VisionInputView({ locked, callAdmin, cloud = false }: VisionProps) {
  const [windows, setWindows] = useState<WindowChoice[]>([])
  const [selected, setSelected] = useState('')
  const [device, setDevice] = useState<'cpu' | 'gpu'>('cpu')
  const backend = cloud ? 'astra' : device
  const [allowAstra, setAllowAstra] = useState(false)
  const [status, setStatus] = useState<Status | null>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')

  useEffect(() => {
    if (pending) return
    const controller = new AbortController()
    let timer: number
    async function poll() {
      const result = await callAdmin('status', undefined, controller.signal)
      if (controller.signal.aborted) return
      const data = result.ok ? result.data : null
      if (data && typeof data === 'object' && 'session' in data && 'backends' in data &&
          Array.isArray(data.backends) && (data.session === null || isStatus(data.session))) {
        setAllowAstra(data.backends.includes('astra'))
        setStatus(data.session)
        setReadError('')
      } else {
        setStatus(undefined)
        setReadError(result.ok ? '识图状态格式异常。' : result.error)
      }
      timer = window.setTimeout(poll, 500)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [callAdmin, pending])

  async function request(action: 'windows' | 'begin' | 'stop') {
    setPending(true)
    setError('')
    const result = await callAdmin(action, action === 'begin' ? { id: selected, backend } : undefined)
    if (!result.ok) setError(result.error)
    else if (action === 'windows') {
      setSelected('')
      const items = result.data
      if (Array.isArray(items) && items.length <= 64 &&
          items.every(w => w && typeof w.id === 'string' && typeof w.name === 'string')) {
        setWindows(items)
        if (!items.length) setError('没有可选的窗口，请确认游戏未最小化。')
      } else setError('窗口列表格式异常。')
    } else if (isStatus(result.data)) {
      setStatus(result.data)
      setSelected('')
      setWindows([])
    }
    setPending(false)
  }

  const running = !!status?.window
  const inUse = running && (status.backend === 'astra') !== cloud
  const disabled = locked || pending || status === undefined || status?.stopping
  return <StudioCard title={cloud ? 'Astra · 云端看图' : '窗口与识图'} icon={<Monitor />} badge={
    <StatusPill tone={running ? 'info' : 'muted'} label={status?.stopping ? '正在停止' :
      inUse ? '采集中' : running ? status?.paused ? '避让 Cosy 中' : cloud ? '云端看图已开启' : '识图已开启' : '未采集'} />
  }>
    {inUse ? <p className="plugin-help">{cloud
      ? '本地识图正在使用窗口。请先在「插件 → 本地识图」停止识图，再开启云端看图。'
      : 'Astra 正在使用窗口。请先在「路由 → Astra · 云端看图」停止采集，再开启本地识图。'}</p>
    : running ? <>
      <p className="break-words">{status.backend.toUpperCase()} · {status.window}</p>
      <StudioButton variant="danger" disabled={disabled} onClick={() => void request('stop')}>
        {cloud ? '停止云端看图' : '停止识图'}
      </StudioButton>
      <p className="plugin-help break-words">{cloud ? '游戏弹幕按需发送画面给 OpenAI，普通弹幕只发文字。' : status.preview && status.ageMs !== null
        ? `画面摘要 · ${status.ageMs} ms 前采集 · ${status.preview}` : '暂无有效摘要'}</p>
    </> : cloud && !allowAstra ? <p className="plugin-help">{status === undefined
      ? '正在确认采集状态…' : '当前内核未开放云端看图，请核对 Astra 设置并重启内核。'}</p> : <>
      {!cloud && <StudioSelect aria-label="识图设备" value={device} disabled={disabled}
        onChange={event => setDevice(event.currentTarget.value === 'gpu' ? 'gpu' : 'cpu')}>
        <option value="cpu">CPU · 384×216 · 每 3 秒一帧</option>
        <option value="gpu">GPU 独显 · 640×360 · 每秒一帧</option>
      </StudioSelect>}
      <p className="plugin-help">{cloud
        ? '开始后，判定为游戏相关的弹幕会把所选窗口的 1–2 张画面发给 OpenAI。请避开敏感信息。'
        : backend === 'cpu'
        ? '低优先级，4 线程，摘要最多保留 4 秒。'
        : '需至少 1480 MiB 空闲显存，摘要最多保留 2 秒。'}</p>
      <StudioSelect aria-label="游戏窗口" value={selected} disabled={disabled}
        onChange={event => setSelected(event.currentTarget.value)}>
        <option value="">请先刷新并选择游戏窗口</option>
        {windows.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </StudioSelect>
      <div className="plugin-actions">
        <StudioButton disabled={disabled} onClick={() => void request('windows')}>刷新窗口</StudioButton>
        <StudioButton variant="primary" disabled={disabled || !selected} onClick={() => void request('begin')}>
          {cloud ? '开启云端看图' : '开始识图'}
        </StudioButton>
      </div>
    </>}
    {status?.message && (status.backend === 'astra') === cloud && <p role="status" className="plugin-help">{status.message}</p>}
    {(error || readError) && <p role="alert" className="studio-error">{error || readError}</p>}
    {!inUse && <p className="plugin-help">仅采集所选窗口，离开本页后继续运行。最小化时清空缓存。换窗口前请先停止。
      {cloud ? '已发送的图片无法撤回。' : 'CPU 和 GPU 在本机识图，摘要会随对话发给回复模型。'}</p>}
  </StudioCard>
}
