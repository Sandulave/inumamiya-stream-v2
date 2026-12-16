"""Versioned, non-executable, bounded cache of anonymous per-second observations."""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Callable, Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np

from audio_analysis import AudioAnalysisError
from chat_json import ChatJsonError

SIGNAL_VERSIONS = {"chat": 4, "audio": 2}


def signal_bytes(fields: Sequence[str], seconds: float) -> int:
    return 32 + len(fields) * math.ceil(seconds) * 4


def observations(
    source: Path,
    kind: str,
    fields: Sequence[str],
    seconds: float,
    vod_id: str | None,
    offset: float,
    directory: Path | None,
    verified: dict[str, str] | None,
    extract: Callable[[], dict[str, np.ndarray]],
) -> tuple[dict[str, np.ndarray], bool, str]:
    """The checksum covers the input digest, schema, layout and exact sample bytes."""
    digest = (verified or {}).get(kind)
    if not digest:
        try:
            with source.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
        except OSError as exc:
            error = ChatJsonError if kind == "chat" else AudioAnalysisError
            raise error(f"入力を読み込めません: {source.name}") from exc

    version = SIGNAL_VERSIONS[kind]
    header = json.dumps(
        [kind, version, fields, float(seconds), vod_id, float(offset), digest],
        allow_nan=False,
        separators=(",", ":"),
    ).encode()
    shape = (len(fields), math.ceil(seconds))
    target = directory / f"{kind}-v{version}.f32" if directory else None
    if target:
        try:
            expected = signal_bytes(fields, seconds)
            if target.stat().st_size == expected:
                with target.open("rb") as stream:
                    checksum = stream.read(32)
                    data = np.fromfile(stream, dtype="<f4", count=math.prod(shape)).reshape(shape)
                h = hashlib.sha256(header)
                h.update(data)
                if h.digest() == checksum and np.isfinite(data).all():
                    return dict(zip(fields, data, strict=True)), True, digest
        except (FileNotFoundError, OSError, ValueError):
            pass
    signals = extract()
    if set(signals) != set(fields):
        raise ValueError("Unexpected signal schema")
    data = np.asarray([signals[name] for name in fields], dtype="<f4", order="C")
    if data.shape != shape or not np.isfinite(data).all():
        raise ValueError("Invalid signal data")
    if target:
        target.parent.mkdir(parents=True, exist_ok=True)
        h = hashlib.sha256(header)
        h.update(data)
        pending = None
        try:
            with NamedTemporaryFile(
                dir=target.parent, prefix="." + target.name, suffix=".tmp", delete=False
            ) as temp:
                pending = Path(temp.name)
                temp.write(h.digest())
                temp.write(data)
            pending.replace(target)
        finally:
            if pending:
                pending.unlink(missing_ok=True)
    return dict(zip(fields, data, strict=True)), False, digest


def window(values: np.ndarray, width: int, *, past: bool = False) -> np.ndarray:
    """One sum per second, zero padding outside the VOD. Even windows favor the past."""
    before = width - 1 if past else width // 2
    totals = np.cumsum(np.pad(values, (before + 1, width - before - 1)), dtype=np.float64)
    return (totals[width:] - totals[:-width]).astype(np.float32)


def local_stats(values: np.ndarray, span: int = 180, step: int = 10, guard: int = 10):
    """Robust offline background, sampled at a bounded cost and linearly interpolated.

    Exclude the immediate neighborhood so isolated peaks do not set their own threshold.
    Continue with the nearer edge at the start/end rather than inventing silence.
    """
    n = len(values)
    if not n:
        return values.copy(), values.copy()
    radius = max(guard + 1, span // 2)
    padded = np.pad(values, radius, mode="reflect" if n > 1 else "edge")
    views = np.lib.stride_tricks.sliding_window_view(padded, 2 * radius + 1)[::step]
    center = np.arange(0, n, step)
    medians, mads = [], []
    for i in range(0, len(views), 512):
        batch = views[i : i + 512]
        neighbors = np.concatenate((batch[:, : radius - guard], batch[:, radius + guard + 1 :]), axis=1)
        median = np.median(neighbors, axis=1)
        medians.append(median)
        mads.append(np.median(np.abs(neighbors - median[:, None]), axis=1))
    return tuple(
        np.interp(np.arange(n), center, np.concatenate(v)).astype(np.float32) for v in (medians, mads)
    )


def unit(values):
    return np.clip(values, 0.0, 1.0)
