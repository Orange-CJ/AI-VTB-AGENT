import json
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np
from imageio_ffmpeg import get_ffmpeg_exe


SCRIPT = Path(__file__).resolve().parents[1] / 'tools' / 'summarize-hardware.py'


def case(name, start, play, end):
    return dict(name=name, submittedAt=start, playAt=play,
                terminal=dict(observedAt=end, ok=True, cancelled=False))


class HardwareSummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.final = self.root / 'final'
        self.final.mkdir()
        self.ffmpeg = get_ffmpeg_exe()
        self.first = case('first', 55, 100, 800)
        self.second = case('second', 1101, 1200, 1750)
        self.rows = [dict(at=t, mouth=0.1, visible=False, fading=False)
                     for t in (400, 1000, 1500, 2000)]
        (self.root / 'recording.json').write_text(json.dumps(dict(audit=tmp.name, startedAt=0)))
        for suffix in ('before', 'after'):
            (self.final / f'protected-{suffix}.json').write_text(json.dumps({'settings.json': 'a' * 64}))
        subprocess.run([
            self.ffmpeg, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=2.7',
            '-f', 'lavfi', '-i', 'sine=duration=2.7', '-c:a', 'alac',
            str(self.root / 'cosy-regression.mp4'),
        ], check=True, timeout=30)

    def summarize(self, cases, pulses, *, restart=None, next_clock=None, failure=None):
        samples = np.zeros(2203 * 48, dtype='<i2')
        for start, stop in pulses:
            samples[start * 48:stop * 48] = 2000
        def write_track(name, values):
            with wave.open(str(self.root / name), 'wb') as wav:
                wav.setparams((1, 2, 48000, 0, 'NONE', 'not compressed'))
                wav.writeframes(values.tobytes())
        write_track('loopback.wav', samples if next_clock is None else samples[:restart * 48])
        (self.final / 'cases.json').write_text(json.dumps(cases))
        (self.final / 'obs-renderer.json').write_text(json.dumps(self.rows))
        events = [dict(type='clock', source='loopback', startedAt=0)]
        if restart is not None:
            events.append(dict(type='device_restarted', source='loopback', observedAt=restart))
        if next_clock is not None:
            events[-1]['captureFile'] = 'loopback-2.wav'
            events.append(dict(type='clock', source='loopback', startedAt=next_clock, captureFile='loopback-2.wav'))
            write_track('loopback-2.wav', samples[next_clock * 48:])
        (self.root / 'events.jsonl').write_text('\n'.join(map(json.dumps, events)))
        return self.report(failure)

    def report(self, failure=None):
        result = subprocess.run([sys.executable, str(SCRIPT), str(self.root), self.ffmpeg],
                                capture_output=True, text=True, timeout=30)
        if failure is None:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0)
        summary = json.loads((self.final / 'summary.json').read_text(encoding='utf-8'))
        if failure is not None:
            self.assertEqual(summary['status'], 'INCOMPLETE')
            self.assertIn(failure, summary['reason'])
        return summary

    def test_underruns_separate_active_idle_and_legacy_events(self):
        self.summarize([self.first, self.second], [(100, 680), (1200, 1650)])
        with (self.root / 'events.jsonl').open('a') as log:
            for at, fields in [(10, dict(active=True)), (300, dict(active=True)),
                               (950, dict(active=False)), (1400, {}), (1900, dict(active=True))]:
                log.write('\n' + json.dumps(dict(type='underrun', source='device', observedAt=at, **fields)))
        result = self.report()
        self.assertEqual(result['activeUnderruns'], 1)
        self.assertEqual(result['idleUnderruns'], 1)
        self.assertEqual(result['unknownUnderruns'], 1)

    def test_fault_timing_and_outcomes(self):
        crash = dict(self.first, name='worker-crash', id='one', actionAt=430, killed={'KillAt': 550},
                     recoveredAt=880, terminal=dict(observedAt=800, ok=False, cancelled=False))
        row = self.summarize([crash], [(250, 320)])['cases'][0]
        self.assertEqual((row['workerReadyMs'], row['failedTerminalMs']), (330, 250))
        for update in [dict(recoveredAt=480), dict(killed={'KillAt': 805}), dict(actionAt=600),
                       dict(killCompletedAt=520), dict(terminal=self.first['terminal'])]:
            with self.subTest(update=update):
                self.summarize([dict(crash, **update)], [(250, 320)], failure='worker recovery')
        self.summarize([dict(crash, killCompletedAt=1540), self.second], [(250, 320)], failure='Incomplete playback')
        self.summarize([dict(self.first, name='interrupt')], [(250, 320)], failure='interrupt')

    def test_hash_comparison_requires_valid_evidence(self):
        report = self.summarize([self.first], [(250, 320)])
        self.assertIs(report['protectedHashesEqual'], True)
        after = self.final / 'protected-after.json'
        after.write_text(json.dumps({'settings.json': 'b' * 64}))
        self.assertIs(self.report()['protectedHashesEqual'], False)
        after.write_text(json.dumps({'settings.json': None}))
        self.report(after.name)
        for suffix in ('before', 'after'):
            (self.final / f'protected-{suffix}.json').write_text('{}')
        self.report('protected-before.json')

    def test_damaged_evidence_replaces_stale_report(self):
        self.summarize([self.first], [(250, 320)])
        settings = self.final / 'active-settings.json'
        settings.write_text(json.dumps(dict(audit=str(self.root))))
        for path in [settings, self.root / 'recording.json', self.root / 'events.jsonl',
                     self.final / 'obs-renderer.json', self.root / 'loopback.wav', self.root / 'cosy-regression.mp4']:
            with self.subTest(file=path.name):
                saved = path.read_bytes()
                try:
                    path.write_bytes(b'{')
                    self.report(path.name)
                finally:
                    path.write_bytes(saved)
        settings.write_text('[]')
        self.report(settings.name)

    def test_failed_case_and_video_tail(self):
        self.summarize([dict(name='normal', submittedAt=55)], [], failure='Incomplete playback')
        self.summarize([dict(self.first, killed={'KillAt': 450})], [], failure='Incomplete worker')
        self.rows = [dict(at=t, mouth=0.1) for t in (1500, 2800)]
        self.summarize([self.second], [(1300, 1350)], failure='Video frames')
        self.rows.append(dict(at=2000, mouth=0.1))
        self.summarize([self.second], [(1300, 1350)])

    def test_sample_boundaries(self):
        self.first['actionAt'] = 705
        self.summarize([self.first], [(54, 55)], failure='No audible samples')
        for pulse, expected in [((1404, 1405), 0), ((1405, 1406), 1)]:
            with self.subTest(pulse=pulse):
                item = self.summarize([self.first], [(55, 56), pulse])['cases'][0]
                self.assertEqual(item['nativeFirstAudibleMs'], 0)
                self.assertEqual(item['nativeLateAudioBins'], expected)

    def test_loopback_gap_is_not_silence_in_the_case_or_extended_interrupt_tail(self):
        self.summarize([self.first], [(200, 220)])
        journal = self.root / 'events.jsonl'
        initial = journal.read_text()

        def check(event, failure=None):
            journal.write_text(initial + '\n' + json.dumps(dict(event, source='loopback')))
            return self.report(failure)

        gap = dict(type='capture_gap', atSample=500 * 48, samples=300 * 48)
        check(gap, 'capture gap')
        check(dict(gap, atSample=1200 * 48))  # exclusive end of the ordinary case window
        check(dict(gap, atSample=55 * 48 - 1, samples=1))
        check(dict(type='captured', discontinuities=1), 'discontinuity')
        check(dict(type='captured', insertedSilenceSamples=1), 'counters')
        self.first['actionAt'] = 500
        self.summarize([self.first], [(200, 220)])
        check(dict(gap, atSample=1500 * 48), 'capture gap')

    def test_adjacent_cases_do_not_share_audio_or_stopped_renderer_samples(self):
        cases = [self.first, self.second]
        report = self.summarize(cases, [(1100, 1102)])
        self.assertEqual([row['nativeFirstAudibleMs'] for row in report['cases']], [1045, 0])
        missing = self.summarize(cases, [(1101, 1102)], failure='No audible samples')
        self.assertEqual(missing['case'], 'first')
        self.rows = [row for row in self.rows if row['at'] != 1000]
        missing = self.summarize(cases, [(1100, 1102)], failure='renderer samples')
        self.assertEqual(missing['case'], 'first')

    def test_restart_during_last_interruption_tail(self):
        self.first['actionAt'] = 705
        # Native ends at 2203 ms, OBS at 2700 ms. The final tail spans both.
        self.summarize([self.first], [(200, 220)], restart=2699, failure='interruption tail')
        self.summarize([self.first], [(200, 220)], restart=2700)

    def test_pre_and_post_restart_cases_use_separate_loopback_segments(self):
        self.second = case('second', 1350, 1400, 1780)
        self.rows.append(dict(at=1600, mouth=0.1, visible=False, fading=False))
        pulses = [(150, 170), (1470, 1500)]
        report = self.summarize([self.first, self.second], pulses, restart=1240, next_clock=1280)
        self.assertEqual([item['nativeCaptureFile'] for item in report['cases']], ['loopback.wav', 'loopback-2.wav'])
        self.assertEqual([item['nativeFirstAudibleMs'] for item in report['cases']], [95, 120])
        self.summarize([self.first, self.second], pulses, restart=1190, next_clock=1280,
                       failure='across the device restart')
