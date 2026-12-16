import assert from 'node:assert/strict'
import childProcess, { type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import { Writable } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Payload, ServerPayloads } from '../contracts/index'
import { BliveChatHostManager, isTaskkillProcessNotFound } from '../server/BliveChatHostManager'
import { ContextManager } from '../server/ContextManager'
import { CosyEngine } from '../server/CosyEngine'
import { DeviceSink } from '../server/DeviceSink'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { Window } from '../server/Window'
import { parseLaunchArgs, parseSpeakArgs } from '../server/config-source.mjs'
import { attachChildSignals, isMainModule, runAcceptance } from '../tools/accept.mjs'
import { baseSettings, makeDummyConfig, waitForWorker } from './fixtures'

async function fixtureDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function cosyFixture(t: TestContext, script: string, timeouts: { readyMs: number; progressMs: number; writeMs?: number; cancelMs?: number }) {
  const dir = await fixtureDir(t)
  const workerScript = join(dir, 'fake-cosy.mjs')
  await writeFile(workerScript, script)
  const config = makeDummyConfig({
    ttsModel: workerScript,
    ttsSha256: createHash('sha256').update(script).digest('hex'),
    cosyPrompt: join(dir, 'first-spawn'),
    ttsPlaybackMode: 'stream',
  })
  const metrics = new Metrics()
  const observed = new EventEmitter()
  const engine = new CosyEngine(config, metrics, raw => observed.emit(`worker:${raw.type}`, raw), timeouts)
  t.after(() => engine.close())
  const workerEvent = (type: string) => waitForWorker(once(observed, `worker:${type}`, { signal: t.signal }), 4000)
  return { config, metrics, engine, workerEvent, observed, dir }
}

test('Cosy guards a sudden slowdown without learning a short final group or reducing the last interval', async t => {
  const script = `
import { createInterface } from 'node:readline'
const send = x => console.log(JSON.stringify(x))
send({type:'ready',sampleRate:24000,channels:1})
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type !== 'synth') continue
  const times = id.split(',').map(Number)
  for (const elapsed of times) {
    send({type:'callback',id,index,samples:32,elapsed})
    send({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')})
  }
  send({type:'end',id,index,samples:32*times.length,activeGenerationMs:times.at(-1)})
}`
  const { engine, observed, workerEvent } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 3000 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  let now = 0, start = 0
  t.mock.method(performance, 'now', () => now)
  observed.on('worker:callback', e => { now = start + e.elapsed })
  const estimates: (typeof engine.firstGroupTiming)[] = []
  observed.on('worker:pcm', () => estimates.push(engine.firstGroupTiming))
  async function opener(id: string) {
    start = now
    estimates.length = 0
    const sentence = { id, index: 0, text: '好。', emotion: 'neutral' as const }
    for await (const _chunk of engine.synthesize(sentence, new AbortController().signal)) { /* drain */ }
    return estimates[0]
  }
  assert.deepEqual(await opener('550,1175,1860'), { generationMs: 550, projectedIntervalMs: undefined })
  assert.deepEqual(await opener('660,930'), { generationMs: 660, projectedIntervalMs: 750 }) // 625 ms × 1.2
  assert.equal(engine.firstGroupIntervalMs, 625) // ignore the short 270 ms interval
  await opener('500,1230,2000')
  assert.equal((await opener('450,800'))?.projectedIntervalMs, 657)
  assert.equal(engine.firstGroupIntervalMs, 730)
})

