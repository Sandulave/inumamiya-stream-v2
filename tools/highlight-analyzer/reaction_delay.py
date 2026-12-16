"""Estimate a lag only when delayed evidence exceeds unrelated alignments."""

from __future__ import annotations

import numpy as np

from signal_cache import window

DEFAULT_DELAY = 7


def distribution(audio: np.ndarray, reactions: np.ndarray) -> dict:
    fallback = {"seconds": DEFAULT_DELAY, "method": "fallback"}
    n = len(audio)
    if n < 180 or np.count_nonzero(reactions > 0.3) < 12 or np.count_nonzero(audio > 0.25) < 8:
        return fallback
    x = window(audio, 3) / 3 - window(audio, 61) / 61
    y = np.minimum(reactions, 1.8)
    y = y - window(y, 61) / 61
    power = float(np.sqrt(np.sum(x * x) * np.sum(y * y)))
    if power < 1e-6:
        return fallback

    def similarity(lag: int):
        a, b = (x[:-lag], y[lag:]) if lag > 0 else (x[-lag:], y[: n + lag])
        return float(np.sum(a * b)) / power

    lags = list(range(1, 16))
    controls = [similarity(i) for i in (*range(-64, -2, 2), *range(20, 81, 2))]
    evidence = np.asarray([similarity(i) for i in lags])
    best = int(evidence.argmax())
    observed = float(evidence[best])
    floor = float(np.median(controls))
    dispersion = max(1e-4, float(np.std(controls)))
    # A single coincidental burst or a periodic bed should not set the delay.
    if observed < max(0.015, floor + 3.2 * dispersion) or observed <= max(controls):
        return fallback
    lag = lags[best]
    pairs = (x[:-lag] > 0.08) & (y[lag:] > 0.25)
    if len(np.unique(np.flatnonzero(pairs) // 20)) < 5:
        return fallback
    # A smoothed acoustic peak has a three-second plateau. Center ties.
    local = (np.abs(np.array(lags) - lag) <= 2) & (evidence > observed * 0.85)
    lag = round(float(np.average(np.array(lags)[local], weights=evidence[local])))
    return {"seconds": lag, "method": "crossCorrelation", "correlation": round(observed, 4)}


def pair_weight(lag: int, estimate: dict):
    if lag < 0 or lag > 16:
        return 0.0
    spread = 4.0 if estimate["method"] == "fallback" else 3.0
    return 1 / (1 + ((lag - estimate["seconds"]) / spread) ** 2)
