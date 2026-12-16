"""Optional, offline audio event classification on a bounded set of seconds."""

from __future__ import annotations

import hashlib
import json
import math
import sys
from importlib.metadata import version
from pathlib import Path

import numpy as np

from archive_cache import MIB, ArchiveCache, read_json, write_json
from audio_analysis import analyze_audio_db

VERSION = "yamnet-2"
MODEL_SHA256 = "4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf"
FRAME = 15600
STEP = 7680
RATE = 16000
MAX_SECONDS = 54000
MIN_ACTIVATION = 0.10


def checked_model(path: Path) -> bytes:
    if not path.is_absolute() or not path.is_file() or path.stat().st_size != 4126810:
        raise ValueError("Expected a local MediaPipe YAMNet model")
    model = path.read_bytes()
    if hashlib.sha256(model).hexdigest() != MODEL_SHA256:
        raise ValueError("Unexpected audio event model digest")
    return model


def predictor(model: bytes):
    from ai_edge_litert.interpreter import Interpreter

    engine = Interpreter(model_content=model, num_threads=1)
    engine.allocate_tensors()
    source = engine.get_input_details()[0]["index"]
    output = engine.get_output_details()[0]["index"]

    def predict(pcm):
        engine.set_tensor(source, pcm)
        engine.invoke()
        return engine.get_tensor(output)[0]

    return predict


def active_seconds(audio: dict) -> np.ndarray:
    """Restrict inference to unusually loud, low-risk seconds, even on plateaus."""
    db = audio["db"]
    eligible = (db >= max(-45.0, float(np.quantile(db, 0.95)))) & (audio["risk"] < 0.30)
    eligible[:15] = False
    eligible[-12:] = False
    indices = np.flatnonzero(eligible)
    cap = math.ceil(0.05 * len(db))
    if len(indices) > cap:
        eligible[indices[np.argsort(-db[indices], kind="stable")[cap:]]] = False
    return eligible


def exclusion(moment: dict) -> tuple[int, int]:
    """Half-open interval where a sound cue would duplicate a previous scene."""
    at = moment["timestampSeconds"]
    return min(moment["playbackStartSeconds"] - 15, at - 32), max(moment["endSeconds"] + 15, at + 33)


def event_seconds(audio: dict, moments: list[dict]) -> tuple[np.ndarray, np.ndarray]:
    """Reserve the original high-level hits. Spend only blocked seconds on short bursts."""
    loud = active_seconds(audio)
    n = len(loud)
    blocked = np.zeros(n, dtype=bool)
    for moment in moments:
        start, end = exclusion(moment)
        blocked[max(0, math.ceil(start)) : min(n, math.ceil(end))] = True
    eligible = loud & ~blocked
    reclaimed = int(loud.sum()) - int(eligible.sum())
    if reclaimed:
        # A chuckle can peak close to full scale but have modest one-second RMS.
        # Limit the influence of a single transition and repeated oscillation.
        free = (audio["db"] >= -45) & (audio["risk"] < 0.30) & ~blocked & ~loud
        free[:15] = False
        free[-12:] = False
        positions = np.flatnonzero(free)
        if len(positions):
            bursts = audio["peak"] + 0.5 * np.minimum(22, audio["swing"]) + 2 * np.minimum(5, audio["pulse"])
            order = np.argsort(-bursts[positions], kind="stable")
            eligible[positions[order[:reclaimed]]] = True
    return eligible, loud


class EventFrames:
    """Keep the full-stream frame grid. Skip inference, never splice audio."""

    def __init__(self, eligible: np.ndarray, predict):
        self.eligible = eligible
        self.predict = predict
        self.samples = 0
        self.start = 0
        self.frames = 0
        self.tail = b""
        self.activations = np.zeros((len(eligible), 2), dtype=np.float32)

    def push(self, block: bytes):
        data = self.tail + block
        offset = self.samples - len(self.tail) // 2
        self.samples += len(block) // 2
        while self.start + FRAME <= self.samples:
            at = (self.start + FRAME // 2) // RATE
            if at < len(self.eligible) and self.eligible[at]:
                pcm = np.frombuffer(data, dtype="<i2", count=FRAME, offset=(self.start - offset) * 2)
                scores = self.predict(pcm.astype(np.float32) / 32768.0)
                # Class order is tied to the exact model digest. These are
                # activation values, not calibrated probabilities.
                peaks = np.array([scores[13:19].max(), scores[6:12].max()])
                if not np.all((peaks >= 0) & (peaks <= 1)):
                    raise ValueError("Invalid audio classifier output")
                self.activations[at] = np.maximum(self.activations[at], peaks)
                self.frames += 1
            self.start += STEP
        self.tail = data[(self.start - offset) * 2 :]

    def hits(self):
        return [
            [int(t), float(self.activations[t, 0]), float(self.activations[t, 1])]
            for t in np.flatnonzero(self.activations.max(axis=1) >= MIN_ACTIVATION)
        ]


def _digest(payload: dict):
    return hashlib.sha256(json.dumps(payload, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _load(path, key, eligible):
    if not path.is_file() or path.stat().st_size > MIB:
        return None
    try:
        doc = read_json(path)
        body = doc["payload"]
        if body["key"] != key or _digest(body) != doc["hash"]:
            return None
        if type(body["frames"]) is not int or not 0 <= body["frames"] <= int(eligible.sum()) * 3:
            return None
        hits = body["hits"]
        if not isinstance(hits, list) or len(hits) > int(eligible.sum()):
            return None
        prior = -1
        for t, laugh, shout in hits:
            if not (
                type(t) is int
                and prior < t < len(eligible)
                and eligible[t]
                and all(type(value) in (float, int) and 0 <= value <= 1 for value in (laugh, shout))
                and max(laugh, shout) >= MIN_ACTIVATION
            ):
                return None
            prior = t
        return body
    except (KeyError, TypeError, ValueError, RecursionError):
        return None


def classify(cache: ArchiveCache, source: Path, audio: dict, model_path: Path, *, mask=None):
    n = cache.identity["durationSeconds"]
    if not 0 < n <= MAX_SECONDS or len(audio["db"]) != n:
        raise ValueError("Unsupported audio clock")
    eligible = active_seconds(audio) if mask is None else mask
    if eligible.shape != (n,) or eligible.dtype != np.bool_ or eligible.sum() > math.ceil(0.05 * n):
        raise ValueError("Invalid event selection")
    selected = int(eligible.sum())
    model = checked_model(model_path)
    key = _digest(
        {
            "audio": cache.verified_hashes["audio"],
            "model": MODEL_SHA256,
            "version": VERSION,
            "runtime": version("ai-edge-litert"),
            "platform": sys.platform,
            "mask": hashlib.sha256(eligible).hexdigest(),
        }
    )
    path = cache.path / "events-v1.json"
    saved = _load(path, key, eligible)
    if saved is not None:
        return saved["hits"], selected, saved["frames"], True
    cache.require(MIB)
    stream = EventFrames(eligible, predictor(model))
    if selected:
        analyze_audio_db(source, n, 1, on_bucket=stream.push)
    payload = {"key": key, "frames": stream.frames, "hits": stream.hits()}
    write_json(path, {"payload": payload, "hash": _digest(payload)})
    return payload["hits"], selected, stream.frames, False
