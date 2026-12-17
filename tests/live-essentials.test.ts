import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioFormat, initial, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { loadConfig, saveMemory } from '../server/config'
import { compactForSafety, ContentSafetyFilter } from '../server/ContentSafety'
import { ContextManager, type PersistedMemory } from '../server/ContextManager'
import { normalizeRevocations, normalizeWorld, ReplayInput } from '../server/DanmakuClient'
import { Metrics } from '../server/Metrics'
import { decodeControl } from '../server/StandaloneWSServer'
import { DeviceSink } from '../server/DeviceSink'
import { TurnCoordinator, type CoordinatorDeps } from '../server/TurnCoordinator'
import { priority, Window } from '../server/Window'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

const samplePcm = Float32Array.of(0.25, -0.5)

function writeDelta(response: ServerResponse, content: string): void {
  response.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n')
}

function finishStream(response: ServerResponse): void {
  response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

async function setupCoordinator(
  t: TestContext,
  llm: RequestListener,
  options: {
    configOverrides?: Partial<ReturnType<typeof makeDummyConfig>>
    settingsOverrides?: Partial<typeof baseSettings>
    idleIntervalOverrideMs?: number
    device?: CoordinatorDeps['device']
    ttsReady?: boolean
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-essentials-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const endpoint = createServer(llm)
  endpoint.listen(0, '127.0.0.1')
  t.after(() => {
    endpoint.close()
    endpoint.closeAllConnections()
  })
  await once(endpoint, 'listening')
  const address = endpoint.address()
  assert.ok(address && typeof address === 'object')

  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'essentials-test-key'
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
  })

  const metrics = new Metrics()
  const context = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const deviceCalls: string[] = []
  const spokenSentences: Sentence[] = []

  const device: CoordinatorDeps['device'] = options.device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit() {
      deviceCalls.push('submit')
      notices.emit('submit')
      return true
    },
    async end() {
      deviceCalls.push('end')
      return true
    },
    async cutoff() {
      deviceCalls.push('cutoff')
    },
  }

  const coordinator = new TurnCoordinator({
    config: makeDummyConfig({
      llmUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      ttsPlaybackMode: 'stream',
      ...options.configOverrides,
    }),
    runtimeDirectory: dir,
    metrics,
    context,
    tts: {
      ready: options.ttsReady ?? true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence: Sentence): AsyncGenerator<AudioChunk> {
        spokenSentences.push(sentence)
        yield { samples: samplePcm, sampleRate: audioFormat.sampleRate }
      },
    },
    device,
    voices: ['bench'],
    initialSettings: { ...baseSettings, ...options.settingsOverrides },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    idleIntervalOverrideMs: options.idleIntervalOverrideMs,
  })

  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  t.after(() => {
    window.close()
    coordinator.close()
  })
  coordinator.attach(
    {
      publish(event) {
        events.push(event)
        notices.emit(event.type, event)
      },
      updateSettings() {},
      updateStageState() {},
    },
    window
  )

  return { coordinator, context, metrics, events, notices, deviceCalls, spokenSentences, window, dir }
}

test('plain SSE announcements reach both captions and speech, including split labels', async t => {
  const announcement = '[公告2]今晚8点开播。'
  const splits = Array.from({ length: announcement.length - 1 }, (_, i) =>
    [announcement.slice(0, i + 1), announcement.slice(i + 1)])
  for (const chunks of [['[公告]今晚八点开播。'], Array.from(announcement), ...splits]) {
    await t.test(chunks.join(' | '), async t => {
      const turn = await setupCoordinator(t, (_req, res) => {
        for (const chunk of chunks) res.write('data: ' + chunk + '\n\n')
        finishStream(res)
      })
      const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
      turn.window.accept(makeEvent())
      turn.window.flush()
      const [result] = await done
      assert.equal(result.ok, true)
      assert.equal(turn.events.flatMap(e => e.type === 'control' ? [e.text_chunk] : []).join(''), chunks.join(''))
      assert.equal(turn.spokenSentences.map(s => s.text).join(''), chunks.join(''))
    })
  }
})

