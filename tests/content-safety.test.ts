import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../server/config'
import { compactForSafety, ContentSafetyFilter } from '../server/ContentSafety'

test('ContentSafetyFilter detects obfuscated variants and holds minimal streaming lookahead', () => {
  const empty = new ContentSafetyFilter([])
  assert.equal(empty.active, false)
  assert.deepEqual(empty.splitSafePrefix('正常说话内容', false), {
    safe: '正常说话内容',
    hold: '',
    matched: null,
  })

  const filter = new ContentSafetyFilter(['违禁词', 'BadWord'])
  assert.equal(filter.active, true)
  assert.equal(filter.match('这是正常语句'), null)
  assert.equal(filter.match('小心违 禁·词\u200b混入'), '违禁词')
  assert.equal(filter.match('全角ＢＡＤ_ｗｏｒｄ测试'), 'badword')

  const s1 = filter.splitSafePrefix('你好呀违', false)
  assert.equal(s1.matched, null)
  assert.equal(s1.safe, '')
  const s2 = filter.splitSafePrefix(s1.hold + '禁词哈哈', false)
  assert.equal(s2.matched, '违禁词')

  // P1-1: Long separator runs (>128 chars) must not cause lookahead to drop trailing prefix chars
  const longSep1 = filter.splitSafePrefix('正常前缀违' + '·'.repeat(260), false)
  assert.equal(longSep1.matched, null)
  assert.equal(longSep1.safe.includes('违'), false)
  const longSep2 = filter.splitSafePrefix(longSep1.hold + '禁词', false)
  assert.equal(longSep2.matched, '违禁词')

  // P1-1: Split combining marks / voiced katakana marks across chunk boundaries
  const accentFilter = new ContentSafetyFilter(['café', 'é', 'ガ'])
  const ac1 = accentFilter.splitSafePrefix('say cafe', false)
  assert.equal(ac1.matched, null)
  assert.equal(ac1.safe, 'say ')
  const ac2 = accentFilter.splitSafePrefix(ac1.hold + '\u0301 please', false)
  assert.equal(ac2.matched, 'café')

  const singleAccent = new ContentSafetyFilter(['é'])
  const sa1 = singleAccent.splitSafePrefix('hi e', false)
  assert.equal(sa1.safe, 'hi ')
  assert.equal(singleAccent.splitSafePrefix(sa1.hold + '\u0301', false).matched, 'é')

  const kanaFilter = new ContentSafetyFilter(['ガ'])
  const ka1 = kanaFilter.splitSafePrefix('testｶ', false)
  assert.equal(ka1.safe, 'test')
  assert.equal(kanaFilter.splitSafePrefix(ka1.hold + 'ﾞ', false).matched, 'ガ')
})

test('ContentSafetyFilter never joins words across sentence and clause boundaries', () => {
  const filter = new ContentSafetyFilter(['日本'])
  for (const boundary of ['。', '.', '！', '？', '!', '?', '，', ',', '；', ';', '\n', '\r\n', '\u2028']) {
    const left = '祝你生日' + boundary
    const right = '本来想给你唱首歌的'
    assert.equal(filter.match(left + right), null)
    const first = filter.splitSafePrefix('祝你生日', false)
    const next = filter.splitSafePrefix(first.hold + boundary, false)
    assert.equal(first.safe + next.safe, left)
    assert.equal(next.hold, '')
    assert.deepEqual(filter.splitSafePrefix(next.hold + right, true), { safe: right, hold: '', matched: null })
  }
  assert.equal(filter.match('日·本，晚安'), '日本')
  const first = filter.splitSafePrefix('祝你生日。日\u200b-', false)
  assert.equal(first.safe, '祝你生日。')
  assert.equal(filter.splitSafePrefix(first.hold + ' 本', true).matched, '日本')
})

