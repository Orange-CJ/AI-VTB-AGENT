import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { audioFormat, initial, type Sentence } from '../contracts/index'
import { SentenceStream } from '../server/SentenceStream'
import { TTSPipeline } from '../server/TTSPipeline'

test('SentenceStream.end drains already queued text and emotion changes in call order', async () => {
  const stream = new SentenceStream('tail', 'neutral')
  const received: Sentence[] = []
  await Promise.all([stream.append('开头'), stream.switchEmotion('happy'), stream.append('结尾'),
    stream.end(), stream.append('关闭后'), stream.switchEmotion('sad'), stream.end()])
  for await (const sentence of stream) received.push(sentence)
  assert.deepEqual(received.map(s => [s.text, s.emotion]), [['开头', 'neutral'], ['结尾', 'happy']])
})

test('SentenceStream resets the wait when an emotion change drops punctuation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stream = new SentenceStream('tail', 'neutral', 6, 48, false, { maxWaitMs: 20 })
  await stream.append('，')
  t.mock.timers.tick(10)
  await stream.switchEmotion('happy')
  await stream.append('好呀。')
  t.mock.timers.tick(10)
  await stream.append('继续聊。')
  await stream.end()
  const received: string[] = []
  for await (const sentence of stream) received.push(sentence.text)
  assert.deepEqual(received, ['好呀。继续聊。'])
})

test('adaptive opening grace releases a complete reply only during a pause and only once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stream = new SentenceStream('first', 'neutral', undefined, undefined, false, { firstSentenceGraceMs: initial.firstSentenceGraceMs })
  const parts = stream[Symbol.asyncIterator]()
  await stream.append('好。')
  t.mock.timers.tick(35)
  await stream.append('我们约在九点，')
  t.mock.timers.tick(100)
  await stream.append('温度是3.')
  t.mock.timers.tick(100)
  await stream.append('5度！”')
  t.mock.timers.tick(initial.firstSentenceGraceMs)
  await stream.append('下一句。')
  t.mock.timers.tick(100)
  await stream.append('接着说。')
  await stream.end()
  assert.equal((await parts.next()).value.text, '好。我们约在九点，温度是3.5度！”')
  assert.equal((await parts.next()).value.text, '下一句。接着说。')
  assert.ok((await parts.next()).done)
})

test('SentenceStream preserves decimal numbers and splits Chinese sentences cleanly', async () => {
  const stream = new SentenceStream('turn-1', 'neutral', 6, 48)
  const received: Sentence[] = []
  const consumer = (async () => {
    for await (const sentence of stream) received.push(sentence)
  })()

  await stream.append('当前版本是 3.14 哦。')
  await stream.append('好，')
  await stream.append('我们继续测试下一句话！')
  await stream.end()
  await consumer

  assert.equal(received.length, 2)
  assert.equal(received[0].text, '当前版本是 3.14 哦。')
  assert.equal(received[1].text, '好，我们继续测试下一句话！')
})

test('SentenceStream flushes a short complete sentence on timeout without splitting its comma opener', { timeout: 1500 }, async () => {
  for (const [clause, rest] of [
    ['测试就测试嘛，', '用不着上文艺的。'],
    ['大家晚上好呀，', '欢迎来到今晚的直播间。'],
  ]) {
    const stream = new SentenceStream('short-opener', 'neutral', undefined, undefined, false, {
      firstClauseWeakCut: true, maxWaitMs: 20,
    })
    const parts = stream[Symbol.asyncIterator]()
    await stream.append(clause)
    await stream.append(rest)
    assert.equal((await parts.next()).value.text, clause + rest)
    await stream.end()
    assert.equal((await parts.next()).done, true)
  }
})

test('SentenceStream first weak cut skips ellipses and stops at the following comma', { timeout: 1500 }, async () => {
  for (const opening of ['嗯……', '嗯我先想一下……', '嗯我先想一下刚才那个问题应该从哪里说起……', '嗯我先想一下...']) {
    const stream = new SentenceStream('first-clause-ellipsis', 'neutral', undefined, undefined, false, { firstClauseWeakCut: true })
    const clause = opening + '我看到有观众刚刚在弹幕里问今晚的直播到底怎么安排，'
    await stream.append(clause + '后面继续说。')
    const parts = stream[Symbol.asyncIterator]()
    assert.equal((await parts.next()).value.text, clause)
    await stream.end()
    assert.equal((await parts.next()).value.text, '后面继续说。')
    assert.equal((await parts.next()).done, true)
  }
})

