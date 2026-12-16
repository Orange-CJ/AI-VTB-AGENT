import { useEffect, useState, useSyncExternalStore } from 'react'
import { ListOrdered, ReceiptText } from 'lucide-react'
import { replyLimits, type PaidOutcome, type ReplyItem } from '../../../contracts/diagnostics'
import type { TelemetryStore } from '../state/telemetryStore'
import { StatusPill, StudioButton, StudioCard } from '../ui/primitives'

const kinds = { chat: '弹幕', gift: '礼物', guard: '上舰', sc: 'SC' }
const results: Record<PaidOutcome, string> = {
  replied: '已回复', failed: '回复失败', expired: '已过期', cancelled: '手动取消',
  revoked: '已撤回', overflow: '队列已满', filtered: '已过滤', interrupted: '已打断',
}

function Message({ item }: { item: ReplyItem }) {
  return <p><b>{kinds[item.kind]}</b> {item.nickname || '匿名观众'}　{item.text}</p>
}

function ClearQueue({ store, paid, paidKey }: { store: TelemetryStore; paid: number; paidKey: string }) {
  const [armedKey, setArmedKey] = useState<string | null>(null)
  const confirm = armedKey === paidKey
  useEffect(() => {
    if (armedKey === null) return
    if (armedKey !== paidKey) {
      setArmedKey(null)
      return
    }
    const timer = window.setTimeout(() => setArmedKey(null), 5000)
    return () => window.clearTimeout(timer)
  }, [armedKey, paidKey])
  const clear = () => {
    setArmedKey(null)
    store.bargeIn('all')
  }
  return <div className="ml-auto flex gap-2">
    {confirm && <StudioButton variant="danger" size="sm" onClick={clear}>确认清空全部{paid > 0 && `（含 ${paid} 条付费）`}</StudioButton>}
    {/* The snapshot cannot see payments still in filters or the aggregation window. */}
    <StudioButton className="min-w-20" variant={confirm ? 'ghost' : 'danger'} size="sm"
      onClick={() => setArmedKey(confirm ? null : paidKey)}
      title={confirm ? '保留当前播报与待回复消息' : '停止当前播报，取消待回复和聚合中的消息，保留接话开关状态'}>
      {confirm ? '取消' : '紧急清空'}
    </StudioButton>
  </div>
}

export function QueuePanel({ store }: { store: TelemetryStore }) {
  const getOperator = () => store.getSnapshot().operator
  const live = useSyncExternalStore(store.subscribe, getOperator, getOperator)
  if (!live) return <StudioCard title="待回复"><p>等待内核同步队列…</p></StudioCard>
  const paid = live.waiting.filter(item => item.kind !== 'chat')
  const paidIds = paid.map(item => item.id)
  if (live.current && live.current.kind !== 'chat') paidIds.push(live.current.id)
  const canReply = !live.busy && !live.cooldownMs && live.llm !== 'auth_failed' && live.llm !== 'no_key'
  return <>
    <StudioCard title={`待回复 · ${live.waiting.length} / ${replyLimits.pending}`} icon={<ListOrdered size={16} />}
      badge={<StatusPill tone={live.paused ? 'warn' : 'ok'} label={live.paused ? '已暂停接话' : '自动接话'} />}
      hint="暂停期间保留当前播报，继续接收消息。普通候选保留 15 秒，付费互动保留 60 秒。置顶在同类队列内生效，付费优先。">
      <div className="queue-actions">
        <StudioButton variant="primary" size="sm" onClick={() => store.controlQueue({ op: live.paused ? 'resume' : 'pause' })}>
          {live.paused ? '恢复接话' : '暂停接话'}
        </StudioButton>
        <ClearQueue store={store} paid={paidIds.length} paidKey={JSON.stringify(paidIds.sort())} />
      </div>
      <p>队列中有 {paid.length} 条付费互动。确认清空会停止当前播报，并取消全部消息，包括尚未显示的付费互动。</p>
      <div className="queue-list">
        {live.busy && <div className="queue-item queue-current">
          <strong>当前播报</strong>
          {live.current ? <Message item={live.current} /> : <p>暖场、试听或正在停止播报</p>}
        </div>}
        {live.waiting.map(item => <div className="queue-item" key={item.id}>
          <Message item={item} />
          <div className="queue-actions">
            <span>{item.pinned && '已置顶 · '}剩 {Math.ceil(item.remainingMs / 1000)} 秒</span>
            <StudioButton size="xs" variant="ghost" onClick={() => store.controlQueue({ op: item.pinned ? 'unpin' : 'pin', id: item.id })}>
              {item.pinned ? '取消置顶' : '置顶'}
            </StudioButton>
            <StudioButton size="xs" variant="ghost" onClick={() => store.controlQueue({ op: 'skip', id: item.id })}>跳过</StudioButton>
            <StudioButton size="xs" disabled={!canReply} title="空闲时只回复这一条，不改变暂停状态"
              onClick={() => store.controlQueue({ op: 'reply', id: item.id })}>指定回复</StudioButton>
          </div>
        </div>)}
        {!live.waiting.length && <p>暂无待回复消息</p>}
      </div>
    </StudioCard>
    <StudioCard title="付费互动记录" icon={<ReceiptText size={16} />}
      hint={`本次运行最近 ${replyLimits.history} 条已处理记录，合并礼物按一条计算。撤回后隐藏观众和内容。`}>
      <div className="queue-list">
        {live.recentPaid.map(item => <div key={item.id} className="queue-item">
          <div className="queue-actions">
            <span>{new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
            <StatusPill label={results[item.outcome]} tone={item.outcome === 'replied' ? 'ok' : item.outcome === 'failed' ? 'err' : 'warn'} />
          </div>
          {item.outcome !== 'revoked' && <Message item={item} />}
        </div>)}
        {!live.recentPaid.length && <p>还没有付费互动记录</p>}
      </div>
    </StudioCard>
  </>
}
