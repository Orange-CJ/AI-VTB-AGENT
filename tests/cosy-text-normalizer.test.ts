import assert from 'node:assert/strict'
import test from 'node:test'
import type { Sentence } from '../contracts/index'
import { CosyEngine } from '../server/CosyEngine'
import { normalizeCosySpeechText } from '../server/CosyTextNormalizer'
import { Metrics } from '../server/Metrics'
import { WorkerProcess } from '../server/WorkerProcess'
import { makeDummyConfig } from './fixtures'

const cases: Record<string, [string, string][]> = {
  dates: [
    ['2026年12月3日', '二零二六年十二月三日'],
    ['2026-12-03', '二零二六年十二月三日'],
    ['2026/12/3', '二零二六年十二月三日'],
    ['2024-02-29', '二零二四年二月二十九日'],
    ['2026-02-29', '2026-02-29'],
    ['2026/13/3', '2026/13/3'],
  ],
  times: [
    ['20:30', '二十点三十分'],
    ['8:05', '八点零五分'],
    ['8:00', '八点'],
    ['00:00，23:59', '零点，二十三点五十九分'],
    ['24:00 8:60', '24:00 8:60'],
  ],
  'percentages and currencies': [
    ['20%，3.5%，100%，-5.2%', '百分之二十，百分之三点五，百分之一百，负百分之五点二'],
    ['¥50，￥12.5，$100', '五十元，十二点五元，一百美元'],
    ['¥10~20，¥100-200，$5-10', '十到二十元，一百到二百元，五到十美元'],
  ],
  'gift counts': [
    ...Array.from('个只条份张瓶颗朵枚根台辆次倍套箱杯碗盒', (counter): [string, string] => [
      '×3' + counter,
      '三' + counter,
    ]),
    ['× 10份', '十份'],
    ['火箭×3！', '火箭乘三！'],
  ],
  units: [
    ['60fps，3.5ms，48kHz，24kHz，60Hz', '六十帧，三点五毫秒，四十八千赫兹，二十四千赫兹，六十赫兹'],
    ['3.5dB，-6dB，26℃，26°C', '三点五分贝，负六分贝，二十六摄氏度，二十六摄氏度'],
    ['10cm，5mm，3km，2kg，500ml', '十厘米，五毫米，三公里，二公斤，五百毫升'],
    ['1080p 720P 4K', '一零八零p 七二零p 四K'],
    ['2.5s，10sec', '二点五秒，十秒'],
    ['60FPS，10SEC，26°c', '六十帧，十秒，二十六摄氏度'],
    ['60 fps，3.5 ms，48 kHz，26 °C，-6 dB', '六十帧，三点五毫秒，四十八千赫兹，二十六摄氏度，负六分贝'],
    ['60\tHz，26  ℃，10 cm，5 mm，3 km，2 kg，500 ml，10 sec', '六十赫兹，二十六摄氏度，十厘米，五毫米，三公里，二公斤，五百毫升，十秒'],
    ['帧率稳在 60 fps，延迟降到 3.5 ms', '帧率稳在六十帧，延迟降到三点五毫秒'],
    ['当前版本是 3.14 哦。', '当前版本是三点一四哦。'],
    ['5 s 4 K 20 %', '五 s 四 K 二十 %'],
    ['60 fpsMode 10 seconds', '六十 fpsMode 十 seconds'],
    ['1st is foo60fps 60fpsMode 2.5spam 10seconds 48kHz_osc',
      '1st is foo60fps 60fpsMode 2.5spam 10seconds 48kHz_osc'],
  ],
  'versions, ranges, and word boundaries': [
    ['v1.0，V2.3.1', '版本一点零，版本二点三点一'],
    ['3~5，10～20，3-5', '三到五，十到二十，三到五'],
    ['2.5-3.5', '二点五到三点五'],
    ['10℃~20℃，10%~20%，-5 °C～-2 °C', '十摄氏度到二十摄氏度，百分之十到百分之二十，负五摄氏度到负二摄氏度'],
    ['gpt-6 GPT-6.2 GPT−6 foo_v1.0 v1.0beta', 'gpt-6 GPT-6.2 GPT−6 foo_v1.0 v1.0beta'],
  ],
  'integers and decimals': [
    ['-5，-3.14，−5，－3.14，3.14', '负五，负三点一四，负五，负三点一四，三点一四'],
    ['0，10，15，20，105，1200', '零，十，十五，二十，一百零五，一千二百'],
    ['10010，10000，10000001，10001000，10011000', '一万零一十，一万，一千万零一，一千万零一千，一千零一万一千'],
    ['007，0123，1234567890，100000000', '零零七，零一二三，一二三四五六七八九零，一零零零零零零零零'],
  ],
  'speech punctuation and decoration': [
    ['# 标题\n**bold** __text__ `code`', '标题 bold text code'],
    ['👩‍💻说话👍🏽 🇨🇳★☆♪♫✨❤♥', '说话'],
    ['嗯……我…知道...继续。', '嗯，我，知道，继续。'],
    ['开场... 之前的话……', '开场， 之前的话'],
    ['好吧，……那算了', '好吧，那算了'],
    ['嗯……！', '嗯！'],
    ['嗯……？', '嗯？'],
    ['好吧,...那算了……；稍后继续……。', '好吧，那算了；稍后继续。'],
    ['  ，好 ~ 啊～！！！ 然后？？？ ?! () （ ）  ， ', '好啊！ 然后？ ？'],
    ['  ★？！  ', '★？！'],
    ['  ...  ', '...'],
  ],
}