test('SentenceStream keeps a streamed time intact before the first weak cut', async () => {
  const stream = new SentenceStream('first-clause-time', 'neutral', undefined, undefined, false, { firstClauseWeakCut: true })
  const prefix = '我刚才仔细看了一下墙上的那个挂钟发现现在的时间是20:'
  await stream.append(prefix)
  await stream.append('30，稍后继续。')
  await stream.end()
  const parts: string[] = []
  for await (const sentence of stream) parts.push(sentence.text)
  assert.deepEqual(parts, [prefix + '30，', '稍后继续。'])
})

test('SentenceStream preserves times and split ASCII ellipses at the hard limit and timeout', async t => {
  const prefix = '早上我们约好在今天'
  const time = '9:30见面。'
  for (const chunks of [[prefix + time], [prefix + '9:', '30见面。'], [prefix + '9', ':', '30见面。']]) {
    const stream = new SentenceStream('hard-cut-time', 'neutral', 6, 12)
    for (const chunk of chunks) await stream.append(chunk)
    await stream.end()
    const parts: string[] = []
    for await (const sentence of stream) parts.push(sentence.text)
    assert.deepEqual(parts, [prefix, time])
  }

  for (const limit of [12, 24]) {
    const stream = new SentenceStream('split-ellipsis', 'neutral', 6, limit)
    const opening = '甲'.repeat(11)
    await stream.append(opening + '.')
    await stream.append('.')
    await stream.append('.接着继续说。')
    await stream.end()
    const parts: string[] = []
    for await (const sentence of stream) parts.push(sentence.text)
    assert.deepEqual(parts, limit === 12 ? [opening + '...', '接着继续说。'] : [opening + '...接着继续说。'])
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stream = new SentenceStream('ellipsis-timeout', 'neutral', 6, 12, false, { maxWaitMs: 20 })
  const parts = stream[Symbol.asyncIterator]()
  await stream.append('甲'.repeat(11) + '.')
  t.mock.timers.tick(20)
  await stream.append('..')
  t.mock.timers.tick(20)
  assert.equal((await parts.next()).value.text, '甲'.repeat(11) + '...')
  await stream.end()
  assert.equal((await parts.next()).done, true)
})

test('short two-sentence replies use one synthesis call and a 54-character reply splits 29 + 25', async () => {
  for (const [first, second, lengths] of [
    ['测试就测试嘛，用不着上文艺的。', '你随便问点日常的，我也能接。', [29]],
    ['大姐都喊出来了，我这不是犟，是规矩定了就不想改嘛。', '长文不念，换个轻松话题我就接。', [40]],
    ['开发者测试也得走正规流程吧，光在弹幕里说一句我可没法当真。', '反正念长文这条规矩我先不改，测试的话换个问题来问。', [29, 25]],
  ] as const) {
    const stream = new SentenceStream('reply', 'neutral', undefined, undefined, false, { firstClauseWeakCut: true })
    const calls: string[] = []
    const pipeline = new TTSPipeline({
      segmentText: true,
      productionRtf: 0.3,
      async *synthesize(sentence) {
        calls.push(sentence.text)
        yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
      },
    }, new AbortController().signal, () => {}, {
      ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false,
    })
    const feed = Promise.all([stream.append(first), stream.append(second), stream.end()])
    for await (const _chunk of pipeline.run(stream)) {
      // Drain PCM.
    }
    await feed
    assert.deepEqual(calls, lengths.length === 1 ? [first + second] : [first, second])
    assert.deepEqual(calls.map(text => Array.from(text).length), lengths)
    assert.equal(pipeline.synthesizedBefore(1), calls[0])
    assert.equal(pipeline.synthesizedBefore(Infinity), first + second)
  }
})

test('TTSPipeline adaptive segmentation keeps a later 38-character sentence in one synth call', async () => {
  const synthesized: string[] = []
  const pipeline = new TTSPipeline(
    {
      productionRtf: 0.3,
      segmentText: true,
      async *synthesize(sentence) {
        synthesized.push(sentence.text)
        yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
      },
    },
    new AbortController().signal,
    () => {},
    { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false }
  )
  const opener = '大家晚上好呀，欢迎来到今晚的直播间。'
  const later = '其实吧，前面先聊聊天、看看弹幕，等会儿人多起来再正式开玩，一下上头了的感觉！'
  assert.equal(Array.from(later).length, 38)
  async function* input(): AsyncGenerator<Sentence> {
    yield { id: 'adaptive-split', index: 0, text: opener, emotion: 'neutral' }
    yield { id: 'adaptive-split', index: 1, text: later, emotion: 'neutral' }
  }
  for await (const _chunk of pipeline.run(input())) {
    // Drain the production path.
  }
  assert.deepEqual(synthesized, [opener, later])
})

test('SentenceStream.cancel unblocks saturated append immediately on interrupt', async () => {
  const stream = new SentenceStream('turn-abort', 'neutral', 4, 24)
  // Emit 40 sentences (> 32 channel capacity) without any consumer reading
  const bigChunk = Array.from({ length: 40 }, (_, i) => `这是第${i}句话测试。`).join('')
  const pending = stream.append(bigChunk)
  // Give microtasks a tick to fill the 32-slot channel and block on slot 33
  await new Promise(resolve => setTimeout(resolve, 25))
  stream.cancel()
  const finished = await Promise.race([
    pending.then(() => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500)),
  ])
  assert.equal(finished, true, 'SentenceStream.append stayed deadlocked after cancel()')
})

