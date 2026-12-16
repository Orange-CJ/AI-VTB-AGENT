const normalize = text => text.normalize('NFKC').toLowerCase().replace(/(?!\s)[\p{Cc}\p{Cf}]/gu, '')
  .replace(/[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}、,.!?:;。~…—"']+/gu, ' ').trim()
  .replace(/(?<=[\p{Script=Han}]) | (?=[\p{Script=Han}])/gu, '')
const word = char => /[a-z0-9_]/u.test(char ?? '')

// Build once, then walk the input left to right. Each position keeps the longest eligible title or alias.
export function buildLookup(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('词库必须是非空数组')
  const root = new Map()
  const titles = new Map()
  function insert(key, entry, alias, index) {
    let node = root
    for (const char of key) {
      if (!node.has(char)) node.set(char, new Map())
      node = node.get(char)
    }
    const previous = node.get('')
    if (previous && previous.entry !== entry)
      throw new Error('词条名或别名冲突，序号 ' + (previous.index + 1) + ' 和 ' + (index + 1))
    node.set('', { entry, alias, index })
  }
  for (const [i, entry] of entries.entries()) {
    if (!entry || ![entry.title, entry.meaning, entry.example].every(s => typeof s === 'string' && s.trim()) ||
        (entry.matchTitle !== undefined && typeof entry.matchTitle !== 'boolean') ||
        !Array.isArray(entry.aliases) || !entry.aliases.length || entry.title.length > 32 ||
        entry.meaning.length > 100 || entry.example.length > 100)
      throw new Error('词条格式错误，序号 ' + (i + 1))
    const title = normalize(entry.title)
    if (!title || titles.has(title)) throw new Error('词条名为空或重复，序号 ' + (i + 1))
    titles.set(title, entry)
    insert(title, entry, false, i)
    for (const alias of entry.aliases) {
      const key = typeof alias === 'string' ? normalize(alias) : ''
      if (entry.matchTitle === false && key === title) throw new Error('别名与禁用的标题冲突，序号 ' + (i + 1))
      if (key.length < 2 || key.length > 64) throw new Error('别名长度错误，序号 ' + (i + 1))
      insert(key, entry, true, i)
    }
  }
  return (query, explicit = false) => {
    const key = normalize(query)
    const exact = titles.get(key)
    if (exact && (explicit || exact.matchTitle !== false)) return [exact]
    const chars = Array.from(key)
    const hits = new Set()
    for (let i = 0; i < chars.length && hits.size < 2; i++) {
      if (word(chars[i - 1]) && word(chars[i])) continue
      let node = root
      let best, end
      for (let j = i; j < chars.length; j++) {
        node = node.get(chars[j])
        if (!node) break
        const match = node.get('')
        if (match && (match.alias || explicit) && !(word(chars[j]) && word(chars[j + 1]))) {
          best = match.entry
          end = j
        }
      }
      if (best) {
        hits.add(best)
        i = end
      }
    }
    return [...hits]
  }
}