test('B01/B02 original PCM-then-error and silent worker scenarios report failure and recover', async t => {
  const script = `
import { createInterface } from 'node:readline'
console.log(JSON.stringify({type:'ready', sampleRate:24000, channels:1}))
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'synth' && (id === 'partial' || id === 'recovered')) {
    const samples = Buffer.alloc(32 * 4)
    console.log(JSON.stringify({type:'pcm',id,index,sampleCount:32,data:samples.toString('base64')}))
    if (id === 'partial') console.log(JSON.stringify({type:'error',id,index,message:'synthetic error after PCM'}))
    else console.log(JSON.stringify({type:'end',id,index,samples:32,activeGenerationMs:10}))
  }
  if (type === 'synth' && id === 'stall') console.log(JSON.stringify({type:'callback',id,index,samples:32}))
}`
  const { config, engine, metrics, workerEvent, dir } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 500 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const originalPid = engine.pid
  const published: Payload<ServerPayloads>[] = []
  const cutoffIds: string[] = []
  let pcm = 0
  const coordinator = new TurnCoordinator({
    config, metrics, tts: engine, runtimeDirectory: dir, context: new ContextManager(async () => ''),
    voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
    device: { ready: true, pid: 0, filler: () => false, submit: async chunk => { pcm += chunk.samples.length }, end: async () => {}, cutoff: async id => { cutoffIds.push(id) } },
    shutdownSignal: new AbortController().signal, observe: () => {}, auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  coordinator.attach({ publish: event => published.push(event), updateSettings() {}, updateStageState() {} }, window)
  try {
    assert.equal(await coordinator.playLocal('partial', '台词。', 'bench', 'neutral'), false)
    assert.equal(metrics.faults.has('tts_sentence'), true)
    assert.equal(pcm, 40)
    assert.deepEqual(published.flatMap(event => event.type === 'speak_done' && event.id === 'partial' ? [event.ok] : []), [false])
    assert.equal(await coordinator.playLocal('recovered', '下一句。', 'bench', 'neutral'), true)
    assert.equal(pcm, 104)
    assert.equal(metrics.health().faults.includes('tts_sentence'), false)
    assert.equal(metrics.health().status, 'ready')
    assert.equal(metrics.counters.get('tts_sentence'), 1)
    t.diagnostic('B13: successful next playback cleared the active sentence fault; the counter stayed at 1')
    t.diagnostic('B02: 40 partial PCM samples, speak_done.ok=false; the next synthesis succeeded on the same worker')

    const started = workerEvent('callback')
    const replacement = workerEvent('ready')
    const failed = assert.rejects(coordinator.playLocal('stall', '台词。', 'bench', 'neutral'), /progress timeout/u)
    await started
    await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'while-stalled', voice: 'bench' })
    assert.ok(published.some(event => event.type === 'ack' && event.requestId === 'while-stalled' && !event.ok))
    await failed
    assert.deepEqual(cutoffIds, ['stall'])
    assert.deepEqual(published.flatMap(event => event.type === 'speak_done' && event.id === 'stall' ? [[event.ok, event.cancelled]] : []), [[false, false]])
    await replacement
    assert.notEqual(engine.pid, originalPid)
    assert.equal(await coordinator.playLocal('recovered', '下一句。', 'bench', 'neutral'), true)
    t.diagnostic('B01: silent turn cut off once and exited automatically; replacement worker completed the next turn')
  } finally {
    coordinator.close()
    window.close()
  }
})

test('B01 restarts a worker that never sends ready', async t => {
  const script = `
import { existsSync, writeFileSync } from 'node:fs'
if (existsSync(process.argv[2])) console.log(JSON.stringify({type:'ready',sampleRate:24000,channels:1}))
else writeFileSync(process.argv[2], String(process.pid))
process.stdin.resume()
`
  const { dir, engine, metrics, workerEvent } = await cosyFixture(t, script, { readyMs: 500, progressMs: 500 })
  const ready = workerEvent('ready')
  await engine.start()
  const originalPid = engine.pid
  assert.equal(engine.ready, false)
  await ready
  assert.notEqual(engine.pid, originalPid)
  assert.equal(engine.ready, true)
  assert.equal(metrics.faults.has('tts_exit'), false)
  assert.equal(await readFile(join(dir, 'first-spawn'), 'utf8'), String(originalPid))
})

test('B01 pauses the watchdog on exhausted native credits and resumes it after consumption', async t => {
  const script = `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let credits, left, message
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'cancel') {
    setTimeout(() => send({type:'end',id,index,cancelled:true}), 550)
    continue
  }
  if (type === 'synth') { credits = 4; left = id.startsWith('tail-stall') ? 1 : 8; message = {id,index} }
  else credits++
  while (left > 0 && credits > 0) {
    left--; credits--
    const sampleCount = id === 'tiny' ? 2 : 32
    send({type:'pcm',...message,sampleCount,data:Buffer.alloc(sampleCount * 4).toString('base64')})
    if (left === 0 && !id.startsWith('tail-stall')) send({type:'end',...message,samples:sampleCount * 8,activeGenerationMs:10})
  }
}`
  const { engine, workerEvent } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 350 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const originalPid = engine.pid
  const sentence = (id: string) => ({ id, index: 0, text: '台词。', emotion: 'neutral' as const })
  const collect = async (id: string) => {
    let total = 0
    for await (const chunk of engine.synthesize(sentence(id), new AbortController().signal)) total += chunk.samples.length
    return total
  }
  const source = engine.synthesize(sentence('backpressure'), new AbortController().signal)
  const first = await source.next()
  assert.equal(first.done, false)
  await delay(800)
  assert.equal(engine.pid, originalPid)
  let total = first.value.samples.length
  for await (const chunk of source) total += chunk.samples.length
  assert.equal(total, 512)
  assert.equal(await collect('tiny'), 32)

  const abort = new AbortController()
  const cancelled = engine.synthesize(sentence('tail-stall'), abort.signal)
  assert.equal((await cancelled.next()).done, false)
  abort.abort()
  assert.equal((await cancelled.next()).done, true)
  await delay(500)
  assert.equal(engine.pid, originalPid)
  await assert.rejects(collect('tail-stall-next'), /progress timeout/u)
})