test('SentenceStream does not split a decimal number across streaming deltas', async () => {
  const stream = new SentenceStream('turn-decimal', 'neutral', 6, 48)
  const received: Sentence[] = []
  const consumer = (async () => {
    for await (const sentence of stream) received.push(sentence)
  })()

  await stream.append('当前版本为 3.')
  await stream.append('14 正式版。')
  await stream.end()
  await consumer

  assert.deepEqual(
    received.map(s => s.text),
    ['当前版本为 3.14 正式版。']
  )

  const streamTrailing = new SentenceStream('turn-trailing-dot', 'neutral', 6, 48)
  const trailingReceived: Sentence[] = []
  const trailingConsumer = (async () => {
    for await (const sentence of streamTrailing) trailingReceived.push(sentence)
  })()

  await streamTrailing.append('今天得了 100.')
  await streamTrailing.append(' 下一句开始。')
  await streamTrailing.end()
  await trailingConsumer

  assert.deepEqual(
    trailingReceived.map(s => s.text),
    ['今天得了 100.', '下一句开始。']
  )
})

test('SentenceStream preserves decimals across maxSentenceWaitMs timeout and maxChars hard-cut', async () => {
  // 1. The timeout after "3." still lets the following delta complete the decimal.
  const timedStream = new SentenceStream('turn-decimal-timeout', 'neutral', undefined, undefined, false, { maxWaitMs: 20 })
  const timedReceived: Sentence[] = []
  const timedConsumer = (async () => {
    for await (const sentence of timedStream) timedReceived.push(sentence)
  })()

  await timedStream.append('当前版本为 3.')
  await new Promise(resolve => setTimeout(resolve, 40))
  await timedStream.append('14 正式版。')
  await timedStream.end()
  await timedConsumer

  assert.deepEqual(
    timedReceived.map(s => s.text),
    ['当前版本为 3.14 正式版。']
  )

  // 2. Hard-cut when "3." lands on maxChars (48) backs up before "3." so "3.14" stays intact
  const hardCutStream = new SentenceStream('turn-decimal-hardcut', 'neutral', 6, 48)
  const hardCutReceived: Sentence[] = []
  const hardCutConsumer = (async () => {
    for await (const sentence of hardCutStream) hardCutReceived.push(sentence)
  })()

  await hardCutStream.append('一'.repeat(46) + '3.')
  await hardCutStream.append('14正式版。')
  await hardCutStream.end()
  await hardCutConsumer

  assert.deepEqual(
    hardCutReceived.map(s => s.text),
    ['一'.repeat(46), '3.14正式版。']
  )

  // 3. Hard-cut when trailing digit "3" lands on char 48 and ".14" arrives in next delta
  const splitDigitStream = new SentenceStream('turn-digit-split', 'neutral', 6, 48)
  const splitDigitReceived: Sentence[] = []
  const splitDigitConsumer = (async () => {
    for await (const sentence of splitDigitStream) splitDigitReceived.push(sentence)
  })()

  await splitDigitStream.append('甲'.repeat(47) + '3')
  await splitDigitStream.append('.14正式版。')
  await splitDigitStream.end()
  await splitDigitConsumer

  assert.deepEqual(
    splitDigitReceived.map(s => s.text),
    ['甲'.repeat(47), '3.14正式版。']
  )

  // 4. Multi-digit decimal sliced across char 48 in a single chunk
  const multiDigitStream = new SentenceStream('turn-multidigit-48', 'neutral', 6, 48)
  const multiDigitReceived: Sentence[] = []
  const multiDigitConsumer = (async () => {
    for await (const sentence of multiDigitStream) multiDigitReceived.push(sentence)
  })()

  await multiDigitStream.append('甲'.repeat(46) + '123.45正式版。')
  await multiDigitStream.end()
  await multiDigitConsumer

  assert.deepEqual(
    multiDigitReceived.map(s => s.text),
    ['甲'.repeat(46), '123.45正式版。']
  )

  // 5. Explicit 32-char SentenceStream limit still preserves the decimal.
  const secondaryStream = new SentenceStream('turn-multidigit-32', 'neutral', 12, 32, true)
  const secondaryReceived: Sentence[] = []
  const secondaryConsumer = (async () => {
    for await (const sentence of secondaryStream) secondaryReceived.push(sentence)
  })()

  await secondaryStream.append('甲'.repeat(30) + '123.45正式版。')
  await secondaryStream.end()
  await secondaryConsumer

  assert.deepEqual(
    secondaryReceived.map(s => s.text),
    ['甲'.repeat(30), '123.45正式版。']
  )
})