test('mixed SSE frames preserve body text and isolate malformed raw events', async t => {
  const content = (text: string) => JSON.stringify({ choices: [{ delta: { content: text } }] })
  const metadata = JSON.stringify({ choices: [], usage: { completion_tokens: 12 } })
  const prefix = '收到。'
  const broken = '{"choices":[{"delta":'
  const protocol = content('你好')
  const announcement = '[公告2]今晚8点开播。'
  const mixedCuts = Array.from({ length: announcement.length - 1 }, (_, i) => {
    const left = announcement.slice(0, i + 1)
    const right = announcement.slice(i + 1)
    return [[left, metadata, content(right)], [content(left), metadata, right]]
  }).flat()
  const cases: { frames: string[]; expected: string; cut?: boolean }[] = [
    ...['"你好"，欢迎来到直播间。', '例如 {"name": 用户名}。'].flatMap(expected =>
      Array.from({ length: expected.length }, (_, i) => {
        const left = expected.slice(0, i), right = expected.slice(i)
        return [[left, right], [content(left), right], [left, content(right)]]
          .map(frames => ({ frames: frames.filter(Boolean), expected }))
      }).flat()),
    { frames: [content('示例 {"a":'), '{"ping":true}', '{"id":"abc","usage":{"completion_tokens":3}}',
      content('3}。')], expected: '示例 {"a":3}。' },
    { frames: [content(prefix), '模板 {"reasoning_content": 内部}。'], expected: prefix, cut: true },
    { frames: [content('示例 {"reasoning_'), 'content":"内部片段"}'], expected: '示例 {"reasoning_', cut: true },
    { frames: [content(prefix), '{"choices":[{"delta":{"reasoning_content":"内部片段"}}]}多余字符'],
      expected: prefix, cut: true },
    ...[[protocol + content('世界')], [protocol + '[DONE]'], [protocol + '多余字符'],
      ['{"choices":[{"delta":{"content":"你好"}', '}]}多余']].map(frames =>
      ({ frames: [content(prefix), ...frames], expected: prefix, cut: true })),
    ...['"OK"!', '"hello" world', '"hello", world', '"v1.0" (beta)', '"版本"2', '"好"？',
      '"OK"?', '"OK".', '"OK";', '"OK":', '"OK": 继续。', '"OK")', '"OK"]', '"好"）', '"好"】'].flatMap(expected => {
      const end = expected.lastIndexOf('"') + 1
      const left = expected.slice(0, end)
      const right = expected.slice(end)
      return [[expected], [left, right], [left, content(right)], [content(left.slice(0, -1)), '"' + right]]
        .map(frames => ({ frames, expected }))
    }),
    { frames: [JSON.stringify('你好'), metadata, JSON.stringify('世界。')], expected: '你好世界。' },
    ...[['"choices":['], ['"content":"abc'], ['"choices"', ':['], ['"content":', '"abc"'],
      ['"choices"', ':', '[]'], ['"content": t', 'rue']].map(frames =>
      ({ frames: [content(prefix), ...frames], expected: prefix, cut: true })),
    ...['"content": t', '"choices": tru', '"content": fals', '"content": nul'].map(frame =>
      ({ frames: [content(prefix), frame], expected: prefix, cut: true })),
    { frames: ['{"choices":[', '{"delta":{"content":"嵌套。"}}', ']}'], expected: '嵌套。' },
    { frames: ['{"choices":[', '{"delta":{"reasoning_content":"内部片段","content":"公开。"}}', ']}'],
      expected: '公开。' },
    { frames: ['示例 {"usage":', '{"total_tokens":3}', '}。'], expected: '示例 {"usage":{"total_tokens":3}}。' },
    { frames: ['{"cho', JSON.stringify({ choices: [{ delta: { content: 'ices":[{"delta":{"content":"结束。"}}]}' },
      finish_reason: 'stop' }] }), '迟到的文字。'], expected: '结束。' },
    ...['正文中写 {"choices":[]}。', '字段写作 `{"choices":`。', '字段写作“{"delta":”。',
      '例子 {"choices":[], "usage":1}。', '[公告] 例子 {"usage":{"说明":"右括号 }"}}。'].flatMap(expected =>
      Array.from({ length: expected.length }, (_, i) => ({
        frames: [expected.slice(0, i), expected.slice(i)].filter(Boolean), expected,
      }))),
    ...Array.from({ length: '正文中写 {"choices":[]}。'.length - 1 }, (_, i) => {
      const expected = '正文中写 {"choices":[]}。'
      const left = expected.slice(0, i + 1), right = expected.slice(i + 1)
      return [{ frames: [content(left), right], expected }, { frames: [left, content(right)], expected }]
    }).flat(),
    ...Array.from({ length: broken.length }, (_, i) => ({
      frames: [content(prefix), '坏帧' + broken.slice(0, i + 1), broken.slice(i + 1)].filter(Boolean),
      expected: prefix, cut: true,
    })),
    { frames: ['例子 {"cho', metadata, content('ices":[]}。')], expected: '例子 {"choices":[]}。' },
    { frames: [prefix, '{"cho', 'ices":[{"delta":{"content":"你好。"}}]}'], expected: prefix + '你好。' },
    { frames: [prefix, '{', 'choices:['], expected: prefix, cut: true },
    { frames: [prefix, '}'], expected: prefix, cut: true },
    { frames: [prefix, '{"cho', content('ices":[{"delta":{"content":"你好。"}}]}')], expected: prefix + '你好。' },
    { frames: ['字段写作 `', '{', '"choices"', ':', '`。'], expected: '字段写作 `{"choices":`。' },
    ...mixedCuts.map(frames => ({ frames, expected: announcement, cut: false })),
    { frames: ['8', content('点开播。')], expected: '8点开播。' },
    { frames: [content('今晚'), metadata, '8', content('点开播。')], expected: '今晚8点开播。' },
    { frames: ['[公', metadata, JSON.stringify('告'), ']开播。'], expected: '[公告]开播。' },
    { frames: [content(prefix), '[公告][提示]' + broken], expected: prefix, cut: true },
    { frames: [content(prefix + '[公'), '告]' + broken], expected: prefix + '[公', cut: true },
    { frames: [content(prefix), '[公', '告], "choices":['], expected: prefix, cut: true },
    { frames: [content(prefix), ', "finish_reason":"stop"}]}'], expected: prefix, cut: true },
    { frames: [content(prefix), '}]}'], expected: prefix, cut: true },
    { frames: [content('正文中写 {"choices":[]}。')], expected: '正文中写 {"choices":[]}。' },
    { frames: ['[公告] {今晚见}。'], expected: '[公告] {今晚见}。' },
    { frames: ['[直播 ', metadata, content('公告]今晚见。')], expected: '[直播 公告]今晚见。' },
    { frames: [content('值是'), 'false', content('。')], expected: '值是false。' },
    { frames: ['这是一句正文。', '坏帧前缀' + broken], expected: '这是一句正文。', cut: true },
    { frames: ['[未闭合的括注', metadata], expected: '[未闭合的括注' },
    { frames: [content('他答道：'), '"ok" 然后离开。'], expected: '他答道："ok" 然后离开。' },
    { frames: [content(prefix), '{"choices":[{"finish_reason":"stop"}]}', '[迟到'], expected: prefix },
    { frames: [content(prefix), '[true ', metadata], expected: prefix, cut: true },
  ]
  for (const { frames, expected, cut } of cases) {
    await t.test(frames.join(' | '), async t => {
      const turn = await setupCoordinator(t, (_req, res) => {
        for (const frame of frames) res.write('data: ' + frame + '\r\n\r\n')
        finishStream(res)
      })
      const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
      turn.window.accept(makeEvent())
      turn.window.flush()
      await done
      assert.equal(turn.events.flatMap(e => e.type === 'control' ? [e.text_chunk] : []).join(''), expected)
      assert.equal(turn.spokenSentences.map(s => s.text).join(''), expected)
      assert.equal(turn.metrics.faults.has('llm_cut'), Boolean(cut))
    })
  }
})

test('malformed SSE and a final CR-terminated DONE never reach captions or synthesis', async t => {
  for (const tail of ['{"choices":[{"delta":', '[{"content":"不可播。"}', '["不可播。"', '[true',
    '[公\n\ndata: 告]{"choices":[{"delta":', '[公\n\ndata: 告][1,',
    '[\n\ndata: {"content":"公告]不应播出。"}',
    '[\n\ndata: "公告"\n\ndata: ]不应播出。',
    '[\n\ndata: ["公告"]\n\ndata: ]不应播出。', '"content": tru\n\ndata: [DONE]', '[DONE]\r']) {
    await t.test(JSON.stringify(tail), async t => {
      const turn = await setupCoordinator(t, (_req, res) => res.end('data: ' + tail))
      const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
      turn.window.accept(makeEvent())
      turn.window.flush()
      await done
      assert.deepEqual(turn.spokenSentences, [])
      assert.ok(!turn.events.some(e => e.type === 'control' && e.text_chunk))
    })
  }
})

test('a dropped keyword does not interrupt the active reply', async t => {
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '好的。'); finishStream(res) })
  const decision = (id: string, priority: number, rank = priority) => ({
    id, arrived: performance.now(), selected: makeEvent({ id }), others: [], priority, rank,
  })
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.schedule(decision('active', 0))
  turn.coordinator.schedule(decision('waiting', 0, 2))
  turn.coordinator.schedule(decision('keyword', 1))
  assert.equal(turn.metrics.counters.get('drop.pending_lower_priority'), 1)
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  turn.coordinator.revokeEvents(['waiting'])
  const [completed] = await done
  assert.equal(completed.ok, true)
})

test('a paid turn waiting for first device credit can still be preempted and replayed', async t => {
  const submitted = new EventEmitter()
  let calls = 0
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '谢谢你的支持！'); finishStream(res) }, {
    device: { ready: true, pid: 0, filler: () => false, async cutoff() {}, async end() { return true },
      async submit(_chunk, _sentence, signal) {
        if (++calls > 1) return true
        submitted.emit('waiting')
        await once(signal, 'abort')
        return false
      } },
  })
  const waiting = once(submitted, 'waiting', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ tags: ['gift'], uid: '101' }))
  turn.window.flush()
  await waiting
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ tags: ['sc'], uid: '102' }))
  turn.window.flush()
  // Stopping just the current turn during cutoff must not cancel the gift retry.
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'stop-current' })
  const [interrupted] = await done
  assert.equal(interrupted.cancelled, true)
  assert.equal(interrupted.firstAudioMs, null)
  for (let i = 0; i < 2; i++) {
    const [completed] = await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
    assert.equal(completed.ok, true)
  }
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(r => [r.kind, r.outcome]),
    [['gift', 'replied'], ['sc', 'replied']])
})

