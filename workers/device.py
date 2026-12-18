"""Single shared-mode output owner. JSON/IPC stay outside PortAudio callback."""
import base64
import collections
import json
import os
import queue
import sys
import threading
import time
import wave
from contextlib import ExitStack

import numpy as np

try:
    import sounddevice as sd
except OSError:
    sd = None

RATE = 48000
HOP = 960
CAPACITY = 11520
START_BUFFER = 7680


def compute_envelope_features(samples: np.ndarray) -> tuple[float, float]:
    """Compute bounded RMS amplitude and normalized first-difference high-frequency ratio."""
    if len(samples) == 0:
        return 0.0, 0.0
    mean_sq = float(np.mean(samples * samples))
    rms = min(1.0, float(np.sqrt(mean_sq)))
    if len(samples) > 1 and mean_sq > 1e-8:
        diff = samples[1:] - samples[:-1]
        diff_sq = float(np.mean(diff * diff))
        high = min(1.0, max(0.0, float(np.sqrt(diff_sq / mean_sq) / 0.6)))
    else:
        high = 0.0
    return rms, high


def drain_speech_blocks(
    blocks: collections.deque,
    end_ids: set,
    active_id,
    active_index,
    active_started: bool,
    out_col: np.ndarray,
    frames: int,
    audible_at: float,
    latency: float,
):
    """Pop queued PCM blocks into out_col and emit turn/sentence boundary events."""
    pos = 0
    consumed = 0
    queued = sum(len(item['pcm']) - item['pos'] for item in blocks)
    can_start = active_id is not None or queued >= START_BUFFER or (bool(blocks) and blocks[0]['id'] in end_ids)
    emitted = []
    while can_start and pos < frames and blocks:
        item = blocks[0]
        item_index = item.get('index', 0)
        if active_id != item['id']:
            if active_id is not None and active_id in end_ids:
                emitted.append({'type': 'ended', 'id': active_id, 'ts': audible_at + pos * 1000 / RATE})
                end_ids.remove(active_id)
            active_id = item['id']
            active_index = None
            active_started = False
        if not active_started or active_index != item_index:
            active_index = item_index
            active_started = True
            emitted.append({
                'type': 'played',
                'id': active_id,
                'index': active_index,
                'ts': audible_at + pos * 1000 / RATE,
                'latencyMs': latency * 1000,
            })
        count = min(frames - pos, len(item['pcm']) - item['pos'])
        out_col[pos:pos + count] = item['pcm'][item['pos']:item['pos'] + count]
        item['pos'] += count
        pos += count
        consumed += count
        if item['pos'] == len(item['pcm']):
            blocks.popleft()
    return pos, consumed, active_id, active_index, active_started, emitted


