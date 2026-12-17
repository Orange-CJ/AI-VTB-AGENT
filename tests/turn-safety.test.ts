import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type ServerResponse } from 'node:http'
import { initial, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import { CosyEngine } from '../server/CosyEngine'
import { WorkerProcess } from '../server/WorkerProcess'
import { DeviceSink } from '../server/DeviceSink'
import { makeDummyConfig, makeEvent } from './fixtures'
import { compactForSafety, ContentSafetyFilter } from '../server/ContentSafety'
import { writeDelta, finishStream } from './fixtures/sse'
import { secondSentence, deferred, setupTurn } from './fixtures/turn'
import { setupCoordinator } from './fixtures/coordinator'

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

test('TurnCoordinator caps visible replies by Unicode character count', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, input)
  })
  await turn.start()
  const text = turn.events.flatMap(event =>
    event.type === 'control' && event.text_chunk !== undefined ? [event.text_chunk] : []
  ).join('')
  assert.equal(text, '鲸😀'.repeat(initial.maxReplyChars / 2))
})

for (const [name, mode, chunks, word, blockedReply, expected, allowed = false] of [
  ['keycap split in SSE', 'stream', ['这段台词出现了违1', '\uFE0F', '\u20E3禁词哦。' + secondSentence.repeat(36)], '违禁词', '', []],
  ['first job', 'adaptive', ['本轮是3号选手。'], '三号选手', '换个话题。', []],
  ['native emoji stripping', 'adaptive', ['听听违❶🄂禁词。'], '违禁词', '', []],
  ['across jobs', 'adaptive', ['本轮1[emotion:sad]2号选手。'], '一二号选手', '', ['本轮一']],
  ['per-job number boundaries', 'adaptive', ['本轮1[emotion:sad]2号选手。'], '十二号选手', '', ['本轮一', '二号选手。'], true],
  ['past a skipped job', 'adaptive', ['本轮1[emotion:sad]空音频[emotion:happy]2号选手。'], '一二号选手', '', ['本轮一', '空音频']],
  ['blocked fallback caption', 'stream', ['违禁词'], '违禁词', '违禁词。', []],
  ['blocked fallback speech', 'sentence', ['违禁词'], '三号选手', '3号选手。', []],
] as const) {
  test('Cosy speech safety handles ' + name, async t => {
    const tts = new CosyEngine(makeDummyConfig(), new Metrics())
    const worker = new WorkerProcess(process.execPath, [], async () => {}, () => {})
    tts['worker'] = worker
    tts.ready = true
    const spoken: string[] = []
    worker.send = async raw => {
      const { type, id, index, text } = raw as Sentence & { type: string }
      if (type !== 'synth') return
      spoken.push(text)
      if (text === '空音频') {
        await tts['receive'](worker, { type: 'end', id, index, cancelled: true })
        return
      }
      const data = Buffer.from(new Float32Array(240).fill(0.25).buffer).toString('base64')
      await tts['receive'](worker, { type: 'pcm', id, index, sampleCount: 240, data })
      await tts['receive'](worker, { type: 'end', id, index, samples: 240, activeGenerationMs: 1 })
    }
    const turn = await setupTurn(t, (_, response) => {
      for (const chunk of chunks) writeDelta(response, chunk)
      // The blocked opener must also wake a full sentence queue and a stalled SSE reader.
      if (chunks.length === 1) finishStream(response)
    }, { tts, ttsPlaybackMode: mode, blockedWords: ['违禁词', word], blockedReply })
    const done = await turn.start(makeEvent({ tags: ['sc'] }))
    assert.deepEqual(spoken, expected)
    assert.equal(done.ok, allowed)
    assert.equal(done.cancelled, false)
    assert.equal(done.captionOnly, undefined)
    assert.equal(turn.metrics.counters.get('safety.blocked') ?? 0, allowed ? 0 : 1)
    assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, allowed ? 'replied' : 'filtered')
    assert.equal(turn.context.getMemorySnapshot().pairs.length, allowed ? 1 : 0)
    const caption = turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join('')
    assert.ok(!caption.includes('违禁词'))
    if (allowed) assert.equal(caption, '本轮12号选手。')
    assert.equal(turn.deviceCalls.filter(call => call === 'cutoff').length, !allowed && caption ? 1 : 0)
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.reason), !allowed && caption ? ['safety'] : [])
  })
}