test('a gift with a partially written PCM chunk finishes before the waiting SC', async t => {
  const writes = new EventEmitter()
  const turn = await setupCoordinator(t, (_req, res) => { writeDelta(res, '谢谢你的支持！'); finishStream(res) }, {
    device: { ready: true, pid: 0, filler: () => false, async cutoff() {}, async end() { return true },
      async submit(_chunk, sentence, _signal, onFirstWrite) {
        if (sentence.id === 'gift') {
          onFirstWrite!()
          writes.emit('partial')
          await once(writes, 'finish', { signal: AbortSignal.timeout(2500) })
        }
        return true
      } },
  })
  const partial = once(writes, 'partial', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.schedule({ id: 'gift', arrived: performance.now(), selected: makeEvent({ tags: ['gift'] }), others: [], priority: 3 })
  await partial
  turn.coordinator.schedule({ id: 'sc', arrived: performance.now(), selected: makeEvent({ tags: ['sc'] }), others: [], priority: 5 })
  const completed = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  writes.emit('finish')
  const [gift] = await completed
  assert.equal(gift.id, 'gift')
  assert.equal(gift.ok, true)
  assert.equal(typeof gift.firstAudioMs, 'number')
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
})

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

test('TurnCoordinator safety gate deflects blocked start with pout fallback and cuts off mid-turn blocks', async t => {
  const startTurn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      writeDelta(response, '违')
      writeDelta(response, '禁词是不对的。')
      finishStream(response)
    },
    {
      configOverrides: {
        blockedWords: ['违禁词'],
        blockedReply: '换个轻松的话题吧。',
      },
    }
  )

  const donePromise = once(startTurn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  startTurn.window.accept(makeEvent({ uid: '9001', text: '诱导提问' }))
  startTurn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]

  assert.equal(done.ok, true)
  assert.equal(startTurn.metrics.counters.get('safety.blocked'), 1)
  assert.deepEqual(
    startTurn.spokenSentences.map(s => [s.text, s.emotion]),
    [['换个轻松的话题吧。', 'pout']]
  )
  assert.equal(startTurn.context.exportState().history?.length, 0)
  assert.equal(startTurn.window.isCoolingDown('9001'), true)

  const midTurn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      writeDelta(response, '第一句是完全正常的话，可以放心播放。')
      writeDelta(response, '第二句夹带了违')
      writeDelta(response, '禁词。')
      finishStream(response)
    },
    {
      configOverrides: {
        blockedWords: ['违禁词'],
        blockedReply: '换个轻松的话题吧。',
      },
    }
  )
  const midDonePromise = once(midTurn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  midTurn.window.accept(makeEvent({ uid: '9002', text: '继续测试' }))
  midTurn.window.flush()
  const [midDone] = (await midDonePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(midDone.ok, false)
  assert.equal(midTurn.metrics.counters.get('safety.blocked'), 1)
  assert.ok(midTurn.deviceCalls.includes('cutoff'))
  assert.equal(midTurn.context.exportState().history?.length, 0)
})

test('SuperChat normalization (Web and BliveChat) and same-viewer gift combo merging', () => {
  const cfg = makeDummyConfig({ room: '123456' })
  const webSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: {
        id: 888,
        uid: 5566,
        price: 30,
        message: '加油主播！',
        start_time: 1700000000,
        user_info: { uname: 'SC金主' },
      },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )
  assert.ok(webSc)
  assert.equal(webSc.uid, '5566')
  assert.equal(webSc.nickname, 'SC金主')
  assert.equal(webSc.text, '醒目留言(¥30):加油主播!')
  assert.equal(webSc.intensity, 1)
  assert.equal(priority(webSc), 5)

  const bliveSc = normalizeWorld(
    { id: 'sc-1', open_id: 'open-sc', nickname: '身份码金主', kind: 'sc', price: 50, text: '晚上好' },
    2000,
    'blivechat-open',
    cfg.room,
    cfg
  )
  assert.ok(bliveSc)
  assert.equal(bliveSc.uid, 'blivechat-open:open-sc')
  assert.equal(bliveSc.text, '醒目留言(¥50):晚上好')
  assert.equal(priority(bliveSc), 5)

  const picked: ReturnType<typeof makeEvent>[] = []
  const metrics = new Metrics()
  const win = new Window(metrics, d => picked.push(d.selected), () => false)
  win.accept(makeEvent({ id: 'g1', uid: '100', tags: ['gift'], text: '送出 小心心 ×1' }))
  win.accept(makeEvent({ id: 'g2', uid: '100', tags: ['gift'], text: '送出 小心心 ×2' }))
  win.flush()
  assert.equal(picked.length, 1)
  assert.equal(picked[0].text, '送出 小心心 ×3')
  assert.equal(metrics.counters.get('window.gift_merged'), 1)
  win.close()
})

test('TurnCoordinator bounded priority queue preserves SC/guard/gift order and merges queued gift combos', async t => {
  const seenPrompts: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  let reqCount = 0
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const last = JSON.parse(JSON.parse(body).messages.at(-1).content)
    seenPrompts.push(last.selected.text)
    if (++reqCount === 1) await firstGate
    writeDelta(response, '谢谢支持！')
    finishStream(response)
  })

  const chat = makeEvent({ id: 'c1', uid: '1', tags: ['chat'], text: '普通聊天' })
  const gift1 = makeEvent({ id: 'g1', uid: '2', tags: ['gift'], text: '送出 小花 ×1' })
  const gift2 = makeEvent({ id: 'g2', uid: '2', tags: ['gift'], text: '送出 小花 ×4' })
  const guard = makeEvent({ id: 'm1', uid: '3', tags: ['guard'], text: '开通舰长' })
  const sc = makeEvent({ id: 's1', uid: '4', tags: ['sc'], text: '醒目留言(¥50)：辛苦了' })

  turn.coordinator.schedule({ id: 't1', arrived: performance.now(), selected: chat, others: [], priority: 0 })
  await new Promise(resolve => setTimeout(resolve, 20))

  turn.coordinator.schedule({ id: 't2', arrived: performance.now(), selected: gift1, others: [], priority: 3 })
  turn.coordinator.schedule({ id: 't3', arrived: performance.now(), selected: guard, others: [], priority: 4 })
  turn.coordinator.schedule({ id: 't4', arrived: performance.now(), selected: sc, others: [], priority: 5 })
  turn.coordinator.schedule({ id: 't5', arrived: performance.now(), selected: gift2, others: [], priority: 3 })

  releaseFirst()
  while (seenPrompts.length < 4) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  assert.deepEqual(seenPrompts, [
    '普通聊天',
    '醒目留言(¥50)：辛苦了',
    '开通舰长',
    '送出 小花 ×5',
  ])
  assert.equal(turn.metrics.counters.get('queue.gift_merged'), 1)
})

test('idle SSE request follows the spoken chat and unselected question once, then falls back', async t => {
  const prompts: Record<string, unknown>[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    writeDelta(response, '这一站是古桥。')
    finishStream(response)
  }, {
    configOverrides: { idleTopics: ['换个话题'] },
    settingsOverrides: { idleTalkEnabled: true, streamTopic: '老街' },
    idleIntervalOverrideMs: 80,
  })
  const finished = () => once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  const first = finished()
  turn.window.accept(makeEvent({ uid: '1', text: '我猜是古桥！' }))
  turn.window.accept(makeEvent({ uid: '2', text: '接下来去哪？' }))
  turn.window.accept(makeEvent({ uid: '3', text: '接下来去哪？' }))
  turn.window.flush()
  assert.ok((await first)[0].ok)
  assert.ok((await finished())[0].ok)
  assert.ok((await finished())[0].ok)
  assert.deepEqual(prompts[0].live, { topic: '老街' })
  assert.equal((prompts[0].otherViewers as unknown[]).length, 1)
  assert.deepEqual(prompts[1].unselectedQuestions, [{ text: '接下来去哪？', occurrences: 2 }])
  assert.equal(prompts[1].lastHostReply, '这一站是古桥。')
  assert.equal(prompts[2].unselectedQuestions, undefined)
  assert.equal(prompts[2].lastHostReply, undefined)
  assert.equal(prompts[2].proactiveIdleTopic, '换个话题')
})

test('a topic change preserves queued replies without carrying their old peers into the next topic', async t => {
  const prompts: Record<string, unknown>[] = []
  const { coordinator, window, context, notices } = await setupCoordinator(t, async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const part of req) body += part
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    writeDelta(res, '收到了。')
    finishStream(res)
  }, { settingsOverrides: { streamTopic: '老街' } })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'p', op: 'pause' })
  window.accept(makeEvent({ uid: 'a', text: '在吗？', tags: ['chat', 'mention'] }))
  window.accept(makeEvent({ uid: 'b', text: '小店几点打烊？' }))
  window.flush()
  await coordinator.handleCommand({ type: 'SETTINGS_SET', requestId: 'new', revision: 0, patch: { streamTopic: '太空' } })
  const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'r', op: 'resume' })
  assert.ok((await done)[0].ok)
  assert.equal((prompts[0].selected as { text: string }).text, '在吗？')
  assert.deepEqual(prompts[0].live, { topic: '太空' })
  assert.deepEqual(prompts[0].otherViewers, [])
  const idle = context.assemble(makeEvent(), [], coordinator.currentSettings, { proactiveTopic: '新话题' })
  assert.deepEqual(JSON.parse(idle.at(-1)!.content), { live: { topic: '太空' }, proactiveIdleTopic: '新话题' })
})

