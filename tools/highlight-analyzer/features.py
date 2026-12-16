"""Raw per-interval observations. Scoring and presentation are separate consumers."""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import perf_counter
from typing import TextIO

from audio_analysis import AudioAnalysisError, analyze_audio_db
from chat_json import ChatJsonError, bucket_comment_times, iter_comment_times
from models import SampleMetrics
from scoring import format_event_timestamp

# Increment only the affected key when the corresponding extractor changes.
FEATURE_VERSIONS = {"audio": 1, "chat": 1}


@contextmanager
def atomic_text(path: Path, encoding: str = "utf-8") -> Iterator[TextIO]:
    """Replace on success only. The temp and target must share a filesystem."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(
            mode="w", dir=path.parent, prefix=f".{path.name}.", suffix=".tmp",
            encoding=encoding, newline="", delete=False,
        ) as handle:
            temp = Path(handle.name)
            yield handle
        temp.replace(path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def _fingerprint(key: dict, values: list) -> str:
    raw = json.dumps([key, values], sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _read_cache(path: Path, key: dict, count: int) -> list | None:
    try:
        if path.stat().st_size > 2048 + 32 * count:
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        values = data["values"]
        if data["key"] != key or not isinstance(values, list) or len(values) != count:
            return None
        if data["sha256"] != _fingerprint(key, values):
            return None
        if key["kind"] == "chat":
            valid = all(type(n) is int and n >= 0 for n in values)
        else:
            valid = all(type(db) in (float, int) and -100 <= db <= 0 for db in values)
        return values if valid else None
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        return None


def _features(
    kind: str,
    source: Path,
    feature_dir: Path | None,
    parameters: dict,
    count: int,
    extract: Callable[[], list],
    verified_hashes: dict[str, str] | None,
) -> tuple[list, bool]:
    if feature_dir is None:
        return extract(), False
    path = feature_dir / f"{kind}.json"
    # The worker already hashed each input under an exclusive cache lock.
    # CLI callers always use a fresh content digest.
    digest = (verified_hashes or {}).get(kind)
    if not digest:
        try:
            with source.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
        except OSError as exc:
            error = AudioAnalysisError if kind == "audio" else ChatJsonError
            raise error(f"入力を読み込めません: {source.name}") from exc
    key = {**parameters, "kind": kind, "version": FEATURE_VERSIONS[kind], "sourceSha256": digest}
    values = _read_cache(path, key, count)
    if values is not None:
        return values, True
    values = extract()
    if len(values) != count:
        raise ValueError("特徴量のサンプル数が一致しません。")
    data = {"key": key, "values": values, "sha256": _fingerprint(key, values)}
    with atomic_text(path) as stream:
        json.dump(data, stream, separators=(",", ":"), allow_nan=False)
    return values, False


def extract_features(
    input_path: Path | None,
    chat_path: Path | None,
    feature_dir: Path | None,
    duration: float,
    interval: float,
    vod_offset: float,
    vod_id: str | None,
    verified_hashes: dict[str, str] | None = None,
) -> tuple[list[SampleMetrics], dict, dict]:
    count = math.ceil(duration / interval)
    parameters = {"duration": duration, "interval": interval, "vodId": vod_id}
    sources = {kind: {"status": "missing", "cacheHit": False} for kind in FEATURE_VERSIONS}
    timings = {"audio": 0.0, "chat": 0.0}
    samples = [
        SampleMetrics(i * interval, format_event_timestamp(i * interval)) for i in range(count)
    ]
    if input_path is not None:
        start = perf_counter()
        levels, hit = _features(
            "audio", input_path, feature_dir, parameters, count,
            lambda: analyze_audio_db(input_path, duration, interval), verified_hashes,
        )
        for sample, level in zip(samples, levels, strict=True):
            sample.audio_db = level
        sources["audio"] = {"status": "available", "cacheHit": hit}
        timings["audio"] = round(perf_counter() - start, 6)

    if chat_path is not None:
        start = perf_counter()
        counts, hit = _features(
            "chat", chat_path, feature_dir, {**parameters, "vodOffset": vod_offset}, count,
            lambda: bucket_comment_times(iter_comment_times(chat_path, vod_id), count, interval, vod_offset, duration),
            verified_hashes,
        )
        for sample, n in zip(samples, counts, strict=True):
            sample.chat_message_count = n
        sources["chat"] = {"status": "available", "cacheHit": hit, "messageCount": sum(counts)}
        timings["chat"] = round(perf_counter() - start, 6)
    return samples, sources, timings
