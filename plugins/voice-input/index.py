"""Local, operator-armed speech input. The protocol reader never waits for ASR or audio I/O."""
import ctypes
import json
from pathlib import Path
import queue
import re
import sys
import threading
import time
import uuid


ROOT = Path(__file__).resolve().parents[2]
MODEL = ROOT / 'assets/asr/vosk-model-small-cn-0.22'
RATE = 16000
LEASE = 3.0
CONTEXT_TTL = 15.0
MAX_PRESS = 30.0
OUTPUT = threading.Lock()


def send(frame):
    with OUTPUT:
        print(json.dumps(frame, ensure_ascii=False), flush=True)


def microphones(sd):
    # Never pick the system default or silently switch endpoints.
    inputs = []
    for index, device in enumerate(sd.query_devices()):
        name = device['name']
        if (device['max_input_channels'] < 1 or sd.query_hostapis(device['hostapi'])['name'] != 'Windows WASAPI'
                or re.search(r'loopback|stereo mix|what u hear|cable|voicemeeter|virtual|立体声混音|回环|混缩', name, re.I)):
            continue
        inputs.append({'index': index, 'name': name})
    return inputs[:64]


def transcript(raw):
    text = ' '.join(json.loads(raw).get('text', '').split())
    return re.sub(r'(?<=[一-鿿]) (?=[一-鿿])', '', text)[:256]


