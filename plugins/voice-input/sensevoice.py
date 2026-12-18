"""Optional CPU recognizer for push-to-talk and background listening."""
import hashlib
import unicodedata

import numpy as np

RATE = 16000
WINDOW = 512
PRE_ROLL = 3200  # 200 ms
MAX_SPEECH = 8 * RATE


# Validate the tested export before handing model files to native code.
FILES = {
    'model.int8.onnx': 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    'tokens.txt': 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    'silero_vad.onnx': '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
}


class ModelFileError(ValueError):
    """Only report fixed model basenames, never native errors or local paths."""


def trim_silence(audio):
    # VAD can miss quiet syllables. Trim only sustained quiet edges below -60 dBFS
    # peak, keeping 320 ms of padding on both sides and all interior pauses.
    margin = 5120
    minimum = 12800  # 800 ms at 16 kHz
    if len(audio) < margin + minimum:
        return audio
    active = np.abs(audio) >= 0.001
    left = int(active.argmax()) - margin
    right = int(active[::-1].argmax()) - margin
    start = left if left >= minimum else 0
    stop = len(audio) - right if right >= minimum else len(audio)
    return audio[start:stop]


class SenseVoice:
    def __init__(self, folder):
        for name, expected in FILES.items():
            try:
                with (folder / name).open('rb') as source:
                    if hashlib.file_digest(source, 'sha256').hexdigest() != expected:
                        raise ModelFileError(f'{name} 校验失败')
            except FileNotFoundError as error:
                raise ModelFileError(f'缺少 {name}') from error

        import sherpa_onnx as sh
        self.recognizer = sh.OfflineRecognizer.from_sense_voice(
            model=str(folder / 'model.int8.onnx'), tokens=str(folder / 'tokens.txt'),
            num_threads=2, language='zh', use_itn=False, provider='cpu')
        config = sh.VadModelConfig()
        self.vad_path = str(folder / 'silero_vad.onnx')
        config.silero_vad.model = self.vad_path
        config.silero_vad.min_silence_duration = 0.45
        config.silero_vad.min_speech_duration = 0.25
        self.vad = sh.VoiceActivityDetector(config, buffer_size_in_seconds=35)

    def has_speech(self, audio):
        # Silero gates the whole take. Decoding individual VAD fragments loses context.
        padded = np.pad(audio, (0, -len(audio) % 512))
        try:
            for offset in range(0, len(padded), 512):
                self.vad.accept_waveform(padded[offset:offset + 512])
            self.vad.flush()
            while not self.vad.empty():
                samples = np.asarray(self.vad.front.samples)
                if samples.size and np.mean(samples ** 2) > 10 ** (-55 / 10):
                    return True
                self.vad.pop()
            return False
        finally:
            self.vad.reset()

    def recognize(self, pcm):
        audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
        if not audio.size or not self.has_speech(audio):
            return ''
        return self.decode(trim_silence(audio))

    def decode(self, audio):
        stream = self.recognizer.create_stream()
        stream.accept_waveform(RATE, audio)
        self.recognizer.decode_stream(stream)
        return ' '.join(stream.result.text.split())[:256]

    def listener(self):
        return Listener(self.vad_path)

    def decode_listening(self, audio):
        text = self.decode(audio)
        chars = ''.join(c for c in unicodedata.normalize('NFKC', text) if c.isalnum())
        if len(chars) > 1 or (len(chars) == 1 and chars in '好对行嗯不是有没来停等啊哦喂走别能要'):
            return text
        return ''


def useful_speech(audio):
    # Screen steady sounds on the detected interval, excluding extra pre-roll.
    if len(audio) < 320 or np.mean(audio ** 2) < 10 ** (-55 / 10):
        return False
    frames = audio[:len(audio) // 320 * 320].reshape(-1, 320)
    energy = 10 * np.log10(1e-10 + np.mean(frames ** 2, axis=1))
    low, high = np.percentile(energy, [10, 90])
    return high - low >= 6


class Listener:
    """One capture epoch at a time. All offsets are 16 kHz sample positions."""

    def __init__(self, path):
        import sherpa_onnx as sh
        config = sh.VadModelConfig()
        vad = config.silero_vad
        vad.model = path
        vad.threshold = 0.65
        vad.min_silence_duration = 0.25
        vad.min_speech_duration = 0.16
        vad.max_speech_duration = 10
        self.vad = sh.VoiceActivityDetector(config, buffer_size_in_seconds=12)
        self.reset()

    def reset(self):
        self.vad.reset()
        self.audio = np.empty(0, dtype=np.float32)
        self.origin = self.offset = self.cursor = self.last_end = 0
        self.detected = None

    def feed(self, pcm, captured):
        # Keep the incomplete 512-sample window across 100 ms WASAPI blocks.
        block = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
        self.audio = np.concatenate((self.audio, block))
        end = self.offset + len(self.audio)
        while self.cursor + WINDOW <= end:
            pos = self.cursor - self.offset
            self.vad.accept_waveform(self.audio[pos:pos + WINDOW])
            self.cursor += WINDOW
            if self.vad.is_speech_detected() and self.detected is None:
                self.detected = self.cursor
            # Silero's max_speech_duration alone does not force an endpoint.
            force = self.detected is not None and self.cursor - self.detected >= MAX_SPEECH
            if force:
                self.vad.flush()
            while not self.vad.empty():
                segment = self.vad.front
                start = self.origin + segment.start
                stop = start + len(segment.samples)
                self.vad.pop()
                self.detected = None
                if not self.offset <= start < stop <= self.cursor:
                    raise RuntimeError('invalid VAD interval')
                # Restrict the pre-roll, never the detected speech itself.
                cut = min(start, max(self.last_end, start - PRE_ROLL, self.offset))
                self.last_end = max(self.last_end, stop)
                if useful_speech(self.audio[start - self.offset:stop - self.offset]):
                    ended = captured - (end - stop) / RATE
                    yield start, stop, ended, self.audio[cut - self.offset:stop - self.offset].copy()
            if force:
                self.vad.reset()
                self.origin = self.cursor
                self.detected = None
            elif not self.vad.is_speech_detected():
                self.detected = None
        # Trim in batches to bound history even when the microphone stays open for hours.
        if len(self.audio) > 12 * RATE:
            self.audio = self.audio[2 * RATE:]
            self.offset += 2 * RATE
