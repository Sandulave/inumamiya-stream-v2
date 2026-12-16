"""Optional offline YAMNet cost comparison. No model download or publication.

Use the MediaPipe TFLite model linked in docs/highlight-v2/listening.md.
Model activations are diagnostics, never labels for training or evaluation.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np

from audio_analysis import analyze_audio_db
from audio_features import AUDIO_FIELDS, score_audio
from signal_cache import observations
from sound_classification import (
    FRAME,
    MAX_SECONDS,
    MIN_ACTIVATION,
    STEP,
    EventFrames,
    checked_model,
    event_seconds,
    predictor,
)


def selected_seconds(analysis: dict, duration: int) -> np.ndarray:
    if (
        duration <= 0
        or analysis.get("durationSeconds") != duration
        or analysis.get("vodOffsetSeconds", 0) != 0
        or not isinstance(analysis.get("momentCandidates"), list)
    ):
        raise ValueError("Use a whole-VOD analysis on the audio clock")
    mask = np.zeros(duration, dtype=bool)
    for row in analysis["momentCandidates"]:
        t = row.get("timestampSeconds")
        if type(t) not in (int, float) or not math.isfinite(t) or not 0 <= t < duration:
            raise ValueError("Invalid candidate timestamp")
        at = math.floor(t)
        mask[max(0, at - 6) : at + 6] = True
    return mask


class Frames:
    """Process contiguous selected seconds, never join distant audio."""

    def __init__(self, mask, predict):
        self.mask = mask
        self.predict = predict
        self.tail = b""
        self.cursor = 0
        self.frames = 0
        self.hits = {"laughter": 0, "shouts": 0, "speech": 0}
        self.cpu = 0.0

    def push(self, chunk: bytes):
        at = self.cursor
        self.cursor += 1
        if at >= len(self.mask) or not self.mask[at]:
            self.tail = b""
            return
        pending = self.tail + chunk
        while len(pending) >= FRAME * 2:
            start = time.process_time()
            pcm = np.frombuffer(pending, dtype="<i2", count=FRAME).astype(np.float32) / 32768.0
            output = self.predict(pcm)
            self.cpu += time.process_time() - start
            self.frames += 1
            self.hits["laughter"] += int(max(output[13:19]) >= 0.10)
            self.hits["shouts"] += int(max(output[6:12]) >= 0.10)
            self.hits["speech"] += int(output[0] >= 0.5)
            pending = pending[STEP * 2 :]
        self.tail = pending


def production_mask(
    source: Path, analysis: dict, seconds: int, features: Path, supplement: dict | None = None
) -> np.ndarray:
    """Use existing verified features read-only. Never trust a stale marker or rebuild in place."""
    if not 0 < seconds <= MAX_SECONDS or analysis.get("durationSeconds") != seconds:
        raise ValueError("Unsupported duration for selected audio events")
    vod = analysis.get("vodId")
    if (
        not isinstance(vod, str)
        or not vod.isascii()
        or not vod.isdigit()
        or analysis.get("vodOffsetSeconds", 0)
    ):
        raise ValueError("Expected a whole-VOD analysis")

    def missing():
        raise ValueError("Missing or mismatched audio features")

    raw, _, digest = observations(source, "audio", AUDIO_FIELDS, seconds, vod, 0, features, None, missing)
    if digest != analysis.get("analysis", {}).get("inputSha256", {}).get("audio"):
        raise ValueError("Audio does not match the analysis")
    moments = analysis.get("momentCandidates", [])
    if supplement is not None:
        # ASR may adjust boundaries and add quiet conversations. Its own
        # acoustic suggestions must never block the grid that produced them.
        base_id = analysis["analysis"].get("baseId")
        if (
            not isinstance(supplement, dict)
            or not isinstance(base_id, str)
            or len(base_id) != 64
            or supplement.get("baseId") != base_id
            or supplement.get("vodId") != vod
            or supplement.get("durationSeconds") != seconds
        ):
            raise ValueError("Supplement does not match the analysis")
        moments = supplement.get("moments")
    if not isinstance(moments, list) or len(moments) > 96 or not all(isinstance(m, dict) for m in moments):
        raise ValueError("Invalid scene list")
    scenes = []
    for m in moments:
        if m.get("origin") == "acoustic":
            continue
        play, at, end = (m.get(k) for k in ("playbackStartSeconds", "timestampSeconds", "endSeconds"))
        if (
            not all(type(t) in (int, float) and 0 <= t <= seconds and t == int(t) for t in (play, at, end))
            or not play <= at < end
        ):
            raise ValueError("Invalid scene bounds")
        scenes.append(
            {**m, "playbackStartSeconds": int(play), "timestampSeconds": int(at), "endSeconds": int(end)}
        )
    return event_seconds({**raw, **score_audio(raw)}, scenes)[0]


def measure_selected(audio: Path, mask: np.ndarray, predict, verify: bool) -> dict:
    # Keep this path identical to the production frame grid. Comparing the grid
    # adds full-stream inference, so those measurements are reported separately.
    cpu = 0.0

    def timed(pcm):
        nonlocal cpu
        start = time.process_time()
        result = predict(pcm)
        cpu += time.process_time() - start
        return result

    sample = EventFrames(mask, timed)
    full = EventFrames(np.ones_like(mask), predict) if verify else None

    def push(chunk):
        sample.push(chunk)
        if full is not None:
            full.push(chunk)

    analyze_audio_db(audio, len(mask), 1, on_bucket=push)
    if full is not None and not np.array_equal(sample.activations[mask], full.activations[mask]):
        raise ValueError("Selected activations do not match the full recording")
    hits = sample.activations >= MIN_ACTIVATION
    return {
        "mode": "verified" if verify else "selected",
        "selectedSeconds": int(mask.sum()),
        "frames": sample.frames,
        "inferenceCpuSeconds": round(cpu, 4),
        "hitSeconds": {"laughter": int(hits[:, 0].sum()), "shouts": int(hits[:, 1].sum())},
        **({"fullFrames": full.frames} if full is not None else {}),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("audio", type=Path)
    parser.add_argument("seconds", type=int)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument(
        "--analysis", type=Path, help="Basic analysis. Without --features, select 12 seconds per candidate."
    )
    parser.add_argument("--features", type=Path, help="Read basic audio features for the worker's 5% mask")
    parser.add_argument("--supplement", type=Path, help="Include ASR scenes when selecting the 5% grid")
    parser.add_argument("--verify-grid", action="store_true", help="Also infer all frames and compare")
    args = parser.parse_args()
    if not 0 < args.seconds <= 172800:
        parser.error("Duration must be positive and at most 48 hours")
    if args.features and not args.analysis:
        parser.error("--features requires --analysis")
    if args.verify_grid and not args.features:
        parser.error("--verify-grid requires --features")
    if args.supplement and not args.features:
        parser.error("--supplement requires --features and --analysis")
    analysis = json.loads(args.analysis.read_text(encoding="utf-8-sig")) if args.analysis else {}
    if args.features:
        supplement = json.loads(args.supplement.read_text(encoding="utf-8-sig")) if args.supplement else None
        mask = production_mask(args.audio, analysis, args.seconds, args.features, supplement)
    else:
        mask = (
            selected_seconds(analysis, args.seconds) if args.analysis else np.ones(args.seconds, dtype=bool)
        )
    start = time.perf_counter()
    cpu = time.process_time()
    predict = predictor(checked_model(args.model.resolve()))
    if args.features:
        report = measure_selected(args.audio, mask, predict, args.verify_grid)
    else:
        frames = Frames(mask, predict)
        analyze_audio_db(args.audio, args.seconds, 1, on_bucket=frames.push)
        report = {
            "mode": "candidates" if args.analysis else "full",
            "selectedSeconds": int(mask.sum()),
            "frames": frames.frames,
            "modelFrames": frames.hits,
            "inferenceCpuSeconds": round(frames.cpu, 4),
        }
    print(
        json.dumps(
            {
                **report,
                "wallSeconds": round(time.perf_counter() - start, 4),
                "processCpuSeconds": round(time.process_time() - cpu, 4),
            }
        )
    )


if __name__ == "__main__":
    main()
