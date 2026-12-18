export const legacySummaryLimit = 200
export const summarySections = [
  { key: 'facts', label: '长期固定事实', limit: 180 },
  { key: 'plans', label: '未完成约定', limit: 140 },
  { key: 'recent', label: '近期剧情', limit: 180 },
] as const
export type SummaryParts = Record<typeof summarySections[number]['key'], string>

// Keep the wire value, persisted snapshot and prompt identical, including for manual edits.
export function formatSummary(parts: SummaryParts): string {
  return summarySections.map(({ key, label }) => '【' + label + '】' + parts[key]).join('\n')
}

export const emptyParts: SummaryParts = { facts: '', plans: '', recent: '' }
export const layeredLimit = summarySections.reduce((n, section) => n + section.limit, formatSummary(emptyParts).length)

export function parseSummary(value: string): SummaryParts | null {
  const match = /^【长期固定事实】([\s\S]*?)\n【未完成约定】([\s\S]*?)\n【近期剧情】([\s\S]*)$/u.exec(value)
  return match ? { facts: match[1], plans: match[2], recent: match[3] } : null
}

export function validSummary(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > layeredLimit * 2) return false
  const parts = parseSummary(value)
  return parts ? validSummaryParts(parts) : Array.from(value).length <= legacySummaryLimit
}

export function validSummaryParts(parts: SummaryParts): boolean {
  return summarySections.every(({ key, limit }) =>
    parts[key].length <= limit * 2 && Array.from(parts[key]).length <= limit &&
    !summarySections.some(({ label }) => parts[key].includes('【' + label + '】')))
}