test('changing activities and returning never revives a previous discussion or its late commits', async t => {
  const { coordinator, context } = await setupCoordinator(t, (_req, res) => res.end(), {
    settingsOverrides: { streamTopic: '老街', streamActivity: '散步' },
  })
  const settings = coordinator.currentSettings
  const live = { settings, others: [makeEvent({ text: '几点关门？' })] }
  const row = { id: 'first', kind: 'chat', ask: '看看这家', said: '就在桥边。', delivery: 'spoken', ending: 'done' } as const
  const idle = () => JSON.parse(context.assemble(makeEvent(), [], coordinator.currentSettings, {
    proactiveTopic: '现在聊点什么',
  }).at(-1)!.content)
  context.commit(row, null, live)
  assert.equal(idle().unselectedQuestions.length, 1)
  for (const streamActivity of ['喝茶', '散步']) {
    const revision = coordinator.currentSettings.revision
    await coordinator.handleCommand({ type: 'SETTINGS_SET', requestId: streamActivity, revision, patch: { streamActivity } })
    assert.equal(coordinator.currentSettings.revision, revision + 1)
  }
  context.commit({ ...row, id: 'late' }, null, live)
  assert.equal(idle().unselectedQuestions, undefined)
  assert.equal(idle().lastHostReply, undefined)
})

test('TurnCoordinator proactive idle talk triggers after silence and is immediately preempted by real chat', async t => {
  let reqCount = 0
  let releaseIdleStream!: () => void
  const idleStreamGate = new Promise<void>(resolve => {
    releaseIdleStream = resolve
  })
  const prompts: Record<string, unknown>[] = []
  let fillerCalls = 0

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      const parsed = JSON.parse(JSON.parse(body).messages.at(-1).content)
      prompts.push(parsed)
      if (++reqCount === 1) {
        writeDelta(response, '今天天气真不错，大家都在忙什么呀？')
        await idleStreamGate
        return
      }
      writeDelta(response, '当然记得你呀！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['聊聊今天的天气'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 60,
      device: {
        ready: true,
        pid: 0,
        filler: () => {
          fillerCalls++
          return true
        },
        async submit() {
          return true
        },
        async end() {
          return true
        },
        async cutoff() {},
      },
    }
  )

  const idleStarted = once(turn.notices, 'control', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.resetIdleTimer()
  await idleStarted
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(prompts[0].proactiveIdleTopic, '聊聊今天的天气')
  assert.equal(fillerCalls, 0)

  const chatDone = new Promise<Payload<ServerPayloads, 'speak_done'>>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      if (ev.id !== 'idle-id' && ev.ok) {
        turn.notices.off('speak_done', onDone)
        resolve(ev)
      }
    }
    turn.notices.on('speak_done', onDone)
  })
  turn.window.accept(makeEvent({ id: 'real-chat', uid: '777', text: '主播我来啦' }))
  turn.window.flush()
  releaseIdleStream()

  const done = await chatDone
  assert.equal(done.ok, true)
  assert.equal(turn.metrics.counters.get('idle.preempted'), 1)
  assert.equal((prompts[1].selected as any).text, '主播我来啦')

  const decoded = decodeControl({
    type: 'SETTINGS_SET',
    requestId: 'idle-cfg',
    revision: 0,
    patch: { idleTalkEnabled: true, idleTalkIntervalSec: 120, streamTopic: '  旅行 ', streamActivity: '看图竞猜' },
  })
  assert.equal(decoded.type, 'SETTINGS_SET')
  assert.equal(decoded.patch.idleTalkEnabled, true)
  assert.equal(decoded.patch.idleTalkIntervalSec, 120)
  assert.equal(decoded.patch.streamTopic, '旅行')
  assert.equal(decoded.patch.streamActivity, '看图竞猜')
  assert.throws(() => decodeControl({ ...decoded, patch: { streamTopic: '字'.repeat(101) } }), /streamTopic/)
  assert.throws(() => decodeControl({ ...decoded, patch: { streamActivity: 42 } }), /streamActivity/)
})

test('ContextManager persists recent history and the failed summary batch separately', async () => {
  let summaryCalls = 0
  const cm = new ContextManager(
    async () => {
      summaryCalls++
      throw new Error('summary unavailable')
    },
    undefined,
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  const total = initial.contextTurns + initial.summaryBatch
  for (let i = 0; i < total; i++) {
    cm.commit({ id: `t-${i}`, ask: `问题${i}`, nickname: '观众', said: `回答${i}`, ending: 'done' }, '1001')
  }
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(summaryCalls, 1)
  assert.equal(cm.droppedSummaryPairs, 0)

  const exported = cm.exportState()
  assert.equal(exported.history?.length, initial.contextTurns)
  assert.deepEqual(exported.pendingSummary?.map(p => p.id),
    Array.from({ length: initial.summaryBatch }, (_, i) => `t-${i}`))

  const restored = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  restored.importState(exported)
  const prompt = restored.assemble(makeEvent({ uid: '1001', text: '继续聊' }), [], baseSettings)
  assert.match(prompt[2].content, /问题8/u)
  assert.equal(prompt[3].content, '回答8')
})

test('P1-2: Window preserves identical-text SCs and multiple paid events in the same aggregation window', async t => {
  const seenPrompts: string[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const last = JSON.parse(JSON.parse(body).messages.at(-1).content)
    seenPrompts.push(last.selected.text)
    writeDelta(response, '非常感谢支持！')
    finishStream(response)
  })

  const sc1 = makeEvent({ id: 'sc-1', uid: '101', tags: ['sc'], text: '醒目留言(¥30):加油!' })
  const sc2 = makeEvent({ id: 'sc-2', uid: '202', tags: ['sc'], text: '醒目留言(¥30):加油!' })
  const guard = makeEvent({ id: 'gd-1', uid: '303', tags: ['guard'], text: '开通舰长' })
  const gift = makeEvent({ id: 'gf-1', uid: '404', tags: ['gift'], text: '送出 小心心 ×2' })
  const chat = makeEvent({ id: 'ch-1', uid: '505', tags: ['chat'], text: '前排围观' })

  turn.window.accept(sc1)
  turn.window.accept(sc2)
  turn.window.accept(guard)
  turn.window.accept(gift)
  turn.window.accept(chat)
  turn.window.flush()

  while (seenPrompts.length < 4) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  assert.deepEqual(seenPrompts, [
    '醒目留言(¥30):加油!',
    '醒目留言(¥30):加油!',
    '开通舰长',
    '送出 小心心 ×2',
  ])
})

test('P2-2: ContextManager snapshot emitted during commit includes the current turn when viewerProfiles enabled', () => {
  const snapshots: PersistedMemory[] = []
  const cm = new ContextManager(
    async () => '',
    snapshot => snapshots.push(snapshot),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  cm.commit({ id: 't1', ask: '第一问', nickname: '甲', said: '第一答', ending: 'done' }, '1001')
  cm.commit({ id: 't2', ask: '第二问', nickname: '甲', said: '第二答', ending: 'done' }, '1001')

  const latest = snapshots.at(-1)
  assert.ok(latest)
  assert.equal(latest.history?.length, 2)
  assert.deepEqual(
    latest.history?.map(pair => pair.id),
    ['t1', 't2']
  )

  const restored = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  restored.importState(latest)
  assert.equal(restored.exportState().history?.length, 2)
})

test('P2-3: Danmaku arriving in Window before idle expiry cancels pending idle talk before flush', async t => {
  const prompts: Record<string, unknown>[] = []
  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
      writeDelta(response, '欢迎来到直播间！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['不该被触发的话题'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 80,
    }
  )

  turn.coordinator.resetIdleTimer()
  await new Promise(resolve => setTimeout(resolve, 30))
  turn.window.accept(makeEvent({ id: 'live-1', uid: '888', text: '真实观众弹幕' }))
  // Keep the full aggregation window open across the idle deadline.
  turn.window.accept(makeEvent({ id: 'live-2', uid: '889', text: '另一条弹幕' }))

  await new Promise(resolve => setTimeout(resolve, 110))
  assert.equal(prompts.length, 0)
  assert.equal(turn.metrics.counters.get('idle.triggered') ?? 0, 0)

  const [done] = (await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })) as [
    Payload<ServerPayloads, 'speak_done'>,
  ]
  assert.equal(done.ok, true)
  assert.equal(prompts.length, 1)
  assert.equal((prompts[0].selected as any).text, '真实观众弹幕')
})

