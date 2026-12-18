import collections
import http.client
import importlib.util
import io
import json
import pathlib
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import wave
from unittest.mock import MagicMock, patch

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
UNWRITABLE_TAP = str(pathlib.Path(__file__) / 'capture')
SPEC = importlib.util.spec_from_file_location('workers_device', ROOT / 'workers' / 'device.py')
device = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(device)


class DeviceDspTest(unittest.TestCase):
    def test_check_probes_the_same_wasapi_format_without_opening_the_stream(self):
        args = ['device', '--check', json.dumps(dict(device=None, fillers=[]))]
        with patch.object(device, 'sd', MagicMock()) as sd, patch.object(device.sys, 'argv', args), \
             patch.object(device, 'emit_stdout') as emit:
            api = {'name': 'Windows WASAPI', 'default_output_device': 7}
            sd.query_hostapis.side_effect = [[api], api]
            sd.query_devices.return_value = {'hostapi': 2, 'index': 7}
            device.main()
        sd.OutputStream.assert_not_called()
        sd.WasapiSettings.assert_called_once_with(exclusive=False)
        sd.check_output_settings.assert_called_once_with(device=7, channels=1, dtype='float32', samplerate=48000,
                                                         extra_settings=sd.WasapiSettings.return_value)
        emit.assert_called_once_with(sd.query_devices.return_value)

    def test_check_rejects_missing_filler_before_probing_output(self):
        args = ['device', '--check', json.dumps(dict(device=None, fillers=[UNWRITABLE_TAP]))]
        with patch.object(device, 'sd', MagicMock()) as sd, patch.object(device.sys, 'argv', args):
            with self.assertRaises(OSError):
                device.main()
        sd.check_output_settings.assert_not_called()
        sd.OutputStream.assert_not_called()

    def test_check_and_playback_reject_empty_or_truncated_filler(self):
        with tempfile.TemporaryDirectory() as root, patch.object(device, 'sd', MagicMock()) as sd:
            path = pathlib.Path(root) / 'filler.wav'
            config = json.dumps(dict(device=0, fillers=[str(path)]))
            for count in (0, 20):
                with wave.open(str(path), 'wb') as out:
                    out.setparams((1, 2, 48000, 0, 'NONE', ''))
                    out.writeframes(b'\x01\x00' * count)
                if count:
                    path.write_bytes(path.read_bytes()[:-2])
                for mode in ([], ['--check']):
                    with patch.object(device.sys, 'argv', ['device', *mode, config]):
                        with self.assertRaisesRegex(ValueError, 'empty or truncated'):
                            device.main()
            sd.OutputStream.assert_not_called()
            sd.check_output_settings.assert_not_called()

    def test_unwritable_render_tap_reports_worker_error(self):
        config = dict(renderTap=UNWRITABLE_TAP, device=0, fadeMs=1, interruptFadeMs=1, fillers=[])
        with patch.object(device, 'sd', MagicMock()) as sd, patch.object(device.sys, 'argv', ['device', json.dumps(config)]), \
             patch.object(device.sys, 'stdin', io.StringIO('')), patch.object(device, 'emit_stdout') as emit:
            device.main()
        sd.OutputStream.assert_not_called()
        events = [call.args[0] for call in emit.call_args_list]
        self.assertTrue(any(e['type'] == 'error' and 'capture.wav' in e['message'] for e in events), events)
        self.assertFalse(any(e['type'] == 'ready' for e in events), events)

    def test_writer_cancels_pending_acks_when_stdout_disconnects(self):
        config = dict(renderTap=None, device=0, fadeMs=1, interruptFadeMs=1, fillers=[])
        for shutdown in (False, True):
            with self.subTest(shutdown=shutdown):
                events = queue.SimpleQueue()
                future = (time.time() + 60) * 1000
                first_ack = {'type': 'cutoff_done', 'id': 'first', 'ts': future}
                events.put(first_ack)
                events.put({'type': 'ended', 'id': 'second', 'ts': future})
                capacity = {'type': 'capacity', 'samples': 960}
                events.put(None if shutdown else capacity)
                timers = [MagicMock(), MagicMock()]
                failed = threading.Event()
                sd = MagicMock()
                stream = sd.OutputStream.return_value

                def enter_stream():
                    self.assertTrue(failed.wait(2))
                    return stream

                def disconnect(_event):
                    failed.set()
                    raise BrokenPipeError('stdout disconnected')

                stream.__enter__.side_effect = enter_stream
                with (
                    patch.object(device, 'sd', sd),
                    patch.object(device.sys, 'argv', ['device', json.dumps(config)]),
                    patch.object(device.sys, 'stdin', io.StringIO('')),
                    patch.object(device.queue, 'SimpleQueue', return_value=events),
                    patch.object(device.threading, 'Timer', side_effect=timers),
                    patch.object(device.threading, 'excepthook') as thread_error,
                    patch.object(device, 'emit_stdout', side_effect=disconnect) as emit,
                ):
                    device.main()

                emit.assert_called_once_with(first_ack if shutdown else capacity)
                thread_error.assert_not_called()
                for timer in timers:
                    timer.start.assert_called_once_with()
                    timer.cancel.assert_called_once_with()

    def test_writer_suppresses_stdout_error_while_reporting_tap_open_failure(self):
        config = dict(renderTap=UNWRITABLE_TAP, device=0, fadeMs=1, interruptFadeMs=1, fillers=[])
        with (
            patch.object(device, 'sd', MagicMock()) as sd,
            patch.object(device.sys, 'argv', ['device', json.dumps(config)]),
            patch.object(device.threading, 'excepthook') as thread_error,
            patch.object(device, 'emit_stdout', side_effect=OSError('stdout unavailable')) as emit,
        ):
            device.main()
        sd.OutputStream.assert_not_called()
        emit.assert_called_once()
        self.assertEqual(emit.call_args.args[0]['type'], 'error')
        thread_error.assert_not_called()

    def test_compute_envelope_features_separates_vowel_spectra(self):
        silence = np.zeros(device.HOP, dtype=np.float32)
        rms_s, high_s = device.compute_envelope_features(silence)
        self.assertEqual(rms_s, 0.0)
        self.assertEqual(high_s, 0.0)

        t = np.arange(device.HOP, dtype=np.float32) / device.RATE
        low_vowel = (0.25 * np.sin(2 * np.pi * 450.0 * t)).astype(np.float32)
        mid_vowel = (0.25 * np.sin(2 * np.pi * 1200.0 * t)).astype(np.float32)
        high_vowel = (0.25 * np.sin(2 * np.pi * 3200.0 * t)).astype(np.float32)

        rms_low, high_low = device.compute_envelope_features(low_vowel)
        rms_mid, high_mid = device.compute_envelope_features(mid_vowel)
        rms_hi, high_hi = device.compute_envelope_features(high_vowel)

        self.assertGreater(rms_low, 0.15)
        self.assertGreater(rms_mid, 0.15)
        self.assertGreater(rms_hi, 0.15)
        self.assertLess(high_low, 0.16)
        self.assertGreater(high_mid, 0.20)
        self.assertLess(high_mid, 0.34)
        self.assertGreater(high_hi, 0.55)
        self.assertLessEqual(high_hi, 1.0)

    def test_drain_speech_blocks_emits_played_on_sentence_index_transitions(self):
        blocks = collections.deque([
            {'id': 'turn-1', 'index': 0, 'pcm': np.full(500, 0.1, dtype=np.float32), 'pos': 0},
            {'id': 'turn-1', 'index': 1, 'pcm': np.full(8000, 0.2, dtype=np.float32), 'pos': 0},
        ])
        end_ids = set()
        out_col = np.zeros(device.HOP, dtype=np.float32)
        base_ts = 1000.0
        pos, consumed, active_id, active_index, active_started, events = device.drain_speech_blocks(
            blocks, end_ids, None, None, False, out_col, device.HOP, base_ts, 0.01
        )
        self.assertEqual(pos, device.HOP)
        self.assertEqual(consumed, device.HOP)
        self.assertEqual(active_id, 'turn-1')
        self.assertEqual(active_index, 1)
        self.assertTrue(active_started)
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]['type'], 'played')
        self.assertEqual(events[0]['index'], 0)
        self.assertAlmostEqual(events[0]['ts'], base_ts, places=4)
        self.assertEqual(events[1]['type'], 'played')
        self.assertEqual(events[1]['index'], 1)
        self.assertAlmostEqual(events[1]['ts'], base_ts + 500 * 1000 / device.RATE, places=4)


