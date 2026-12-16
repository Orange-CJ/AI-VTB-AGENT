import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Activity, Download, Eye, FlaskConical, Mic, MicOff, Waves, Wind } from 'lucide-react'
import { initial } from '../../../contracts/index'
import type { PanelContext } from './shared'
import type { CalibrationStore } from '../state/panelStores'
import {
  AccordionCard,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioSelect,
  StudioSlider,
} from '../ui/primitives'

const GAZE_LABELS: Record<'camera' | 'danmaku_box' | 'secondary_monitor' | 'idle', string> = {
  camera: '主镜头',
  danmaku_box: '弹幕区',
  secondary_monitor: '副屏',
  idle: '待机视线',
}

export function CalibrationPanel({ store, ctx, sandbox }: { store: CalibrationStore; ctx: PanelContext; sandbox: boolean }) {
  const cfg = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const [sandboxGaze, setSandboxGaze] = useState<keyof typeof GAZE_LABELS>('camera')
  const [micActive, setMicActive] = useState(false)
  const [micStatus, setMicStatus] = useState('')
  const cleanupMicRef = useRef<(() => void) | null>(null)
  const micStartingRef = useRef(false)
  const disposedRef = useRef(false)

  useEffect(() => {
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      cleanupMicRef.current?.()
      cleanupMicRef.current = null
    }
  }, [])

  const toggleMicrophone = async () => {
    if (micStartingRef.current) return
    if (cleanupMicRef.current !== null) {
      cleanupMicRef.current()
      cleanupMicRef.current = null
      setMicActive(false)
      return
    }
    micStartingRef.current = true
    let acquiredStream: MediaStream | undefined
    let audioContext: AudioContext | undefined
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      acquiredStream = stream
      if (disposedRef.current) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      const audio = new AudioContext()
      audioContext = audio
      const input = audio.createMediaStreamSource(stream)
      const analyser = audio.createAnalyser()
      analyser.fftSize = initial.fftSize
      analyser.smoothingTimeConstant = initial.fftSmoothing
      input.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const frequencies = new Float32Array(analyser.frequencyBinCount)
      const band = (low: number, high: number) => {
        const start = Math.round((low * analyser.fftSize) / audio.sampleRate)
        const end = Math.min(frequencies.length - 1, Math.round((high * analyser.fftSize) / audio.sampleRate))
        let sum = 0
        for (let i = start; i <= end; i++) sum += Math.pow(10, frequencies[i] / 20)
        return sum / (end - start + 1)
      }
      let frame = 0
      const tick = () => {
        analyser.getFloatTimeDomainData(samples)
        analyser.getFloatFrequencyData(frequencies)
        const rms = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length)
        ctx.frames.microphone = { rms, low: band(100, 400), high: band(2000, 8000) }
        setMicStatus(`RMS ${rms.toFixed(4)} · ${audio.sampleRate} Hz · 无扬声器回路`)
        frame = requestAnimationFrame(tick)
      }
      setMicActive(true)
      tick()
      cleanupMicRef.current = () => {
        cancelAnimationFrame(frame)
        input.disconnect()
        stream.getTracks().forEach(t => t.stop())
        void audio.close()
        ctx.frames.microphone = null
        setMicStatus('麦克风已关闭')
      }
    } catch (error) {
      acquiredStream?.getTracks().forEach(t => t.stop())
      void audioContext?.close()
      ctx.frames.microphone = null
      setMicActive(false)
      setMicStatus(String(error))
    } finally {
      micStartingRef.current = false
    }
  }

  return (
    <>
      <StudioCard
        title="待机动作与呼吸"
        icon={<Wind className="w-3.5 h-3.5" />}
        badge={<StatusPill label="实时同步" tone="info" />}
        hint="控制待机微晃、视线漫游与偶发小动作幅度（0 = 静止，1.0 = 温柔日常，1.5 = 更活泼）。双击标签可复位。"
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="待机活泼度"
            value={cfg.idleEnergy ?? 1}
            min={0}
            max={1.5}
            step={0.05}
            defaultValue={1}
            onChange={v =>
              store.mutate(c => {
                c.idleEnergy = v
              })
            }
          />
          <StudioSlider
            label="呼吸周期"
            value={cfg.breathPeriodSec}
            min={2.5}
            max={7}
            step={0.1}
            unit="s"
            defaultValue={4.2}
            onChange={v =>
              store.mutate(c => {
                c.breathPeriodSec = v
              })
            }
          />
        </div>
      </StudioCard>

      <AccordionCard
        title="头部与眼睑物理弹簧"
        icon={<Activity className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">4 项</span>}
        hint="实时调节惯性与阻尼，变更自动同步至 OBS 舞台。"
        defaultOpen
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="头部刚度 k"
            value={cfg.head.k}
            min={70}
            max={140}
            step={1}
            onChange={v =>
              store.mutate(c => {
                c.head.k = v
              })
            }
          />
          <StudioSlider
            label="头部阻尼 d"
            value={cfg.head.d}
            min={13}
            max={23}
            step={0.1}
            onChange={v =>
              store.mutate(c => {
                c.head.d = v
              })
            }
          />
          <StudioSlider
            label="眼睑刚度 k"
            value={cfg.lid.k}
            min={300}
            max={500}
            step={1}
            onChange={v =>
              store.mutate(c => {
                c.lid.k = v
              })
            }
          />
          <StudioSlider
            label="眼睑阻尼 d"
            value={cfg.lid.d}
            min={26}
            max={45}
            step={0.1}
            onChange={v =>
              store.mutate(c => {
                c.lid.d = v
              })
            }
          />
        </div>
      </AccordionCard>

      <AccordionCard
        title="口型包络与表情权重"
        icon={<Waves className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">4 项</span>}
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="RMS 静音门限"
            value={cfg.noiseFloor}
            min={0}
            max={0.1}
            step={0.001}
            onChange={v =>
              store.mutate(c => {
                c.noiseFloor = v
              })
            }
          />
          <StudioSlider
            label="张嘴响应 Attack"
            value={cfg.attackSec}
            min={0.015}
            max={0.045}
            step={0.001}
            unit="s"
            onChange={v =>
              store.mutate(c => {
                c.attackSec = v
              })
            }
          />
          <StudioSlider
            label="闭嘴回落 Release"
            value={cfg.releaseSec}
            min={0.035}
            max={0.09}
            step={0.001}
            unit="s"
            onChange={v =>
              store.mutate(c => {
                c.releaseSec = v
              })
            }
          />
          <StudioSlider
            label="表情幅度权重"
            value={cfg.emotionWeight}
            min={0}
            max={2}
            step={0.01}
            onChange={v =>
              store.mutate(c => {
                c.emotionWeight = v
              })
            }
          />
        </div>
      </AccordionCard>

      <AccordionCard
        title="凝视目标偏置"
        icon={<Eye className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">4 组</span>}
      >
        <div className="flex flex-col gap-3">
          {(Object.keys(GAZE_LABELS) as Array<keyof typeof GAZE_LABELS>).map(target => (
            <div
              key={target}
              className="rounded-lg bg-studio-well border border-white/[0.06] p-2.5 flex flex-col gap-2.5"
            >
              <div className="text-[11px] font-semibold text-slate-300">{GAZE_LABELS[target]}</div>
              <StudioSlider
                label="水平 X"
                value={cfg.gaze[target][0]}
                min={-1}
                max={1}
                step={0.01}
                onChange={v =>
                  store.mutate(c => {
                    c.gaze[target][0] = v
                  })
                }
              />
              <StudioSlider
                label="垂直 Y"
                value={cfg.gaze[target][1]}
                min={-1}
                max={1}
                step={0.01}
                onChange={v =>
                  store.mutate(c => {
                    c.gaze[target][1] = v
                  })
                }
              />
            </div>
          ))}
        </div>
      </AccordionCard>

      <StudioCard title="配置备份" icon={<Download className="w-3.5 h-3.5" />}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] text-slate-400">导出当前皮套校准与后端设置快照</span>
          <StudioButton size="sm" onClick={store.exportConfig}>
            <Download className="w-3.5 h-3.5" />
            <span>导出 JSON</span>
          </StudioButton>
        </div>
      </StudioCard>

      {sandbox && (
        <StudioCard
          title="离线沙盒测试"
          icon={<FlaskConical className="w-3.5 h-3.5" />}
          hint="仅在 ?mode=sandbox 下启用，麦克风不回放至扬声器。"
        >
          <div className="flex flex-col gap-2.5">
            <label className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-medium text-slate-300">测试凝视方向</span>
              <StudioSelect
                value={sandboxGaze}
                onChange={e => {
                  const next = e.currentTarget.value as keyof typeof GAZE_LABELS
                  setSandboxGaze(next)
                  ctx.bus.emit('gaze', { target: next })
                }}
              >
                {(Object.keys(GAZE_LABELS) as Array<keyof typeof GAZE_LABELS>).map(value => (
                  <option key={value} value={value}>
                    {GAZE_LABELS[value]} ({value})
                  </option>
                ))}
              </StudioSelect>
            </label>
            <div className="flex items-center gap-2">
              <StudioButton
                variant={micActive ? 'danger' : 'primary'}
                size="sm"
                onClick={() => void toggleMicrophone()}
              >
                {micActive ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                <span>{micActive ? '关闭离线麦克风' : '开启离线麦克风'}</span>
              </StudioButton>
            </div>
            {micStatus && (
              <div className="font-mono text-[11px] text-slate-400 bg-studio-well border border-white/[0.06] rounded-md px-2.5 py-1.5">
                {micStatus}
              </div>
            )}
          </div>
        </StudioCard>
      )}
    </>
  )
}