test('P2-4: SuperChat deletion revokes queued and in-window events across Web, BliveChat, and Replay', async t => {
  const cfg = makeDummyConfig({ room: '123456' })
  assert.deepEqual(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [888, '999'] } }, 'bilibili', cfg.room),
    ['bilibili:123456:sc:888', 'bilibili:123456:sc:999']
  )
  assert.deepEqual(
    normalizeRevocations({ kind: 'sc_del', ids: ['sc-1', 'sc-2'] }, 'blivechat-open', cfg.room),
    ['blivechat-open:123456:sc-1', 'blivechat-open:123456:sc-2']
  )

  const seenPrompts: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  let reqCount = 0
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    seenPrompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text)
    if (++reqCount === 1) await firstGate
    writeDelta(response, '收到！')
    finishStream(response)
  })

  // Revoke an SC while still buffered in Window (before flush)
  const inWindowSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1001, uid: 11, price: 30, message: '违规SC将撤回', user_info: { uname: '甲' } },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )!
  turn.window.accept(inWindowSc)
  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [1001] } }, 'bilibili', cfg.room)
  )
  assert.equal(turn.window.hasCandidates, false)
  assert.equal(turn.metrics.counters.get('sc.deleted'), 1)

  // Revoke a queued SC waiting behind an active turn
  const activeChat = makeEvent({ id: 'active-chat', uid: '20', text: '正在播的弹幕' })
  const queuedRemoved = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1002, uid: 21, price: 50, message: '待播但被删的SC', user_info: { uname: '乙' } },
    },
    2000,
    'bilibili',
    cfg.room,
    cfg
  )!
  const queuedKept = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 1003, uid: 22, price: 100, message: '正常保留的SC', user_info: { uname: '丙' } },
    },
    3000,
    'bilibili',
    cfg.room,
    cfg
  )!

  turn.window.accept(activeChat)
  turn.window.flush()
  await new Promise(resolve => setTimeout(resolve, 20))

  turn.window.accept(queuedRemoved)
  turn.window.accept(queuedKept)
  turn.window.flush()

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [1002] } }, 'bilibili', cfg.room)
  )
  releaseFirst()
  while (seenPrompts.length < 2) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(seenPrompts, ['正在播的弹幕', '醒目留言(¥100):正常保留的SC'])
  assert.equal(turn.metrics.counters.get('sc.deleted'), 2)

  // ReplayInput triggers onRevoke for recorded delete frames
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-scdel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const replayPath = join(dir, 'sc-del.jsonl')
  await writeFile(
    replayPath,
    [
      JSON.stringify({
        schemaVersion: 1,
        offsetMs: 0,
        ts: 100,
        source: 'blivechat-open',
        raw: { kind: 'sc_del', ids: ['sc-99'] },
      }),
    ].join('\n') + '\n',
    'utf8'
  )
  const replayedRevokes: string[] = []
  const replayEvents = []
  for await (const ev of new ReplayInput(replayPath, 100, cfg, ids => replayedRevokes.push(...ids)).events(
    new AbortController().signal
  )) {
    replayEvents.push(ev)
  }
  assert.equal(replayEvents.length, 0)
  assert.deepEqual(replayedRevokes, ['blivechat-open:123456:sc-99'])
})

test('R2-P1: Streaming safety gate holds spacing accents followed by combining cedilla without leaking', async t => {
  const cedillaFilter = new ContentSafetyFilter(['ç'])
  for (const acc of ['\u00a8', '\u00af', '\u02d8']) {
    const s1 = cedillaFilter.splitSafePrefix('hello c' + acc, false)
    assert.equal(s1.matched, null)
    assert.equal(s1.safe, 'hello ')
    const s2 = cedillaFilter.splitSafePrefix(s1.hold + '\u0327 world', true)
    assert.equal(s2.matched, 'ç')
  }

  const turn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      writeDelta(response, '前缀安全文本c\u00a8')
      writeDelta(response, '\u0327后缀。')
      finishStream(response)
    },
    {
      configOverrides: {
        blockedWords: ['ç'],
        blockedReply: '已拦截特殊字符。',
      },
    }
  )
  const donePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  turn.window.accept(makeEvent({ uid: '9101', text: '测试组合符' }))
  turn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(done.ok, false)
  assert.equal(turn.metrics.counters.get('safety.blocked'), 1)

  const captions = turn.events
    .flatMap(e => (e.type === 'control' && e.text_chunk !== undefined ? [e.text_chunk] : []))
    .join('')
  assert.equal(captions, '前缀安全文本')
  const spoken = turn.spokenSentences.map(s => s.text).join('')
  assert.equal(spoken.includes('c'), false)
  assert.equal(spoken.includes('ç'), false)
})

test('R2-P2-1: Revoked active SC and post-turn SC are excluded from subsequent LLM prompts', async t => {
  let reqCount = 0
  let releaseScStream!: () => void
  const scGate = new Promise<void>(resolve => {
    releaseScStream = resolve
  })
  const promptsHistory: string[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    promptsHistory.push(body)
    if (++reqCount === 1) {
      writeDelta(response, '感谢老板的醒目留言。')
      await scGate
      return
    }
    writeDelta(response, '正常回复下一条。')
    finishStream(response)
  })

  const cfg = makeDummyConfig({ room: '123456' })
  const activeSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 7001, uid: 701, price: 50, message: '敏感撤回原文XYZ', user_info: { uname: '金主' } },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )!
  turn.window.accept(activeSc)
  turn.window.flush()
  await once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [7001] } }, 'bilibili', cfg.room)
  )
  releaseScStream()
  const [scDone] = (await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })) as [
    Payload<ServerPayloads, 'speak_done'>,
  ]
  assert.equal(scDone.cancelled, true)

  const nextDone = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ id: 'follow-up', uid: '702', text: '刚才聊什么了' }))
  turn.window.flush()
  await nextDone

  assert.equal(promptsHistory.length, 2)
  assert.equal(promptsHistory[1].includes('敏感撤回原文XYZ'), false)
  assert.equal(promptsHistory[1].includes('感谢老板的醒目留言'), false)

  // Revoking an already-completed SC also purges it from ContextManager
  const doneSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 7002, uid: 703, price: 30, message: '播完后被删除的SC', user_info: { uname: '乙' } },
    },
    2000,
    'bilibili',
    cfg.room,
    cfg
  )!
  const doneScPromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(doneSc)
  turn.window.flush()
  await doneScPromise
  assert.equal(turn.context.exportState().history?.some(h => h.ask.includes('播完后被删除的SC')), true)

  turn.coordinator.revokeEvents(
    normalizeRevocations({ cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [7002] } }, 'bilibili', cfg.room)
  )
  assert.equal(turn.context.exportState().history?.some(h => h.ask.includes('播完后被删除的SC')), false)
})

