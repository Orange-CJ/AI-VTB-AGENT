const HARD_BOUNDARY = /[。｡.．！？!?，,、；;：:\r\n\u2028\u2029]/u
// Fold inline spacing, dashes, quotes, brackets, emoji and common obfuscation symbols only.
const SEPARATOR_PATTERN = /[\p{Cf}\p{Zs}\t\v\f\p{Pd}\p{Pc}\p{Pi}\p{Pf}\p{Ps}\p{Pe}\p{Sk}\p{Extended_Pictographic}·•・#@%&$+=*'"\/\\|~]+/gu
const MARK_PATTERN = /\p{M}+/gu

export function compactForSafety(text: string): string {
  return text
    .replace(SEPARATOR_PATTERN, '')
    .normalize('NFKC')
    .replace(SEPARATOR_PATTERN, '')
    // Let accents and kana voicing compose across separators before discarding leftover marks.
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\u03c2/gu, '\u03c3')
    .replace(MARK_PATTERN, '')
    .normalize('NFC')
}

function isAtomicStarter(rawChar: string): boolean {
  if (/^[\uD800-\uDFFF]$/.test(rawChar)) return false
  if (/[\u1160-\u11FF\uD7B0-\uD7FF]/u.test(rawChar)) return false
  const compacted = compactForSafety(rawChar)
  if (!compacted) return false
  const nfkd = rawChar.normalize('NFKD').replace(SEPARATOR_PATTERN, '')
  if (!nfkd || /^\p{M}/u.test(nfkd) || /^\p{M}/u.test(compacted.normalize('NFD'))) return false
  return true
}

function isBoundary(chars: readonly string[], idx: number, fullCompacted: string): boolean {
  if (idx <= 0) return true
  if (idx >= chars.length) return false
  if (!isAtomicStarter(chars[idx]!)) return false
  const left = chars.slice(0, idx).join('')
  if (/[\uD800-\uDBFF]$/.test(left)) return false
  const right = chars.slice(idx).join('')
  return compactForSafety(left) + compactForSafety(right) === fullCompacted
}

/**
 * Streaming-aware keyword safety gate that catches obfuscated variations
 * (zero-width characters, long separator runs, split combining marks and spacing accents,
 * full-width/case variants) while adding zero buffering when no blocked words are configured.
 */
export class ContentSafetyFilter {
  private readonly patterns: readonly string[]
  private readonly maxPatternLen: number
  readonly active: boolean

  constructor(rawWords: readonly string[] = []) {
    const unique = new Set<string>()
    let maxLen = 0
    for (const word of rawWords) {
      const normalized = compactForSafety(word)
      if (!normalized || unique.has(normalized)) continue
      unique.add(normalized)
      const len = Array.from(normalized).length
      if (len > maxLen) maxLen = len
    }
    this.patterns = [...unique]
    this.maxPatternLen = maxLen
    this.active = this.patterns.length > 0
  }

  match(text: string): string | null {
    if (!this.active || !text) return null
    return this.matchSegments(text.split(HARD_BOUNDARY))
  }

  private matchSegments(segments: string[]): string | null {
    for (const segment of segments) {
      if (!segment) continue
      const compacted = compactForSafety(segment)
      for (const pattern of this.patterns) {
        if (compacted.includes(pattern)) return pattern
      }
    }
    return null
  }

  splitSafePrefix(
    text: string,
    flush: boolean
  ): { safe: string; hold: string; matched: string | null } {
    if (!this.active || !text) return { safe: text, hold: '', matched: null }
    const segments = text.split(HARD_BOUNDARY)
    const matched = this.matchSegments(segments)
    if (matched !== null) return { safe: '', hold: '', matched }
    // Future chunks can only extend the final segment. Release all completed ones verbatim.
    const hold = flush ? '' : this.holdSuffix(segments.at(-1)!)
    return { safe: text.slice(0, text.length - hold.length), hold, matched: null }
  }

  private holdSuffix(text: string): string {
    const fullCompacted = compactForSafety(text)
    if (Array.from(fullCompacted).length < this.maxPatternLen) return text
    const chars = Array.from(text)
    let tailIdx = 0
    for (let i = chars.length - 1; i >= 1; i--) {
      if (isBoundary(chars, i, fullCompacted)) {
        tailIdx = i
        break
      }
    }
    if (tailIdx === 0) return text
    const neededImmutable = this.maxPatternLen - 1
    if (neededImmutable === 0) return chars.slice(tailIdx).join('')
    const openTailCompacted = compactForSafety(chars.slice(tailIdx).join(''))
    const beforeTailCompacted = compactForSafety(chars.slice(0, tailIdx).join(''))
    if (Array.from(beforeTailCompacted).length < neededImmutable) return text
    let splitAt = 0
    for (let i = tailIdx - 1; i >= 1; i--) {
      if (!isBoundary(chars, i, fullCompacted)) continue
      const immutableCompacted = compactForSafety(chars.slice(i, tailIdx).join(''))
      if (
        immutableCompacted + openTailCompacted === compactForSafety(chars.slice(i).join('')) &&
        Array.from(immutableCompacted).length >= neededImmutable
      ) {
        splitAt = i
        break
      }
    }
    return chars.slice(splitAt).join('')
  }
}
