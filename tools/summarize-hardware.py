import json
import re
import subprocess
import wave
from contextlib import contextmanager
from pathlib import Path
from math import ceil, isfinite
from sys import argv

if len(argv) < 3:
    raise SystemExit('Usage: summarize-hardware.py <run-dir> <ffmpeg> [final-dir]')

root = Path(argv[1]).resolve()
final = root / (argv[3] if len(argv) > 3 else 'final')
video = root / 'cosy-regression.mp4'
ffmpeg = Path(argv[2]).resolve()
summary_path = final / 'summary.json'
final.mkdir(exist_ok=True)
# A failed rerun must never leave a successful result from the previous capture.
summary_path.unlink(missing_ok=True)

def incomplete(reason, **details):
    summary_path.write_text(json.dumps({
        'status': 'INCOMPLETE', 'reason': reason, **details,
    }, indent=2), encoding='utf-8')
    raise SystemExit(reason)

def timestamp(value):
    return type(value) in (int, float) and 0 <= value < 2**53 and isfinite(value)

@contextmanager
def evidence(path):
    try:
        yield
    except (OSError, ValueError, EOFError, wave.Error, subprocess.CalledProcessError, RecursionError) as error:
        incomplete(f'Cannot process {path.name}.', error=f'{type(error).__name__}: {error}')

def read_json(path, expected=dict):
    with evidence(path):
        value = json.loads(path.read_text(encoding='utf-8-sig'))
    if not isinstance(value, expected):
        incomplete(f'Invalid structure in {path.name}.')
    return value

def read_hashes(path):
    hashes = read_json(path)
    if not hashes or any(not name.strip() or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', digest)
                         for name, digest in hashes.items()):
        incomplete(f'Invalid SHA-256 evidence in {path.name}.')
    return hashes

def audit_path(metadata, path):
    value = metadata.get('audit')
    if not isinstance(value, str) or not value.strip():
        incomplete(f'Invalid audit directory in {path.name}.')
    with evidence(path):
        return Path(value).resolve()

cases = read_json(final / 'cases.json', list)
if not cases:
    incomplete('No hardware cases were recorded in cases.json.')
previous_end = 0
for index, case in enumerate(cases):
    if not isinstance(case, dict) or not isinstance(case.get('name'), str) or not re.fullmatch(r'[\w-]+', case['name']):
        incomplete('Invalid hardware case in cases.json.', index=index)
    terminal = case.get('terminal')
    if (not isinstance(terminal, dict) or not timestamp(terminal.get('observedAt'))
            or not all(isinstance(terminal.get(key), bool) for key in ('ok', 'cancelled'))
            or not all(timestamp(case.get(key)) for key in ('submittedAt', 'playAt'))
            or not previous_end <= case['submittedAt'] <= case['playAt'] <= terminal['observedAt']
            or ('id' in terminal and terminal['id'] != case.get('id'))
            or ('actionAt' in case and (not timestamp(case['actionAt'])
                or not case['playAt'] <= case['actionAt'] <= terminal['observedAt']))):
        incomplete('Incomplete playback case in cases.json.', case=case['name'])
    previous_end = terminal['observedAt']
    if case['name'] == 'worker-crash' or 'killed' in case:
        if (not isinstance(case.get('killed'), dict) or not timestamp(case['killed'].get('KillAt'))
                or 'actionAt' not in case or not timestamp(case.get('recoveredAt'))
                or not isinstance(case.get('id'), str) or not case['id']
                or not case['actionAt'] <= case['killed']['KillAt'] <= terminal['observedAt']
                or ('killCompletedAt' in case and (not timestamp(case['killCompletedAt'])
                    or case['killCompletedAt'] < case['killed']['KillAt']))
                or case['recoveredAt'] <= case['killed']['KillAt'] or terminal['ok'] or terminal['cancelled']):
            incomplete('Incomplete worker recovery case in cases.json.', case=case['name'])
        # The next submission follows all three, regardless of which finished first.
        previous_end = max(previous_end, case['recoveredAt'], case.get('killCompletedAt', 0))
    elif case['name'] == 'interrupt':
        if 'actionAt' not in case or terminal['ok'] or not terminal['cancelled']:
            incomplete('Incomplete interruption case in cases.json.', case=case['name'])
    elif not terminal['ok'] or terminal['cancelled']:
        incomplete('Unexpected playback outcome in cases.json.', case=case['name'])
log = read_json(root / 'recording.json')
audit = audit_path(log, root / 'recording.json')
if not timestamp(log.get('startedAt')):
    incomplete('Invalid start time in recording.json.')
