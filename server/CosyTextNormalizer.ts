const digits = '零一二三四五六七八九'
const places = ['', '十', '百', '千']
const units: Record<string, string> = {
  fps: '帧',
  ms: '毫秒',
  khz: '千赫兹',
  hz: '赫兹',
  db: '分贝',
  '℃': '摄氏度',
  '°c': '摄氏度',
  cm: '厘米',
  mm: '毫米',
  km: '公里',
  kg: '公斤',
  ml: '毫升',
  k: 'K',
  s: '秒',
  sec: '秒',
}
const spacedUnits = Object.keys(units).filter(unit => unit !== 's' && unit !== 'k').join('|')

const numberStart = '(?<![\\w.])(?<![\\w][-−－])'
const numberEnd = '(?![\\w]|\\.\\d)'
const unsignedNumber = '\\d+(?:\\.\\d+)?'
const number = '[-−－]?' + unsignedNumber
const rangePattern = number + '[~～]' + number + '|' + unsignedNumber + '-' + unsignedNumber
const rangeSeparator = /[~～]|(?<=\d)-/u
const unitPattern = '[%sk]|[ \\t]*(?:' + spacedUnits + ')'
// Match compound tokens before standalone numbers, using the original text for boundaries.
const tokens = new RegExp([
  '(?<![\\w./-])(?<date>\\d{4}(?:年\\d{1,2}月\\d{1,2}日|(?<separator>[-/])\\d{1,2}\\k<separator>\\d{1,2}(?![-/]))' + numberEnd + ')',
  numberStart + '(?<time>\\d{1,2}:\\d{2})(?!:\\d)' + numberEnd,
  numberStart + 'v(?<version>\\d+(?:\\.\\d+)+)' + numberEnd,
  '(?<currency>[¥￥$])(?<money>(?:' + rangePattern + ')(?![-~～])|' + number + ')' + numberEnd,
  '×\\s*(?<gift>\\d+)(?:(?<counter>[个只条份张瓶颗朵枚根台辆次倍套箱杯碗盒])|' + numberEnd + ')',
  numberStart + '(?<resolution>\\d+)p' + numberEnd,
  numberStart + '(?<![-~～])(?<firstValue>' + number + ')(?<firstUnit>' + unitPattern + ')[~～]' +
    '(?<lastValue>' + number + ')(?<lastUnit>' + unitPattern + ')' + numberEnd,
  numberStart + '(?:(?<![-~～])(?<range>' + rangePattern + ')(?![-~～])|(?<value>' + number + '))' +
    '(?<unit>' + unitPattern + ')?' + numberEnd,
].join('|'), 'giu')

function readDigits(value: string): string {
  return value.replace(/\d/gu, digit => digits[Number(digit)])
}

function readInteger(value: string): string {
  if (value.length > 8 || (value.length > 1 && value.startsWith('0'))) return readDigits(value)
  let spoken = ''
  let zero = false
  for (let i = 0; i < value.length; i++) {
    const digit = Number(value[i])
    const position = value.length - i - 1
    const place = position % 4
    if (digit === 0) {
      zero = spoken.length > 0
    } else {
      if (zero) spoken += '零'
      if (digit !== 1 || place !== 1 || spoken) spoken += digits[digit]
      spoken += places[place]
      zero = false
    }
    if (position === 4) spoken += '万'
  }
  return spoken || '零'
}

function readNumber(value: string, suffix = ''): string {
  const negative = /^[-−－]/u.test(value)
  const [integer, fraction] = (negative ? value.slice(1) : value).split('.')
  const spoken = readInteger(integer) + (fraction === undefined ? '' : '点' + readDigits(fraction))
  const sign = negative ? '负' : ''
  return suffix === '%' ? sign + '百分之' + spoken : sign + spoken + suffix
}

function unitSuffix(key: string): string {
  return key === '' || key === '%' ? key : units[key]
}

export function normalizeCosySpeechText(raw: string): string {
  const text = raw
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, '')
    .replace(/(\*{2,3}|_{2,3}|\x60+)(.*?)\1/gu, '$2')
    .replace(/[\d#*]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0E\uFE0F\u200D★☆♪♫✨❤♥]/gu, '')
    .replace(/…+|\.{3,}/gu, '，')
    .replace(tokens, (match, ...captures: unknown[]) => {
      const { date, time, version, currency, money, gift, counter, range, resolution, value, unit,
        firstValue, firstUnit, lastValue, lastUnit } =
        captures.at(-1) as Record<string, string | undefined>
      if (date !== undefined) {
        const [year, month, day] = date.split(/[年月日/-]/u)
        const m = Number(month)
        const d = Number(day)
        const y = Number(year)
        const leapDay = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28
        const days = [31, leapDay, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        if (y === 0 || m < 1 || m > 12 || d < 1 || d > days[m - 1]) return match
        return readDigits(year) + '年' + readInteger(String(m)) + '月' + readInteger(String(d)) + '日'
      }
      if (time !== undefined) {
        const [hour, minute] = time.split(':')
        if (Number(hour) > 23 || Number(minute) > 59) return match
        const spokenHour = readInteger(String(Number(hour))) + '点'
        return minute === '00' ? spokenHour : spokenHour + readInteger(minute) + '分'
      }
      if (version !== undefined) return '版本' + version.split('.').map(readInteger).join('点')
      if (currency !== undefined) {
        const [first, last] = money!.split(rangeSeparator)
        const suffix = currency === '$' ? '美元' : '元'
        return last === undefined ? readNumber(first, suffix) : readNumber(first) + '到' + readNumber(last, suffix)
      }
      if (gift !== undefined) return counter === undefined ? '乘' + readInteger(gift) : readInteger(gift) + counter
      if (resolution !== undefined) return readDigits(resolution) + 'p'
      if (firstValue !== undefined) {
        return readNumber(firstValue, unitSuffix(firstUnit!.trim().toLowerCase())) + '到' +
          readNumber(lastValue!, unitSuffix(lastUnit!.trim().toLowerCase()))
      }

      const [first, last] = range === undefined ? [value!] : range.split(rangeSeparator)
      const unitKey = unit === undefined ? '' : unit.trim().toLowerCase()
      const suffix = unitSuffix(unitKey)
      const [offset, source] = captures.slice(-3, -1) as [number, string]
      const labelHyphen = first.startsWith('-') && !/^(?:%|db|℃|°c)$/u.test(unitKey) &&
        /\p{Script=Han}$/u.test(source.slice(Math.max(0, offset - 2), offset))
      const firstSuffix = last === undefined || suffix === '%' ? suffix : ''
      const spoken = labelHyphen ? '-' + readNumber(first.slice(1), firstSuffix) : readNumber(first, firstSuffix)
      return last === undefined ? spoken : spoken + '到' + readNumber(last, suffix)
    })
    .replace(/[~～]/gu, '')
    .replace(/[！!？?]{2,}/gu, marks => /[？?]/u.test(marks) ? '？' : '！')
    .replace(/\(\s*\)|（\s*）/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '')
    .replace(/[,，]{2,}/gu, '，')
    .replace(/[,，](?=[。！？!?；;])/gu, '')
    .replace(/^[\s，、,。！？!?；;：:]+|[\s，、,；;：:]+$/gu, '')
  return /[\p{L}\p{N}]/u.test(text) ? text : raw.trim()
}
