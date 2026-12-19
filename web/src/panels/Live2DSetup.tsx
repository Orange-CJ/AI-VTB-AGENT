import { useEffect, useRef, useState } from 'react'
import { Boxes, FileArchive, RefreshCw } from 'lucide-react'
import { StatusPill, StudioButton, StudioCard } from '../ui/primitives'
import type { PanelContext } from './shared'

type Components = { adapter: boolean; core: boolean }
const progress = {
  status: '正在检查安装状态…',
  adapter: '正在下载并校验 Framework 和适配器…',
  core: '正在从本机 ZIP 提取 Core…',
}

export function Live2DSetup({ client, onReady }: {
  client: PanelContext['client']
  onReady: (ready: boolean) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const [components, setComponents] = useState<Components>()
  const [busy, setBusy] = useState<keyof typeof progress | null>(null)
  const [error, setError] = useState('')
  const [installed, setInstalled] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const ready = components?.core && components.adapter

  async function request(action: keyof typeof progress, zip?: File) {
    if (busy) return
    setBusy(action)
    setError('')
    const timeout = AbortSignal.timeout(action === 'status' ? 5000 : 90000)
    try {
      const options: RequestInit = action === 'status' ? {} : {
        method: 'POST', body: zip ?? JSON.stringify({ confirmed }),
        headers: { ...client.authHeaders(), 'Content-Type': zip ? 'application/zip' : 'application/json' },
      }
      const response = await fetch('/live2d/' + action, {
        ...options, cache: 'no-store', redirect: 'error', signal: timeout,
      })
      if (response.status === 401 || response.status === 403)
        return setError('请重新连接操作员会话。')
      const result: unknown = await response.json()
      if (!response.ok && result && typeof result === 'object' && 'error' in result && typeof result.error === 'string')
        return setError(result.error)
      if (!response.ok || !result || typeof result !== 'object' ||
          !('adapter' in result) || typeof result.adapter !== 'boolean' ||
          !('core' in result) || typeof result.core !== 'boolean')
        return setError('组件状态异常，请检查内核版本后刷新。')
      setComponents({ adapter: result.adapter, core: result.core })
      onReady(result.adapter && result.core)
      if (action !== 'status') {
        if (!result[action]) return setError('组件未通过安装检查，请刷新状态后重试。')
        setInstalled(true)
      }
    } catch {
      setError((timeout.aborted ? '请求超时。' : '未收到有效响应。') + '请检查内核连接并刷新安装状态。')
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => { void request('status') }, [])

  function importCore(files: FileList | null) {
    if (busy) return
    if (files?.length !== 1 || !/\.zip$/i.test(files[0].name))
      return setError('请选择一个 Cubism SDK for Web ZIP 文件。')
    if (!files[0].size || files[0].size > 128 * 1024 * 1024)
      return setError('ZIP 不能为空或超过 128 MiB。')
    if (window.confirm('Core 会作为脚本执行，浏览器版还与控制台同页运行。程序无法验证发布者，请确认 ZIP 是自己从 Live2D 官网下载的原件。\n确定' +
        (components?.core ? '替换现有 Core' : '提取并安装 Core') + '？'))
      void request('core', files[0])
  }

  return <StudioCard title="Live2D 组件" icon={<Boxes />}
    badge={<div className="flex items-center gap-1">
      <StatusPill label={ready ? '已安装' : '可选'} tone={ready ? 'ok' : 'muted'} />
      <StudioButton variant="ghost" size="xs" disabled={!!busy}
        aria-label="刷新安装状态" onClick={() => void request('status')}><RefreshCw size={14} /></StudioButton>
    </div>}
    hint={ready ? undefined : '仅在舞台显示角色时需要。跳过安装也能使用弹幕、语音和字幕。'}>
    {components && !components.adapter && <div className="flex flex-col items-start gap-2">
      <p className="plugin-help">通过 jsDelivr 下载 pixi-live2d-display 0.5.0-beta，内含 Cubism Web Framework。</p>
      <div className="flex flex-wrap items-center text-[12px]">
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" aria-label="我已阅读并同意 Live2D Open Software 使用授权协议"
            disabled={!!busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          我已阅读并同意
        </label>
        <a className="text-sky-400 underline" href="https://www.live2d.com/eula/live2d-open-software-license-agreement_cn.html"
          target="_blank" rel="noopener noreferrer">《Live2D Open Software 使用授权协议》</a>
      </div>
      <StudioButton variant="primary" disabled={!confirmed || !!busy} onClick={() => void request('adapter')}>
        安装 Framework 和适配器
      </StudioButton>
    </div>}
    {components?.adapter && !ready && <StatusPill tone="ok" label="Framework 和适配器已安装" />}
    {components && <details open={!components.core}>
      <summary className="text-sky-400 cursor-pointer">{components.core ? 'Core 已安装 · 更换 Core' : '从官方 SDK 导入 Core'}</summary>
      <p className="plugin-help my-2">请在 <a className="text-sky-400 underline" href="https://www.live2d.com/zh-CHS/sdk/download/web/"
        target="_blank" rel="noopener noreferrer">Live2D 官网下载 Cubism SDK for Web</a>。舞台会执行其中的 Core 脚本，请勿使用第三方 ZIP。</p>
      <input type="file" accept=".zip" hidden ref={picker} disabled={!!busy}
        onChange={e => { importCore(e.currentTarget.files); e.currentTarget.value = '' }} />
      <button type="button" disabled={!!busy} onClick={() => picker.current?.click()}
        className={'flex flex-col items-center gap-1 w-full border border-dashed rounded-xl p-3 text-sky-400 ' +
          (dragging ? 'bg-sky-400/15' : 'hover:bg-sky-400/10')}
        onDragOver={e => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); importCore(e.dataTransfer.files) }}>
        <FileArchive className="pointer-events-none" size={20} />
        拖入 SDK ZIP 或点击选择
        <span className="pointer-events-none text-xs text-slate-400">自动提取 Core · 上限 128 MiB</span>
      </button>
    </details>}
    {error ? <p role="alert" className="studio-error">{error}</p> :
      busy ? <p role="status">{progress[busy]}</p> :
      installed && ready && <p role="status" className="plugin-help">安装完成。请重启 CueTori 并刷新 OBS 浏览器源。</p>}
  </StudioCard>
}
