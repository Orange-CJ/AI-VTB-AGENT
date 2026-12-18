import { useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  AudioLines,
  ExternalLink,
  LogIn,
  MessageSquareHeart,
  Monitor,
  Play,
  Radio,
  RotateCw,
  Save,
  SlidersHorizontal,
  Square,
  Volume2,
} from 'lucide-react'
import { astraModelPattern, type AstraStatus } from '../../../contracts/index'
import type { RoutingSnapshot, RoutingStore } from '../state/panelStores'
import {
  AckBanner,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioInput,
  StudioSelect,
  StudioSlider,
  StudioSwitch,
  type TallyTone,
} from '../ui/primitives'

function hostBadge(state: ReturnType<RoutingStore['getSnapshot']>['hostState']): {
  label: string
  tone: TallyTone
} {
  switch (state) {
    case 'running':
      return { label: '运行中', tone: 'ok' }
    case 'external':
      return { label: '外部实例', tone: 'info' }
    case 'starting':
      return { label: '启动中', tone: 'warn' }
    case 'stopping':
      return { label: '停止中', tone: 'warn' }
    case 'error':
      return { label: '异常', tone: 'err' }
    default:
      return { label: '未运行', tone: 'muted' }
  }
}

const exampleModel = 'gpt-6.3-astra'
const loginLabels = {
  missing: '首次使用请先独立登录，浏览器将打开授权页。',
  waiting: '请在本机浏览器完成授权，最多等待 4 分钟。',
  stored: '已检测到独立登录凭据',
  success: '独立登录成功',
  failed: '登录未完成。请检查 codex.exe 和浏览器后重试。',
}
const astraBadges: Record<AstraStatus['state'], { label: string; tone: TallyTone }> = {
  off: { label: '已关闭', tone: 'muted' },
  warming: { label: '正在预热', tone: 'info' },
  ready: { label: '已就绪', tone: 'ok' },
  fallback: { label: '备用模型接管', tone: 'warn' },
  quota: { label: '额度冷却', tone: 'warn' },
}