def emit_stdout(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def output_settings(device):
    if device is None:
        # Follow the Windows default physical endpoint through shared WASAPI.
        device = next(api['default_output_device'] for api in sd.query_hostapis() if api['name'] == 'Windows WASAPI')
    api = sd.query_hostapis(sd.query_devices(device)['hostapi'])
    settings = sd.WasapiSettings(exclusive=False) if api['name'] == 'Windows WASAPI' else None
    return device, settings


def main():
    if sd is None:
        raise RuntimeError('PortAudio library is unavailable')
    checking = sys.argv[1] == '--check'
    config = json.loads(sys.argv[2] if checking else sys.argv[1])
    clips = []
    for filename in config['fillers']:
        with wave.open(filename, 'rb') as source:
            if source.getframerate() != RATE or source.getnchannels() != 1 or source.getsampwidth() != 2:
                raise ValueError(f'{filename}: filler must be 48000 Hz mono PCM16 WAV')
            frames = source.getnframes()
            pcm = source.readframes(frames)
            if not frames or len(pcm) != frames * 2:
                raise ValueError(f'{filename}: empty or truncated filler PCM')
            if not checking:
                clips.append(np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768)
    if checking:
        device, settings = output_settings(config['device'])
        sd.check_output_settings(device=device, channels=1, dtype='float32', samplerate=RATE, extra_settings=settings)
        emit_stdout(sd.query_devices(device))
        return
    recording = config['renderTap'] is not None
    callback_blocks = 0
    events = queue.SimpleQueue()
    blocks = collections.deque()
    lock = threading.Lock()
    stopping = threading.Event()
    writer_ready = threading.Event()
    revoked = collections.deque(maxlen=128)
    active_id = None
    active_index = None
    active_started = False
    end_ids = set()
    cutoff = None
    filler = np.zeros(0, dtype=np.float32)
    filler_id = None
    filler_pos = 0
    filler_gain = 0.0
    fade_samples = max(1, round(config['fadeMs'] * RATE / 1000))
    interrupt_samples = max(1, round(config['interruptFadeMs'] * RATE / 1000))
    cut_remaining = 0
    underflow = False

    def write_events(files):
        pending_timers = {}
        if recording:
            wav_file = files.enter_context(open(config['renderTap'] + '.wav', 'wb'))
            tap = files.enter_context(wave.open(wav_file, 'wb'))
            tap.setnchannels(1)
            tap.setsampwidth(2)
            tap.setframerate(RATE)
            metadata = files.enter_context(open(config['renderTap'] + '.jsonl', 'w', encoding='utf-8'))
            input_tap = files.enter_context(open(config['renderTap'] + '-input.f32', 'wb'))
            output_tap = files.enter_context(open(config['renderTap'] + '-output.f32', 'wb'))
            tap_frames = 0
        writer_ready.set()
        try:
            while True:
                event = events.get()
                if event is None:
                    for timer in list(pending_timers):
                        timer.cancel()
                        emit_stdout(pending_timers.pop(timer))
                    if recording:
                        files.close()
                        emit_stdout({'type': 'tap_end', 'samples': tap_frames})
                    return
                if event['type'] == '_ack_due':
                    pending_event = pending_timers.pop(event['timer'], None)
                    if pending_event is not None:
                        emit_stdout(pending_event)
                    continue
                if event['type'] == '_render':
                    pcm = event.pop('pcm')
                    input_tap.write(event.pop('input').tobytes())
                    output_tap.write(pcm.tobytes())
                    event['frameOffset'] = tap_frames
                    tap.writeframesraw(np.round(pcm * 32767).astype('<i2').tobytes())
                    metadata.write(json.dumps(event) + '\n')
                    tap_frames += len(pcm)
                    continue
                if event['type'] in ('ended', 'cutoff_done') and 'ts' in event:
                    remaining = event['ts'] / 1000 - time.time()
                    if remaining > 0 and not stopping.is_set():
                        marker = {'type': '_ack_due'}
                        timer = threading.Timer(remaining, events.put, args=(marker,))
                        timer.daemon = True
                        marker['timer'] = timer
                        pending_timers[timer] = event
                        timer.start()
                        continue
                emit_stdout(event)
        finally:
            for timer in pending_timers:
                timer.cancel()

    def callback(out, frames, clock, status):
        nonlocal active_id, active_index, active_started, filler_pos, filler_gain, filler_id
        nonlocal cutoff, cut_remaining, underflow
        nonlocal callback_blocks
        try:
            callback_blocks += 1
            out.fill(0)
            latency = max(0.0, clock.outputBufferDacTime - clock.currentTime)
            audible_at = time.time() * 1000 + latency * 1000
            with lock:
                speech = bool(blocks)
                pos, consumed, active_id, active_index, active_started, speech_events = drain_speech_blocks(
                    blocks,
                    end_ids,
                    active_id,
                    active_index,
                    active_started,
                    out[:, 0],
                    frames,
                    audible_at,
                    latency,
                )
                for speech_event in speech_events:
                    events.put(speech_event)
                if filler_pos < len(filler):
                    count = min(frames, len(filler) - filler_pos)
                    target = 0.0 if speech or cutoff is not None else 1.0
                    gain = np.clip(filler_gain + (1 if target else -1) * np.arange(1, count + 1) / fade_samples, 0, 1)
                    out[:count, 0] += filler[filler_pos:filler_pos + count] * gain
                    filler_gain = float(gain[-1])
                    filler_pos += count
                    if not target and filler_gain == 0:
                        filler_pos = len(filler)
                # End/cutoff processing below can clear the ID of this very callback.
                speech_active = active_id is not None
                observation_id = active_id if speech_active else filler_id
                if recording:
                    before_dsp = out[:, 0].copy()
                fade_start = cut_remaining if cutoff is not None else 0
                if cutoff is not None:
                    gain = np.clip((cut_remaining - np.arange(frames)) / interrupt_samples, 0, 1)
                    out[:, 0] *= gain
                    cut_remaining -= frames
                    if cut_remaining <= 0:
                        dropped = sum(len(item['pcm']) - item['pos'] for item in blocks)
                        blocks.clear()
                        if dropped:
                            events.put({'type': 'capacity', 'samples': dropped})
                        filler_pos = len(filler)
                        events.put({'type': 'cutoff_done', 'id': cutoff, 'ts': audible_at + fade_start * 1000 / RATE})
                        end_ids.discard(cutoff)
                        cutoff = None
                        active_id = None
                        active_index = None
                        active_started = False
                if filler_pos >= len(filler):
                    filler_id = None
                np.clip(out, -1, 1, out=out)
                rms, high = compute_envelope_features(out[:, 0])
                if recording:
                    events.put({'type': '_render', 'id': observation_id, 'ts': audible_at, 'frames': frames, 'rms': rms, 'input': before_dsp, 'pcm': out[:, 0].copy(), 'fadeStartSamples': fade_start, 'fadeTotalSamples': interrupt_samples, 'filterReset': False})
                if observation_id is not None and (speech or filler_pos < len(filler)):
                    events.put({'type': 'envelope', 'id': observation_id, 'frames': [rms], 'high': [high],
                                'ts': audible_at, 'latencyMs': latency * 1000, 'filler': consumed == 0})
                if consumed:
                    events.put({'type': 'capacity', 'samples': consumed})
                if not blocks and active_id in end_ids:
                    events.put({'type': 'ended', 'id': active_id, 'ts': audible_at + pos * 1000 / RATE})
                    end_ids.remove(active_id)
                    active_id = None
                    active_index = None
                    active_started = False
                gap = pos < frames and not blocks and active_id is not None and active_id not in end_ids
                if (gap and not underflow) or status.output_underflow:
                    events.put({'type': 'underrun', 'active': speech_active, 'missingSamples': frames - pos if gap else 0, 'driver': bool(status.output_underflow), 'ts': audible_at})
                underflow = gap
        except Exception as error:
            events.put({'type': 'error', 'message': f'audio callback error: {error}'})
            stopping.set()
            raise sd.CallbackAbort

    def read_commands():
        nonlocal filler, filler_id, filler_pos, filler_gain, cutoff, cut_remaining
        try:
            for line in sys.stdin:
                message = json.loads(line)
                kind = message['type']
                if kind == 'submit':
                    sample_count = message['sampleCount']
                    if (
                        message['sampleRate'] != RATE
                        or isinstance(sample_count, bool)
                        or not isinstance(sample_count, int)
                        or not 0 < sample_count <= 4800
                    ):
                        raise ValueError('invalid audio format')
                    seg_index = message.get('index', 0)
                    if isinstance(seg_index, bool) or not isinstance(seg_index, int) or seg_index < 0:
                        raise ValueError('invalid segment index')
                    data = base64.b64decode(message['data'], validate=True)
                    if len(data) != sample_count * 4:
                        raise ValueError('invalid PCM length')
                    pcm = np.frombuffer(data, dtype='<f4').copy()
                    if not np.all(np.isfinite(pcm)):
                        raise ValueError('invalid PCM samples')
                    with lock:
                        if message['id'] in revoked:
                            events.put({'type': 'capacity', 'samples': len(pcm)})
                        else:
                            queued = sum(len(item['pcm']) - item['pos'] for item in blocks)
                            if queued + len(pcm) > CAPACITY:
                                raise ValueError('device credit exceeded')
                            blocks.append({'id': message['id'], 'index': seg_index, 'pcm': pcm, 'pos': 0})
                elif kind == 'filler':
                    with lock:
                        if clips and not blocks and filler_pos >= len(filler):
                            filler = clips[hash(message['id']) % len(clips)]
                            filler_id = message['id']
                            filler_pos = 0
                            filler_gain = 0.0
                elif kind == 'cutoff':
                    with lock:
                        if cutoff is not None and cutoff != message['id']:
                            events.put({'type': 'cutoff_done', 'id': cutoff})
                            end_ids.discard(cutoff)
                        revoked.append(message['id'])
                        cutoff = message['id']
                        cut_remaining = interrupt_samples
                elif kind == 'end':
                    with lock:
                        target_id = message['id']
                        has_audio = active_id == target_id or any(item['id'] == target_id for item in blocks)
                        if not has_audio:
                            events.put({'type': 'ended', 'id': target_id, 'ts': time.time() * 1000})
                        else:
                            end_ids.add(target_id)
                else:
                    raise ValueError('unknown device command')
        except (ValueError, KeyError, TypeError) as error:
            events.put({'type': 'error', 'message': str(error)})
        finally:
            stopping.set()

    def run_writer():
        try:
            with ExitStack() as files:
                write_events(files)
        except BrokenPipeError:
            pass
        except OSError as error:
            try:
                emit_stdout({'type': 'error', 'message': str(error)})
            except OSError:
                pass
        finally:
            stopping.set()
            writer_ready.set()

    writer = threading.Thread(target=run_writer, daemon=True)
    writer.start()
    try:
        writer_ready.wait()
        if stopping.is_set():
            return
        output_device, settings = output_settings(config['device'])

        def on_stream_finished():
            if not stopping.is_set():
                events.put({'type': 'error', 'message': 'audio stream stopped unexpectedly'})
                stopping.set()

        with sd.OutputStream(device=output_device, samplerate=RATE, channels=1, dtype='float32', blocksize=HOP, callback=callback, finished_callback=on_stream_finished, extra_settings=settings, latency='low') as stream:
            events.put({'type': 'ready', 'audioPid': os.getpid(), 'sampleRate': RATE, 'channels': 1,
                        'fillers': bool(clips), 'device': sd.query_devices(stream.device), 'outputLatencySec': stream.latency})
            events.put({'type': 'capacity', 'samples': CAPACITY})
            threading.Thread(target=read_commands, daemon=True).start()
            last_blocks = callback_blocks
            stalled_ticks = 0
            while not stopping.wait(0.5):
                if not stream.active:
                    events.put({'type': 'error', 'message': 'audio stream inactive'})
                    stopping.set()
                    break
                current_blocks = callback_blocks
                if current_blocks == last_blocks:
                    stalled_ticks += 1
                    if stalled_ticks >= 4:
                        events.put({'type': 'error', 'message': 'audio callback stalled'})
                        stopping.set()
                        break
                else:
                    last_blocks = current_blocks
                    stalled_ticks = 0
    finally:
        events.put(None)
        writer.join(timeout=2)


if __name__ == '__main__':
    main()
