const SEPARATOR_PATTERN = /[\p{P}\p{S}\p{Cc}\p{Cf}\s]+/gu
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
    const compacted = compactForSafety(text)
    if (!compacted) return null
    for (const pattern of this.patterns) {
      if (compacted.includes(pattern)) return pattern
    }
    return null
  }

  splitSafePrefix(
    text: string,
    flush: boolean
  ): { safe: string; hold: string; matched: string | null } {
    const matched = this.match(text)
    if (matched !== null) return { safe: '', hold: '', matched }
    if (!this.active || flush || !text) {
      return { safe: text, hold: '', matched: null }
    }
    const fullCompacted = compactForSafety(text)
    if (Array.from(fullCompacted).length < this.maxPatternLen) {
      return { safe: '', hold: text, matched: null }
    }
    const chars = Array.from(text)
    let tailIdx = 0
    for (let i = chars.length - 1; i >= 1; i--) {
      if (isBoundary(chars, i, fullCompacted)) {
        tailIdx = i
        break
      }
    }
    if (tailIdx === 0) {
      return { safe: '', hold: text, matched: null }
    }
    const neededImmutable = this.maxPatternLen - 1
    if (neededImmutable === 0) {
      return {
        safe: chars.slice(0, tailIdx).join(''),
        hold: chars.slice(tailIdx).join(''),
        matched: null,
      }
    }
    const openTailCompacted = compactForSafety(chars.slice(tailIdx).join(''))
    const beforeTailCompacted = compactForSafety(chars.slice(0, tailIdx).join(''))
    if (Array.from(beforeTailCompacted).length < neededImmutable) {
      return { safe: '', hold: text, matched: null }
    }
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
    return {
      safe: chars.slice(0, splitAt).join(''),
      hold: chars.slice(splitAt).join(''),
      matched: null,
    }
  }
}