test('R2-P2-2: Preempted unspoken Gift is re-queued and spoken after higher-priority SC', async t => {
  let reqCount = 0
  let releaseFirstGift!: () => void
  const giftRequestStarted = new EventEmitter()
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  const seenPrompts: string[] = []

  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const selectedText = JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text
    seenPrompts.push(selectedText)
    if (++reqCount === 1) {
      giftRequestStarted.emit('started')
      await firstGiftGate
      return
    }
    writeDelta(response, selectedText.includes('醒目留言') ? '谢谢老板的醒目留言！' : '谢谢你的礼物！')
    finishStream(response)
  })

  const gift = makeEvent({ id: 'gift-1', uid: '301', tags: ['gift'], text: '送出 火箭 ×1' })
  const started = once(giftRequestStarted, 'started', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(gift)
  turn.window.flush()
  await started

  const sc = makeEvent({ id: 'sc-high', uid: '302', tags: ['sc'], text: '醒目留言(¥100):紧急插队' })
  turn.window.accept(sc)
  turn.window.flush()
  releaseFirstGift()

  let completedTurns = 0
  while (completedTurns < 3) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
    completedTurns++
  }

  assert.deepEqual(seenPrompts, [
    '送出 火箭 ×1',
    '醒目留言(¥100):紧急插队',
    '送出 火箭 ×1',
  ])
  assert.deepEqual(
    turn.spokenSentences.map(s => s.text),
    ['谢谢老板的醒目留言！', '谢谢你的礼物！']
  )
})

test('R2-P2-3: Active idle talk emits BARGE_IN immediately on viewer arrival without waiting 400ms flush', async t => {
  let reqCount = 0
  let releaseIdle!: () => void
  const idleGate = new Promise<void>(resolve => {
    releaseIdle = resolve
  })
  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      request.resume()
      if (++reqCount === 1) {
        writeDelta(response, '正在暖场自言自语...')
        await idleGate
        return
      }
      writeDelta(response, '马上回复你！')
      finishStream(response)
    },
    {
      configOverrides: { idleTopics: ['聊聊今天'] },
      settingsOverrides: { idleTalkEnabled: true, idleTalkIntervalSec: 60 },
      idleIntervalOverrideMs: 50,
    }
  )

  const idleSubmitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  turn.coordinator.resetIdleTimer()
  await idleSubmitted

  const bargeInPromise = once(turn.notices, 'BARGE_IN', { signal: AbortSignal.timeout(2500) })
  const t0 = performance.now()
  // Do NOT call window.flush(): verify BARGE_IN fires immediately at accept() instead of after 400ms window flush
  turn.window.accept(makeEvent({ id: 'viewer-barge', uid: '801', text: '主播我来打断了' }))
  await bargeInPromise
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 150, `Expected immediate BARGE_IN, took ${elapsedMs}ms`)
  releaseIdle()

  const viewerDone = new Promise<Payload<ServerPayloads, 'speak_done'>>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      if (!ev.cancelled) {
        turn.notices.off('speak_done', onDone)
        resolve(ev)
      }
    }
    turn.notices.on('speak_done', onDone)
  })
  const done = await viewerDone
  assert.equal(done.ok, true)
  assert.equal(turn.spokenSentences.some(s => s.text === '马上回复你！'), true)
})

test('R3-P1-1: Streaming safety filter blocks Greek final sigma and Case_Ignorable split across SSE chunks', async t => {
  const sigmaFilter = new ContentSafetyFilter(['ς'])
  let buffer = ''
  let released = ''
  let blockedWord: string | null = null
  for (const chunk of ['前缀α’', 'Σ后缀']) {
    buffer += chunk
    const step = sigmaFilter.splitSafePrefix(buffer, false)
    if (step.matched !== null) {
      blockedWord = step.matched
      break
    }
    released += step.safe
    buffer = step.hold
  }
  assert.equal(blockedWord, 'σ')
  assert.equal(released, '前缀')

  const propFilter = new ContentSafetyFilter(['ç', 'ς', 'ガ', '违禁词'])
  const alphabet = [
    'a',
    'c',
    'α',
    'Σ',
    'ς',
    '\u0301',
    '\u0327',
    '’',
    '\u2018',
    'カ',
    '\u3099',
    ' ',
    '-',
    '禁',
    '违',
    '词',
  ]
  let seed = 0x12345678
  const nextInt = (max: number): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed % max
  }
  for (let trial = 0; trial < 500; trial++) {
    const len = 2 + nextInt(8)
    let text = ''
    for (let i = 0; i < len; i++) text += alphabet[nextInt(alphabet.length)]!
    if (propFilter.match(text) === null) continue
    let pending = ''
    let chunkBlocked = false
    let pos = 0
    while (pos < text.length) {
      const stepLen = 1 + nextInt(Math.max(1, text.length - pos))
      pending += text.slice(pos, pos + stepLen)
      pos += stepLen
      const step = propFilter.splitSafePrefix(pending, pos >= text.length)
      if (step.matched !== null) {
        chunkBlocked = true
        break
      }
      pending = step.hold
    }
    assert.equal(chunkBlocked, true, `Stream leaked matched text: ${JSON.stringify(text)}`)
  }

  const turn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      writeDelta(response, '前缀α’')
      setTimeout(() => {
        writeDelta(response, 'Σ后缀')
        finishStream(response)
      }, 20)
    },
    { configOverrides: { blockedWords: ['ς'], blockedReply: '换个轻松的话题吧。' } }
  )

  const donePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ id: 'r3-sigma-ev', uid: '9009', text: '测试希腊字母过滤' }))
  turn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(done.ok, false)
  assert.equal(turn.metrics.counters.get('safety.blocked'), 1)
  assert.equal(turn.deviceCalls.includes('cutoff'), true)
  assert.equal(turn.spokenSentences.length, 0)
  assert.equal(JSON.stringify(turn.events).includes('Σ'), false)
})