@unittest.skipUnless(sys.platform == 'win32', 'Win32 window input')
class VisionInputTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = ROOT / 'plugins' / 'vision-input'
        with patch.dict(sys.modules):
            for name in ('model', 'windows', 'index'):
                spec = importlib.util.spec_from_file_location(name, root / (name + '.py'))
                module = importlib.util.module_from_spec(spec)
                sys.modules[name] = module
                spec.loader.exec_module(module)
            cls.vision = module

    def setUp(self):
        self.vision.PAUSED.clear()
        self.addCleanup(self.vision.PAUSED.set)
        self.session = self.vision.Session((1, 2, 3), 'fixture', 'cpu')

    def test_astra_expiry_and_empty_reads_preserve_scene_but_hidden_window_invalidates(self):
        v = self.vision
        worker = v.Vision()
        worker.session = s = v.Session((1, 2, 3), 'fixture', 'astra')
        with patch.object(v.windows, 'visible', return_value=True) as visible, \
             patch.object(v.time, 'monotonic', return_value=1) as clock:
            s.frames.append((1, 'first'))
            scene = worker.admin('astraFrames', False)['scene']
            clock.return_value = 1.75
            self.assertIsNone(worker.admin('astraFrames', True))
            self.assertFalse(s.frames)
            self.assertIsNone(worker.admin('astraFrames', False))
            s.frames.append((1.75, 'fresh'))
            self.assertEqual(worker.admin('astraFrames', True), dict(scene=scene, images=['fresh'], age=0))
            visible.return_value = False
            self.assertIsNone(worker.admin('astraFrames', False))
            self.assertFalse(s.frames)
            self.assertEqual(s.scene, 1)

    def test_astra_pair_bounds_order_and_single_frame_requests(self):
        v = self.vision
        worker = v.Vision()
        worker.session = self.session
        self.assertIsNone(worker.admin('astraFrames', True))
        worker.session = s = v.Session((1, 2, 3), 'fixture', 'astra')
        with patch.object(v.windows, 'visible', return_value=True):
            for gap, paired in [(.499, False), (.5, True), (1.4, True), (1.401, False)]:
                with self.subTest(gap=gap), patch.object(v.time, 'monotonic', return_value=gap):
                    s.frames.clear()
                    s.frames.extend([(0, 'before'), (gap, 'now')])
                    expected = ['before', 'now'] if paired else ['now']
                    self.assertEqual(worker.admin('astraFrames', True)['images'], expected)
                    self.assertEqual(worker.admin('astraFrames', False)['images'], ['now'])

    def test_cut_during_inference_rejects_late_frame_and_expired_preview(self):
        s = self.session
        s.cache = (time.monotonic() - 4, 'old')
        self.assertEqual(s.snapshot()['preview'], '')
        image = MagicMock()
        image.resize.return_value.tobytes.side_effect = [bytes(432), bytes([255]) * 432]
        engine = MagicMock()

        def slow(*_):
            with s.lock:
                s.invalidate()
            return 'stale'

        engine.describe.side_effect = slow
        with patch.object(self.vision.windows, 'capture', return_value=image), \
             patch.object(s.stopped, 'wait', side_effect=lambda _: s.stopped.set() if s.scene == 2 else None):
            s.sample()
        s.stopped.clear()
        self.assertEqual(s.scene, 2)
        with patch.object(s.stopped, 'wait', side_effect=[False, True]):
            s.infer(engine, threading.Event())
        engine.describe.assert_called_once()
        self.assertIsNone(s.cache)

    def test_invalid_completion_and_oversize_chunked_body_are_retryable(self):
        m = self.vision.model
        model = m.Model(0, 'fixture', 1)
        for payload in (None, {}, {'choices': []}, {'choices': [{'message': {'content': 5}}]}):
            with patch.object(model, 'request', return_value=payload), self.assertRaises(m.TRANSPORT_ERRORS):
                model.describe(MagicMock(), lambda: True)
        with patch.object(m, 'HTTPConnection') as connection:
            response = connection.return_value.getresponse.return_value
            response.status, response.length = 200, None
            response.read.return_value = b'{}' + b' ' * 65535
            with self.assertRaises(http.client.HTTPException):
                model.request('/fixture')
            response.read.assert_called_once_with(65537)

    def test_astra_recompresses_or_skips_large_frames_without_losing_scene(self):
        v = self.vision
        s = v.Session((1, 2, 3), 'fixture', 'astra')
        image = MagicMock()
        image.resize.return_value.tobytes.return_value = bytes(432)
        sizes = iter([450001, 450001, 100, 450001, 450001, 450001])
        image.save.side_effect = lambda buf, *a, **kw: buf.write(bytes(next(sizes)))
        with patch.object(v.windows, 'capture', side_effect=[image, image]) as capture, \
             patch.object(s.stopped, 'wait', side_effect=lambda _: s.stopped.set() if capture.call_count == 2 else None):
            s.sample()
        self.assertEqual([c.kwargs['quality'] for c in image.save.call_args_list], [83, 70, 55] * 2)
        self.assertEqual((s.scene, len(s.frames), s.unavailable), (1, 1, False))
        self.assertIn('过大', s.snapshot()['message'])

    def test_bad_http_and_truncated_json_retry_once_then_stop(self):
        v = self.vision
        child, engine = MagicMock(), MagicMock()
        child.poll.return_value = None
        engine.describe.side_effect = [http.client.BadStatusLine('partial'), json.JSONDecodeError('cut', '', 0)]
        self.session.interval = .01
        with patch.object(v.windows, 'visible', return_value=True), \
             patch.object(v.windows, 'capture', return_value=MagicMock()), \
             patch.object(v.model, 'server') as server:
            server.return_value.__enter__.return_value = (engine, child)
            self.session.thread.start()
            self.session.thread.join(2)
            self.assertEqual(server.call_count, 2)
            self.assertFalse(self.session.thread.is_alive())
            self.assertIn('再次断连', self.session.message)
            self.assertFalse(self.session.sampler.is_alive())
            self.assertFalse(self.session.inference.is_alive())

    def test_cancelled_start_cannot_publish_model_or_mask_error_on_cleanup(self):
        m = self.vision.model
        stopped = self.session.stopped
        child = MagicMock()
        child.poll.return_value = None
        child.wait.side_effect = subprocess.TimeoutExpired('fixture', 3)
        with patch.object(m.shutil, 'which', return_value='fixture'), \
             patch.object(m.Path, 'is_file', return_value=True), \
             patch.object(m.subprocess, 'Popen', side_effect=lambda *a, **kw: stopped.set() or child):
            with self.assertRaisesRegex(RuntimeError, 'original'):
                with m.server(stopped, 'cpu') as started:
                    self.assertIsNone(started)
                    raise RuntimeError('original')
        child.kill.assert_called_once()

    def test_window_owner_change_never_reaches_printwindow(self):
        w = self.vision.windows
        with patch.object(w, 'owner', return_value=(2, 4)), patch.object(w, 'user') as user:
            with self.assertRaisesRegex(RuntimeError, '关闭'):
                w.capture(self.session.target, self.session.size)
            user.PrintWindow.assert_not_called()

    def test_stop_blocks_reopen_until_capture_returns(self):
        v = self.vision
        worker = v.Vision()
        worker.choices['test'] = (self.session.target, 'fixture')
        entered, release = threading.Event(), threading.Event()
        child = MagicMock()
        child.poll.return_value = None

        def capture(*_):
            entered.set()
            release.wait(3)

        with patch.object(v.windows, 'visible', return_value=True), patch.object(v.windows, 'capture', capture), \
             patch.object(v.model, 'server') as server:
            server.return_value.__enter__.return_value = (None, child)
            worker.admin('begin', {'id': 'test'})
            try:
                self.assertTrue(entered.wait(1))
                self.assertTrue(worker.admin('stop', None)['stopping'])
                with self.assertRaises(ValueError):
                    worker.admin('begin', {'id': 'test'})
            finally:
                release.set()
                worker.close()
            self.assertFalse(worker.session.thread.is_alive())
            self.assertEqual(worker.session.message, '')


class VoiceInputTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for name in ('index', 'sensevoice'):
            spec = importlib.util.spec_from_file_location(name, ROOT / 'plugins' / 'voice-input' / (name + '.py'))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            setattr(cls, name, module)

    def setUp(self):
        self.voice = self.index.Voice()
        self.mic = {'index': 1, 'name': 'test'}
        self.session = '0' * 36

    def test_engine_validation_before_opening_input(self):
        v = self.voice
        v.devices, v.state = [self.mic], 'ready'
        for mode, engine in [('talk', 'unknown'), ('listen', 'unknown'), ('listen', 'sensevoice'), ('talk', 'sensevoice')]:
            result = v.admin('begin', dict(session=self.session, mode=mode, engine=engine, device=self.mic))
            self.assertFalse(result['ok'])
            self.assertTrue(result['error'])
            self.assertIsNone(v.capture_thread)
        v.sense = MagicMock()
        with patch.object(self.index.threading, 'Thread') as thread:
            result = v.admin('begin', dict(session=self.session, mode='listen', engine='sensevoice', device=self.mic))
            self.assertTrue(result['ok'])
            self.assertEqual(thread.call_args.kwargs['args'], (self.session, self.mic, 'sensevoice', 'listen'))

    def test_listen_history_expires_per_segment_and_stops_immediately(self):
        v = self.voice
        v.session, v.mode, v.state = self.session, 'listen', 'capturing'
        v.lease, v.expires = 120, 107
        for i in range(5):
            v.history.append((103 + i, str(i) * 40))
        v.refresh_history(100)
        self.assertEqual(v.context, '1' * 25 + ' ' + '2' * 40 + ' ' + '3' * 40 + ' ' + '4' * 40)
        v.expire(105)
        self.assertEqual(v.context, '3' * 40 + ' ' + '4' * 40)
        v.cancel('stop')
        self.assertFalse(v.history or v.preview or v.context)

    def test_listen_capture_error_after_decoder_exit_cannot_restore_context(self):
        v = self.voice
        v.sd, v.sense = MagicMock(), MagicMock()
        v.devices, v.state = [self.mic], 'ready'
        now = time.monotonic()
        worker = queue.Queue()
        v.listen = lambda _: worker.put(threading.current_thread())

        def fail(*_):
            worker.get(timeout=1).join(timeout=1)
            v.history.extend([(now + 5, '前句'), (now + 10, '后句')])
            v.expires = now + 10
            v.context = v.preview = '前句后句'
            v.segments.append('queued')
            raise OSError('device disconnected')

        with patch.object(self.index, 'microphones', return_value=[self.mic]), patch.object(v, 'collect', fail), \
             patch.object(self.index, 'send') as send:
            with v.lock:
                v.admin('begin', dict(session=self.session, mode='listen', engine='sensevoice', device=self.mic))
            v.capture_thread.join(timeout=3)
            self.assertEqual(v.state, 'ready')
            self.assertIn('OSError', v.message)
            self.assertFalse(v.preview or v.history or v.segments or v.context)
            with patch.object(self.index.time, 'monotonic', return_value=now + 6):
                v.handle(dict(type='context.request', requestId='check'))
            self.assertEqual(send.call_args.args[0]['entries'], [])

    def test_listen_merges_by_audio_gap_and_separates_ascii_words(self):
        v = self.voice
        v.session, v.mode, v.state = self.session, 'listen', 'capturing'
        now = time.monotonic()
        v.lease = now + 10
        v.sense = MagicMock()
        v.sense.decode_listening.side_effect = lambda text: text
        updated = threading.Event()
        refresh = v.refresh_history

        def notify(t):
            refresh(t)
            updated.set()

        v.refresh_history = notify
        thread = threading.Thread(target=v.listen, args=(self.session,), daemon=True)
        thread.start()
        try:
            stop = 0
            for gap, text, expected in [(0, '你好', '你好'), (0, '世界', '你好世界'),
                                        (100, 'hello', '你好世界hello'), (19200, 'world', '你好世界hello world'),
                                        (19201, '新话题', '新话题')]:
                start = stop + gap
                stop = start + 8000
                with v.listen_ready:
                    updated.clear()
                    v.segments.append((v.epoch, start, stop, now, text))
                    v.listen_ready.notify()
                self.assertTrue(updated.wait(1))
                self.assertEqual(v.context, expected)
        finally:
            with v.listen_ready:
                v.cancel('stop')
                v.listen_ready.notify()
            thread.join(timeout=1)
        self.assertFalse(thread.is_alive())

    def test_listener_forces_endpoints_across_sliding_buffer(self):
        sv = self.sensevoice
        listener = object.__new__(sv.Listener)
        vad = listener.vad = MagicMock()
        listener.reset()
        vad.is_speech_detected.return_value = True
        vad.empty.return_value = True
        # Only flush emits a segment, starting at the detector's local origin.
        span = 8 * sv.RATE + sv.WINDOW
        vad.front.start, vad.front.samples = 0, range(span)
        vad.flush.side_effect = lambda: setattr(vad.empty, 'return_value', False)
        vad.pop.side_effect = lambda: setattr(vad.empty, 'return_value', True)
        # Distinct amplitudes expose a stale slice even if it has the right length.
        levels = np.zeros(170, dtype='<i2')
        levels[1::2] = np.arange(8000, 8085)
        block = np.repeat(levels, 1600)
        segments = []
        for i in range(0, len(block), 1600):
            segments.extend(listener.feed(block[i:i + 1600].tobytes(), (i + 1600) / sv.RATE))
            self.assertLessEqual(len(listener.audio), 12 * sv.RATE)
        self.assertEqual(vad.flush.call_count, 2)
        self.assertEqual([(s, e) for s, e, _, _ in segments], [(0, span), (span, 2 * span)])
        for start, stop, ended, audio in segments:
            self.assertAlmostEqual(ended, stop / sv.RATE)
            np.testing.assert_array_equal(audio, block[start:stop] / 32768)

    def test_listener_overlapping_segments_keep_detected_samples(self):
        listener = object.__new__(self.sensevoice.Listener)
        vad = listener.vad = MagicMock()
        listener.reset()
        vad.is_speech_detected.return_value = False
        vad.empty.side_effect = [True, False, True, True]
        vad.front.start, vad.front.samples = 64, range(960)
        listener.last_end = 1024
        block = np.repeat([0, 6000, 0, 0, 0], 320).astype('<i2')
        [(start, stop, _, audio)] = listener.feed(block.tobytes(), 0.1)
        np.testing.assert_array_equal(audio, block[start:stop] / 32768)

    def test_listen_filters_steady_noise_and_preserves_short_answers(self):
        self.assertFalse(self.sensevoice.useful_speech(np.full(8000, 0.1)))
        model = object.__new__(self.sensevoice.SenseVoice)
        model.decode = MagicMock(side_effect=['。', '啦。', '好。', '等一下'])
        self.assertEqual([model.decode_listening(None) for _ in range(4)], ['', '', '好。', '等一下'])

    def test_capture_lease_and_finalization_deadline_are_independent(self):
        v = self.voice
        v.state, v.session, v.mode = 'capturing', self.session, 'talk'
        v.started, v.lease = 100, 132
        with patch.object(self.index.time, 'monotonic', return_value=129) as clock:
            self.assertTrue(v.admin('finish', {'session': self.session})['ok'])
            clock.return_value = 134
            self.assertEqual(v.admin('status', None)['data']['state'], 'finishing')
            self.assertTrue(v.can_finish(self.session, v.epoch))
            v.expire(129 + self.index.FINISH_TIMEOUT)
            self.assertIsNone(v.session)
            self.assertIn('定稿超时', v.message)
        for mode in ('talk', 'listen'):
            v.state, v.mode, v.session = 'capturing', mode, self.session
            v.started, v.lease = 100, 103
            v.expire(103)
            self.assertIsNone(v.session)
            self.assertIn('采集已超时', v.message)

    def test_playback_on_stream_close_skips_offline_inference(self):
        v = self.voice
        v.sd, v.sense = MagicMock(), MagicMock()
        v.session, v.mode = self.session, 'talk'
        v.started = time.monotonic()
        v.lease = v.started + self.index.LEASE

        def finish(*_):
            v.admin('finish', {'session': self.session})
            return bytearray(3200)

        v.sd.RawInputStream.return_value.__exit__.side_effect = lambda *_: v.playback(True)
        with patch.object(self.index, 'microphones', return_value=[self.mic]), patch.object(v, 'collect', finish), \
             patch.object(self.index, 'send') as send:
            # WASAPI initializes COM on a dedicated capture thread.
            thread = threading.Thread(target=v.capture, args=(self.session, self.mic, 'sensevoice', 'talk'))
            thread.start()
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
        self.assertIn('播放', v.message)
        v.sense.recognize.assert_not_called()
        send.assert_not_called()

    def test_model_error_names_only_the_invalid_file(self):
        name = 'silero_vad.onnx'
        with tempfile.TemporaryDirectory() as folder, patch.object(self.index, 'SENSE_MODEL', pathlib.Path(folder)), \
             patch.dict('sys.modules', sensevoice=self.sensevoice), \
             patch.object(self.sensevoice, 'FILES', {name: self.sensevoice.FILES[name]}):
            (pathlib.Path(folder) / name).write_bytes(b'corrupt')
            model, error = self.voice.prepare_sense()
            self.assertIsNone(model)
            self.assertIn(name, error)
            self.assertNotIn(folder, error)

    def test_gate_rejects_silence_and_preserves_quiet_speech_and_pauses(self):
        model = object.__new__(self.sensevoice.SenseVoice)
        model.vad, model.recognizer = MagicMock(), MagicMock()
        model.vad.empty.return_value = True
        self.assertEqual(model.recognize(bytes(3200)), '')
        model.recognizer.create_stream.assert_not_called()
        model.vad.reset.assert_called_once()
        speech = np.r_[np.full(1600, 0.002), np.zeros(24000), np.full(1600, 0.2)]
        trimmed = self.sensevoice.trim_silence(np.pad(speech, 32000))
        np.testing.assert_array_equal(trimmed, np.pad(speech, 5120))


if __name__ == '__main__':
    unittest.main()
