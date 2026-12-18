"""Window capture and inference never run on the plugin RPC reader."""
import base64
import io
import json
import uuid
from collections import deque
import sys
import threading
import time

import model
import windows

# Maximum frame size, minimum submission interval, cache lifetime from capture.
PROFILES = {'cpu': ((384, 216), 3, 4), 'gpu': ((640, 360), 1, 2), 'astra': ((1280, 720), .32, .75)}
PAUSED = threading.Event()
PAUSED.set()  # Wait for the host's initial Cosy state.
OUTPUT = threading.Lock()


def encode_frame(image):
    for quality in (83, 70, 55):
        buffer = io.BytesIO()
        image.save(buffer, 'JPEG', quality=quality)
        if buffer.tell() <= 450000:
            return base64.b64encode(buffer.getvalue()).decode('ascii')
    return None


def send(frame):
    with OUTPUT:
        print(json.dumps(frame, ensure_ascii=False), flush=True)


class Session:
    def __init__(self, target, name, backend):
        self.target, self.name = target, name
        self.backend = backend
        self.size, self.interval, self.ttl = PROFILES[backend]
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.sampler = threading.Thread(target=self.guard, args=(self.sample,), daemon=True)
        self.inference = None
        self.message = '等待 Cosy 空闲'
        self.unavailable = False
        self.scene = 0
        self.source = uuid.uuid4().hex
        self.frames = deque(maxlen=4)
        self.latest = None
        self.cache = None
        self.count = 0

    def invalidate(self):
        self.scene += 1
        self.frames.clear()
        self.latest = self.cache = None

    def stop(self, message=''):
        with self.lock:
            # Killing the server can reset an in-flight request. Preserve the first reason.
            if self.stopped.is_set():
                return
            self.invalidate()
            self.stopped.set()
            self.message = message

    def snapshot(self):
        with self.lock:
            now = time.monotonic()
            if self.cache and now - self.cache[0] >= self.ttl:
                self.cache = None
            message = self.message
            if self.unavailable and not self.stopped.is_set():
                message = '窗口最小化或画面不可用，已清空摘要。'
            return dict(backend=self.backend, window='' if self.stopped.is_set() else self.name,
                        stopping=self.stopped.is_set() and self.thread.is_alive(),
                        paused=self.backend != 'astra' and PAUSED.is_set(),
                        message=message, count=self.count,
                        preview=self.cache[1] if self.cache else '',
                        ageMs=int((now - self.cache[0]) * 1000) if self.cache else None)

    def game_frames(self, pair):
        with self.lock:
            if not self.frames or self.stopped.is_set():
                return None
            if not windows.visible(self.target):
                self.invalidate()
                return None
            at, latest = self.frames[-1]
            now = time.monotonic()
            if now - at >= self.ttl:
                self.frames.clear()
                return None
            images = [latest]
            if pair:
                for previous, image in self.frames:
                    if .5 <= at - previous <= 1.4:
                        images.insert(0, image)
                        break
            return dict(scene=f'{self.source}-{self.scene}', images=images, age=int((now-at)*1000))

    def sample(self):
        # Keep watching for cuts even while inference is suspended or in flight.
        previous = None
        while not self.stopped.is_set():
            at = time.monotonic()
            image = windows.capture(self.target, self.size)
            small = image.resize((16, 9)).tobytes() if image is not None else None
            jpeg = encode_frame(image) if small and self.backend == 'astra' else None
            with self.lock:
                if self.stopped.is_set():
                    return
                self.unavailable = small is None
                if self.unavailable:
                    self.invalidate()
                else:
                    if previous is None or sum(abs(a-b) for a, b in zip(previous, small)) > 32 * len(small):
                        self.invalidate()
                    if self.backend == 'astra':
                        self.message = '' if jpeg else '画面压缩后仍过大，已跳过这一帧。'
                        if jpeg:
                            self.frames.append((at, jpeg))
                            self.count += 1
                    else:
                        self.latest = at, image, self.scene
                previous = small
            self.stopped.wait(self.interval if self.backend == 'astra' else .2)

    def infer(self, engine, disconnected):
        next_at = 0
        while not self.stopped.wait(.025) and not disconnected.is_set():
            now = time.monotonic()
            if PAUSED.is_set() or now < next_at:
                continue
            with self.lock:
                if not self.latest:
                    continue
                captured, image, scene = self.latest
                if now - captured > .5:
                    continue
            try:
                text = engine.describe(image, lambda: not PAUSED.is_set() and not self.stopped.is_set()
                                       and not disconnected.is_set() and self.scene == scene)
            except model.TRANSPORT_ERRORS as exc:
                if not self.stopped.is_set() and not disconnected.is_set():
                    print(f'vision.{self.backend} transport={type(exc).__name__}', file=sys.stderr, flush=True)
                    disconnected.set()
                return
            if text is None:
                continue
            next_at = now + self.interval
            with self.lock:
                if scene == self.scene and not disconnected.is_set() and time.monotonic() - captured < self.ttl:
                    self.cache = captured, text
                    self.count += 1

    def guard(self, fn, *args):
        try:
            fn(*args)
        except Exception as exc:
            message = str(exc) if isinstance(exc, RuntimeError) else f'识图停止（{type(exc).__name__}），请检查窗口和本地依赖。'
            self.stop(message)

    def run(self):
        try:
            self.guard(self.serve)
        finally:
            self.stop()
            # Drain on the session thread. A slow PrintWindow must never block RPC
            # or overlap another capture session.
            if self.inference and self.inference.is_alive():
                self.inference.join()
            if self.sampler.is_alive():
                self.sampler.join()

    def serve(self):
        if self.backend == 'astra':
            with self.lock:
                if self.stopped.is_set():
                    return
                self.message = ''
            self.sample()
            return
        for attempt in range(2):
            while PAUSED.is_set():
                if self.stopped.wait(.1):
                    return
                windows.visible(self.target)
            if not windows.visible(self.target):
                raise RuntimeError('窗口不可见，请恢复后重试。')
            with self.lock:
                if self.stopped.is_set():
                    return
                self.message = '正在加载 Qwen3.5-0.8B' if not attempt else '本地识图断连，正在重启…'
            with model.server(self.stopped, self.backend) as started:
                if started is None:
                    return
                engine, child = started
                with self.lock:
                    if self.stopped.is_set():
                        return
                    self.message = ''
                if not attempt:
                    self.sampler.start()
                disconnected = threading.Event()
                self.inference = threading.Thread(target=self.guard, args=(self.infer, engine, disconnected), daemon=True)
                self.inference.start()
                check_at = time.monotonic() + 1
                while not disconnected.wait(.1) and child.poll() is None:
                    if self.stopped.is_set():
                        return
                    if self.backend == 'gpu' and time.monotonic() >= check_at:
                        if model.memory_free() < 320:
                            self.stop('独显剩余不足 320 MiB，已停止识图。')
                            return
                        check_at = time.monotonic() + 1
                disconnected.set()
                with self.lock:
                    if self.stopped.is_set():
                        return
                    self.invalidate()
                    self.message = '本地识图断连，等待重启…'
                print(f'vision.{self.backend} disconnected exit={child.poll()} attempt={attempt+1}',
                      file=sys.stderr, flush=True)
            self.inference.join()
            if attempt:
                raise RuntimeError('本地识图再次断连，已停止。请检查 llama-server 后重新开启。')
            if self.stopped.wait(self.interval):
                return