test('R3-P2: Revoked SC cannot poison in-flight or persisted ContextManager summaries', async () => {
  const batches: string[][] = []
  let releaseFirstSummary!: (value: string) => void
  let resolveSecondSummary!: (value: string) => void
  let callIndex = 0
  const snapshots: PersistedMemory[] = []

  const ctx = new ContextManager(
    async (_old, batch) => {
      callIndex++
      batches.push(batch.map(item => item.eventId ?? item.id))
      if (callIndex === 1) {
        return new Promise<string>(resolve => {
          releaseFirstSummary = resolve
        })
      }
      return new Promise<string>(resolve => {
        resolveSecondSummary = resolve
      })
    },
    state => snapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )

  // Commit summaryBatch pairs first (including revoked SC), then overflow them into pending via contextTurns more clean pairs
  for (let i = 0; i < initial.summaryBatch; i++) {
    const isRevokedSc = i === 1
    ctx.commit(
      {
        id: `t-pre-${i}`,
        eventId: isRevokedSc ? 'sc-inflight-revoke' : `clean-pre-${i}`,
        ask: isRevokedSc ? 'SECRET_INFLIGHT_SC' : `干净对话-${i}`,
        said: `回复-${i}`,
        ending: 'done',
      },
      String(100 + i)
    )
  }
  for (let i = 0; i < initial.contextTurns; i++) {
    ctx.commit(
      {
        id: `t-fill-${i}`,
        eventId: `clean-fill-${i}`,
        ask: `填充-${i}`,
        said: `填充回复-${i}`,
        ending: 'done',
      },
      String(200 + i)
    )
  }

  assert.equal(callIndex, 1)
  assert.equal(batches[0].includes('sc-inflight-revoke'), true)

  // Revoke while summary call #1 is in flight, and push 1 more clean pair to replenish a full clean batch
  ctx.revoke(new Set(['sc-inflight-revoke']))
  ctx.commit(
    {
      id: 't-replenish',
      eventId: 'clean-replenish',
      ask: '补充干净对话',
      said: '补充干净回复',
      ending: 'done',
    },
    '399'
  )

  releaseFirstSummary('包含 SECRET_INFLIGHT_SC 的污染摘要')
  await new Promise<void>(resolve => setImmediate(resolve))
  await new Promise<void>(resolve => setImmediate(resolve))

  assert.equal(ctx.exportState().summary, '')
  assert.equal(snapshots.some(s => s.summary.includes('SECRET_INFLIGHT_SC')), false)
  assert.equal(callIndex, 2)
  assert.equal(batches[1].includes('sc-inflight-revoke'), false)

  resolveSecondSummary('仅包含干净历史的新摘要')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ctx.exportState().summary, '仅包含干净历史的新摘要')

  // Completed summary must also clear on revoke and persist clean state across restart recovery
  const persistedSnapshots: PersistedMemory[] = []
  const ctx2 = new ContextManager(
    async () => '已包含 SECRET_DONE_SC 的摘要',
    state => persistedSnapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  for (let i = 0; i < initial.summaryBatch + initial.contextTurns; i++) {
    const isTarget = i === 0
    ctx2.commit(
      {
        id: `t-done-${i}`,
        eventId: isTarget ? 'sc-done-revoke' : `done-clean-${i}`,
        ask: isTarget ? 'SECRET_DONE_SC' : `普通内容-${i}`,
        said: `正常回复-${i}`,
        ending: 'done',
      },
      String(500 + i)
    )
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ctx2.exportState().summary, '已包含 SECRET_DONE_SC 的摘要')
  assert.equal(ctx2.exportState().summarizedEventIds?.includes('sc-done-revoke'), true)

  const restarted = new ContextManager(
    async () => '',
    state => persistedSnapshots.push(state),
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  restarted.importState(JSON.parse(JSON.stringify(ctx2.exportState())))
  const removed = restarted.revoke(new Set(['sc-done-revoke']))
  assert.ok(removed > 0)
  assert.equal(restarted.exportState().summary, '')
  assert.equal(restarted.exportState().summarizedEventIds, undefined)
  assert.equal(persistedSnapshots[persistedSnapshots.length - 1]?.summary, '')
  const promptText = JSON.stringify(
    restarted.assemble(makeEvent({ id: 'next-q', uid: '999', text: '继续聊聊' }), [], baseSettings)
  )
  assert.equal(promptText.includes('SECRET_DONE_SC'), false)
})

test('R3-P1-2: Preempted unspoken Gift replays through real DeviceSink with a fresh turn ID', async t => {
  const deviceEvents: Array<Record<string, unknown>> = []
  let workerReadyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    workerReadyResolve = resolve
  })

  const mockWorkerScript = [
    "const readline = require('node:readline')",
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'const submittedTurns = new Set()',
    'send({ type: "ready", fillers: false })',
    'send({ type: "capacity", samples: 11520 })',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.type === "submit") {',
    '    if (msg.sampleCount > 0) submittedTurns.add(msg.id)',
    '    send({ type: "capacity", samples: msg.sampleCount })',
    '  } else if (msg.type === "cutoff") {',
    '    send({ type: "cutoff_done", id: msg.id })',
    '  } else if (msg.type === "end") {',
    '    if (submittedTurns.has(msg.id)) send({ type: "played", id: msg.id, ts: Date.now(), latencyMs: 5 })',
    '    send({ type: "ended", id: msg.id, ts: Date.now() })',
    '  }',
    '})',
  ].join('\n')

  const deviceConfig = makeDummyConfig({ python: process.execPath })
  const device = new DeviceSink(
    deviceConfig,
    new Metrics(),
    frame => {
      deviceEvents.push(frame as unknown as Record<string, unknown>)
    },
    () => {},
    null,
    {
      workerArgs: ['-e', mockWorkerScript],
      onWorkerReady: () => workerReadyResolve(),
    }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  let llmCall = 0
  let releaseFirstGift!: () => void
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  let giftStartedResolve!: () => void
  const giftStarted = new Promise<void>(resolve => {
    giftStartedResolve = resolve
  })

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      for await (const part of request) body += part
      const selectedText = JSON.parse(JSON.parse(body).messages.at(-1).content).selected.text
      llmCall++
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (llmCall === 1) {
        giftStartedResolve()
        await firstGiftGate
        return
      }
      writeDelta(response, selectedText.includes('醒目留言') ? '感谢老板的SC！' : '也谢谢刚才的礼物！')
      finishStream(response)
    },
    { device }
  )

  const doneEvents: Payload<ServerPayloads, 'speak_done'>[] = []
  const allDone = new Promise<void>(resolve => {
    const onDone = (ev: Payload<ServerPayloads, 'speak_done'>) => {
      doneEvents.push(ev)
      const nonCancelled = doneEvents.filter(d => !d.cancelled)
      if (nonCancelled.length >= 2) {
        turn.notices.off('speak_done', onDone)
        resolve()
      }
    }
    turn.notices.on('speak_done', onDone)
  })

  turn.window.accept(makeEvent({ id: 'gift-r3-1', uid: '701', tags: ['gift'], text: '送出小心心' }))
  turn.window.flush()
  await giftStarted

  turn.window.accept(makeEvent({ id: 'sc-r3-1', uid: '702', tags: ['sc'], text: '醒目留言(¥50):加油' }))
  turn.window.flush()
  releaseFirstGift()

  await Promise.race([
    allDone,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SC and retried Gift')), 4000)),
  ])

  const cancelledGift = doneEvents.find(d => d.cancelled === true)
  assert.ok(cancelledGift)
  const completed = doneEvents.filter(d => !d.cancelled)
  assert.equal(completed.length, 2)
  assert.equal(completed.every(d => d.ok === true), true)
  const playedIds = deviceEvents.filter(e => e.type === 'playback_start').map(e => String(e.id))
  const scTurnId = String(completed[0].id)
  const replayedGiftId = String(completed[1].id)
  assert.notEqual(replayedGiftId, String(cancelledGift.id))
  assert.equal(playedIds.includes(scTurnId), true)
  assert.equal(playedIds.includes(replayedGiftId), true)
  assert.equal(turn.spokenSentences.some(s => s.text === '感谢老板的SC！'), true)
  assert.equal(turn.spokenSentences.some(s => s.text === '也谢谢刚才的礼物！'), true)
})

test('R4-P1: Streaming safety filter holds decomposed combining marks after Case_Ignorable modifier letters', async t => {
  const filter = new ContentSafetyFilter(['\u02BC\u00E1'])
  const step1 = filter.splitSafePrefix('\u02BCa\u0327', false)
  assert.equal(step1.matched, null)
  assert.equal(step1.safe, '')
  const step2 = filter.splitSafePrefix(step1.hold + '\u0301', false)
  assert.equal(step2.matched, '\u02BC\u00E1')

  const prefixed1 = filter.splitSafePrefix('你好\u02BCa\u0327', false)
  assert.equal(prefixed1.matched, null)
  assert.equal(prefixed1.safe, '你好')
  const prefixed2 = filter.splitSafePrefix(prefixed1.hold + '\u0301', false)
  assert.equal(prefixed2.matched, '\u02BC\u00E1')

  const propFilter = new ContentSafetyFilter(['\u02BC\u00E1', 'ç', 'ς', 'ガ', '违禁词'])
  const alphabet = [
    'a',
    'c',
    'α',
    'Σ',
    'ς',
    '\u02BC',
    '\u2019',
    '\uFF9E',
    '\u0300',
    '\u0301',
    '\u0327',
    '\u0328',
    '\u3099',
    'カ',
    'ハ',
    ' ',
    '-',
    '\u200B',
    '违',
    '禁',
    '词',
  ]
  const rawTargets = ['\u02BCa\u0327\u0301', 'c-\u0327', 'α\u2019Σ', 'カ\u3099', '违-禁_词']
  let seed = 0x517cc1b7
  const nextInt = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  let tested = 0
  for (let trial = 0; trial < 1000; trial++) {
    let text = ''
    for (let i = 0; i < 3; i++) text += alphabet[nextInt(alphabet.length)]!
    text += rawTargets[nextInt(rawTargets.length)]!
    for (let i = 0; i < 3; i++) text += alphabet[nextInt(alphabet.length)]!
    const matched = propFilter.match(text)
    if (matched === null) continue
    tested++
    let pending = ''
    let emittedSafe = ''
    let caught = false
    let pos = 0
    while (pos < text.length) {
      const stepLen = 1 + nextInt(Math.max(1, Math.min(3, text.length - pos)))
      pending += text.slice(pos, pos + stepLen)
      pos += stepLen
      const step = propFilter.splitSafePrefix(pending, pos >= text.length)
      if (step.matched !== null) {
        caught = true
        break
      }
      emittedSafe += step.safe
      pending = step.hold
    }
    assert.equal(caught, true, `Stream leaked matched pattern in ${JSON.stringify(text)}`)
    assert.equal(compactForSafety(emittedSafe).includes(matched), false)
  }
  assert.ok(tested >= 700)

  const submittedPcmIds: string[] = []
  let workerReadyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    workerReadyResolve = resolve
  })
  const mockWorkerScript = [
    "const readline = require('node:readline')",
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'send({ type: "ready", fillers: false })',
    'send({ type: "capacity", samples: 11520 })',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.type === "submit") {',
    '    send({ type: "envelope", id: msg.id, frames: [0.5], ts: Date.now(), latencyMs: 1 })',
    '    send({ type: "capacity", samples: msg.sampleCount })',
    '  } else if (msg.type === "cutoff") {',
    '    send({ type: "cutoff_done", id: msg.id })',
    '  } else if (msg.type === "end") {',
    '    send({ type: "ended", id: msg.id, ts: Date.now() })',
    '  }',
    '})',
  ].join('\n')

  const device = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    () => {},
    frame => {
      if (frame.type === 'envelope') submittedPcmIds.push(String(frame.id))
    },
    null,
    { workerArgs: ['-e', mockWorkerScript], onWorkerReady: () => workerReadyResolve() }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  const turn = await setupCoordinator(
    t,
    (request, response) => {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      writeDelta(response, '\u02BCa\u0327')
      setTimeout(() => {
        writeDelta(response, '\u0301')
        finishStream(response)
      }, 20)
    },
    { configOverrides: { blockedWords: ['\u02BC\u00E1'], blockedReply: '' }, device }
  )

  const donePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  turn.window.accept(makeEvent({ id: 'r4-safety-ev', uid: '9101', text: '测试组合变音符号过滤' }))
  turn.window.flush()
  const [done] = (await donePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(done.ok, false)
  assert.equal(turn.metrics.counters.get('safety.blocked'), 1)
  assert.equal(turn.spokenSentences.length, 0)
  assert.equal(submittedPcmIds.length, 0)
  const serialized = JSON.stringify(turn.events)
  assert.equal(serialized.includes('\u02BC'), false)
  assert.equal(serialized.includes('\u00E1'), false)
})

