import { useEffect, useState } from 'react'
import { Activity, Timer } from 'lucide-react'
import { timingStages, type OperatorDiagnostics, type TimingStage } from '../../../contracts/diagnostics'
import type { StageModel } from '../bus'
import { inputStateLabel, llmLabels, watchDiagnostics } from '../state/diagnostics'
import { StatusPill, StudioCard, StudioSelect } from '../ui/primitives'
import type { PanelContext } from './shared'

const stages: Record<TimingStage, string> = {
  window: '弹幕窗口', queue: '轮次排队', request: '发送请求', token: '首 Token', reasoning: '首正文',
  sentence: '首句准备', synthesis: '首个 PCM', buffer: '音频缓冲', submit: '提交设备', device: '等待起播', total: '总计',
}
const outcomes = { ok: '完成', interrupted: '已打断', incomplete: '未完成' }
const sources = { web: 'Web 直连', blivechat: 'BliveChat', replay: '录制回放' }
const dropNames: Record<string, string> = {
  'drop.revoked': '已撤回', 'drop.duplicate_id': '重复消息', 'drop.recent_viewer': '观众冷却',
  'drop.pending_expired': '排队过期', 'drop.pending_lower_priority': '优先级较低',
  'input.blivechat_backpressure': '桥接背压断连次数', 'drop.plugin_filter': '插件过滤',
  'drop.pending_replaced': '候选被替换（轮）', 'drop.operator': '导播取消（轮）',
  'drop.window_cancelled': '取消聚合（条）', 'queue.discarded_inputs': '队列淘汰涉及输入（含同窗消息）',
  'drop.llm_auth': '模型鉴权失败', 'bili.dropped': '直连队列丢弃', 'input.delivery_failed': '输入投递失败',
}
const messages = {
  loading: '正在读取诊断数据…', offline: '内核已断开，重连后自动刷新。', denied: '操作员会话已失效，请重新连接。',
  failed: '暂时无法读取诊断，正在重试。', invalid: '诊断数据格式异常，正在重试。',
}
const refreshLabels = { loading: '刷新中', failed: '刷新失败，重试中', invalid: '数据异常，重试中' }

function ms(value: number | null) {
  return value === null ? '—' : value > 0 && value < 1 ? '<1' : String(Math.round(value))
}

type Selection = { pin: string; setPin: (id: string) => void }
type Snapshot = { data: OperatorDiagnostics; notice?: string }

