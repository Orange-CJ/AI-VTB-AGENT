import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Mic2, Play, RefreshCw, Square } from 'lucide-react'
import type { DemoReply, DemoRequest, EmotionTag, RendererSample } from '../../../contracts/index'
import { demoObservation, emotionTags, MAX_DEMO_SAMPLES } from '../../../contracts/index'
import type { Bus } from '../bus'
import type { BypassClient } from '../BypassClient'
import { cn, StatusPill, StudioButton, StudioSelect, StudioTextarea, type TallyTone } from '../ui/primitives'

const EMOTION_LABELS: Record<EmotionTag, string> = {
  neutral: '平静',
  happy: '开心',
  surprised: '惊讶',
  pout: '鼓嘴',
  sad: '难过',
  angry: '生气',
}

export interface DemoPanelProps {
  bus: Bus
  client: BypassClient
  desktopControl?: boolean
}

export function DemoPanel({ bus, client, desktopControl = false }: DemoPanelProps) {
  const [text, setText] = useState(
    '你好，这是当前的参考音色。今天我们来检查这套虚拟主播的中文语音与表情。'
  )
  const [emotion, setEmotion] = useState<EmotionTag>('neutral')
  const [connected, setConnected] = useState(client.connected)
  const [phase, setPhase] = useState<'idle' | 'submitting' | 'playing'>('idle')
  const [status, setStatus] = useState<{ label: string; tone: TallyTone }>({ label: '就绪', tone: 'info' })
  const [telemetry, setTelemetry] = useState<string>('')
  const [collapsed, setCollapsed] = useState(desktopControl)

  const samplesRef = useRef<RendererSample[]>([])
  const activeDemoIdRef = useRef<string | null>(null)
  const speakSeqRef = useRef(0)
  const recentDoneRef = useRef(new Map<string, { ok: boolean; cancelled: boolean }>())
  const connectedRef = useRef(client.connected)

  const applyDone = (state: { ok: boolean; cancelled: boolean }) => {
    activeDemoIdRef.current = null
    setPhase('idle')
    if (state.cancelled) setStatus({ label: '已打断', tone: 'warn' })
    else if (!state.ok) setStatus({ label: '播放失败', tone: 'err' })
    else setStatus({ label: '播放结束', tone: 'ok' })
  }

  const post = async (request: DemoRequest): Promise<DemoReply> => {
    const response = await fetch('/demo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...client.authHeaders() },
      body: JSON.stringify(request),
      credentials: 'omit',
      signal: request.type === 'status' ? AbortSignal.timeout(5000) : undefined,
    })
    if (!response.ok) throw new Error(`demo HTTP ${response.status}`)
    return response.json()
  }

  const run = (request: DemoRequest) => {
    if (request.type === 'speak') {
      if (phase !== 'idle' || !connectedRef.current) return
      setPhase('submitting')
      speakSeqRef.current++
      activeDemoIdRef.current = null
      setStatus({ label: '提交中…', tone: 'info' })
    }
    const seq = speakSeqRef.current
    const current = () => seq === speakSeqRef.current &&
      (request.type !== 'status' || activeDemoIdRef.current !== null)
    void post(request)
      .then(reply => {
        if (!current()) return
        if (request.type === 'speak') {
          if (!reply.ok || !reply.id) {
            setPhase('idle')
            setStatus({ label: reply.message, tone: 'warn' })
            return
          }
          activeDemoIdRef.current = reply.id
          const done = recentDoneRef.current.get(reply.id)
          if (done !== undefined) {
            applyDone(done)
          } else {
            setPhase('playing')
            setStatus({ label: reply.message, tone: 'ok' })
          }
          return
        }
        if (request.type === 'stop_demo') {
          if (activeDemoIdRef.current === request.id) {
            activeDemoIdRef.current = null
            setPhase('idle')
            setStatus({ label: reply.message, tone: reply.ok ? 'warn' : 'err' })
          }
        } else if (request.type === 'status') {
          // Reconnect can miss speak_done. Only reclaim this panel's confirmed demo.
          const ownsDemo = reply.id === activeDemoIdRef.current
          if (!ownsDemo) activeDemoIdRef.current = null
          setPhase(ownsDemo ? 'playing' : 'idle')
          // The server's playback label also covers other demos and live replies.
          const label = ownsDemo ? reply.message : reply.ok ? '已连接' : '演示暂不可用'
          setStatus({ label, tone: reply.ok ? 'ok' : 'warn' })
        }
      })
      .catch(error => {
        if (!current() || request.type === 'observe') return
        if (request.type === 'speak' || request.type === 'status') setPhase('idle')
        setStatus({ label: String(error), tone: 'err' })
      })
  }

  useEffect(() => {
    const unsubDone = bus.on('speak_done', event => {
      const id = String(event.id)
      const state = { ok: event.ok, cancelled: event.cancelled }
      recentDoneRef.current.set(id, state)
      if (recentDoneRef.current.size > 32) {
        const oldest = recentDoneRef.current.keys().next().value
        if (oldest !== undefined) recentDoneRef.current.delete(oldest)
      }
      if (activeDemoIdRef.current !== null && id === activeDemoIdRef.current) {
        applyDone(state)
      }
    })

    const unsubConn = bus.on('connection', event => {
      samplesRef.current = []
      connectedRef.current = event.connected
      setConnected(event.connected)
      if (!event.connected) {
        speakSeqRef.current++
        setPhase('idle')
      } else if (activeDemoIdRef.current) {
        setPhase('submitting')
        run({ type: 'status' })
      }
      setStatus({ label: event.connected ? '已连接' : '重连中', tone: event.connected ? 'ok' : 'err' })
      run({ type: 'observe', connected: event.connected, samples: [] })
    })
    connectedRef.current = client.connected
    setConnected(connectedRef.current)
    if (connectedRef.current) setStatus({ label: '已连接', tone: 'ok' })

    const unsubSample = bus.on('render_sample', sample => {
      if (samplesRef.current.length === MAX_DEMO_SAMPLES) samplesRef.current.shift()
      samplesRef.current.push(sample)
      setTelemetry(
        `RMS ${sample.rms.toFixed(4)} · 嘴 ${sample.mouthOpen.toFixed(3)} · ${sample.fps.toFixed(1)} FPS · ${sample.canvasWidth}×${sample.canvasHeight}`
      )
    })

    const timer = window.setInterval(() => {
      const batch = samplesRef.current
      samplesRef.current = []
      if (connectedRef.current && batch.length) {
        run(demoObservation(batch))
      }
    }, 1000)

    return () => {
      unsubDone()
      unsubConn()
      unsubSample()
      clearInterval(timer)
    }
  }, [bus, client])

  return (
    <section
      className={cn(
        'studio-card demo-card overflow-hidden z-15',
        desktopControl
          ? 'mx-3 mt-2.5 shrink-0'
          : 'fixed left-3 bottom-3 w-[356px] max-w-[calc(100vw-24px)] backdrop-blur-xl'
      )}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-white/[0.06]">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(prev => !prev)}
          className="flex items-center gap-2 text-[12px] font-semibold text-slate-100 cursor-pointer"
        >
          <Mic2 className="w-3.5 h-3.5 text-sky-400" />
          <span>演示台词播报</span>
          <ChevronDown
            className={cn('w-3.5 h-3.5 text-slate-400 transition-transform', collapsed && '-rotate-90')}
          />
        </button>
        <StatusPill label={status.label} tone={status.tone} />
      </div>

      {!collapsed && (
        <div className="p-3 flex flex-col gap-2.5">
          <StudioTextarea
            rows={2}
            maxLength={256}
            aria-label="演示台词"
            value={text}
            onChange={e => setText(e.currentTarget.value)}
          />
          <div className="flex items-center gap-2">
            <div className="flex-1">
              <StudioSelect
                aria-label="演示情绪"
                value={emotion}
                onChange={e => setEmotion(e.currentTarget.value as EmotionTag)}
              >
                {emotionTags.map(tag => (
                  <option key={tag} value={tag}>
                    {EMOTION_LABELS[tag]} ({tag})
                  </option>
                ))}
              </StudioSelect>
            </div>
            <StudioButton
              variant="primary"
              size="sm"
              disabled={!connected || phase !== 'idle'}
              onClick={() => run({ type: 'speak', text, emotion })}
            >
              <Play className="w-3 h-3 fill-current" />
              <span>播放</span>
            </StudioButton>
            <StudioButton variant="danger" size="sm" disabled={!connected || phase !== 'playing'} title="打断演示"
              onClick={() => {
                const id = activeDemoIdRef.current
                if (id) run({ type: 'stop_demo', id })
              }}>
              <Square className="w-3 h-3 fill-current" />
            </StudioButton>
            <StudioButton variant="default" size="sm" onClick={() => client.reconnect()} title="重连">
              <RefreshCw className="w-3 h-3" />
            </StudioButton>
          </div>
          {telemetry && (
            <div className="font-mono text-[10.5px] tabular-nums text-slate-400 bg-studio-well border border-white/[0.06] rounded-md px-2 py-1">
              {telemetry}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