test('Cosy cancellation during a blocked stdin write settles and replaces the stalled worker', async t => {
  const { engine, workerEvent } = await cosyFixture(t, `
import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
if (!existsSync(process.argv[2])) {
  writeFileSync(process.argv[2], 'paused')
  setTimeout(() => process.stdin.resume(), 1500)
} else {
  for await (const line of createInterface({input:process.stdin})) {
    const {type,id,index} = JSON.parse(line)
    if (type !== 'synth') continue
    send({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')})
    send({type:'end',id,index,samples:32,activeGenerationMs:10})
  }
}`, { readyMs: 3000, progressMs: 1500, writeMs: 200 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const pid = engine.pid
  const abort = new AbortController()
  const sentence = { id: 'next', index: 0, text: '测试。', emotion: 'neutral' as const }
  // Saturate the paused reader with individually valid frames. A single 1 MiB
  // synth command would be rejected before reaching the pipe.
  const stdin = engine['worker']!.child.stdin
  const credit = JSON.stringify({ type: 'credit', id: 'previous', index: 0 }) + '\n'
  assert.equal(stdin.write(credit.repeat(32768)), false)
  const pending = engine.synthesize({ ...sentence, id: 'blocked' }, abort.signal).next()
  const replacement = workerEvent('ready')
  abort.abort()
  assert.equal((await pending).done, true)
  assert.equal(engine.ready, false)
  await replacement
  assert.notEqual(engine.pid, pid)
  let samples = 0
  for await (const chunk of engine.synthesize(sentence, new AbortController().signal)) samples += chunk.samples.length
  assert.equal(samples, 64)
})

const sentenceFor = (id: string) => ({ id, index: 0, text: '测试。', emotion: 'neutral' as const })
const flowWorker = `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let cancelling = false
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  const pcm = {type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')}
  const end = {type:'end',id,index,samples:32,activeGenerationMs:10}
  if (type === 'synth') {
    if (cancelling) throw Error('synth before cancellation settled')
    if (id === 'callbacks') {
      const noise = setInterval(() => send({type:'callback',id,index,samples:32}), 30)
      process.stdin.once('end', () => clearInterval(noise))
      continue
    }
    send(pcm)
    if (id === 'queued') { send(pcm); send(pcm); send(pcm); send({type:'full'}) }
    if (id === 'ended') { send(end); send({type:'flushed'}) }
    if (id === 'bad-end') send({...end,samples:999})
  } else if (type === 'cancel') {
    cancelling = true
    send({type:'cancelling'})
    if (id !== 'stuck') setTimeout(() => {
      send(pcm)
      send({...end,cancelled:true})
      cancelling = false
    }, 150)
  } else if (type === 'credit' && id === 'next') send(end)
}`

async function startFlowWorker(t: TestContext) {
  const fixture = await cosyFixture(t, flowWorker, { readyMs: 3000, progressMs: 400, cancelMs: 800 })
  const ready = fixture.workerEvent('ready')
  await fixture.engine.start()
  await ready
  return fixture
}

test('Cosy rejects overlapping consumers and close discards queued PCM synchronously', async t => {
  const { engine, workerEvent } = await startFlowWorker(t)
  const full = workerEvent('full')
  const failures: string[] = []
  const queued = engine.synthesize(sentenceFor('queued'), new AbortController().signal, f => failures.push(f))
  assert.equal((await queued.next()).value.samples.length, 40)
  await full
  await assert.rejects(engine.synthesize(sentenceFor('overlap'), new AbortController().signal).next(), /busy/u)
  const closing = engine.close()
  assert.equal(engine.ready, false)
  assert.equal((await queued.next()).done, true)
  await closing
  assert.deepEqual(failures, ['partial'])
})

for (const reason of ['abort', 'abort-during-end', 'abort-after-end', 'exit']) {
  test(`a suspended Cosy iterator cannot detach its successor after ${reason}`, { timeout: 6000 }, async t => {
    const { engine, workerEvent } = await startFlowWorker(t)
    const old = new AbortController()
    const flushed = reason.includes('end') ? workerEvent('flushed') : null
    if (reason === 'abort-during-end') void workerEvent('end').then(() => old.abort())
    const first = engine.synthesize(sentenceFor(flushed ? 'ended' : 'old'), old.signal)
    assert.equal((await first.next()).done, false)
    const pid = engine.pid
    if (reason === 'exit') {
      const ready = workerEvent('ready')
      engine['worker']!.child.kill()
      await ready
      assert.notEqual(engine.pid, pid)
    } else if (flushed) {
      await flushed
      if (reason === 'abort-after-end') old.abort()
      assert.equal(old.signal.aborted, true)
    } else {
      const cancelling = workerEvent('cancelling')
      old.abort()
      await cancelling
    }
    const currentPid = engine.pid
    const next = engine.synthesize(sentenceFor('next'), new AbortController().signal)
    assert.equal((await next.next()).value.samples.length, 40)
    if (reason === 'exit') await assert.rejects(first.next(), /exit=/u)
    else assert.equal((await first.next()).done, true)
    assert.equal((await next.next()).value.samples.length, 24)
    assert.equal((await next.next()).done, true)
    assert.equal(engine.pid, currentPid)
    if (reason === 'abort') assert.equal(engine.pid, pid)
  })
}

test('a stuck Cosy cancel expires independently and a waiting sentence can itself be aborted', async t => {
  const { engine, workerEvent } = await startFlowWorker(t)
  const pid = engine.pid
  const first = engine.synthesize(sentenceFor('stuck'), new AbortController().signal)
  assert.equal((await first.next()).done, false)
  const cancelling = workerEvent('cancelling')
  const ready = workerEvent('ready')
  await first.return(undefined)
  await cancelling
  const waiting = new AbortController()
  const skipped = engine.synthesize(sentenceFor('skip'), waiting.signal).next()
  waiting.abort()
  assert.equal((await skipped).done, true)
  await ready
  assert.notEqual(engine.pid, pid)
  let samples = 0
  for await (const chunk of engine.synthesize(sentenceFor('next'), new AbortController().signal)) samples += chunk.samples.length
  assert.equal(samples, 64)
})

test('matching Cosy end totals cannot credit implausibly short Mandarin output as complete', async t => {
  const { engine, metrics } = await startFlowWorker(t)
  const signal = new AbortController().signal
  const failures: string[] = []
  const input = { ...sentenceFor('ended'), text: '今天的海风吹过蓝色风筝，录音里可以听见这段完整的话。' }
  let samples = 0
  for await (const chunk of engine.synthesize(input, signal, f => failures.push(f))) samples += chunk.samples.length
  assert.equal(samples, 64)
  assert.deepEqual(failures, ['partial'])
  assert.equal(metrics.counters.get('tts.short_audio'), 1)
  assert.equal(metrics.faults.has('tts_sentence'), true)
  assert.equal(engine.productionRtf, 1)
  for await (const _ of engine.synthesize(sentenceFor('next'), signal, f => failures.push(f))) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 7.5)
})

test('invalid Cosy end totals cannot change RTF and callback chatter cannot mask missing PCM', { timeout: 5000 }, async t => {
  const { engine } = await startFlowWorker(t)
  const failures: string[] = []
  const signal = new AbortController().signal
  for await (const _ of engine.synthesize(sentenceFor('bad-end'), signal, f => failures.push(f))) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 1)
  await assert.rejects(engine.synthesize(sentenceFor('callbacks'), signal).next(), /progress timeout/u)
})