test('SentenceStream and TTSPipeline preserve negative signs and short-prefix long decimals on hard-cut', async () => {
  const collectStream = async (chunks: string[], minChars = 6, maxChars = 48, preserveWhitespace = false) => {
    const stream = new SentenceStream('turn-num', 'neutral', minChars, maxChars, preserveWhitespace)
    const out: Sentence[] = []
    const consumer = (async () => {
      for await (const sentence of stream) out.push(sentence)
    })()
    for (const chunk of chunks) await stream.append(chunk)
    await stream.end()
    await consumer
    return out.map(s => s.text)
  }

  const collectSynthesized = async (chunks: string[], firstSentence = true) => {
    const stream = new SentenceStream('turn-tts', 'neutral', 6, 64)
    const synthesized: string[] = []
    const pipeline = new TTSPipeline(
      {
        productionRtf: 0.3,
        segmentText: true,
        firstBufferSec: 0.5,
        initialFirstBufferSec: 0.25,
        async *synthesize(sentence) {
          synthesized.push(sentence.text)
          yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
        },
      },
      new AbortController().signal,
      () => {},
      { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false }
    )
    const feed = (async () => {
      if (!firstSentence) {
        await stream.append('第一句话先结束。')
      }
      for (const chunk of chunks) await stream.append(chunk)
      await stream.end()
    })()
    for await (const _chunk of pipeline.run(stream)) {
      // drain
    }
    await feed
    return synthesized
  }

  // 1. 48-char hard-cut with "-3" + ".14摄氏度。"
  assert.deepEqual(
    await collectStream(['甲'.repeat(46) + '-3', '.14摄氏度。']),
    ['甲'.repeat(46), '-3.14摄氏度。']
  )

  // 2. 48-char hard-cut where char 48 is "-" followed by "3.14摄氏度。"
  assert.deepEqual(
    await collectStream(['甲'.repeat(47) + '-', '3.14摄氏度。']),
    ['甲'.repeat(47), '-3.14摄氏度。']
  )

  // 3. The adaptive 48-char hard cut keeps the signed decimal intact in synthesize().
  const negSynth = await collectSynthesized(['甲'.repeat(46) + '-3.14摄氏度。'])
  assert.equal(negSynth.some(s => s.endsWith('-')), false, `Split negative sign in ${JSON.stringify(negSynth)}`)
  assert.equal(negSynth.some(s => s.includes('-3.14摄氏度。')), true, `Missing -3.14 in ${JSON.stringify(negSynth)}`)

  // 4. A short prefix and a long decimal that fits in the next 48-char chunk.
  const longDecimal47 = '0.' + '1234567890'.repeat(4) + '12345。'
  for (const first of [true, false]) {
    const longDecSynth = await collectSynthesized(['当前系数为' + longDecimal47], first)
    assert.ok(
      longDecSynth.includes(longDecimal47),
      `Expected intact long decimal in ${JSON.stringify(longDecSynth)}`
    )
  }

  assert.deepEqual(
    await collectStream(['系数是' + longDecimal47]),
    ['系数是', longDecimal47]
  )

  // 5. Over-max numeric token starting at buffer head finishes cleanly with no empty chunks and lossless join
  const overMaxInput = '0.' + '1'.repeat(60) + '。'
  const overMaxParts = await collectStream([overMaxInput.slice(0, 48), overMaxInput.slice(48)], 6, 48, true)
  assert.equal(overMaxParts.every(part => part.length > 0), true)
  assert.equal(overMaxParts.join(''), overMaxInput)
})