function AstraCard({ status, state, store }: { status: AstraStatus; state: RoutingSnapshot; store: RoutingStore }) {
  const [enabled, setEnabled] = useState(status.enabled)
  const [model, setModel] = useState(status.model)
  const id = model.trim()
  const dirty = enabled !== status.enabled || id !== status.model
  const modelError = !id ? (enabled ? '启用前请填写模型 ID。' : '')
    : /\s/.test(id) ? '模型 ID 不能包含空格，请用短横线连接。'
    : !astraModelPattern.test(id) ? '请以字母或数字开头，只能使用字母、数字、点、短横线和下划线。' : ''
  const pending = state.astraAck?.tone === 'pending'
  const restart = (status.enabled ? status.model : '') !== status.runningModel
  const waiting = status.login === 'waiting'
  const blocked = pending ? '正在提交，请稍候。' : waiting ? '请先完成浏览器授权。' : ''
  const saveReason = blocked || modelError || (!dirty && !status.issue ? '设置没有改动。' : '')
  const reloadReason = blocked || (dirty ? '请先保存或还原改动。'
    : restart ? '设置待生效，请重启内核。'
    : status.state === 'off' ? '需先启用 Astra 并重启内核。'
    : status.state === 'warming' ? '请等待预热完成。'
    : status.state === 'quota' ? '请等待额度恢复。'
    : state.astraBusy ? '请等待当前轮结束。' : '')
  const loginReason = blocked || (state.astraBusy ? '请等待当前轮结束。' : '')
  return (
    <StudioCard title="Astra · 实验性回复模型" icon={<Radio className="w-3.5 h-3.5" />}
      badge={<StatusPill {...astraBadges[status.state]} />}
      hint="启用后会将人设、选中弹幕及上下文发给 OpenAI。云端看图需另行选窗开启。">
      <div className="flex flex-col gap-2.5">
        <StudioSwitch label="下次启动启用 Astra" checked={enabled} disabled={pending} onChange={setEnabled}
          hint="开关和模型保存后需重启内核。" />
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-studio-well p-2.5">
          <p role="status" className="plugin-help flex-1 min-w-36">{loginLabels[status.login]}
            {loginReason && !waiting && (status.state === 'off' || status.state === 'fallback') && ' ' + loginReason}
          </p>
          {(status.state === 'off' || status.state === 'fallback') && (
            <StudioButton size="sm" disabled={!!loginReason} title={loginReason || '在本机浏览器授权，不切换现用 Codex 账号'}
              onClick={() => store.controlAstra({ action: 'login' })}>
              <LogIn size={14} />{waiting ? '等待授权' : status.login === 'stored' || status.login === 'success' ? '重新登录' : '独立登录'}
            </StudioButton>
          )}
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-[11.5px] text-slate-300">模型 ID · 固定 low 档</span>
          <StudioInput maxLength={128} value={model} disabled={pending} placeholder={'例如 ' + exampleModel}
            spellCheck={false} autoCapitalize="none" aria-invalid={!!modelError} aria-describedby="astra-example astra-save-hint"
            onChange={e => setModel(e.currentTarget.value)} />
        </label>
        <div id="astra-example" className="flex flex-wrap items-center gap-2 text-xs">
          <span className="plugin-help">示例 <code className="select-text">{exampleModel}</code></span>
          {!pending && id !== exampleModel && <StudioButton variant="ghost" size="xs" onClick={() => setModel(exampleModel)}>
            填入示例
          </StudioButton>}
        </div>
        {status.issue && <p className="studio-error">{status.issue}</p>}
        {restart && !status.issue && <p role="status" className="text-xs text-amber-300">
          {status.runningModel ? '当前仍在使用 ' + status.runningModel + '。' : '当前仍使用原回复模型。'}
          请退出并重启内核，刷新页面不会生效。
        </p>}
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5" title={saveReason || undefined}>
            <StudioButton variant="primary" disabled={!!saveReason} aria-describedby="astra-save-hint"
              onClick={() => store.controlAstra({ action: 'save', enabled, model: id })}>
              <Save size={14} />保存设置
            </StudioButton>
            <span id="astra-save-hint" className={modelError ? 'studio-error' : 'plugin-help text-xs'} aria-live="polite">
              {saveReason || '保存后重启内核生效。'}
            </span>
          </div>
          <div className="flex flex-col gap-1.5" title={reloadReason || undefined}>
            <StudioButton disabled={!!reloadReason} aria-describedby="astra-reload-hint"
              onClick={() => store.controlAstra({ action: 'reload' })}>
              <RotateCw size={14} />重载 Astra
            </StudioButton>
            <span id="astra-reload-hint" className="plugin-help text-xs" aria-live="polite">
              {reloadReason || '重建会话，预热消耗两次请求。'}
            </span>
          </div>
        </div>
        {status.state === 'fallback' && <p className="plugin-help">请检查独立登录、模型权限和内核日志。</p>}
        <AckBanner ack={state.astraAck ?? null} />
      </div>
    </StudioCard>
  )
}