test('Cosy exit breaks a real DeviceSink credit wait and the same sink plays the next turn', { timeout: 8000 }, async t => {
  const { config, engine, metrics, dir, workerEvent } = await startFlowWorker(t)
  const events = new EventEmitter()
  const replies: string[] = []
  const device = new DeviceSink(config, metrics, () => {}, frame => {
    replies.push(frame.type === 'first_submit' ? `first_submit:${frame.id}` : String(frame.type))
    events.emit(String(frame.type))
  }, null, { workerArgs: ['-e', `
    const send = frame => console.log(JSON.stringify(frame))
    send({type:'ready'})
    send({type:'capacity',samples:1})
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {type,id} = JSON.parse(line)
      if (type === 'submit') send({type:'submitted'})
      if (type === 'cutoff') {
        send({type:'cutoff_done',id})
        send({type:'capacity',samples:64})
      }
      if (type === 'end') send({type:'ended',id,ts:Date.now()})
    })`] })
  t.after(() => device.close())
  const ready = once(events, 'ready')
  device.start()
  await ready
  const devicePid = device.pid
  const coordinator = new TurnCoordinator({
    config, metrics, tts: engine, device, runtimeDirectory: dir, context: new ContextManager(async () => ''),
    voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
    shutdownSignal: new AbortController().signal, observe: () => {}, auditDirectory: null,
  })
  const window = new Window(metrics, coordinator.schedule, coordinator.canTriggerFiller)
  coordinator.attach({ publish() {}, updateSettings() {}, updateStageState() {} }, window)
  t.after(() => { coordinator.close(); window.close() })
  const submitted = once(events, 'submitted')
  const failed = assert.rejects(coordinator.playLocal('queued', '测试。', 'bench', 'neutral'), /exit=/u)
  await submitted
  const replacement = workerEvent('ready')
  engine['worker']!.child.kill()
  await failed
  await replacement
  assert.equal(await coordinator.playLocal('next', '下一句。', 'bench', 'neutral'), true)
  assert.equal(device.pid, devicePid)
  assert.deepEqual(replies, [
    'ready', 'capacity', 'first_submit:queued', 'submitted', 'cutoff_done',
    'capacity', 'first_submit:next', 'submitted', 'submitted', 'ended',
  ])
})

