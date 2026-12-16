"""Add a small number of tentative, non-overlapping sound cues to a supplement."""

from __future__ import annotations

import time
from pathlib import Path

from archive_cache import ArchiveCache
from scene_bounds import outer_pause
from scoring import format_event_timestamp
from sound_classification import (
    MAX_SECONDS,
    MIN_ACTIVATION,
    MODEL_SHA256,
    VERSION,
    classify,
    event_seconds,
    exclusion,
)
from transcription import Transcript

RANKING_VERSION = "laugh-1"


def _scene(at: int, laugh: bool, audio: dict):
    # The activation peak belongs to the mixed recording. Do not attribute it
    # to a person, infer a cause or use the classifier as a "fun" probability.
    speech = audio["speech"]
    start = at - 10
    play = outer_pause(at - 12, max(0, at - 15), speech)
    end = outer_pause(at + 9, min(len(speech), at + 14), speech)
    category = "laugh" if laugh else "voice"
    score = round(100 * float(audio["score"][at]), 3)
    importance = round(34 + 0.08 * score, 3)
    return {
        "timestampSeconds": at,
        "timestamp": format_event_timestamp(at),
        "playbackStartSeconds": play,
        "playbackStartTimestamp": format_event_timestamp(play),
        "causeSeconds": at,
        "startSeconds": start,
        "endSeconds": end,
        "audioPeakTimestampSeconds": at,
        "audioPeakTimestamp": format_event_timestamp(at),
        "chatPeakTimestampSeconds": None,
        "audioScore": score,
        "chatScore": 0,
        "participantCount": 0,
        "reactorCount": 0,
        "reactionScore": 0,
        "contentScore": None,
        "rankScore": importance,
        "eventHighlightScore": importance,
        "importance": importance,
        "category": category,
        "categories": ["laugh", "voice"] if laugh else ["voice"],
        "evidence": "tentative",
        "evidenceTimes": [{"source": "audio", "seconds": at}],
        "reasons": ["laughterLike" if laugh else "shoutLike"],
        "origin": "acoustic",
        "wording": "signals",
        "boundary": "context",
        "title": "笑い声のような響き" if laugh else "叫び声のような音",
        "description": "笑い声に似た響きが入る少し前から再生します。"
        if laugh
        else "周りの音から、叫び声のような音が際立ちます。",
    }


def add_events(moments: list[dict], hits: list, audio: dict, loud=None) -> list[dict]:
    """Preserve loud cues first. Short bursts can fill empty laughter slots only."""
    extra = []
    main = hits if loud is None else [h for h in hits if loud[h[0]]]
    reserve = [] if loud is None else [h for h in hits if not loud[h[0]]]
    counts = {1: 0, 2: 0}
    excluded = [exclusion(m) for m in moments]
    for column, group in ((1, main), (2, main), (1, reserve)):
        for row in sorted(group, key=lambda r: (-r[column], r[0])):
            if counts[column] >= 2 or len(moments) + len(extra) >= 96 or row[column] < MIN_ACTIVATION:
                break
            t = row[0]
            if not 15 <= t < len(audio["speech"]) - 12:
                continue
            if any(lo <= t < hi for lo, hi in excluded) or any(
                abs(t - m["timestampSeconds"]) < 45 for m in extra
            ):
                continue
            extra.append(_scene(t, column == 1, audio))
            counts[column] += 1
    # Keep the first three existing recommendations. A single laugh-like
    # scene may move up according to measured sound activity. Confidence and
    # importance stay at the original, tentative level. The 0.001 gap also
    # protects the order in clients that break score ties chronologically.
    if moments and extra:
        scores = sorted((m["rankScore"] for m in moments), reverse=True)
        ceiling = round(max(0, scores[min(2, len(scores) - 1)] - 0.001), 3)
        laughs = (m for m in extra if m["category"] == "laugh")
        lead = max(laughs, key=lambda m: (m["audioScore"], -m["timestampSeconds"]), default=None)
        for m in extra:
            rank = 50 + 0.15 * m["audioScore"] if m is lead and len(scores) > 3 else m["importance"]
            m["rankScore"] = round(min(rank, ceiling), 3)
    return sorted(moments + extra, key=lambda m: -m["rankScore"])


def supplement_events(cache: ArchiveCache, transcript: Transcript, moments: list[dict], model: str):
    start = time.perf_counter()
    status = {
        "version": VERSION,
        "ranking": RANKING_VERSION,
        "modelSha256": MODEL_SHA256,
        "status": "unavailable",
        "cacheHit": False,
        "selectedSeconds": 0,
        "frames": 0,
        "added": 0,
    }
    result = moments
    if cache.identity["durationSeconds"] > MAX_SECONDS:
        status["status"] = "over_budget"
    elif transcript.source is not None and transcript.audio is not None:
        try:
            mask, loud = event_seconds(transcript.audio, moments)
            hits, selected, frames, reused = classify(
                cache, transcript.source, transcript.audio, Path(model), mask=mask
            )
            result = add_events(moments, hits, transcript.audio, loud)
            status.update(
                status="ready",
                cacheHit=reused,
                selectedSeconds=selected,
                frames=frames,
                added=len(result) - len(moments),
            )
        except (ImportError, OSError, RuntimeError, TypeError, ValueError, OverflowError):
            # The opt-in classifier cannot suppress a usable transcript. Never
            # log model paths, decoder stderr, or samples in worker metrics.
            pass
    status["seconds"] = round(time.perf_counter() - start, 3)
    return result, status