test('SentenceStream and TTSPipeline preserve ASCII, math (- U+2212), and fullwidth (- U+FF0D) unary minus signs', async () => {
  const collectPrimary = async (chunks: string[], pauseAfterFirstMs = 0) => {
    const stream = new SentenceStream('turn-minus', 'neutral', 6, 48, false, { maxWaitMs: 20 })
    const out: Sentence[] = []
    const consumer = (async () => {
      for await (const sentence of stream) out.push(sentence)
    })()
    await stream.append(chunks[0])
    if (pauseAfterFirstMs > 0) {
      await new Promise(resolve => setTimeout(resolve, pauseAfterFirstMs))
      assert.equal(out.some(s => /[-\u2212\uFF0D]$/u.test(s.text)), false, `Emitted trailing minus prematurely: ${JSON.stringify(out)}`)
    }
    for (const chunk of chunks.slice(1)) await stream.append(chunk)
    await stream.end()
    await consumer
    return out.map(s => s.text)
  }

  const collectSynthesized = async (chunks: string[], firstSentence = true) => {
    const stream = new SentenceStream('turn-minus-tts', 'neutral', 6, 64)
    const synthesized: string[] = []
    const pipeline = new TTSPipeline(
      {
        productionRtf: 0.3,
        segmentText: true,
        firstBufferSec: 0.5,
        initialFirstBufferSec: 0.25,
        async *synthesize(sentence) {
          synthesized.push(sentence.text)
          yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
        },
      },
      new AbortController().signal,
      () => {},
      { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false }
    )
    const feed = (async () => {
      if (!firstSentence) await stream.append('第一句话先结束。')
      for (const chunk of chunks) await stream.append(chunk)
      await stream.end()
    })()
    for await (const _chunk of pipeline.run(stream)) {
      // drain
    }
    await feed
    return synthesized
  }

  for (const sign of ['-', '\u2212', '\uFF0D']) {
    // 1. 48-char split after digit: primary exact match & final synthesize receives intact `${sign}3.14摄氏度。`
    assert.deepEqual(
      await collectPrimary(['甲'.repeat(46) + sign + '3', '.14摄氏度。']),
      ['甲'.repeat(46), `${sign}3.14摄氏度。`]
    )
    const synth48 = await collectSynthesized(['甲'.repeat(46) + sign + '3', '.14摄氏度。'])
    assert.ok(synth48.includes(`${sign}3.14摄氏度。`), `Missing ${sign}3.14 in ${JSON.stringify(synth48)}`)

    // 2. 48-char split after a minus across a timeout.
    assert.deepEqual(
      await collectPrimary(['甲'.repeat(47) + sign, '3.14摄氏度。'], 40),
      ['甲'.repeat(47), `${sign}3.14摄氏度。`]
    )

    // 3. Adaptive 48-char cut for both the first and subsequent sentences.
    for (const first of [true, false]) {
      const synth48 = await collectSynthesized(['甲'.repeat(46) + sign + '3.14摄氏度。'], first)
      const targetSlice = first ? synth48 : synth48.slice(1)
      assert.deepEqual(targetSlice, ['甲'.repeat(46), `${sign}3.14摄氏度。`])
    }
  }

  // 4. Hyphen and binary subtraction contrasts preserve original characters and do not treat as unary minus
  const hyphenPrimary = await collectPrimary(['甲'.repeat(45) + 'A-3', '.14。'])
  assert.deepEqual(hyphenPrimary, ['甲'.repeat(45) + 'A-', '3.14。'])
  const binaryMinusPrimary = await collectPrimary(['甲'.repeat(44) + '10\u22123', '.14。'])
  assert.deepEqual(binaryMinusPrimary, ['甲'.repeat(44) + '10\u2212', '3.14。'])
})