settings_path = final / 'active-settings.json'
if settings_path.exists():
    settings = read_json(settings_path)
    # Older recordings only saved the selected voice and audio endpoint.
    if 'audit' in settings:
        if audit_path(settings, settings_path) != audit:
            incomplete('Recording and exercise used different audit sessions in active-settings.json.')
    elif not all(isinstance(settings.get(key), str) for key in ('actualVoice', 'savedVoice', 'actualDevice')):
        incomplete('Invalid legacy settings in active-settings.json.')
events_path = audit / 'events.jsonl'
with evidence(events_path):
    events = [json.loads(line) for line in events_path.read_text(encoding='utf-8-sig').splitlines() if line.strip()]
restarts = []
capture_gaps = {}
capture_totals = {}
for index, event in enumerate(events):
    if not isinstance(event, dict):
        incomplete('Invalid event in events.jsonl.', index=index)
    if event.get('type') in ('device_restarted', 'pcm', 'underrun') and not timestamp(event.get('observedAt')):
        incomplete('Invalid observation time in events.jsonl.', index=index)
    if event.get('type') == 'underrun' and 'active' in event and not isinstance(event['active'], bool):
        incomplete('Invalid underrun activity in events.jsonl.', index=index)
    if event.get('source') == 'loopback':
        segment = event.get('captureFile', 'loopback.wav')
        if not isinstance(segment, str):
            incomplete('Invalid loopback filename in events.jsonl.', index=index)
        if event.get('type') == 'clock' and not timestamp(event.get('startedAt')):
            incomplete('Invalid loopback clock in events.jsonl.', index=index)
        if event.get('type') == 'capture_gap':
            at, count = event.get('atSample'), event.get('samples')
            gaps = capture_gaps.setdefault(segment, [])
            if (type(at) is not int or type(count) is not int or at < 0 or count <= 0
                    or (gaps and at < gaps[-1][1])):
                incomplete('Invalid loopback capture gap.', index=index)
            gaps.append((at, at + count))
        if event.get('type') == 'captured':
            if segment in capture_totals:
                incomplete('Duplicate loopback capture summary.', captureFile=segment)
            capture_totals[segment] = event
    if event.get('type') == 'audit.limit':
        incomplete('Audit journal was truncated.', limitBytes=event.get('limitBytes'))
    if event.get('source') == 'loopback' and event.get('type') == 'device_restarted':
        restarts.append(event)
        if 'captureFile' not in event and event['observedAt'] < cases[-1]['terminal']['observedAt'] + 400:
            incomplete('Device restarted during capture; loopback.wav covers the original PID only.', deviceRestart=event)
clocks = {e.get('captureFile', 'loopback.wav'): e['startedAt'] for e in events
          if e.get('source') == 'loopback' and e.get('type') == 'clock'}
if not clocks:
    incomplete('Missing loopback clock in events.jsonl.')
rows = read_json(final / 'obs-renderer.json', list)
for index, row in enumerate(rows):
    if (not isinstance(row, dict) or not timestamp(row.get('at')) or type(row.get('mouth')) not in (float, int)
            or (isinstance(row['mouth'], float) and not isfinite(row['mouth']))):
        incomplete('Invalid renderer sample in obs-renderer.json.', index=index)
import numpy as np
from PIL import Image, ImageDraw

video_start = log['startedAt']

ffmpeg_cmd = [str(ffmpeg), '-nostdin', '-y']
with evidence(video):
    decoded = subprocess.run([*ffmpeg_cmd, '-hide_banner', '-xerror', '-i', str(video),
                              '-vf', 'showinfo=checksum=0', '-f', 'null', '-'], capture_output=True)
    (final / 'decode.log').write_bytes(decoded.stderr)
frame_times = re.findall(rb'Parsed_showinfo[^\r\n]*?\bpts_time:([0-9.eE+-]+)', decoded.stderr)
if decoded.returncode or not frame_times:
    incomplete(f'Video decode failed or no video frames were found in {video.name}.')
with evidence(video):
    video_last = video_start + float(frame_times[-1]) * 1000
    subprocess.run([*ffmpeg_cmd, '-v', 'error', '-xerror', '-i', str(video), '-vn', '-ac', '1',
                    '-ar', '48000', '-c:a', 'pcm_s16le', str(final / 'obs-audio.wav')], check=True)

def read_track(path):
    with evidence(path), wave.open(str(path), 'rb') as wav:
        rate = wav.getframerate()
        frames = wav.getnframes()
        if wav.getsampwidth() != 2 or rate < 100 or not frames:
            incomplete(f'Expected nonempty 16-bit PCM in {path.name}.')
        data = wav.readframes(frames)
        if len(data) != frames * wav.getnchannels() * 2:
            incomplete(f'Truncated PCM in {path.name}.')
        values = np.frombuffer(data, dtype='<i2').reshape(-1, wav.getnchannels()).mean(axis=1) / 32768
    return values, rate

