import test from 'node:test'
import assert from 'node:assert/strict'
import { Bus } from '../web/src/bus'
import { SubtitleStore } from '../web/src/state/subtitleStore'

test('SubtitleStore clears current failed speech immediately, ignores stale failure and preserves successful fade', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bus = new Bus()
  const store = new SubtitleStore(bus)
  t.after(() => store.dispose())

  const done = (id: string, ok: boolean) => bus.emit('speak_done', { id, ok, cancelled: false, firstAudioMs: null })
  bus.emit('text', { id: 'failed', delta: '旧的失败字幕' })
  done('failed', false)
  assert.equal(store.getSnapshot().visible, false)
  assert.equal(store.getSnapshot().text, '')

  bus.emit('text', { id: 'fallback', delta: '仅字幕' })
  bus.emit('speak_done', { id: 'fallback', ok: false, cancelled: false, firstAudioMs: null, captionOnly: true })
  t.mock.timers.tick(1999)
  assert.equal(store.getSnapshot().text, '仅字幕')
  assert.equal(store.getSnapshot().fading, false)
  t.mock.timers.tick(1)
  assert.equal(store.getSnapshot().fading, true)

  bus.emit('text', { id: 'new', delta: '新的正常字幕' })
  done('failed', false)
  assert.equal(store.getSnapshot().visible, true)

  bus.emit('text', { id: 'new', delta: '，继续回复' })
  assert.equal(store.getSnapshot().text, '新的正常字幕，继续回复')

  done('new', true)
  t.mock.timers.tick(1999)
  assert.equal(store.getSnapshot().fading, false)
  t.mock.timers.tick(1)
  assert.equal(store.getSnapshot().fading, true)
})