test('SentenceStream and TTSPipeline keep bracket-wrapped full-length decimals intact', async () => {
  const n32 = '-0.' + '1234567890'.repeat(2) + '123456789' // 32 chars
  const n48 = '-0.' + '1234567890'.repeat(4) + '12345'     // 48 chars
  assert.equal(Array.from(n32).length, 32)
  assert.equal(Array.from(n48).length, 48)

  const collectPrimary = async (chunks: string[], minChars = 6, maxChars = 48, preserveWhitespace = false) => {
    const stream = new SentenceStream('turn-bracket', 'neutral', minChars, maxChars, preserveWhitespace)
    const out: Sentence[] = []
    const consumer = (async () => {
      for await (const sentence of stream) out.push(sentence)
    })()
    for (const chunk of chunks) await stream.append(chunk)
    await stream.end()
    await consumer
    return out.map(s => s.text)
  }

  const collectSynthesized = async (chunks: string[], firstSentence = true) => {
    const stream = new SentenceStream('turn-bracket-tts', 'neutral', 6, 48)
    const synthesized: string[] = []
    const pipeline = new TTSPipeline(
      {
        productionRtf: 0.3,
        segmentText: true,
        firstBufferSec: 0.5,
        initialFirstBufferSec: 0.25,
        async *synthesize(sentence) {
          synthesized.push(sentence.text)
          yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
        },
      },
      new AbortController().signal,
      () => {},
      { ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false }
    )
    const feed = (async () => {
      if (!firstSentence) await stream.append('第一句话先结束。')
      for (const chunk of chunks) await stream.append(chunk)
      await stream.end()
    })()
    for await (const _chunk of pipeline.run(stream)) {
      // drain
    }
    await feed
    return synthesized
  }

  // 1. Adaptive 48-char whole chunk for both the first and subsequent sentences.
  for (const first of [true, false]) {
    const synth = await collectSynthesized([`（${n32}）`], first)
    const targetSlice = first ? synth : synth.slice(1)
    assert.deepEqual(targetSlice, [`（${n32}）`])
  }

  // 2. A 32-char SentenceStream does not emit a partial number before the closing bracket arrives.
  const crossStream = new SentenceStream('turn-bracket-cross', 'neutral', 12, 32, true)
  const crossOut: Sentence[] = []
  const crossConsumer = (async () => {
    for await (const sentence of crossStream) crossOut.push(sentence)
  })()
  await crossStream.append('（' + n32.slice(0, 31))
  assert.equal(crossOut.length, 0)
  await crossStream.append(n32.slice(31))
  assert.equal(crossOut.length, 0)
  await crossStream.append('）')
  await crossStream.end()
  await crossConsumer
  assert.deepEqual(crossOut.map(s => s.text), [`（${n32}）`])

  // 3. 48-char primary: whole chunk and split closing bracket; adaptive lossless join.
  assert.deepEqual(await collectPrimary([`（${n48}）`]), [`（${n48}）`])
  assert.deepEqual(await collectPrimary([`（${n48}`, '）']), [`（${n48}）`])
  const n48Synth = await collectSynthesized([`（${n48}）`], true)
  assert.equal(n48Synth.every(part => part.length > 0), true)
  assert.equal(n48Synth.join(''), `（${n48}）`)

  // 4. Half-width brackets, EOF without closing bracket, and over-limit decimal inside brackets
  assert.deepEqual(await collectSynthesized([`(${n32})`], true), [`(${n32})`])
  assert.deepEqual(await collectPrimary([`（${n32}`], 12, 32, true), [`（${n32}`])
  const overLimit = await collectPrimary([`（${n32}0）`], 12, 32, true)
  assert.equal(overLimit.every(part => part.length > 0), true)
  assert.equal(overLimit.join(''), `（${n32}0）`)
})