def audible_bins(values, rate, origin, start, stop):
    # Keep the track's 10 ms grid, but measure only samples inside [start, stop).
    first = ceil((start-origin)*rate/1000)
    last = min(len(values), ceil((stop-origin)*rate/1000))
    if first >= last:
        return np.array([]), np.array([])
    block = rate // 100
    edges = np.r_[first, np.arange((first//block+1)*block, last, block, dtype=int), last]
    mean_square = np.add.reduceat(values[first:last]**2, edges[:-1]-first) / np.diff(edges)
    loud = mean_square > 0.001**2
    return origin+edges[:-1][loud]*1000/rate, origin+edges[1:][loud]*1000/rate

native_tracks = {}
for name, clock in clocks.items():
    if re.fullmatch(r'loopback(?:-\d+)?\.wav', name) is None or not (audit / name).is_file():
        incomplete('Missing loopback segment.', captureFile=name)
    native_tracks[name] = (*read_track(audit / name), clock)
for name in capture_gaps.keys() | capture_totals.keys():
    if name not in native_tracks:
        incomplete('Missing loopback clock for capture evidence.', captureFile=name)
    gaps = capture_gaps.get(name, [])
    frames = len(native_tracks[name][0])
    if gaps and gaps[-1][1] > frames:
        incomplete('Loopback capture gap exceeds recording.', captureFile=name)
    # Legacy captures may omit the final counters. Where present, require
    # every inserted sample to have a known position in the recording.
    totals = capture_totals.get(name, {})
    for key, expected in [('samples', frames), ('insertedSilenceSamples', sum(b-a for a, b in gaps))]:
        if key in totals and (type(totals[key]) is not int or totals[key] != expected):
            incomplete('Inconsistent loopback capture counters.', captureFile=name, field=key)
obs, obs_rate = read_track(final / 'obs-audio.wav')
if 'actionAt' in cases[-1]:
    tail_end = max(video_start + len(obs)*1000/obs_rate,
                   *(origin + len(samples)*1000/rate for samples, rate, origin in native_tracks.values()))
    for event in restarts:
        if cases[-1]['actionAt'] < event['observedAt'] < tail_end:
            incomplete('Device restarted during interruption tail.', deviceRestart=event)
duration_match = re.search(r'Duration: (.*)', decoded.stderr.decode(errors='replace'))
if duration_match is None:
    incomplete('Missing video duration metadata from ffmpeg decode.')
summary = {'thresholdRms': 0.001, 'binMs': 10, 'cases': [], 'video': str(video), 'videoStartedAt': video_start,
           'metadata': duration_match.group(0)}
captures = []
for i, case in enumerate(cases):
    start = case['submittedAt']
    end = case['terminal']['observedAt']
    next_start = cases[i+1]['submittedAt'] if i+1 < len(cases) else None
    window_end = min(end + 400, next_start) if next_start is not None else end + 400
    applicable_restarts = [e for e in restarts if e['observedAt'] <= start and 'captureFile' in e]
    capture_file = applicable_restarts[-1]['captureFile'] if applicable_restarts else next(iter(clocks))
    if capture_file not in native_tracks or any(start < e['observedAt'] < window_end for e in restarts):
        incomplete('Loopback segment does not cover the case window across the device restart.',
                   case=case['name'], captureFile=capture_file)
    after = [r for r in rows if end+150 < r['at'] < end+1200 and (next_start is None or r['at'] < next_start)]
    active = [r for r in rows if case['playAt']+100 < r['at'] < end-100]
    if not active or not after:
        incomplete('Missing active or stopped renderer samples.', case=case['name'])
    # Old probes or a missing overlay cannot establish that a caption cleared.
    caption_status = 'INCOMPLETE'
    if all(r.get('captionEnabled') is False for r in active + after):
        caption_status = 'NOT_APPLICABLE'
    elif (case.get('id') and any(r.get('captionId') == case['id'] and r.get('visible') and r.get('text') for r in active)
          and all(r.get('captionEnabled') and isinstance(r.get('visible'), bool) for r in after)):
        caption_status = 'MEASURED'
    item = {'name': case['name'], 'ok': case['terminal']['ok'], 'cancelled': case['terminal']['cancelled'],
            'nativeCaptureFile': capture_file,
            'mouthActiveMax': max(r['mouth'] for r in active), 'mouthStoppedMax': max(r['mouth'] for r in after),
            'captionStatus': caption_status,
            'captionVisibleAfter150ms': sum(r['visible'] for r in after) if caption_status == 'MEASURED' else None,
            'stoppedSamples': len(after)}
    for label, samples, rate, origin in [('native', *native_tracks[capture_file]), ('obs', obs, obs_rate, video_start)]:
        track_end = origin + len(samples)*1000/rate
        if start < origin or window_end > track_end:
            incomplete('Recording does not cover the case window.', case=case['name'], track=label)
        if label == 'native':
            discontinuities = capture_totals.get(capture_file, {}).get('discontinuities', 0)
            if type(discontinuities) is not int or discontinuities != 0:
                incomplete('Unlocated loopback discontinuity.', case=case['name'], captureFile=capture_file)
            # The last interruption tail can extend well past the ordinary case window.
            first = ceil((start-origin)*rate/1000)
            last = ceil((window_end-origin)*rate/1000)
            if 'actionAt' in case:
                last = ceil((next_start-origin)*rate/1000) if next_start is not None else len(samples)
            if any(a < last and b > first for a, b in capture_gaps.get(capture_file, [])):
                incomplete('Loopback capture gap in measurement.', case=case['name'], captureFile=capture_file)
        loud, _ = audible_bins(samples, rate, origin, start, window_end)
        if not len(loud):
            incomplete('No audible samples in the case window.', case=case['name'], track=label)
        item[label+'FirstAudibleMs'] = round(float(loud[0])-start, 1)
        if 'actionAt' in case:
            action = case['killed']['KillAt'] if 'killed' in case else case['actionAt']
            finish = next_start if next_start is not None else track_end
            if action < origin or not action+700 < finish <= track_end:
                incomplete('Recording does not cover the interruption tail.', case=case['name'], track=label)
            if label == 'native' and any(action < e['observedAt'] < finish for e in restarts):
                incomplete('Device restarted during interruption tail.', case=case['name'])
            _, tail = audible_bins(samples, rate, origin, action, finish)
            late, _ = audible_bins(samples, rate, origin, action+700, finish)
            item[label+'LastTailMs'] = round(float(tail[-1])-action, 1) if len(tail) else 0
            item[label+'LateAudioBins'] = len(late)
    if 'killed' in case:
        item['workerReadyMs'] = case['recoveredAt']-case['killed']['KillAt']
        item['failedTerminalMs'] = end-case['killed']['KillAt']
        item['oldPcmAfterReady'] = sum(e.get('source') in ('tts', 'vox') and e.get('type')=='pcm' and e.get('id')==case['id'] and e['observedAt']>case['recoveredAt'] for e in events)
    summary['cases'].append(item)
    visible_active = [row for row in active if video_start <= row['at'] <= video_last]
    visible_after = [row for row in after if video_start <= row['at'] <= video_last]
    if not visible_active or not visible_after:
        incomplete('Video frames do not cover the renderer samples.', case=case['name'])
    speaking = max(visible_active, key=lambda r:r['mouth'])
    stopped = visible_after[len(visible_after)//2]
    captures.extend([(case['name']+'-speaking', speaking['at']), (case['name']+'-stopped', stopped['at'])])

underruns = [e.get('active') for e in events
             if e.get('source') == 'device' and e.get('type') == 'underrun'
             and cases[0]['submittedAt'] <= e['observedAt'] <= cases[-1]['terminal']['observedAt']]
summary['activeUnderruns'] = underruns.count(True)
summary['idleUnderruns'] = underruns.count(False)
summary['unknownUnderruns'] = underruns.count(None)
summary['protectedHashesEqual'] = read_hashes(final/'protected-before.json') == read_hashes(final/'protected-after.json')
summary['modelVerification'] = [e for e in events if e.get('type')=='model_verified']
summary['peakNative'] = max(float(np.max(np.abs(samples))) if len(samples) else 0 for samples, _, _ in native_tracks.values())
summary['peakObs'] = float(np.max(np.abs(obs)))
for name, at in captures:
    with evidence(final/(name+'.png')):
        subprocess.run([*ffmpeg_cmd, '-v', 'error', '-abort_on', 'empty_output', '-ss', str((at-video_start)/1000),
                        '-i', str(video), '-frames:v', '1', '-update', '1', str(final/(name+'.png'))], check=True)
sheet = Image.new('RGB', (1280, len(cases)*400), '#11151c')
draw = ImageDraw.Draw(sheet)
for i, (name, at) in enumerate(captures):
    x, y = i%2*640, i//2*400
    with evidence(final/(name+'.png')), Image.open(final/(name+'.png')) as img:
        img.thumbnail((640,360))
        sheet.paste(img,(x,y+30))
    draw.text((x+10,y+8), name, fill='white')
with evidence(final/'contact-sheet.jpg'):
    sheet.save(final/'contact-sheet.jpg', quality=92)
summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(summary, ensure_ascii=False, indent=2))