for (const tail of [401, 429, 'usage', 'interrupt', 'shutdown'] as const) {
  test('speech safety cuts audio but keeps the bounded SSE tail for ' + tail, async t => {
    let response!: ServerResponse
    let requests = 0
    const blocked = deferred()
    const tts = new CosyEngine(makeDummyConfig(), new Metrics())
    tts['worker'] = new WorkerProcess(process.execPath, [], async () => {}, () => {})
    tts.ready = true
    t.after(() => tts.close())
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      requests++
      response = res
      res.write('data: {"choices":[{"delta":{"content":"本轮是3号选手。"},"finish_reason":"stop"}]}\n\n')
    }, {
      tts, ttsPlaybackMode: 'adaptive', blockedWords: ['三号选手'],
      observe(source, event) { if (source === 'safety' && event.type === 'blocked') blocked.resolve() },
    })
    const c = turn.coordinator
    const done = turn.start(makeEvent({ tags: ['sc'] }), 2500)
    await Promise.race([blocked.promise, done])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(turn.deviceCalls, ['cutoff'])
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.reason), ['safety'])
    if (typeof tail === 'number') {
      turn.window.accept(makeEvent({ uid: '2002', tags: ['sc'] }))
      turn.window.flush()
      response.end('data: ' + JSON.stringify({ status: tail, error: { code: tail } }) + '\n\ndata: [DONE]\n\n')
    } else if (tail === 'usage') {
      response.end('data: {"choices":[],"usage":{"completion_tokens":5}}\n\ndata: [DONE]\n\n')
    } else if (tail === 'interrupt') {
      await c.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
    } else c.close()
    const result = await done
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, false)
    assert.equal(requests, 1)
    assert.equal(c.llmState, tail === 401 ? 'auth_failed' : tail === 429 ? 'cooldown' : 'idle')
    assert.equal(c.pendingCount, tail === 429 ? 1 : 0)
    assert.equal(c.operatorStatus.recentPaid[0].outcome, 'filtered')
    assert.equal(turn.context.getMemorySnapshot().pairs.length, 0)
    assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
    if (tail === 'usage') assert.deepEqual(turn.events.find(e => e.type === 'metrics')?.usage, { completion_tokens: 5 })
  })
}

for (const blockedReply of ['', '也包含违禁词']) {
  test('filtered SSE tail leaves SC free to preempt a gift with ' + (blockedReply ? 'blocked' : 'empty') + ' fallback', async t => {
    let response!: ServerResponse
    const blocked = deferred()
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      if (response) return // Keep the gift waiting for its first token.
      response = res
      res.write('data: {"choices":[{"delta":{"content":"违禁词"},"finish_reason":"stop"}]}\n\n')
    }, {
      blockedWords: ['违禁词'], blockedReply,
      observe(source, event) { if (source === 'safety' && event.type === 'blocked') blocked.resolve() },
    })
    const done = turn.start()
    await Promise.race([blocked.promise, done])
    await new Promise<void>(resolve => setImmediate(resolve))
    turn.window.accept(makeEvent({ uid: '2002', tags: ['gift'] }))
    turn.window.flush()
    response.end('data: [DONE]\n\n')
    assert.equal((await done).cancelled, false)
    assert.deepEqual(turn.deviceCalls, ['speak_done'])
    const gift = turn.coordinator.operatorStatus.current
    assert.equal(gift?.kind, 'gift')
    turn.window.accept(makeEvent({ uid: '3003', tags: ['sc'] }))
    turn.window.flush()
    await turn.coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
    await turn.coordinator.waitForActiveTurn()
    assert.deepEqual(turn.events.filter(e => e.type === 'BARGE_IN').map(e => e.id), [gift.id])
    assert.equal(turn.metrics.counters.has('priority.interrupt_rate_limited'), false)
    assert.deepEqual(turn.coordinator.operatorStatus.waiting.map(e => e.kind), ['sc', 'gift'])
  })
}

test('M25 safety tail clamped after stop remains truncated in memory', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, '甲'.repeat(initial.maxReplyChars + 1))
    finishStream(response)
  }, { blockedWords: ['不会匹配的词'] })
  const done = await turn.start()
  assert.equal(done.ok, true)
  assert.equal(turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join('').length, initial.maxReplyChars)
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'truncated')
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator maxReplyChars clamp finishes with ok=true and marks viewer replied', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, input)
  })
  const viewer = makeEvent({ uid: '3001', text: '我叫测试员，帮我讲个长故事。' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, true)
  assert.equal(done.cancelled, false)
  assert.equal(turn.window.isCoolingDown(viewer.uid), true)
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator keep-alive same-packet clamp with done+DONE does not crash or overwrite truncated', async t => {
  const input = '鲸😀'.repeat(initial.maxReplyChars)
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      'data: ' +
        JSON.stringify({ choices: [{ delta: { content: input }, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n'
    )
  })
  for (let i = 0; i < 3; i++) {
    const viewer = makeEvent({ uid: `310${i}`, text: '我叫测试员，讲长一点。' })
    const done = await turn.start(viewer)
    assert.equal(done.ok, true)
    assert.equal(done.cancelled, false)
    assert.equal(turn.window.isCoolingDown(viewer.uid), true)
  }
  assert.deepEqual(turn.context.exportState().profiles, {})
})
