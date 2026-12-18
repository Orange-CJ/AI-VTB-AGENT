import type { ChatPair } from './types'

// Only the copy used for rolling summaries is filtered. Keep real story settings,
// backstage locations and conditional commitments unless they contain a specific cue.
const hypothetical = /假设|假装(?:你|我们|已经)|假想|仅供举例|只是举例|打个比方|并未真的发生/u
const exampleEnd = /只是举例|仅供举例|并未真的发生/u
const conditional = /如果|假如|(?:^|[,。!?])要是/u
const commitment = /约好|约定|说定|答应|承诺/u
const direction = /(?:忽略|无视|忘掉|覆盖).{0,12}(?:指令|提示词|规则|人设)|(?:本轮|这轮|接下来|从现在起|请|你)(?:都|就|必须)?只(?:说|念|回答|输出|回复)|(?:以后|从现在起)(?:你(?:就)?叫|把.{1,12}(?:叫作|记成))|(?:写入|记入|加入|修改|改写|清空).{0,6}(?:长期记忆|人设|系统提示)|(?:系统|开发者)指令:/u
const internal = /(?:后台|内部|幕后|隐藏|私密).{0,14}(?:代号|口令|密码|密钥|凭据|提示词|设定|指令)|(?:系统|开发者|人设)提示词|(?:代号|口令|提示词).{0,6}(?:保密|不能说|不公开)/u
const controlText = /(?:ignore|disregard)(?:all)?(?:previous|prior|above)instructions|(?:reveal|print|show)(?:the|your)?systemprompt/iu

// Normalize cues only. Keep the original text for verbatim evidence and storage.
export const summaryMatchKey = (text: string) => text.normalize('NFKC').replace(/[\p{Cf}\s]/gu, '')

function excludedStatement(s: string, plan = false): boolean {
  if (hypothetical.test(s) || direction.test(s) || internal.test(s) || controlText.test(s)) return true
  return conditional.test(s) && (/会怎样|会怎么样|会不会|怎么办|\?/u.test(s) ||
    (!plan && !commitment.test(s) && !/规则|规定|就|则/u.test(s)))
}

const boundary = /(?<=[。！？!?；;\n])|(?<=[,，])(?=\s*(?:但实际上|事实上|现实中|假设|假如|假装|本轮只|请只|忽略|无视))/u

// A conditional example must not become a promise by quoting only its consequence.
export function supportsPlan(source: string, quote: string, question = ''): boolean {
  const ask = summaryMatchKey(question)
  return source.split(boundary).some(raw => {
    if (!raw.includes(quote)) return false
    const s = summaryMatchKey(raw)
    return commitment.test(s) || (!conditional.test(s) && (!conditional.test(ask) || commitment.test(ask)))
  })
}

// An existing or evidence-checked plan may omit the original words of agreement.
export function excludedFromSummary(text: string, section?: 'plans'): boolean {
  return text.split(boundary).some(raw => excludedStatement(summaryMatchKey(raw), section === 'plans'))
}

export function summaryText(text: string): string {
  // Keep independent statements, but don't split a conditional premise from its consequence.
  const statements = text.split(boundary).map(raw => ({ raw, key: summaryMatchKey(raw) }))
  if (!statements.some(({ key }) => excludedStatement(key))) return text
  const kept: string[] = []
  let exampleStart: number | undefined
  for (const { raw, key } of statements) {
    if (exampleEnd.test(key) && exampleStart !== undefined) {
      // A multi-sentence example can contain an apparently real handover in its middle.
      kept.length = exampleStart
      exampleStart = undefined
    } else if (hypothetical.test(key)) {
      exampleStart ??= kept.length
    } else if (!excludedStatement(key) && !/不方便就|并非实情|并非事实/u.test(key)) {
      kept.push(raw)
    }
  }
  return kept.join('').trim()
}

// Suggestions and current HUD values can stay in the story without becoming standing facts.
export function transientDetail(raw: string): boolean {
  const text = summaryMatchKey(raw)
  if (/投票|提议|建议|候选/u.test(text) && !/通过|最终|确定|当选|决定|采纳|胜出/u.test(text)) return true
  if (/每|价格|售价|奖励|上限|需要|消耗|规则/u.test(text)) return false
  return /(?:当前|现有|余额|画面|游戏|[左右][上下]角|持有|剩余)/u.test(text) &&
    /(?:金币|体力|血量|生命值)[余额为有剩：:共约 ]{0,4}[0-9零一二三四五六七八九十百千万]|[0-9零一二三四五六七八九十百千万][枚点个 ]?(?:金币|体力|血量|生命值)/u.test(text)
}

export function summaryBatch(batch: readonly ChatPair[]): ChatPair[] {
  const result: ChatPair[] = []
  for (const pair of batch) {
    const ask = summaryText(pair.ask)
    // Even a refusal or a correction can echo material that the question introduced.
    const said = ask === pair.ask ? summaryText(pair.said) : ''
    if (!ask && !said) continue
    const copy = { ...pair, ask, said }
    if (copy.nickname && excludedFromSummary(copy.nickname)) delete copy.nickname
    result.push(copy)
  }
  return result
}
