"""Optional CPU recognizer for a single, completed push-to-talk recording."""
import hashlib

import numpy as np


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
        config.silero_vad.model = str(folder / 'silero_vad.onnx')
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
        stream = self.recognizer.create_stream()
        stream.accept_waveform(16000, trim_silence(audio))
        self.recognizer.decode_stream(stream)
        return ' '.join(stream.result.text.split())[:256]