export function DiagnosticsReadout({ data, stage, pin, setPin, notice }: Snapshot & Selection & { stage: StageModel | null }) {
  const { timing: { turns, percentiles }, input, tts, device, memory } = data
  const latest = turns.at(-1)
  const pinned = turns.find(turn => turn.id === pin)
  const turn = pinned ?? latest
  let longest: TimingStage | null = null
  if (turn) {
    for (const key of timingStages) {
      const value = turn.stages[key]
      if (key !== 'total' && value !== null && value > (longest ? turn.stages[longest]! : 0)) longest = key
    }
  }
  const drops = Object.entries(input.drops)
  const saved = memory.lastSavedAt === null ? '本次未写入' :
    '上次 ' + new Date(memory.lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false })
  return (
    <>
      <StudioCard title="首声耗时" icon={<Timer />} badge={
        notice ? <StatusPill label={notice} tone="warn" /> : <StatusPill label={`最近 ${turns.length} / 100 轮`} />
      }>
        {turn && latest ? (
          <>
            <StudioSelect aria-label="查看轮次" title={turn.id} value={pinned?.id ?? ''} onChange={e => setPin(e.currentTarget.value)}>
              <option value="">跟随最新 · {latest.id.slice(0, 8)} · {outcomes[latest.outcome]}</option>
              {turns.map((item, index) => (
                <option key={item.id} value={item.id}>{index + 1} · {item.id.slice(0, 8)} · {outcomes[item.outcome]}</option>
              ))}
            </StudioSelect>
            <div className="diagnostic-summary">
              <div>
                <span>预计首声</span>
                <strong>{turn.stages.total === null ? '—' : ms(turn.stages.total) + ' ms'}</strong>
              </div>
              <div>
                <span>最长环节</span>
                <b>{longest ? `${stages[longest]} · ${ms(turn.stages[longest])} ms` : '—'}</b>
              </div>
            </div>
            <table className="diagnostic-timings" aria-label="各阶段耗时，单位毫秒">
              <thead><tr><th>环节 · ms</th><th>本轮</th><th>P50</th><th>P95</th><th>样本</th></tr></thead>
              <tbody>
                {timingStages.map(key => {
                  const { p50, p95, n } = percentiles[key]
                  return (
                    <tr key={key} data-longest={key === longest}>
                      <th scope="row">{stages[key]}</th>
                      <td>{ms(turn.stages[key])}</td><td>{ms(p50)}</td><td>{ms(p95)}</td><td>{n}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="m-0 text-slate-400">总计从窗口创建到设备预计起播，未经回环测量。缺测项显示 —。</p>
          </>
        ) : <p className="m-0 text-slate-400">等待首轮对话结束。</p>}
      </StudioCard>

      <StudioCard title="运行状态" icon={<Activity />} badge={
        notice ? <StatusPill label="上次数据" tone="warn" /> : <StatusPill label="内核已连接" tone="ok" />
      }>
        <dl className="diagnostic-status">
          <dt>LLM 请求</dt><dd>{llmLabels[data.llm]}</dd>
          <dt>语音合成</dt><dd>{tts.ready ? '就绪' : '未就绪'} · PID {tts.pid || '—'} · 重启 {tts.restarts} 次</dd>
          <dt>音频设备</dt><dd>{device.ready ? '就绪' : '未就绪'} · PID {device.pid || '—'} · 欠载 {device.underruns} 次</dd>
          <dt>在途音频</dt><dd>{device.bufferedMs === null ? '—' : `约 ${ms(device.bufferedMs)} ms`}</dd>
          <dt>弹幕输入</dt><dd>{sources[input.source]} · {inputStateLabel(input.state, input.source)} · 待处理 {input.pending} 轮</dd>
          <dt>丢弃统计</dt>
          <dd>{drops.length === 0 ? '0' : drops.map(([key, count]) => (
            <div key={key}>{Object.hasOwn(dropNames, key) ? dropNames[key] : key} · {count}</div>
          ))}</dd>
          <dt>记忆写入</dt><dd>{saved}{memory.pending && ' · 待写入'} · 失败 {memory.failures} 次</dd>
          <dt>内核目标</dt><dd className="diagnostic-path studio-scroll">{data.modelUrl || '未设置'}</dd>
          <dt>本机舞台</dt><dd className="diagnostic-path studio-scroll">{stage ? stage.renderedUrl || '未加载模型' : '尚未确认'}</dd>
          {stage?.failedUrl && <><dt>加载失败</dt><dd className="diagnostic-path studio-scroll text-rose-300">{stage.failedUrl}</dd></>}
          <dt>OBS 页面</dt><dd>自报连接 {data.obsConnections} 个 · 首帧未知</dd>
        </dl>
      </StudioCard>
    </>
  )
}

export function DiagnosticsPanel({ ctx, ...selection }: { ctx: PanelContext } & Selection) {
  const [state, setState] = useState<Snapshot | keyof typeof messages>(ctx.connected ? 'loading' : 'offline')
  const [stage, setStage] = useState(ctx.stageModel ?? null)
  useEffect(() => watchDiagnostics(ctx, next => {
    if (typeof next !== 'string') setState({ data: next })
    else if (next === 'offline' || next === 'denied') setState(next)
    else setState(prev => typeof prev === 'string' ? next : { data: prev.data, notice: refreshLabels[next] })
  }), [ctx])
  useEffect(() => {
    setStage(ctx.stageModel ?? null)
    return ctx.bus.on('stage_model', setStage)
  }, [ctx])
  if (typeof state !== 'string') return <DiagnosticsReadout {...state} {...selection} stage={stage} />
  return (
    <StudioCard title="运行诊断" icon={<Activity />}>
      <p role="status" className="m-0 text-slate-400">{messages[state]}</p>
    </StudioCard>
  )
}
