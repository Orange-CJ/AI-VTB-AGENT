import { useSyncExternalStore } from 'react'
import {
  AudioLines,
  ExternalLink,
  MessageSquareHeart,
  Play,
  Radio,
  Save,
  SlidersHorizontal,
  Square,
  Volume2,
} from 'lucide-react'
import type { RoutingStore } from '../state/panelStores'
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

export function RoutingPanel({ store }: { store: RoutingStore }) {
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