test('a worker exit invalidates a full segmented queue before the next pull, even after restart', { timeout: 8000 }, async t => {
  const { engine, workerEvent } = await cosyFixture(t, `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let sent = 0
const data = Buffer.alloc(2400 * 4).toString('base64')
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'cancel') continue
  for (let n = type === 'synth' ? 4 : 1; n > 0; n--) {
    send({type:'pcm',id,index,sampleCount:2400,data})
    if (++sent === 165) send({type:'full'})
  }
}`, { readyMs: 3000, progressMs: 2000 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const pipeline = new TTSPipeline(engine, new AbortController().signal, () => {}, {
    ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false,
  })
  const full = workerEvent('full')
  const stream = pipeline.run((async function* () { yield sentenceFor('filled') })())
  t.after(() => stream.return(undefined).then(() => {}))
  assert.equal((await stream.next()).done, false)
  await full
  const replacement = workerEvent('ready')
  engine['worker']!.child.kill()
  await replacement
  await assert.rejects(stream.next(), /exit=/u)
})

test('synchronous Cosy spawn failure leaves start retryable', async t => {
  const { engine, workerEvent, config } = await cosyFixture(t, flowWorker, { readyMs: 3000, progressMs: 400 })
  const exe = config.ttsExecutable
  config.ttsExecutable = ''
  await assert.rejects(engine.start(), { code: 'ERR_INVALID_ARG_VALUE' })
  config.ttsExecutable = exe
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  assert.equal(engine.ready, true)
})

class FakeHost extends EventEmitter {
  readonly pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout = null
  readonly stderr = null
  finish() {
    this.exitCode = 0
    this.emit('close', 0, null)
  }
  get child(): ChildProcess { return this as unknown as ChildProcess }
}

test('R05 BliveChat drains both pipes without unbounded logging while disk is stalled', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  const stdout = new EventEmitter(), stderr = new EventEmitter()
  Object.assign(child, { stdout, stderr })
  let release!: () => void
  const lines: string[] = []
  const log = new Writable({
    highWaterMark: 16384,
    write(chunk, _, done) {
      lines.push(chunk.toString())
      if (chunk.length === 16384) release = done
      else done()
    },
  })
  const mock = t.mock.method(fs, 'createWriteStream', () => log)
  syncBuiltinESMExports()
  let live = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, probeUrl: async () => live ? 'blivechat' : 'offline',
    spawnProcess: () => { live = true; return child.child }, killTree: async () => child.finish(),
  })
  try {
    await manager.start()
    const chunk = Buffer.alloc(16384)
    for (let i = 0; i < 128; i++) {
      stdout.emit('data', chunk)
      stderr.emit('data', chunk)
    }
    assert.equal(log.writableLength, chunk.length)
    release()
    assert.match(lines.at(-1)!, /dropped 4177920 bytes/)
    stdout.emit('data', Buffer.from('recovered'))
    assert.equal(lines.at(-1), 'recovered')
    stdout.emit('data', chunk)
    stderr.emit('data', chunk)
    child.finish()
    const closed = manager.close()
    const released = delay(20).then(() => release())
    await closed
    assert.equal(log.writableFinished, true)
    await released
    assert.match(lines.at(-1)!, /dropped 16384 bytes/)
    assert.equal(lines.filter(line => line.includes('dropped')).length, 2)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    await manager.close()
  }
})