test('R4-P2: Revoking an SC clears legacy or unattributed persisted memory.json summaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-legacy-mem-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const memoryPath = join(dir, 'memory.json')
  await writeFile(
    memoryPath,
    JSON.stringify({
      schemaVersion: 1,
      summary: '旧版摘要含 SECRET_LEGACY_SC',
      profiles: {},
    }),
    'utf8'
  )

  let diskWrites = Promise.resolve()
  const ctx = new ContextManager(
    async () => '',
    state => {
      diskWrites = diskWrites.then(() => saveMemory(state, dir))
    },
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  ctx.importState(JSON.parse(await readFile(memoryPath, 'utf8')))

  const removed = ctx.revoke(new Set(['sc-legacy-1']))
  assert.ok(removed > 0)
  await diskWrites

  const promptAfterRevoke = JSON.stringify(
    ctx.assemble(makeEvent({ id: 'after-legacy-revoke', uid: '8101', text: '继续' }), [], baseSettings)
  )
  assert.equal(promptAfterRevoke.includes('SECRET_LEGACY_SC'), false)

  const reloaded = new ContextManager(async () => '', undefined, {
    enabled: true,
    ttlDays: 30,
    persistHistory: true,
  })
  reloaded.importState(JSON.parse(await readFile(memoryPath, 'utf8')))
  assert.equal(reloaded.exportState().summary, '')

  // Merging new clean turns on top of an unattributed legacy summary stays unattributed until revoked
  const chained = new ContextManager(
    async () => '合并了 SECRET_LEGACY_SC 与新对话',
    undefined,
    { enabled: true, ttlDays: 30, persistHistory: true }
  )
  chained.importState({ schemaVersion: 1, summary: '旧版摘要含 SECRET_LEGACY_SC', profiles: {} })
  for (let i = 0; i < initial.summaryBatch + initial.contextTurns; i++) {
    chained.commit(
      {
        id: `chain-${i}`,
        eventId: `chain-ev-${i}`,
        ask: `正常提问-${i}`,
        said: `正常回答-${i}`,
        ending: 'done',
      },
      String(700 + i)
    )
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(chained.exportState().summary, '合并了 SECRET_LEGACY_SC 与新对话')
  assert.equal(chained.exportState().summarizedEventIds, undefined)
  assert.ok(chained.revoke(new Set(['sc-legacy-2'])) > 0)
  assert.equal(chained.exportState().summary, '')
})

test('R4-P1-Race: Manual BARGE_IN during in-flight priority preemption cutoff cancels re-queueing the Gift', async t => {
  const submittedPcmIds: string[] = []
  let workerReadyResolve!: () => void
  const workerReady = new Promise<void>(resolve => {
    workerReadyResolve = resolve
  })
  const mockWorkerScript = [
    "const readline = require('node:readline')",
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'send({ type: "ready", fillers: false })',
    'send({ type: "capacity", samples: 11520 })',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.type === "submit") {',
    '    send({ type: "envelope", id: msg.id, frames: [0.5], ts: Date.now(), latencyMs: 1 })',
    '    send({ type: "capacity", samples: msg.sampleCount })',
    '  } else if (msg.type === "cutoff") {',
    '    setTimeout(() => send({ type: "cutoff_done", id: msg.id }), 120)',
    '  } else if (msg.type === "end") {',
    '    send({ type: "played", id: msg.id, ts: Date.now(), latencyMs: 5 })',
    '    send({ type: "ended", id: msg.id, ts: Date.now() })',
    '  }',
    '})',
  ].join('\n')

  const device = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    () => {},
    frame => {
      if (frame.type === 'envelope') submittedPcmIds.push(String(frame.id))
    },
    null,
    { workerArgs: ['-e', mockWorkerScript], onWorkerReady: () => workerReadyResolve() }
  )
  device.start()
  t.after(() => device.close())
  await workerReady

  let llmCall = 0
  let releaseFirstGift!: () => void
  const firstGiftGate = new Promise<void>(resolve => {
    releaseFirstGift = resolve
  })
  let giftStartedResolve!: () => void
  const giftStarted = new Promise<void>(resolve => {
    giftStartedResolve = resolve
  })

  const turn = await setupCoordinator(
    t,
    async (request, response) => {
      request.resume()
      llmCall++
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (llmCall === 1) {
        giftStartedResolve()
        await firstGiftGate
        return
      }
      writeDelta(response, '不应执行的后续回复。')
      finishStream(response)
    },
    { device }
  )

  const giftDonePromise = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  const priorityBargePromise = once(turn.notices, 'BARGE_IN', { signal: AbortSignal.timeout(2500) })

  turn.window.accept(makeEvent({ id: 'gift-race-1', uid: '711', tags: ['gift'], text: '送出小心心' }))
  turn.window.flush()
  await giftStarted

  turn.window.accept(makeEvent({ id: 'sc-race-1', uid: '712', tags: ['sc'], text: '醒目留言(¥50):高优插队' }))
  turn.window.flush()
  const [bargeEvent] = (await priorityBargePromise) as [Payload<ServerPayloads, 'BARGE_IN'>]
  assert.equal(bargeEvent.reason, 'priority')

  // Operator BARGE_IN arrives while priority cutoff_done is still in flight (120ms delayed)
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op-barge-race' })
  releaseFirstGift()

  const [giftDone] = (await giftDonePromise) as [Payload<ServerPayloads, 'speak_done'>]
  assert.equal(giftDone.cancelled, true)
  assert.equal(giftDone.ok, false)

  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(llmCall, 1)
  assert.equal(submittedPcmIds.length, 0)
  assert.equal(turn.spokenSentences.length, 0)
  assert.equal(turn.events.filter(e => e.type === 'BARGE_IN').length, 1)
})