class Voice:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = 'idle'
        self.devices = []
        self.message = ''
        self.session = None
        self.mode = None
        self.lease = self.started = self.muted_until = 0
        self.playing = False
        self.epoch = 0
        self.context = ''
        self.expires = 0
        self.pending = None
        self.preview = ''
        self.release = None
        self.capture_thread = None

    def prepare(self):
        if not (MODEL / 'am/final.mdl').is_file():
            with self.lock:
                self.state = 'error'
                self.message = '缺少本地模型，请安装 assets/asr/vosk-model-small-cn-0.22 后重启插件。'
            return
        try:
            # Optional packages are private to this worker, outside the kernel's venv.
            packages = ROOT / 'dependencies/voice-input'
            if packages.is_dir():
                sys.path.insert(0, str(packages))
            import sounddevice as sd
            import vosk
            vosk.SetLogLevel(-1)
            model = vosk.Model(str(MODEL))
            devices = microphones(sd)
            with self.lock:
                self.sd, self.vosk, self.model = sd, vosk, model
                self.devices = devices
                self.state = 'ready'
                if not devices:
                    self.message = '没有可用的 WASAPI 麦克风。连接设备后请重启插件。'
            return
        except ImportError:
            reason = '缺少语音依赖，请按插件指南安装 plugins/voice-input/requirements.txt 后重启插件。'
        except Exception as error:
            reason = f'语音初始化失败（{type(error).__name__}），请核对模型和输入设备。'
        with self.lock:
            self.state, self.message = 'error', reason

    def muted(self, now):
        return self.playing or now < self.muted_until

    def cancel(self, reason):
        self.context = self.preview = ''
        self.session = None
        self.message = reason
        self.state = 'closing'

    def close(self):
        with self.lock:
            if self.session:
                self.cancel('语音插件已退出。')
            thread = self.capture_thread
        if thread and thread.is_alive():
            thread.join(timeout=0.5)

    def expire(self, now):
        if self.session and (now >= self.lease or (self.mode == 'talk' and now - self.started >= MAX_PRESS)):
            self.cancel('采集已超时，已关闭麦克风并丢弃本段。')
        if now >= self.expires:
            self.context = self.preview = ''

    def playback(self, active):
        if self.playing == active:
            return
        self.playing = active
        self.epoch += 1
        self.muted_until = time.monotonic() + 0.5
        if active and self.session and self.mode == 'talk':
            self.cancel('角色开始播放，本段已取消。')

    def admin(self, action, payload):
        now = time.monotonic()
        self.expire(now)
        if action == 'status' and self.state == 'idle':
            self.state = 'loading'
            threading.Thread(target=self.prepare, daemon=True).start()
        if action != 'status':
            if not isinstance(payload, dict) or not isinstance(payload.get('session'), str) or not re.fullmatch(
                    r'[0-9a-f-]{36}', payload['session']):
                return {'ok': False, 'error': '采集会话无效。'}
            session = payload['session']
            if action == 'begin':
                device, mode = payload.get('device'), payload.get('mode')
                if (self.state != 'ready' or mode not in ('talk', 'listen') or device not in self.devices
                        or type(device['index']) is not int):
                    return {'ok': False, 'error': '请确认设备和插件状态，其他窗口可能正在采集。'}
                if self.muted(now):
                    return {'ok': False, 'error': '角色正在播放，请稍后再试。'}
                self.message = self.context = self.preview = ''
                self.pending = None
                self.release = None
                self.session, self.mode, self.state = session, mode, 'opening'
                self.started, self.lease = now, now + LEASE
                self.capture_thread = threading.Thread(target=self.capture, args=(session, device), daemon=True)
                self.capture_thread.start()
            elif self.session != session:
                return {'ok': False, 'code': 'session_ended', 'error': self.message or '采集会话已结束。'}
            elif action == 'pulse':
                self.lease = now + LEASE
            elif action == 'finish' and self.mode == 'talk' and self.state == 'capturing':
                self.release = now
                self.state = 'finishing'
            elif action == 'cancel' or action == 'finish' and self.state == 'opening':
                self.cancel('采集已取消。')
            else:
                return {'ok': False, 'error': '当前状态不允许执行此操作。'}
        return {'ok': True, 'data': {'state': self.state, 'devices': self.devices,
                                    'muted': self.muted(now), 'message': self.message, 'preview': self.preview}}

    def capture(self, session, device):
        blocks = queue.Queue(maxsize=10)
        overflow = threading.Event()

        def receive(data, frames, timing, status):
            if self.release is not None:
                return
            if status:
                overflow.set()
            try:
                blocks.put_nowait((time.monotonic(), self.epoch, bytes(data)))
            except queue.Full:
                overflow.set()

        uninitialize = None
        try:
            if sys.platform == 'win32':
                # WASAPI needs COM on this thread, even when prepare() initialized PortAudio.
                ole32 = ctypes.OleDLL('ole32')
                ole32.CoUninitialize.restype = None
                ole32.CoInitializeEx(None, 0)  # COINIT_MULTITHREADED, raises on failed HRESULT
                uninitialize = ole32.CoUninitialize
            if device not in microphones(self.sd):
                with self.lock:
                    if self.session == session:
                        self.message = '输入设备列表已变化，请重启语音插件并重新选择麦克风。'
                return
            decoder = self.vosk.KaldiRecognizer(self.model, RATE)
            with self.lock:
                self.expire(time.monotonic())
                if self.session != session:
                    return
            with self.sd.RawInputStream(device=device['index'], samplerate=RATE, channels=1, dtype='int16',
                                        blocksize=1600, callback=receive,
                                        extra_settings=self.sd.WasapiSettings(auto_convert=True)) as stream:
                with self.lock:
                    if self.session != session:
                        return
                    self.state = 'capturing'
                self.decode(session, decoder, blocks, overflow, stream)
        except Exception as error:
            with self.lock:
                self.message = f'采集或识别失败（{type(error).__name__}），请检查麦克风权限、设备及模型。'
        finally:
            if uninitialize is not None:
                uninitialize()
            with self.lock:
                self.session = self.mode = None
                self.state = 'ready'
                self.context = ''

    def decode(self, session, decoder, blocks, overflow, stream):
        parts = []
        epoch = self.epoch
        while True:
            with self.lock:
                self.expire(time.monotonic())
                if self.session != session:
                    return
                finishing = self.state == 'finishing'
            if overflow.is_set() or not stream.active:
                raise RuntimeError('input interrupted')
            if finishing and blocks.empty():
                parts.append(transcript(decoder.FinalResult()))
                with self.lock:
                    self.expire(time.monotonic())
                    if self.session != session or epoch != self.epoch:
                        return
                    text = ' '.join(filter(None, parts))[:256]
                    if not text:
                        self.message = '未识别到有效语音。'
                        return
                    self.pending = uuid.uuid4().hex
                    self.preview, self.expires = text, time.monotonic() + CONTEXT_TTL
                    self.message = '已提交，等待内核确认。'
                    send({'type': 'chat.publish', 'requestId': self.pending, 'messageId': self.pending,
                          'viewerId': 'host', 'nickname': '主播', 'text': text})
                return
            try:
                captured, generation, audio = blocks.get(timeout=0.15)
            except queue.Empty:
                continue
            with self.lock:
                if (generation != self.epoch or self.muted(captured)
                        or self.release is not None and captured > self.release):
                    continue
            if epoch != generation:
                decoder.Reset()
                epoch = generation
            if decoder.AcceptWaveform(audio):
                text = transcript(decoder.Result())
                if not text:
                    continue
                with self.lock:
                    self.expire(time.monotonic())
                    if self.session != session or epoch != self.epoch:
                        continue
                    if self.mode == 'listen':
                        self.context, self.expires = text[:148], captured + CONTEXT_TTL
                        self.preview = self.context
                        self.message = ''
                    else:
                        parts.append(text)

    def handle(self, frame):
        kind = frame['type']
        with self.lock:
            if kind == 'voice.playback':
                self.playback(frame['active'])
            elif kind == 'admin.call':
                result = self.admin(frame['action'], frame.get('payload'))
                send({'type': 'admin.result', 'requestId': frame['requestId'], **result})
            elif kind == 'context.request':
                self.expire(time.monotonic())
                entries = ['主播刚才说：' + self.context] if self.context else []
                send({'type': 'context.result', 'requestId': frame['requestId'], 'entries': entries})
            elif kind == 'chat.result' and frame['requestId'] == self.pending:
                self.pending = None
                self.message = '已交给普通弹幕队列。' if frame['ok'] else '内核未接受本次语音。'


if __name__ == '__main__':
    hello = json.loads(sys.stdin.readline())
    if (hello.get('type') != 'hello' or hello.get('apiVersion') != 1 or hello.get('id') != 'voice-input'
            or not {'admin.provide', 'chat.publish', 'context.provide'}.issubset(hello['granted'])):
        sys.exit('invalid voice-input handshake')
    voice = Voice()
    send({'type': 'ready', 'apiVersion': 1})
    try:
        for line in sys.stdin:
            voice.handle(json.loads(line))
    finally:
        voice.close()
