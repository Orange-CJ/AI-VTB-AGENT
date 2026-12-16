import type { ReactNode } from 'react'
import { useState } from 'react'
import { Check, AlertCircle, CheckCircle2, ChevronDown, Loader2 } from 'lucide-react'

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ')
}

export interface StudioCardProps {
  title: string
  hint?: string
  icon?: ReactNode
  badge?: ReactNode
  children: ReactNode
  className?: string
}

export function StudioCard({ title, hint, icon, badge, children, className }: StudioCardProps) {
  return (
    <section className={cn('studio-card shrink-0 flex flex-col gap-3', className)}>
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 flex items-center gap-2 text-slate-100">
            {icon && <span className="text-sky-400/90 flex items-center">{icon}</span>}
            <span>{title}</span>
          </h3>
          {badge}
        </div>
        {hint && <p className="m-0 leading-relaxed text-slate-400">{hint}</p>}
      </div>
      {children}
    </section>
  )
}

export interface AccordionCardProps {
  title: string
  hint?: string
  icon?: ReactNode
  badge?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}

export function AccordionCard({
  title,
  hint,
  icon,
  badge,
  defaultOpen = false,
  children,
}: AccordionCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="studio-card shrink-0 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(prev => !prev)}
        aria-expanded={open}
        className="w-full px-3.5 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-white/[0.025] transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          {icon && <span className="text-sky-400/90 flex items-center shrink-0">{icon}</span>}
          <span className="text-slate-100 truncate">
            {title}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {badge}
          <ChevronDown
            className={cn(
              'w-3.5 h-3.5 text-slate-400 transition-transform duration-180',
              open && 'rotate-180 text-slate-200'
            )}
          />
        </div>
      </button>
      {open && (
        <div className="px-3.5 pb-3.5 pt-1 flex flex-col gap-3 border-t border-white/[0.05]">
          {hint && <p className="m-0 leading-relaxed text-slate-400">{hint}</p>}
          {children}
        </div>
      )}
    </section>
  )
}

export interface StudioButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'danger' | 'ghost'
  size?: 'xs' | 'sm' | 'md'
}

export function StudioButton({
  variant = 'default',
  size = 'md',
  className,
  type = 'button',
  ...props
}: StudioButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'studio-button', `btn-${variant}`, `size-${size}`,
        className
      )}
      {...props}
    />
  )
}

export interface StudioSliderProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  unit?: string
  defaultValue?: number
  onChange: (value: number) => void
}

export function StudioSlider({
  label,
  value,
  min,
  max,
  step,
  unit,
  defaultValue,
  onChange,
}: StudioSliderProps) {
  const decimals = step < 0.01 ? 3 : step < 1 ? 2 : 0
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0
  const formatted = Number(value).toFixed(decimals)

  return (
    <label className="studio-slider group">
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-slate-300 group-hover:text-slate-100 transition-colors select-none"
          title={defaultValue !== undefined ? `双击重置默认值 (${defaultValue})` : undefined}
          onDoubleClick={() => {
            if (defaultValue !== undefined) onChange(defaultValue)
          }}
        >
          {label}
        </span>
        <output>
          {formatted}
          {unit ? ` ${unit}` : ''}
        </output>
      </div>
      <input
        type="range"
        className="studio-range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--range-pct': `${pct}%` } as React.CSSProperties}
        onChange={e => onChange(e.currentTarget.valueAsNumber)}
      />
    </label>
  )
}

export interface StudioSwitchProps {
  label: string
  hint?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}

export function StudioSwitch({ label, hint, checked, disabled, onChange }: StudioSwitchProps) {
  return (
    <label
      className={cn(
        'flex items-center justify-between gap-3 py-1 select-none',
        disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
      )}
    >
      <div className="flex flex-col gap-0.5 min-w-0">
        <span className="text-[12px] text-slate-200">{label}</span>
        {hint && <span className="text-[11px] text-slate-500">{hint}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="studio-switch"
      >
        <span />
      </button>
    </label>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[]
  value: T | null
  onChange: (value: T) => void
  className?: string
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      className={cn(
        'studio-segments',
        className
      )}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map(opt => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className="segment"
          >
            {active && <Check size={16} />} {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export type TallyTone = 'ok' | 'warn' | 'err' | 'info' | 'muted'

export interface StatusPillProps {
  label: string
  tone?: TallyTone
  pulse?: boolean
  className?: string
}

export function StatusPill({ label, tone = 'muted', pulse = false, className }: StatusPillProps) {
  return (
    <span className={cn('studio-pill', className)} data-tone={tone}>
      <span className={cn('status-dot', pulse && 'animate-tally')} />
      <span>{label}</span>
    </span>
  )
}

export interface AckState {
  tone: 'idle' | 'pending' | 'ok' | 'err'
  text: string
}

export function AckBanner({ ack }: { ack: AckState | null }) {
  if (!ack || !ack.text) return null
  return (
    <div
      className={cn(
        'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11.5px] border leading-snug',
        ack.tone === 'ok' && 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300',
        ack.tone === 'err' && 'bg-rose-500/10 border-rose-500/25 text-rose-300',
        ack.tone === 'pending' && 'bg-sky-500/10 border-sky-400/25 text-sky-300',
        ack.tone === 'idle' && 'bg-white/[0.03] border-white/[0.07] text-slate-400'
      )}
    >
      {ack.tone === 'ok' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
      {ack.tone === 'err' && <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
      {ack.tone === 'pending' && <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />}
      <span className="min-w-0 break-words">{ack.text}</span>
    </div>
  )
}

export function StudioSelect({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'w-full studio-field',
        'focus:outline-none focus:border-sky-400/60 focus:ring-2 focus:ring-sky-400/20',
        'disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer',
        className
      )}
      {...props}
    />
  )
}

export function StudioInput({
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'w-full studio-field placeholder:text-slate-500',
        'focus:outline-none focus:border-sky-400/60 focus:ring-2 focus:ring-sky-400/20',
        'disabled:opacity-45 transition-colors',
        className
      )}
      {...props}
    />
  )
}

export function StudioTextarea({
  className,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        'w-full studio-field leading-relaxed placeholder:text-slate-500 resize-y studio-scroll',
        'focus:outline-none focus:border-sky-400/60 focus:ring-2 focus:ring-sky-400/20',
        'disabled:opacity-45 transition-colors',
        className
      )}
      {...props}
    />
  )
}
