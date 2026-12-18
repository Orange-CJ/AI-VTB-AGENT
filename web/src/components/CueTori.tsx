import { useEffect, useRef } from 'react'
import type { ServerPayloads } from '../../../contracts/index'
import type { Bus } from '../bus'
import { EnvelopePlayer } from '../EnvelopePlayer'

type VoiceId = ServerPayloads['envelope']['id']

function followPlayback(bus: Bus, feathers: SVGGElement) {
  // Reading the stage's player would consume lip-sync frames. Use the same clock with a separate cursor.
  const player = new EnvelopePlayer({ attackSec: .033, releaseSec: .105 })
  const closed = new Set<VoiceId>()
  let fillerId: string | null = null
  let id: VoiceId | null = null
  let endAt = Infinity
  let frame: number | null = null
  let last = 0

  function reset() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    id = null
    endAt = Infinity
    player.reset()
    feathers.style.removeProperty('--level')
  }

  function close(key: VoiceId) {
    closed.add(key)
    if (closed.size > 32) closed.delete(closed.values().next().value!)
    if (key === id) reset()
  }

  function tick(now: number) {
    frame = null
    if (id === null) return
    if (now >= endAt) return close(id)
    const dt = Math.max(0, Math.min(.1, (now - last) / 1000))
    last = now
    const { rms } = player.value(now, dt)
    const level = Math.min(1, (Math.max(0, rms - .002) / .105) ** .62)
    feathers.style.setProperty('--level', level.toFixed(3))
    if (player.active || player.queued) frame = requestAnimationFrame(tick)
    else if (Number.isFinite(endAt)) close(id)
  }

  const off = [
    // A filler can use the same turn ID before the first TTS sample.
    bus.on('FILLER_TRIGGER', e => { fillerId = e.id }),
    bus.on('playback_start', e => { if (e.id === fillerId) fillerId = null }),
    bus.on('envelope', e => {
      if (document.hidden || !e.frames.length || e.id === fillerId || closed.has(e.id)) return
      if (id !== null && e.id !== id) close(id)
      id = e.id
      const anchor = 't_server' in e && typeof e.t_server === 'number' ? e.t_server : Date.now()
      player.push(e.frames, e.hopMs, e.ts, anchor, e.frameTimes)
      if (frame === null) {
        last = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }),
    bus.on('speech_end', e => {
      if (e.id !== id || frame === null || e.at <= performance.now()) close(e.id)
      else endAt = e.at
    }),
    bus.on('BARGE_IN', e => close(e.id)),
    bus.on('speak_done', e => { if (!e.ok || e.cancelled) close(e.id) }),
    bus.on('connection', () => {
      fillerId = null
      closed.clear()
      reset()
    }),
  ]
  document.addEventListener('visibilitychange', reset)
  return () => {
    off.forEach(unsubscribe => unsubscribe())
    document.removeEventListener('visibilitychange', reset)
    reset()
  }
}

export function CueTori({ bus }: { bus: Bus }) {
  const feathers = useRef<SVGGElement>(null)
  useEffect(() => followPlayback(bus, feathers.current!), [bus])

  return (
    <div className="studio-brand" title="Every message is a cue.">
      <svg viewBox="0 0 3240 800" role="img" aria-label="CueTori">
        <path fill="#6e5bea" d="M221 292 C201 217 59 246 26 102 C116 182 289 109 398 210 Q438 247 449 313 Q366 201 221 292Z"/>
        <path fill="#9584ff" fillRule="evenodd" d="M615 185 L584 244 L633 221 Q590 265 580 302 C538 500 289 427 306 622 Q313 701 391 750 C221 696 188 549 291 453 Q184 492 93 433 Q147 443 201 415 Q53 411 22 254 C165 445 291 222 422 321 C486 370 477 187 561 241Z
        M143 388 C320 254 410 459 527 300 C420 520 331 306 143 388Z
        M521 274a17 17 0 1 0 34 0a17 17 0 1 0 -34 0Z"/>
        <path fill="#9584ff" d="M449 313 C403 144 162 260 108 30 C201 137 455 31 449 313Z"/>
        <g ref={feathers} className="cue-feathers" fill="#FFAACA">
          <path d="M625 152 C619 91 650 41 695 32 C700 98 665 136 625 152Z"/>
          <path d="M664 216 C689 163 737 136 793 154 Q761 222 664 216Z"/>
        </g>
        <g transform="translate(958 134) scale(2.73)" fill="currentColor">
          <path d="M149 43 C135 50 129 53 117 47 C81 30 41 52 41 104 C41 151 81 177 122 152 Q134 144 149 156 C99 217 9 184 9 105 C9 35 93 -7 149 43Z"/>
          <path d="M175 74 Q175 65 204 65 V133 C204 179 257 169 257 133 V78 Q257 65 286 65 V182 Q263 182 259 167 C237 197 175 193 175 137Z"/>
          <path fillRule="evenodd" d="M346 135 C353 166 387 170 409 155 Q419 148 430 159 C395 205 315 188 315 126 C315 48 426 40 426 112 Q426 121 416 123Z M345 116 L399 106 C398 77 348 76 345 116Z"/>
          <path d="M437 27 H568 Q564 50 544 50 H516 V165 Q516 183 485 183 V50 H421 Q423 35 437 27Z"/>
          <path fillRule="evenodd" d="M541 124 C541 45 664 41 664 123 C664 205 541 207 541 124Z M572 124 C572 177 633 177 633 124 C633 70 572 70 572 124Z"/>
          <path d="M692 182 V66 Q717 66 719 86 Q735 60 768 64 Q766 89 746 90 Q721 92 721 124 V170 Q721 182 692 182Z"/>
          <path d="M793 182 V81 Q793 66 822 66 V167 Q822 182 793 182Z"/>
          <path d="M792 48 C793 25 805 10 826 6 C826 26 810 45 792 48Z"/>
        </g>
      </svg>
    </div>
  )
}