test('R05 closing cancels a stalled launch log before spawning BliveChat', { timeout: 2000 }, async t => {
  const dir = await fixtureDir(t)
  let started!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  let release!: () => void
  const log = new Writable({ write(_chunk, _enc, done) { release = done; started() } })
  const mock = t.mock.method(fs, 'createWriteStream', () => log)
  syncBuiltinESMExports()
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir, probeUrl: async () => 'offline',
    spawnProcess: () => assert.fail('spawned after close'),
  })
  try {
    const start = assert.rejects(manager.start(), /内核正在关闭/u)
    await writing
    await manager.close()
    await start
    assert.equal(log.destroyed, true)
    assert.equal(manager.status.state, 'stopped')
  } finally {
    release?.()
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('B03 original mkdir failure rolls back startup and allows a retry', async t => {
  const dir = await fixtureDir(t)
  const notDirectory = join(dir, 'regular-file')
  await writeFile(notDirectory, 'fixture')
  const child = new FakeHost()
  let reachable = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: notDirectory, probeUrl: async () => reachable ? 'blivechat' : 'offline',
    spawnProcess: () => { reachable = true; return child.child }, killTree: async () => child.finish(),
  })
  t.after(() => manager.close())
  await assert.rejects(manager.start(), /EEXIST|ENOTDIR/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  assert.ok(manager.status.error)
  await rm(notDirectory)
  assert.equal(await manager.start(), 'started')
  await manager.stop()
  t.diagnostic('B03: mkdir failure restored stopped/unmanaged/no PID; retry started and stopped the fixture')
})

test('B03 original unconfirmed exit fails stop, retains ownership and permits retry', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  let killAttempts = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: async () => spawned ? 'blivechat' : 'offline', spawnProcess: () => { spawned = true; return child.child },
    killTree: async () => { if (++killAttempts === 2) child.finish() }, stopTimeoutMs: 30,
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  await assert.rejects(manager.stop(), /进程退出超时/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['error', true, child.pid])
  await assert.rejects(manager.start(), /重试停止/u)
  assert.equal(await manager.stop(), 'stopped')
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  t.diagnostic('B03: stop failed with original PID retained; only observed close released ownership')
})

test('B03 failed log open and failed kill command report errors without losing the owned child', async t => {
  const dir = await fixtureDir(t)
  const logPath = join(dir, 'blivechat-host.log')
  await mkdir(logPath)
  const child = new FakeHost()
  let spawned = false
  let failKill = true
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: async () => spawned ? 'blivechat' : 'offline', spawnProcess: () => { spawned = true; return child.child },
    killTree: async () => { if (failKill) throw new Error('taskkill exit=1'); child.finish() },
  })
  try {
    await assert.rejects(manager.start(), /EISDIR|EACCES|EPERM/u)
    assert.equal(spawned, false)
    assert.equal(manager.status.state, 'stopped')
    await rmdir(logPath)
    assert.equal(await manager.start(), 'started')
    await assert.rejects(manager.close(), /taskkill exit=1/u)
    assert.equal(manager.status.pid, child.pid)
    assert.equal(manager.status.state, 'error')
  } finally {
    failKill = false
    await manager.close()
  }
  assert.equal(manager.status.pid, null)
})