export function RoutingPanel({ store, children }: { store: RoutingStore; children?: ReactNode }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const badge = hostBadge(state.hostState)

  return (
    <>
      <StudioCard
        title="弹幕输入源"
        icon={<Radio className="w-3.5 h-3.5" />}
        hint="可在 Web 直连与 BliveChat 身份码之间热切换，切换结果持久保存到当前实例配置。"
      >
        <div className="flex flex-col gap-2.5">
          <div className="text-[11.5px] text-slate-300 bg-studio-well border border-white/[0.06] rounded-lg px-2.5 py-2">
            {state.sourceStatus}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <StudioButton
              variant={state.activeSource === 'web' ? 'primary' : 'default'}
              disabled={state.webDisabled}
              onClick={() => store.switchSource('web')}
            >
              Web 直连
            </StudioButton>
            <StudioButton
              variant={state.activeSource === 'blivechat' ? 'primary' : 'default'}
              disabled={state.bliveDisabled}
              onClick={() => store.switchSource('blivechat')}
            >
              BliveChat 身份码
            </StudioButton>
          </div>
          <AckBanner ack={state.sourceAck} />

          <div className="pt-2.5 border-t border-white/[0.06] flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-slate-300">BliveChat 本地托管</span>
              <StatusPill label={badge.label} tone={badge.tone} pulse={state.hostState === 'running'} />
            </div>
            <p className="m-0 text-[11px] leading-relaxed text-slate-400">{state.hostStatus}</p>
            <div className="flex flex-wrap items-center gap-2">
              <StudioButton
                variant={state.hostState === 'stopped' && !state.startBliveDisabled ? 'primary' : 'default'}
                size="sm"
                disabled={state.startBliveDisabled}
                onClick={() => store.controlHost('start')}
              >
                <Play className="w-3 h-3 fill-current" />
                <span>启动 BliveChat</span>
              </StudioButton>
              <StudioButton
                variant="danger"
                size="sm"
                disabled={state.stopBliveDisabled}
                onClick={() => store.controlHost('stop')}
              >
                <Square className="w-3 h-3 fill-current" />
                <span>停止 BliveChat</span>
              </StudioButton>
              <StudioButton size="sm" disabled={state.openBliveDisabled} onClick={store.openBlivePage}>
                <ExternalLink className="w-3 h-3" />
                <span>打开页面</span>
              </StudioButton>
            </div>
            <AckBanner ack={state.hostAck} />
          </div>
        </div>
      </StudioCard>

      {state.astra && <AstraCard key={state.astra.revision} status={state.astra} state={state} store={store} />}
      {state.astra && (state.astra.runningModel ? children :
        <StudioCard title="Astra · 云端看图" icon={<Monitor />}>
          <p className="plugin-help">{state.astra.enabled
            ? 'Astra 尚未运行。请检查登录和模型设置，重启内核后再选择窗口。'
            : '请先启用 Astra，保存并重启内核。选择窗口并开启看图后才会采集画面。'}</p>
        </StudioCard>)}

      <StudioCard title="模型与语音引擎" icon={<AudioLines className="w-3.5 h-3.5" />}>
        <div className="flex flex-col gap-2.5">
          <div className="font-mono text-[11px] text-slate-300 bg-studio-well border border-white/[0.06] rounded-lg px-2.5 py-2 leading-relaxed">
            {state.engineInfo}
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-slate-300">语音音色</span>
            <StudioSelect value={state.voice} onChange={e => store.setVoice(e.currentTarget.value)}>
              {state.voices.map(id => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </StudioSelect>
          </label>
        </div>
      </StudioCard>

      <StudioCard
        title="采样参数"
        icon={<SlidersHorizontal className="w-3.5 h-3.5" />}
        hint="思考档位开启（low / high / max）时，Temperature 与 Top P 不生效。"
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="Temperature"
            value={state.temperature}
            min={0}
            max={2}
            step={0.01}
            defaultValue={0.7}
            onChange={store.setTemperature}
          />
          <StudioSlider
            label="Top P"
            value={state.topP}
            min={0.01}
            max={1}
            step={0.01}
            defaultValue={0.95}
            onChange={store.setTopP}
          />
          <div className="flex flex-wrap items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveSamplingDisabled} onClick={store.saveSampling}>
              <Save className="w-3.5 h-3.5" />
              <span>提交参数</span>
            </StudioButton>
            <StudioButton disabled={state.previewDisabled} onClick={store.previewVoice}>
              <Volume2 className="w-3.5 h-3.5" />
              <span>试听当前音色</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.samplingAck} />
        </div>
      </StudioCard>

      <StudioCard
        title="直播主题与暖场"
        icon={<MessageSquareHeart className="w-3.5 h-3.5" />}
        hint="主题和活动保存后从下一轮生效，结束后可清空。开启暖场后，安静时优先接着聊，观众发言时立即让路。"
      >
        <div className="flex flex-col gap-3">
          {(['streamTopic', 'streamActivity'] as const).map(key => (
            <label key={key} className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-medium text-slate-300">{key === 'streamTopic' ? '直播主题' : '进行中的活动'}</span>
              <StudioInput
                maxLength={100}
                value={state[key]}
                placeholder={key === 'streamTopic' ? '例如，聊聊旅行中的小店' : '例如，看图猜地名'}
                onChange={e => store.setStreamInfo(key, e.currentTarget.value)}
              />
            </label>
          ))}
          <StudioSwitch
            label="开启冷场主动搭话"
            checked={state.idleEnabled}
            onChange={store.setIdleEnabled}
          />
          <StudioSlider
            label="暖场触发间隔"
            value={state.idleInterval}
            min={30}
            max={600}
            step={5}
            unit="s"
            defaultValue={75}
            onChange={store.setIdleInterval}
          />
          <div className="flex items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveIdleDisabled} onClick={store.saveIdle}>
              <Save className="w-3.5 h-3.5" />
              <span>保存主题与暖场</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.idleAck} />
        </div>
      </StudioCard>
    </>
  )
}