class Vision:
    def __init__(self):
        self.choices = {}
        self.session = None
        self.listing = threading.Lock()

    def close(self):
        if self.session:
            self.session.stop()
            self.session.thread.join(timeout=1.5)

    def admin(self, action, payload):
        if action == 'astraFrames':
            if self.session and self.session.backend == 'astra':
                try:
                    return self.session.game_frames(payload is True)
                except RuntimeError as exc:
                    self.session.stop(str(exc))
            return None
        if action == 'begin':
            key = payload.get('id') if isinstance(payload, dict) else None
            choice = self.choices.get(key) if isinstance(key, str) else None
            if choice is None or (self.session and self.session.thread.is_alive()):
                raise ValueError('请先停止当前识图并重新选择窗口。')
            backend = payload.get('backend', 'cpu')
            if not isinstance(backend, str) or backend not in PROFILES:
                raise ValueError('识图设备无效。')
            self.session = Session(*choice, backend)
            self.session.thread.start()
        elif action == 'stop':
            if self.session:
                self.session.stop()
        elif action != 'status':
            raise ValueError('未知识图操作。')
        return self.session.snapshot() if self.session else None

    def list_windows(self, reply):
        # A busy window owner must not hold the 40 ms context RPC reader.
        try:
            self.choices = windows.windows()
            data = [{'id': key, 'name': item[1]} for key, item in self.choices.items()]
            send(dict(reply, ok=True, data=data))
        except OSError as exc:
            send(dict(reply, ok=False, error=str(exc)))
        finally:
            self.listing.release()

    def handle(self, frame):
        kind = frame['type']
        if kind == 'vision.pause':
            if frame['active']:
                PAUSED.set()
            else:
                PAUSED.clear()
        elif kind == 'context.request':
            text = self.session.snapshot()['preview'] if self.session else ''
            send(dict(type='context.result', requestId=frame['requestId'],
                      entries=['画面观察：' + text] if text else []))
        elif kind == 'admin.call':
            reply = dict(type='admin.result', requestId=frame['requestId'])
            if frame['action'] == 'windows':
                if self.listing.acquire(blocking=False):
                    threading.Thread(target=self.list_windows, args=(reply,), daemon=True).start()
                else:
                    send(dict(reply, ok=False, error='正在刷新窗口。'))
                return
            try:
                data = self.admin(frame['action'], frame.get('payload'))
                send(dict(reply, ok=True, data=data))
            except (ValueError, OSError) as exc:
                send(dict(reply, ok=False, error=str(exc)))


if __name__ == '__main__':
    hello = json.loads(sys.stdin.readline())
    if (hello['type'] != 'hello' or hello['apiVersion'] != 1 or hello['id'] != 'vision-input'
            or set(hello['granted']) != {'context.provide', 'admin.provide'}):
        raise RuntimeError('invalid vision handshake')
    send(dict(type='ready', apiVersion=1))
    worker = Vision()
    try:
        for line in sys.stdin:
            worker.handle(json.loads(line))
    finally:
        worker.close()