test('B03 shutdown during initial probing prevents a late child spawn', async t => {
  const dir = await fixtureDir(t)
  let finishProbe!: (state: 'offline') => void
  const probing = new Promise<'offline'>(resolve => { finishProbe = resolve })
  const observed = new EventEmitter()
  const manager = new BliveChatHostManager({
    executablePath: process.execPath, runtimeDirectory: dir,
    probeUrl: () => { observed.emit('probe'); return probing },
    spawnProcess: () => assert.fail('spawn after shutdown started'),
  })
  const probe = once(observed, 'probe')
  const start = assert.rejects(manager.start(), /内核正在关闭/u)
  await probe
  const closed = manager.close()
  finishProbe('offline')
  await Promise.all([start, closed])
  assert.equal(manager.status.state, 'stopped')
})

test('M05 parent exit releases ownership before pipes close and late close cannot release the next host', async t => {
  const dir = await fixtureDir(t)
  const old = new FakeHost()
  const next = new FakeHost()
  let running: FakeHost | null = null
  let starts = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    probeUrl: async () => running === null ? 'offline' : 'blivechat',
    spawnProcess: () => {
      running = ++starts === 1 ? old : next
      return running.child
    },
    killTree: async target => {
      assert.equal(target, next.child)
      next.finish()
    },
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  running = null
  old.exitCode = 1
  old.emit('exit', 1, null)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
  assert.equal(await manager.stop(), 'already_stopped')
  assert.equal(await manager.start(), 'started')
  old.emit('close', 1, null)
  assert.equal(manager.status.state, 'running')
  assert.equal(await manager.stop(), 'stopped')
})

test('B03 stop settles cleanly when child closes before killTree rejects', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    probeUrl: async () => (spawned ? 'blivechat' : 'offline'),
    spawnProcess: () => {
      spawned = true
      return child.child
    },
    killTree: async () => {
      child.finish()
      throw new Error('taskkill race exit=128')
    },
  })
  t.after(() => manager.close())
  assert.equal(await manager.start(), 'started')
  assert.equal(await manager.stop(), 'stopped')
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
})

test('B03 early exit and close during starting skips killTree and restores stopped state', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let killCalls = 0
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    pollIntervalMs: 5,
    probeUrl: async () => 'offline',
    spawnProcess: () => {
      setTimeout(() => {
        child.exitCode = 1
        child.emit('exit', 1, null)
        child.emit('close', 1, null)
      }, 5)
      return child.child
    },
    killTree: async () => {
      killCalls++
    },
  })
  t.after(() => manager.close())
  await waitForWorker(assert.rejects(manager.start(), /提前退出/u), 3000)
  assert.equal(killCalls, 0)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['stopped', false, null])
})

test('B03 late killTree rejection after stopTimeoutMs does not trigger unhandledRejection', async t => {
  const dir = await fixtureDir(t)
  const child = new FakeHost()
  let spawned = false
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const manager = new BliveChatHostManager({
    executablePath: process.execPath,
    runtimeDirectory: dir,
    stopTimeoutMs: 25,
    probeUrl: async () => (spawned ? 'blivechat' : 'offline'),
    spawnProcess: () => {
      spawned = true
      return child.child
    },
    killTree: async () => {
      await delay(60)
      throw new Error('late taskkill failure')
    },
  })
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled)
    child.finish()
    await manager.close()
  })
  assert.equal(await manager.start(), 'started')
  await assert.rejects(manager.stop(), /进程退出超时/u)
  assert.deepEqual([manager.status.state, manager.status.managed, manager.status.pid], ['error', true, child.pid])
  await delay(80)
  assert.deepEqual(unhandled, [])
})

test('isTaskkillProcessNotFound matches numeric exit code 128 only', () => {
  assert.equal(isTaskkillProcessNotFound(Object.assign(new Error('not found'), { code: 128 })), true)
  assert.equal(isTaskkillProcessNotFound({ code: 128 }), true)
  assert.equal(isTaskkillProcessNotFound({ code: 1 }), false)
  assert.equal(isTaskkillProcessNotFound({ code: '128' }), false)
  assert.equal(isTaskkillProcessNotFound({ code: 'ENOENT' }), false)
  assert.equal(isTaskkillProcessNotFound(null), false)
  assert.equal(isTaskkillProcessNotFound(undefined), false)
})

test('accept entrypoint matches Windows paths regardless of casing', () => {
  const moduleUrl = 'file:///C:/Repo/tools/accept.mjs'
  assert.equal(isMainModule(String.raw`c:\repo\tools\accept.mjs`, moduleUrl, 'win32'), true)
  assert.equal(isMainModule(String.raw`c:\repo\tools\other.mjs`, moduleUrl, 'win32'), false)
})