for (const [label, examples] of Object.entries(cases)) {
  test('normalizeCosySpeechText handles ' + label, () => {
    for (const [raw, spoken] of examples) assert.equal(normalizeCosySpeechText(raw), spoken, raw)
  })
}

const liveText = '现在是2026年12月3日，帧率稳在60fps，延迟降到3.5ms，谢谢老板送的×3个火箭，优惠立减20%！'
const spokenLiveText = '现在是二零二六年十二月三日，帧率稳在六十帧，延迟降到三点五毫秒，谢谢老板送的三个火箭，优惠立减百分之二十！'

test('normalizeCosySpeechText handles the P1 live sentence and leaves hyphen chains out of range matching', () => {
  assert.equal(normalizeCosySpeechText(liveText), spokenLiveText)
  assert.doesNotMatch(normalizeCosySpeechText('1-2-3 2026-12-03-04'), /到|年/u)
})

test('CosyEngine sends normalized synth text to the worker and preserves the original Sentence', async t => {
  const original: Sentence = { id: 'live', index: 1, text: liveText, emotion: 'happy' }
  const sentence = Object.freeze({ ...original })
  const engine = new CosyEngine(makeDummyConfig(), new Metrics())
  const worker = new WorkerProcess(process.execPath, [], async () => {}, () => {})
  engine['worker'] = worker
  engine.ready = true
  const send = t.mock.method(worker, 'send', async () => {
    await engine['receive'](worker, { type: 'end', id: sentence.id, index: sentence.index, cancelled: true })
  })

  for await (const _chunk of engine.synthesize(sentence, new AbortController().signal)) {
    // Drain the job.
  }
  assert.deepEqual(send.mock.calls.map(call => call.arguments), [[{ type: 'synth', ...original, text: spokenLiveText }]])
  assert.deepEqual(sentence, original)
})

test('CosyEngine reports direct close as a synthesis failure and stays stopped', async t => {
  const metrics = new Metrics()
  metrics.setFaultSource('config_io', 'tts_start')
  const engine = new CosyEngine(makeDummyConfig(), metrics)
  const worker = new WorkerProcess(process.execPath, [], async () => {}, () => {})
  engine['worker'] = worker
  await engine['receive'](worker, { type: 'ready', sampleRate: 24000, channels: 1 })
  assert.equal(metrics.faults.has('config_io'), false)
  t.mock.method(worker, 'send', async () => {})

  const failures: string[] = []
  const sentence: Sentence = { id: 'close', index: 0, text: '还在合成。', emotion: 'neutral' }
  const next = engine.synthesize(sentence, new AbortController().signal, failure => failures.push(failure)).next()
  await engine.close()
  assert.equal((await next).done, true)
  assert.deepEqual(failures, ['failed'])
  await engine.start()
})
