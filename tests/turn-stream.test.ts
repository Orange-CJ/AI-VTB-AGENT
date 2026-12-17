import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { makeEvent } from './fixtures'
import { finishStream } from './fixtures/sse'
import { setupCoordinator } from './fixtures/coordinator'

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