test('ContentSafetyFilter preserves punctuation explicitly present in blocked words', () => {
  const filter = new ContentSafetyFilter(['日本', 'example.com', '测试，词', 'abc:def'])
  assert.equal(filter.match('祝你生日。本来想给你唱首歌的'), null)
  assert.equal(filter.match('example。com'), null)
  assert.equal(filter.splitSafePrefix('祝你生日。', false).hold, '')
  for (const [text, expected] of [
    ['example.com', 'example.com'], ['ＥＸＡＭＰＬＥ．c\u200bom', 'example.com'],
    ['测试，词', '测试,词'], ['abc：def', 'abc:def'],
  ]) {
    assert.equal(filter.match(text), expected)
    let hold = ''
    const chars = Array.from(text)
    for (const [i, ch] of chars.entries()) {
      const step = filter.splitSafePrefix(hold + ch, false)
      assert.equal(step.safe, '')
      assert.equal(step.matched, i === chars.length - 1 ? expected : null)
      hold = step.hold
    }
  }
})

test('ContentSafetyFilter folds Unicode separators and leftover combining marks across chunk boundaries', () => {
  const filter = new ContentSafetyFilter(['违禁词', 'café', 'ガ', '각'])
  for (const text of ['违#禁@词', '违「禁」・词', '违🫠禁👩‍💻词', '违\u0301禁\u0301词', '违+={禁}$%&词', '违<禁>词']) {
    assert.equal(filter.match(text), '违禁词')
    for (let i = 1; i < text.length; i++) {
      const first = filter.splitSafePrefix('前面的安全文字' + text.slice(0, i), false)
      assert.equal(first.matched, null)
      assert.equal(first.safe.includes('违'), false)
      assert.equal(filter.splitSafePrefix(first.hold + text.slice(i), false).matched, '违禁词')
    }
  }
  const safe = '周末去 cafe @ カフェ・看展「🫠」'
  const first = filter.splitSafePrefix(safe, false)
  assert.equal(first.matched, null)
  assert.ok(first.safe.length > 0)
  assert.deepEqual(filter.splitSafePrefix(first.hold, true), { safe: first.hold, hold: '', matched: null })
  assert.equal(first.safe + first.hold, safe)
  const hangul = filter.splitSafePrefix('앞부분ᄀ\u0301ᅡ', false)
  assert.equal(filter.splitSafePrefix(hangul.hold + 'ᆨ', true).matched, '각')
  assert.equal(compactForSafety('İ'), 'i')
  assert.equal(compactForSafety(compactForSafety('İ')), compactForSafety('İ'))
  const latinFilter = new ContentSafetyFilter(['istanbul', 'spam'])
  assert.equal(latinFilter.match('İstanbul'), 'istanbul')
  assert.equal(latinFilter.match('s\u00b4pam'), 'spam')
  assert.equal(latinFilter.match('s\u00a8pam'), 'spam')
})

test('loadConfig loads external blockedWordsFile and validates blockedReply and idleTalkIntervalSec', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cfg-safety-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const wordsPath = join(dir, 'words.txt')
  await writeFile(wordsPath, '# comment\n敏感词A\n\n敏感词B\n', 'utf8')
  const configPath = join(dir, 'config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      blockedWords: ['内联词'],
      blockedWordsFile: wordsPath,
      blockedReply: '这个不能说哦。',
      idleTalkIntervalSec: 90,
      idleTopics: ['', '  ', ' 今天天气 '],
    }),
    'utf8'
  )
  const loaded = await loadConfig(configPath)
  assert.deepEqual(loaded.blockedWords, ['内联词', '敏感词A', '敏感词B'])
  assert.equal(loaded.blockedReply, '这个不能说哦。')
  assert.equal(loaded.idleTalkIntervalSec, 90)
  assert.deepEqual(loaded.idleTopics, ['今天天气'])

  await writeFile(configPath, JSON.stringify({ idleTalkIntervalSec: 10 }), 'utf8')
  await assert.rejects(loadConfig(configPath), /idleTalkIntervalSec/u)

  // P2-1: Non-empty blockedWordsFile pointing to a missing file must fail fast
  await writeFile(
    configPath,
    JSON.stringify({ blockedWordsFile: join(dir, 'missing-words.txt') }),
    'utf8'
  )
  await assert.rejects(loadConfig(configPath), /blockedWordsFile/u)

  // Empty blockedWordsFile skips external file loading cleanly
  await writeFile(configPath, JSON.stringify({ blockedWordsFile: '   ' }), 'utf8')
  const emptyFileCfg = await loadConfig(configPath)
  assert.deepEqual(emptyFileCfg.blockedWords, [])
})