test('B12 original wrapper argv interception verifies record/replay isolation and invalid flags', t => {
  const originalSpawn = childProcess.spawn
  const calls: string[][] = []
  const signals = ['SIGINT', 'SIGTERM'] as const
  const originalListeners = signals.map(signal => process.listeners(signal))
  childProcess.spawn = ((_bin: string, args: string[]) => { calls.push(args); return new EventEmitter() }) as typeof childProcess.spawn
  syncBuiltinESMExports()
  try {
    runAcceptance(['record', '--out', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    runAcceptance(['replay', '--input', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    assert.deepEqual(calls.map(args => args.slice(3)), [
      ['--record', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
      ['--input', 'fixture.jsonl', '--speed', '1', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
    ])
    assert.throws(() => runAcceptance(['record', '--out', 'fixture.jsonl', '--config']), /argument/u)
    assert.throws(() => runAcceptance(['replay', '--input', 'fixture.jsonl', '--runtime-dri', 'isolated-state']), /Unknown option/u)
    for (const args of [['record', '--out', '-h'], ['record', '--out', '-myfile'], ['replay', '--input', '-v'],
      ['record', '--out', 'fixture.jsonl', '--runtime-dir', '-c']])
      assert.throws(() => runAcceptance(args), /requires a value/u)
    assert.equal(calls.length, 2)
    runAcceptance(['record', '--out=-h', '--runtime-dir=-c'])
    runAcceptance(['replay', '--input', '-'])
    runAcceptance(['tts', '--text=-h'])
    const record = parseLaunchArgs(calls[2].slice(3))
    assert.equal(record.options.get('--record'), '-h')
    assert.equal(record.options.get('--runtime-dir'), '-c')
    assert.equal(parseLaunchArgs(calls[3].slice(3)).options.get('--input'), '-')
    assert.equal(parseSpeakArgs(calls[4].slice(3)).text, '-h')
    t.diagnostic('B12: both original argv lists included --config and --runtime-dir; invalid flags did not launch a child')
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!originalListeners[index].includes(listener)) process.removeListener(signal, listener)
      }
    })
  }
})

function childSignals(platform: NodeJS.Platform) {
  const signals = new EventEmitter()
  const kills: Array<NodeJS.Signals | number | undefined> = []
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: NodeJS.Signals | number) {
      kills.push(signal)
      return true
    },
  })
  attachChildSignals(child, { platform, forceKillMs: 10, signals })
  return { signals, child, kills }
}

test('accept Windows first SIGINT leaves the child to exit gracefully and clears its deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [])
  child.emit('exit', 0)
  assert.deepEqual(signals.eventNames(), [])
  await delay(30)
  assert.deepEqual(kills, [])
})

test('accept Windows second SIGINT force-kills immediately', () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [undefined])
  child.emit('error', new Error('child failed'))
  assert.deepEqual(signals.eventNames(), [])
})

test('accept Windows first SIGINT force-kills a stalled child at the deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  await delay(30)
  assert.deepEqual(kills, [undefined])
  child.emit('exit', null, 'SIGTERM')
})

test('accept forwards non-Windows signals and Windows SIGTERM only to a live child', () => {
  const linux = childSignals('linux')
  linux.signals.emit('SIGINT')
  linux.signals.emit('SIGTERM')
  assert.deepEqual(linux.kills, ['SIGINT', 'SIGTERM'])
  linux.child.emit('exit', 0)

  const windows = childSignals('win32')
  windows.signals.emit('SIGTERM')
  windows.child.exitCode = 0
  windows.signals.emit('SIGTERM')
  assert.deepEqual(windows.kills, ['SIGTERM'])
  windows.child.emit('exit', 0)

  const linuxTtySignals = new EventEmitter()
  const linuxTtyKills: Array<number | NodeJS.Signals | undefined> = []
  const linuxTtyChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: number | NodeJS.Signals) {
      linuxTtyKills.push(signal)
      return true
    },
  })
  attachChildSignals(linuxTtyChild, { platform: 'linux', forceKillMs: 10, signals: linuxTtySignals, sharedConsole: true })
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, [])
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, ['SIGKILL'])
  linuxTtyChild.emit('exit', 0)
})
