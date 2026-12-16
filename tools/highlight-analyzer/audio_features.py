"""Low-cost mixture observations from the very same mono PCM read as classic RMS."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np

from audio_analysis import analyze_audio_db
from signal_cache import local_stats, unit, window

AUDIO_FIELDS = (
    "db",
    "peak",
    "swing",
    "presence",
    "flux",
    "tone",
    "speechBand",
    "bass",
    "high",
    "pulse",
    "pitchBand",
    "active",
    "attack",
)
_RATE = 16000
_SLICE = 1000  # one 32 ms spectrum per 62.5 ms, envelope over every sample
_HANN = np.hanning(512).astype(np.float32)


def frame_statistics(pcm: np.ndarray) -> dict:
    """Compute several seconds as one bounded NumPy batch.

    pitchBand tracks the strongest low harmonic, not absolute pitch, speaker
    identity, a word count or a diagnosis of a laugh.
    """
    wave = pcm.astype(np.float32).reshape(-1, 16, _SLICE)
    wave /= 32768.0
    # Save the signed spectrum input before reusing the batch for magnitudes.
    frames = wave[:, :, 244:756] * _HANN
    np.abs(wave, out=wave)
    peak = 20 * np.log10(np.maximum(1e-5, np.max(wave, axis=(1, 2))))
    np.square(wave, out=wave)
    level = np.mean(wave, axis=2)
    db = 10 * np.log10(np.maximum(level, 1e-10))
    ordered = np.sort(db, axis=1)
    # The one-second RMS, peak and attack use the full waveform, including
    # transients between spectra. Ignore DC when estimating spectral shape.
    power = np.abs(np.fft.rfft(frames, axis=2)).astype(np.float32, copy=False)
    np.square(power, out=power)
    power[:, :, :2] = 0
    power /= np.maximum(power.sum(axis=2, keepdims=True), 1e-10)
    bass = power[:, :, :4].sum(axis=2)
    high = power[:, :, 112:].sum(axis=2)
    middle = power[:, :, 9:100].sum(axis=2)
    low = power[:, :, 3:16]
    pitch = low.argmax(axis=2) + 3
    harmonic = low.max(axis=2)
    tone = power.max(axis=2)
    # Hellinger distance between adjacent normalized spectra. Changes of
    # recording gain alone should not count as event evidence.
    np.sqrt(power, out=power)
    coherence = np.einsum("ijk,ijk->ij", power[:, :-1], power[:, 1:])
    flux = np.sqrt(unit(1 - coherence))
    audible = db > -56
    voice_support = unit((1 - high - bass - 0.23) / 0.54)
    formant = unit((middle - 0.03) / 0.25)
    pitched = unit((harmonic - 0.016) / 0.075)
    narrow = unit((tone - 0.35) / 0.22)
    voiced = (
        audible * (0.58 * voice_support + 0.42 * formant) * (0.36 + 0.64 * pitched) * (1.0 - 0.9 * narrow)
    )
    weights = voiced * pitched
    modulations = (np.diff(db, axis=1) > 3.8) & audible[:, 1:]
    return {
        "peak": peak,
        "swing": ordered[:, 14] - ordered[:, 2],
        "presence": voiced.mean(axis=1),
        "flux": flux.mean(axis=1),
        "tone": (narrow * audible).mean(axis=1),
        "speechBand": middle.mean(axis=1),
        "bass": bass.mean(axis=1),
        "high": high.mean(axis=1),
        "pulse": modulations.sum(axis=1),
        "pitchBand": np.sum(weights * pitch, axis=1) / np.maximum(1, weights.sum(axis=1)),
        "active": audible.mean(axis=1),
        "attack": np.max(np.diff(db, axis=1), axis=1),
    }


def extract_audio(path: Path, duration: float) -> dict:
    n = math.ceil(duration)
    data = {key: np.zeros(n, dtype=np.float32) for key in AUDIO_FIELDS}
    data["peak"].fill(-100)
    cursor = 0
    blocks = []

    def flush():
        nonlocal cursor
        if not blocks:
            return
        buffer = np.frombuffer(b"".join(blocks), dtype="<i2")
        for key, values in frame_statistics(buffer).items():
            data[key][cursor : cursor + len(blocks)] = values
        cursor += len(blocks)
        blocks.clear()

    def collect(chunk: bytes):
        blocks.append(chunk.ljust(2 * _RATE, b"\x00"))
        if len(blocks) == 16:
            flush()

    data["db"][:] = analyze_audio_db(path, duration, 1.0, on_bucket=collect)
    flush()
    return data


def score_audio(data: dict, presence: np.ndarray | None = None) -> dict:
    """Relative excitement, speech-like activity and non-speech risk, in [0,1]."""
    db = data["db"]
    background, mad = local_stats(db, span=120, step=6, guard=6)
    # A wide dynamic range is normal with a switched microphone. Limit both
    # low and high extremes of local spread. Long muted zones do not set gain.
    audible = db[db > -58]
    typical, high = np.quantile(audible, (0.50, 0.95)) if len(audible) else (-50, -35)
    scale = np.clip(1.4826 * mad, 3.0, 10.0)
    baseline = np.maximum(background, typical - 14)
    rise = unit((db - baseline - 1) / (5 + 1.35 * scale))
    relative = unit((db - typical - 0.5) / max(5, high - typical + 1))
    previous = window(db, 5, past=True)
    before = np.r_[db[0], previous[:-1] / np.minimum(np.arange(1, len(db)), 5)]
    onset = unit((db - np.maximum(before, typical - 17) - 2) / 12)
    voice = data["presence"] if presence is None else presence
    movement = unit((data["swing"] - 2) / 10)
    change = unit((data["flux"] - 0.27) / 0.40)
    pulses = unit(data["pulse"] / 3.5)
    articulation = unit(0.43 * movement + 0.36 * change + 0.21 * pulses)
    stationary = unit((0.24 - data["flux"]) / 0.15) * unit((6 - data["swing"]) / 5)
    noise = np.maximum(unit((data["high"] - 0.26) / 0.34), unit((data["bass"] - 0.48) / 0.4))
    transient = np.maximum(unit((data["peak"] - db - 18) / 11), unit((0.48 - data["active"]) / 0.36))
    # A steady, narrow tone is much less ambiguous than a moving harmonic
    # with a strongly modulated envelope (also present in high-pitched speech).
    modulation = unit(0.8 * movement + 0.65 * pulses) * unit((data["flux"] - 0.10) / 0.17)
    tonal = data["tone"] * (1 - 0.82 * modulation)
    risk = np.maximum.reduce([tonal, noise, stationary, transient])
    strength = unit((db + 57) / 16)
    above_bed = unit((db - max(-58, high - 24)) / 14)
    voice_like = voice + (0.64 * data["tone"] * modulation if presence is None else 0)
    expression = 0.48 * voice_like + 0.32 * articulation + 0.20 * change
    evidence = 1.20 * expression * (0.24 + 0.76 * above_bed) * (1 - 0.72 * risk)
    speech = unit((evidence - 0.22) / 0.82) * strength
    # Penalize a persistent low-volume bed smoothly. Preserve a lower
    # threshold for conversational transcription windows.
    speech *= 0.32 + 0.68 * unit((db - high + 18) / 11)
    pitch = data["pitchBand"]
    pitch_med, _ = local_stats(pitch, span=60, step=6, guard=3)
    lift = unit((pitch - np.maximum(4, pitch_med) - 0.5) / 4) * speech
    context = window(speech, 3) / 3
    support = unit(0.78 * speech + 0.40 * context)
    # Treat a sudden game sound as weak evidence unless other signals agree.
    cue = (
        0.34 * rise
        + 0.29 * relative
        + 0.17 * onset
        + 0.10 * articulation
        + 0.09 * lift
        + 0.01 * unit(data["attack"] / 20)
    )
    score = unit(cue * (0.38 + 0.78 * support) * (1 - 0.84 * risk) * strength)
    return {
        "score": score,
        "speech": speech,
        "risk": risk,
        "rise": rise,
        "onset": onset,
        "lift": lift,
        "articulation": articulation,
        "background": background,
        "conversation": window(speech, 15) / 15,
        "relative": relative,
    }
