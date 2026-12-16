import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig, ttsWorkerPath } from '../server/config'
import { buildCosyWorkerArgs } from '../server/CosyEngine'
import { makeDummyConfig } from './fixtures'

// Explicit opt-in: the native worker loads the real GGUF model on CUDA.
const executable = process.env.COSY_NATIVE_TEST_EXE
test('native Cosy rejects bad frames, frees cancelled slots and reuses the same model', {
  skip: !executable, timeout: 90000,
}, async t => {
  const exe = resolve(executable!)
  const config = process.env.COSY_NATIVE_TEST_CONFIG ? await loadConfig(process.env.COSY_NATIVE_TEST_CONFIG) : undefined
  const args = config ? buildCosyWorkerArgs(config) : ['assets/tts/cosy/Cosy3-F16-F32HiFT.gguf', 'assets/tts/cosy/reference.gguf']
  const child = spawn(exe, args, {
    windowsHide: true,
    env: { ...process.env, PATH: ttsWorkerPath(config ?? makeDummyConfig(), dirname(exe)) },
  })
  const closed = once(child, 'close')
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const read = async () => {
    const line = await lines.next()
    assert.equal(line.done, false, stderr || 'worker exited unexpectedly')
    return JSON.parse(line.value)
  }
  const send = (type: string, index: number) =>
    child.stdin.write(JSON.stringify({ type, id: 'native', index, ...(type === 'synth' && { text: '你好，今天天气不错。' }) }) + '\n')
  assert.equal((await read()).type, 'ready')
  const valid = { type: 'synth', id: 'native', index: 0, text: '你好' }
  for (const bad of [
    '{', 'null', ' '.repeat(65537), { ...valid, id: undefined }, { ...valid, id: 3 },
    { ...valid, index: '0' }, { ...valid, index: -1 }, { ...valid, index: 0.5 },
    { ...valid, index: 2 ** 31 }, { ...valid, index: 2 ** 32 },
    '{"type":"synth","id":"native","index":18446744073709551615,"text":"你好"}',
    { ...valid, text: null }, { ...valid, text: '孤\ud800' }, { ...valid, promptPath: [] },
    { ...valid, instruction: 1 }, { ...valid, type: 'unknown' },
  ]) {
    child.stdin.write((typeof bad === 'string' ? bad : JSON.stringify(bad)) + '\n')
    assert.equal((await read()).type, 'error')
  }
  child.stdin.write(JSON.stringify({ ...valid, index: 2 ** 31 - 1, promptPath: '' }) + '\n')
  assert.deepEqual(await read(), {
    type: 'error', id: 'native', index: 2 ** 31 - 1, message: 'invalid synth fields',
  })

  // Hold all four native PCM credits so the queued requests cannot start.
  send('synth', 0)
  let received = 0
  let delivered = 0
  while (received < 4) {
    const frame = await read()
    if (frame.type === 'callback') continue
    assert.equal(frame.type, 'pcm')
    delivered += frame.sampleCount
    received++
  }
  for (let i = 1; i <= 8; i++) {
    send('synth', i)
    send('cancel', i)
    send('cancel', i)
  }
  for (let i = 1; i <= 8; i++) {
    const frame = await read()
    assert.deepEqual([frame.type, frame.id, frame.index, frame.cancelled, frame.samples], ['end', 'native', i, true, 0])
  }
  // A genuinely full queue rejects just the extra request.
  for (let i = 11; i <= 15; i++) send('synth', i)
  const overflow = await read()
  assert.deepEqual([overflow.type, overflow.index], ['error', 15])
  for (let i = 11; i <= 14; i++) {
    send('cancel', i)
    const frame = await read()
    assert.deepEqual([frame.type, frame.index, frame.cancelled], ['end', i, true])
  }
  send('cancel', 0)
  const held = await read()
  assert.deepEqual([held.type, held.index, held.cancelled], ['end', 0, true])
  assert.equal(held.samples, delivered)

  send('synth', 9)
  await delay(5)
  send('cancel', 9)
  const early = await read()
  assert.deepEqual([early.type, early.index, early.cancelled, early.samples], ['end', 9, true, 0])
  async function drain(index: number) {
    let samples = 0
    for (;;) {
      const frame = await read()
      assert.equal(frame.index, index)
      if (frame.type === 'end') {
        assert.equal(frame.cancelled, false)
        assert.ok(samples > 0)
        assert.equal(frame.samples, samples)
        return samples
      }
      if (frame.type === 'callback') continue
      assert.equal(frame.type, 'pcm')
      assert.equal(Buffer.from(frame.data, 'base64').length, frame.sampleCount * 4)
      samples += frame.sampleCount
      send('credit', index)
    }
  }
  send('synth', 10)
  const samples = await drain(10)
  if (config) {
    // At seed 20261113 the first 28 draws include six suppressed silence tokens.
    // The pre-fix worker incorrectly ended this utterance after 22 tokens (880 ms).
    const ref = config.cosyVoices?.find(v => v.id === (process.env.COSY_NATIVE_TEST_VOICE || 'sample'))?.emotions?.happy
    assert.ok(ref, 'Set COSY_NATIVE_TEST_VOICE to the ID of a voice with a happy reference')
    const text = '晚上好呀，汤圆这名字好可爱，圆滚滚的。你家小猫是不是也胖乎乎的？'
    child.stdin.write(JSON.stringify({ ...valid, index: 16, text, promptPath: ref.prompt, instruction: ref.instruction }) + '\n')
    const complete = await drain(16)
    assert.ok(complete >= 28 * 80 * 24, 'Truncated speech after silence filtering')
    t.diagnostic(`silence-filter regression: ${complete / 24} ms`)
  }
  child.stdin.end()
  assert.equal((await lines.next()).done, true)
  assert.deepEqual(await closed, [0, null], stderr)
  t.diagnostic(`pid=${child.pid}, early cancel=${early.wallGenerationMs} ms of inference, reuse=${samples} samples`)
})
