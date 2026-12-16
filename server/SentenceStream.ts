import { initial } from '../contracts/index'
import type { EmotionTag, Sentence } from '../contracts/index'
import { Channel } from './types'

export const DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS = initial.minSentenceChars

function isNumericColon(chars: readonly string[], index: number, eof: boolean): boolean {
  return (chars[index] === ':' || chars[index] === '：') && /\d/u.test(chars[index - 1] ?? '') &&
    (/\d/u.test(chars[index + 1] ?? '') || (index === chars.length - 1 && !eof))
}

/** 有限生产队列；定时器从第一枚未提交字符开始，追加字符不续期。 */
export class SentenceStream implements AsyncIterable<Sentence> {
  private buffer = ''
  private index = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private channel = new Channel<Sentence>(32)
  private operation: Promise<void> = Promise.resolve()
  private closed = false
  private cancelled = false
  private blockedAt: number | null = null
  private blockedMs = 0
  constructor(
    private readonly id: string,
    private emotion: EmotionTag,
    private readonly minChars: number = initial.minSentenceChars,
    private readonly maxChars: number = initial.maxSentenceChars,
    private readonly preserveWhitespace = false,
    private readonly options: {
      firstClauseWeakCut?: boolean
      firstClauseWeakMinChars?: number
      firstSentenceGraceMs?: number
      maxWaitMs?: number
    } = {}
  ) {}
  private clearTimers(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    if (this.firstTimer !== null) clearTimeout(this.firstTimer)
    this.timer = this.firstTimer = null
  }
  setEmotion(emotion: EmotionTag): void {
    this.emotion = emotion
  }
  switchEmotion(emotion: EmotionTag): Promise<void> {
    if (this.closed) return this.operation
    this.operation = this.operation.then(async () => {
      if (this.cancelled) return
      if (this.emotion === emotion) return
      this.clearTimers()
      if (this.buffer) {
        if (/[\p{L}\p{N}]/u.test(this.buffer)) {
          await this.extract(true, true)
        } else {
          this.buffer = ''
        }
      }
      this.emotion = emotion
    })
    return this.operation
  }
  backpressureMs(now: number): number {
    return this.blockedMs + (this.blockedAt === null ? 0 : now - this.blockedAt)
  }
  append(text: string): Promise<void> {
    if (this.closed) return this.operation
    this.operation = this.operation.then(async () => {
      if (this.cancelled) return
      this.buffer += text
      await this.extract(false)
      // A brief pause at an unambiguous stop can release the whole opening.
      // Keep the original deadline while more text is streaming.
      if (this.firstTimer !== null) clearTimeout(this.firstTimer)
      this.firstTimer = null
      if (!this.closed && this.index === 0 && this.options.firstSentenceGraceMs !== undefined &&
          /[。！？!?\n][”’」』）)】\]\s]*$/u.test(this.buffer)) {
        this.firstTimer = setTimeout(() => {
          this.firstTimer = null
          this.operation = this.operation.then(() => this.extract(false, true))
        }, this.options.firstSentenceGraceMs)
      }
      if (!this.closed && this.buffer && this.timer === null)
        this.timer = setTimeout(() => {
          this.timer = null
          this.operation = this.operation.then(() => this.extract(true))
        }, this.options.maxWaitMs ?? initial.maxSentenceWaitMs)
    })
    return this.operation
  }
  private async extract(allowShort: boolean, eof = false): Promise<void> {
    const firstClauseWeakMinChars = Math.max(
      this.minChars,
      this.options.firstClauseWeakMinChars ?? DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS
    )
    while (this.buffer && !this.cancelled) {
      const chars = Array.from(this.buffer)
      const flushTrailingEllipsis = allowShort && this.buffer.endsWith('...')
      let cut = 0
      let allowFirstClauseWeak = this.options.firstClauseWeakCut === true && this.index === 0
      for (let i = 0; i < Math.min(chars.length, this.maxChars); i++) {
        const strong =
          /[。！？!?；;\n]/u.test(chars[i]) ||
          (chars[i] === '.' &&
            (eof || i < chars.length - 1) &&
            chars[i - 1] !== '.' && chars[i + 1] !== '.' &&
            !(/\d/u.test(chars[i - 1] ?? '') && /\d/u.test(chars[i + 1] ?? '')))
        if (strong) {
          if (allowShort || i + 1 >= this.minChars) {
            cut = i + 1
            break
          }
          allowFirstClauseWeak = false
        }
        if (allowFirstClauseWeak && i + 1 >= firstClauseWeakMinChars &&
            /[，、,：:]/u.test(chars[i]) && !isNumericColon(chars, i, eof)) {
          cut = i + 1
          break
        }
      }
      if (!cut && chars.length >= this.maxChars) {
        cut = this.maxChars
        let foundWeak = false
        for (let i = cut - 1; i >= this.minChars; i--)
          if (/[\s，、,：:…]/u.test(chars[i]) && !isNumericColon(chars, i, eof)) {
            cut = i + 1
            foundWeak = true
            break
          }
        if (!foundWeak) {
          const isMinusChar = (ch: string | undefined): boolean =>
            ch === '-' || ch === '\u2212' || ch === '\uFF0D'
          const isUnaryMinusAt = (idx: number): boolean =>
            isMinusChar(chars[idx]) && !/[A-Za-z\d.\-\u2212\uFF0D]/u.test(chars[idx - 1] ?? '')
          const isNumericPart = (idx: number): boolean =>
            /[\d.]/u.test(chars[idx] ?? '') || isNumericColon(chars, idx, eof)
          const endsNumeric =
            /\d/u.test(chars[cut - 1] ?? '') ||
            (chars[cut - 1] === '.' && /\d/u.test(chars[cut - 2] ?? '')) ||
            isNumericColon(chars, cut - 1, eof) ||
            isUnaryMinusAt(cut - 1)
          const continuesNumeric =
            (cut < chars.length &&
              (isUnaryMinusAt(cut - 1) ? /\d/u.test(chars[cut]) : isNumericPart(cut))) ||
            (cut === chars.length && !eof)
          if (endsNumeric && continuesNumeric) {
            let start = cut
            while (start > 0 && isNumericPart(start - 1)) start--
            if (start > 0 && isUnaryMinusAt(start - 1)) start--
            let end = cut
            while (end < chars.length && isNumericPart(end)) end++
            const fitsNextChunk = end - start <= this.maxChars
            const prefix = chars.slice(0, start).join('')
            const prefixHasContent = /[\p{L}\p{N}]/u.test(prefix)
            const trimmedPrefix = prefix.trim()
            const isOpenBracketPrefix =
              !prefixHasContent && (trimmedPrefix === '（' || trimmedPrefix === '(')
            if (isOpenBracketPrefix && fitsNextChunk) {
              cut = end === chars.length && !eof ? 0 : end
            } else if (
              start > 0 &&
              start < cut &&
              !/[\d.]/u.test(chars[start - 1] ?? '') &&
              (start >= this.minChars || (fitsNextChunk && prefixHasContent))
            ) {
              cut = start
            }
          }
        }
      }
      if (!cut && (eof || flushTrailingEllipsis)) cut = chars.length
      if (!cut) break
      while (cut < chars.length && /[。！？!?；;，、,：:….”’」』）)】\]]/u.test(chars[cut]) &&
             !isNumericColon(chars, cut, eof)) cut++
      if (!eof && !flushTrailingEllipsis && cut === chars.length && chars[cut - 1] === '.') break
      const piece = chars.slice(0, cut).join('')
      const text = this.preserveWhitespace ? piece : piece.trim()
      this.buffer = chars.slice(cut).join('')
      if (/[\p{L}\p{N}]/u.test(text)) {
        const sentence = { id: this.id, index: this.index++, text, emotion: this.emotion }
        if (this.channel.length === this.channel.maxCapacity) this.blockedAt = performance.now()
        await this.channel.push(sentence)
        if (this.blockedAt !== null) {
          this.blockedMs += performance.now() - this.blockedAt
          this.blockedAt = null
        }
      }
      this.clearTimers()
    }
  }
  end(): Promise<void> {
    if (this.closed) return this.operation
    this.closed = true
    this.clearTimers()
    this.operation = this.operation.then(async () => {
      await this.extract(false, true)
      this.channel.close()
    })
    return this.operation
  }
  cancel(): void {
    this.cancelled = true
    this.closed = true
    this.clearTimers()
    this.buffer = ''
    this.channel.close()
  }
  [Symbol.asyncIterator](): AsyncIterator<Sentence> {
    return this.channel[Symbol.asyncIterator]()
  }
}
