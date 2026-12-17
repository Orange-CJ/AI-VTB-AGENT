import { emotionTags, initial, type EmotionTag } from '../contracts/index'
import type { ContentSafetyFilter } from './ContentSafety'
import type { SentenceStream } from './SentenceStream'

const emotionPattern = new RegExp(`\\[emotion:(${emotionTags.join('|')})\\]`, 'gu')

interface PendingEmotionMarker {
  atUnit: number
  tag: EmotionTag
}

interface TextOutput {
  sentences: Pick<SentenceStream, 'setEmotion' | 'switchEmotion' | 'append'>
  signal: AbortSignal
  modelAbort: AbortController
  safety: ContentSafetyFilter
  blockedReply: string
  emitText: (text: string) => void
  onBlocked: () => void
  onCutoff: () => void
}

/** One turn's visible output. Markers use UTF-16 offsets, reply limits use Unicode code points. */
export class TurnTextStream {
  caption = ''
  blocked = false
  midTurnBlocked = false
  clamped = false

  private captionChars = 0
  private tagBuffer = ''
  private safetyBuffer = ''
  private hasQueuedNonWhitespace = false
  private queuedUnits = 0
  private releasedUnits = 0
  private readonly emotionQueue: PendingEmotionMarker[] = []

  constructor(public emotion: EmotionTag, private readonly output: TextOutput) {}

  append(delta: string): Promise<void> {
    return this.write(delta, false)
  }

  finish(complete: boolean): Promise<void> {
    // A cut can split a marker or a UTF-16 pair. Still flush the safety filter's held prefix.
    if (this.output.modelAbort.signal.aborted || !complete) this.tagBuffer = ''
    return this.write('', true)
  }

  // The fallback itself can be blocked at synthesis after its caption was published.
  readonly block = (): void => {
    if (!this.blocked) {
      this.blocked = true
      this.output.onBlocked()
    }
    if (this.captionChars > 0 && !this.output.signal.aborted) {
      this.midTurnBlocked = true
      this.output.onCutoff()
    }
  }

  private scan(delta: string, flush: boolean): string {
    const raw = this.tagBuffer + delta
    let scannable = raw
    const begin = raw.lastIndexOf('[')
    const fragment = begin >= 0 ? raw.slice(begin) : ''
    const possibleTag =
      begin >= 0 &&
      ('[emotion:'.startsWith(fragment) ||
        (fragment.startsWith('[emotion:') && /^\[emotion:[a-z]{0,16}$/u.test(fragment)))
    if (!flush && possibleTag) {
      scannable = raw.slice(0, begin)
      this.tagBuffer = fragment
    } else {
      this.tagBuffer = ''
    }
    if (!flush && scannable.length > 0) {
      const lastCode = scannable.charCodeAt(scannable.length - 1)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        this.tagBuffer = scannable.slice(-1) + this.tagBuffer
        scannable = scannable.slice(0, -1)
      }
    }
    return scannable
  }

  private stripMarkers(scannable: string): string {
    let visibleCandidate = ''
    let lastIndex = 0
    for (const match of scannable.matchAll(emotionPattern)) {
      const idx = match.index!
      const before = scannable.slice(lastIndex, idx)
      if (before) {
        visibleCandidate += before
        this.queuedUnits += before.length
        if (before.trim()) this.hasQueuedNonWhitespace = true
      }
      const tag = match[1] as EmotionTag
      const atUnit = this.hasQueuedNonWhitespace ? this.queuedUnits : 0
      if (!this.hasQueuedNonWhitespace && this.captionChars === 0) {
        this.emotion = tag
        this.output.sentences.setEmotion(tag)
      }
      const prev = this.emotionQueue[this.emotionQueue.length - 1]
      if (prev && prev.atUnit === atUnit) {
        prev.tag = tag
      } else {
        this.emotionQueue.push({ atUnit, tag })
      }
      lastIndex = idx + match[0].length
    }
    const tail = scannable.slice(lastIndex)
    if (tail) {
      visibleCandidate += tail
      this.queuedUnits += tail.length
      if (tail.trim()) this.hasQueuedNonWhitespace = true
    }
    return visibleCandidate
  }

  private safePrefix(visible: string, flush: boolean): string | null {
    const { safety, modelAbort } = this.output
    if (!safety.active) return visible
    const candidate = this.safetyBuffer + visible
    this.safetyBuffer = ''
    if (!candidate && !flush) return ''
    const checked = safety.splitSafePrefix(candidate, flush)
    if (checked.matched !== null) return null
    this.safetyBuffer = checked.hold
    if (Array.from(this.safetyBuffer).length + this.captionChars > initial.maxReplyChars + 512) {
      modelAbort.abort()
    }
    return checked.safe
  }

  private clamp(visible: string): string {
    const visibleChars = Array.from(visible)
    const remaining = initial.maxReplyChars - this.captionChars
    let clampedVisible = visible
    if (visibleChars.length > remaining) {
      const clamped = Math.max(0, remaining)
      clampedVisible = visibleChars.slice(0, clamped).join('')
      this.captionChars += clamped
      this.clamped = true
      this.output.modelAbort.abort()
    } else {
      this.captionChars += visibleChars.length
    }
    return clampedVisible
  }

  private async write(delta: string, flush: boolean): Promise<void> {
    if (this.blocked) return
    const { sentences, signal, emitText, safety } = this.output
    const candidate = this.stripMarkers(this.scan(delta, flush))
    const safe = this.safePrefix(candidate, flush)
    if (safe === null) {
      this.block()
      if (this.captionChars > 0 || signal.aborted) return
      const fallback = this.output.blockedReply.trim()
      if (!fallback || safety.match(fallback) !== null) return
      this.emotion = 'pout'
      sentences.setEmotion('pout')
      this.caption = fallback
      this.captionChars = Array.from(fallback).length
      emitText(fallback)
      if (!signal.aborted) await sentences.append(fallback)
      return
    }
    if (!safe) return
    const startUnit = this.releasedUnits
    this.releasedUnits += safe.length
    const visible = this.clamp(safe)
    if (!visible || signal.aborted) return

    const endUnit = startUnit + visible.length
    let cursor = 0
    while (this.emotionQueue.length > 0 && this.emotionQueue[0]!.atUnit < endUnit) {
      const marker = this.emotionQueue.shift()!
      let localUnit = Math.max(cursor, marker.atUnit - startUnit)
      if (localUnit > cursor && localUnit < visible.length) {
        const prevCode = visible.charCodeAt(localUnit - 1)
        const nextCode = visible.charCodeAt(localUnit)
        if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          localUnit -= 1
        }
      }
      if (localUnit > cursor) {
        const slice = visible.slice(cursor, localUnit)
        this.caption += slice
        emitText(slice)
        if (!signal.aborted) await sentences.append(slice)
        cursor = localUnit
      }
      if (signal.aborted) return
      this.emotion = marker.tag
      await sentences.switchEmotion(marker.tag)
      if (signal.aborted) return
    }
    if (cursor < visible.length && !signal.aborted) {
      const rest = visible.slice(cursor)
      this.caption += rest
      emitText(rest)
      if (!signal.aborted) await sentences.append(rest)
    }
  }
}
