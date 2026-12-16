import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Brain, Gauge, Save, Terminal } from 'lucide-react'
import type { Thinking as ThinkingMode } from '../../../contracts/index'
import type { ThinkingStore } from '../state/panelStores'
import {
  AckBanner,
  SegmentedControl,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioSwitch,
} from '../ui/primitives'

const THINKING_OPTIONS: readonly { value: ThinkingMode; label: string }[] = [
  { value: 'disabled', label: '关闭' },
  { value: 'low', label: 'Low' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
]

export function ThinkingPanel({ store }: { store: ThinkingStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const preRef = useRef<HTMLPreElement | null>(null)
  useEffect(() => {
    const el = preRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [state.reasoningText])

  return (
    <>
      <StudioCard
        title="深度思考档位"
        icon={<Brain className="w-3.5 h-3.5" />}
        hint="仅操作员可见推理流，绝不推送至 OBS 直播舞台或独立字幕源。"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-slate-300">下一轮思考档位</span>
            <SegmentedControl
              options={THINKING_OPTIONS}
              value={state.thinking}
              onChange={store.setThinking}
            />
          </div>

          <StudioSwitch
            label="长问题自动升至 low 档"
            checked={state.longQuestionLow}
            onChange={store.setLongQuestionLow}
          />

          <div className="flex items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveDisabled} onClick={store.save}>
              <Save className="w-3.5 h-3.5" />
              <span>保存思考设置</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.ack} />
        </div>
      </StudioCard>

      <StudioCard
        title="实时推理流"
        icon={<Terminal className="w-3.5 h-3.5" />}
        badge={
          <StatusPill
            label={state.hasReasoning ? '推理流活跃' : '待机'}
            tone={state.hasReasoning ? 'info' : 'muted'}
            pulse={state.hasReasoning}
          />
        }
      >
        <pre
          ref={preRef}
          aria-live="off"
          className="think-box m-0 max-h-[34vh] min-h-[120px] overflow-auto studio-scroll rounded-lg bg-studio-well border border-white/[0.07] p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-slate-300"
        >
          {state.reasoningText}
        </pre>
      </StudioCard>

      <StudioCard title="最近一轮性能指标" icon={<Gauge className="w-3.5 h-3.5" />}>
        <div className="grid grid-cols-2 gap-2">
          {[
            { label: '首 Token 延迟', value: state.firstTokenMs },
            { label: '首正文延迟', value: state.firstTextMs },
            { label: 'Reasoning Tokens', value: state.reasoningTokens },
            { label: 'Prompt Cache 命中', value: state.cacheHitRate },
          ].map(tile => (
            <div
              key={tile.label}
              className="rounded-lg bg-studio-well border border-white/[0.07] px-3 py-2.5 flex flex-col gap-1"
            >
              <span className="text-[11px] text-slate-400">{tile.label}</span>
              <span className="font-mono text-[15px] font-semibold tabular-nums text-slate-100">
                {tile.value}
              </span>
            </div>
          ))}
        </div>
      </StudioCard>
    </>
  )
}
