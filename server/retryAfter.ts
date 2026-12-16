import { timing } from '../contracts/index'

const MIN_RATE_LIMIT_BACKOFF_MS = 1000
const MAX_RATE_LIMIT_BACKOFF_MS = 3_600_000

const HTTP_MONTHS = new Map([
  ['Jan', 0], ['Feb', 1], ['Mar', 2], ['Apr', 3], ['May', 4], ['Jun', 5],
  ['Jul', 6], ['Aug', 7], ['Sep', 8], ['Oct', 9], ['Nov', 10], ['Dec', 11],
])

const SHORT_WEEKDAYS = new Map([
  ['Sun', 0], ['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6],
])

const LONG_WEEKDAYS = new Map([
  ['Sunday', 0], ['Monday', 1], ['Tuesday', 2], ['Wednesday', 3], ['Thursday', 4], ['Friday', 5], ['Saturday', 6],
])

function buildUtcMs(
  expectedDow: number | undefined,
  year: number,
  monthName: string,
  day: number,
  hh: number,
  mm: number,
  ss: number
): number | null {
  const month = HTTP_MONTHS.get(monthName)
  if (expectedDow === undefined || month === undefined || hh > 23 || mm > 59 || ss > 60 || day < 1 || day > 31) {
    return null
  }
  const isLeapSecondDate = (month === 5 && day === 30) || (month === 11 && day === 31)
  if (ss === 60 && (hh !== 23 || mm !== 59 || !isLeapSecondDate)) return null
  const baseSec = ss === 60 ? 59 : ss
  const ms = Date.UTC(year, month, day, hh, mm, baseSec)
  const check = new Date(ms)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCDay() !== expectedDow
  ) {
    return null
  }
  return ss === 60 ? ms + 1000 : ms
}

function resolveRfc850Year(
  yy: number,
  monthName: string,
  day: number,
  hh: number,
  mm: number,
  ss: number,
  nowMs: number
): number | null {
  const month = HTTP_MONTHS.get(monthName)
  if (month === undefined) return null
  const now = new Date(nowMs)
  const nowYear = now.getUTCFullYear()
  const futureYear = nowYear + ((yy - (nowYear % 100) + 100) % 100)
  const future50Ms = Date.UTC(
    nowYear + 50,
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    now.getUTCMinutes(),
    now.getUTCSeconds(),
    now.getUTCMilliseconds()
  )
  const baseSec = ss === 60 ? 59 : ss
  const candidateMs = Date.UTC(futureYear, month, day, hh, mm, baseSec) + (ss === 60 ? 1000 : 0)
  return candidateMs > future50Ms ? futureYear - 100 : futureYear
}

function parseHttpDateMs(raw: string, nowMs: number): number | null {
  const imf = raw.match(
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/u
  )
  if (imf !== null) {
    return buildUtcMs(SHORT_WEEKDAYS.get(imf[1]), Number(imf[4]), imf[3], Number(imf[2]), Number(imf[5]), Number(imf[6]), Number(imf[7]))
  }
  const rfc850 = raw.match(
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/u
  )
  if (rfc850 !== null) {
    const day = Number(rfc850[2])
    const hh = Number(rfc850[5])
    const mm = Number(rfc850[6])
    const ss = Number(rfc850[7])
    const year = resolveRfc850Year(Number(rfc850[4]), rfc850[3], day, hh, mm, ss, nowMs)
    if (year === null) return null
    return buildUtcMs(LONG_WEEKDAYS.get(rfc850[1]), year, rfc850[3], day, hh, mm, ss)
  }
  const asctime = raw.match(
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u
  )
  if (asctime !== null) {
    return buildUtcMs(SHORT_WEEKDAYS.get(asctime[1]), Number(asctime[7]), asctime[2], Number(asctime[3].trim()), Number(asctime[4]), Number(asctime[5]), Number(asctime[6]))
  }
  return null
}

/** Parse Retry-After header (integer seconds or strict RFC 9110 HTTP-Date) and clamp backoff to [1s, 1h]. */
export function parseRetryAfterMs(header: string | undefined, nowMs = Date.now()): number {
  const raw = header?.trim()
  if (!raw || raw.toLowerCase() === 'none') return timing.llmRateLimitBackoffMs
  if (/^\d+$/u.test(raw)) {
    const sec = Number(raw)
    if (!Number.isFinite(sec)) return MAX_RATE_LIMIT_BACKOFF_MS
    return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, sec * 1000))
  }
  const dateMs = parseHttpDateMs(raw, nowMs)
  if (dateMs !== null) {
    return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, dateMs - nowMs))
  }
  return timing.llmRateLimitBackoffMs
}
