"""Speech to text for the chat's mic button: Whisper running locally on this Mac (audio never leaves it).

The model (~1.6 GB, "large-v3-turbo") downloads on first use and stays in memory afterwards.
Audio is decoded with macOS's built-in afconvert, so no ffmpeg is needed.
"""
from __future__ import annotations

import logging
import os
import subprocess
import tempfile
import threading
import wave
from pathlib import Path

log = logging.getLogger(__name__)

MODEL = os.environ.get("COACH_WHISPER_MODEL", "turbo")
MAX_SECONDS = 180
_model = None
_lock = threading.Lock()


def _load():
    global _model
    with _lock:
        if _model is None:
            from faster_whisper import WhisperModel  # heavy import, only when the mic is used
            log.info("loading Whisper model %s", MODEL)
            _model = WhisperModel(MODEL, device="cpu", compute_type="int8")
        return _model


def _decode(raw: bytes):
    import numpy as np
    with tempfile.TemporaryDirectory() as tmp:
        src, dst = Path(tmp) / "in", Path(tmp) / "out.wav"
        src.write_bytes(raw)
        res = subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", str(src), str(dst)],
                             capture_output=True, text=True, timeout=60)
        if res.returncode != 0:
            raise ValueError("Nie udało się odczytać nagrania.")
        with wave.open(str(dst)) as w:
            frames = w.readframes(min(w.getnframes(), MAX_SECONDS * 16000))
    return np.frombuffer(frames, np.int16).astype(np.float32) / 32768


def transcribe(raw: bytes) -> str:
    audio = _decode(raw)
    if len(audio) < 16000 * 0.4:
        return ""
    segments, _ = _load().transcribe(audio, language="pl", vad_filter=True, beam_size=1,
                                     initial_prompt="Rozmowa z trenerem kolarskim: FTP, Z2, TSS, waty, interwały, Garmin.")
    return " ".join(s.text.strip() for s in segments).strip()
