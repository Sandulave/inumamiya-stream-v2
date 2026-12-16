"""Public V2 projection. Inputs, scoring, segmentation and publication stay separate."""

from __future__ import annotations

import csv
import hashlib
import json
import math
from dataclasses import asdict
from pathlib import Path
from time import perf_counter

import numpy as np

from audio_features import AUDIO_FIELDS, extract_audio, score_audio
from chat_features import CHAT_FIELDS, TAGS, extract_chat, score_chat
from event_detection import Ranking, detect_events, prepare_signals
from features import atomic_text
from moment_copy import COPY_VERSION, describe
from scene_bounds import Scene, scenes
from scoring import format_event_timestamp
from signal_cache import SIGNAL_VERSIONS, observations
from visualization import MAX_POINTS

ALGORITHM_VERSION = "2.1.3"
PROJECTION_VERSION = 2
SCORE_VERSION = "fusion-2"


def _level(number):
    return round(max(0, min(100, float(number) * 100)), 3)


def _speech_context(a, scene: Scene, at: int):
    # Restrict the description to this event, even when the next peak
    # would fit in the eleven-second context window.
    left = max(int(scene.playback), at - 5)
    right = min(len(a["speech"]), math.ceil(scene.end), at + 6)
    speech = a["speech"][left:right]
    active = speech >= 0.40
    strong = active & (a["score"][left:right] >= 0.55)
    index = at - left
    lo = hi = index
    if strong[index]:
        while lo > 0 and strong[lo - 1]:
            lo -= 1
        while hi + 1 < len(strong) and strong[hi + 1]:
            hi += 1
    return {
        "nearby": int(np.count_nonzero(active)),
        "window": right - left,
        "onset": _level(a["onset"][at]),
        "precedingPause": index >= 2 and float(max(speech[index - 2 : index])) < 0.22,
        "strongSeconds": hi - lo + 1 if strong[index] else 0,
        "bursts": int(strong[0]) + int(np.count_nonzero(strong[1:] & ~strong[:-1])),
        "before": int(np.count_nonzero(active[:index])),
        "beforeWindow": index,
        "after": int(np.count_nonzero(active[index + 1 :])),
    }


def project(scene: Scene, audio, a, chat, c):
    peak = scene.peak
    t, at, ct = peak.second, peak.audio, peak.chat
    data = peak.features
    audio_score = _level(a["score"][at]) if at is not None else 0
    chat_score = _level(c["score"][ct]) if ct is not None else 0
    raw = round(float(audio["db"][at] - a["background"][at]), 3) if at is not None else 0.0
    # Describe the sound envelope around the anchor without attributing it
    # to a particular person. Count only speech-like seconds within this event.
    presence = _speech_context(a, scene, at) if at is not None else None
    templates = 0
    if ct is not None and "template" in chat:
        templates = int(chat["template"][max(0, ct - 5) : ct + 5].sum())
    importance = _level(peak.score / 1.22)
    return {
        "timestampSeconds": t,
        "timestamp": format_event_timestamp(t),
        "causeSeconds": scene.cause,
        "startSeconds": scene.start,
        "playbackStartSeconds": scene.playback,
        **(
            {"recognitionAnchorSeconds": scene.recognition_anchor}
            if scene.recognition_anchor is not None and scene.recognition_anchor != scene.playback
            else {}
        ),
        "playbackStartTimestamp": format_event_timestamp(scene.playback),
        "endSeconds": scene.end,
        "boundary": scene.boundary,
        "audioPeakTimestampSeconds": at,
        "audioPeakTimestamp": format_event_timestamp(at) if at is not None else None,
        "chatPeakTimestampSeconds": ct,
        "chatPeakTimestamp": format_event_timestamp(ct) if ct is not None else None,
        "eventChatPeakOffsetSeconds": ct - at if at is not None and ct is not None else None,
        "chatMessageCount10s": int(c["count10"][ct]) if ct is not None else 0,
        "chatMessageCount30s": data["chat30"],
        "templateMessageCount10s": templates,
        "audioScore": audio_score,
        "audioRawScore": _level(a["rise"][at]) if at is not None else 0,
        "audioDb": round(float(audio["db"][at]), 3) if at is not None else None,
        "audioDelta": raw,
        "chatScore": chat_score,
        "chatRawScore": _level(c["activity"][ct]) if ct is not None else 0,
        "chatLocalBurstScore": _level(c["burst"][ct]) if ct is not None else 0,
        "eventHighlightScore": importance,
        "eventChatScore": chat_score,
        "rankScore": _level(peak.rank_score / 1.22),
        "importance": importance,
        "reactionScore": _level(data["reaction"]),
        "participantCount": data["participants"],
        "reactorCount": data["reactors"],
        "contentScore": None,
        "speechScore": _level(data["speech"]),
        "speechContext": presence,
        "nonSpeechRisk": _level(data["risk"]),
        "alignmentScore": _level(peak.pair),
        "category": peak.category,
        "categories": list(peak.categories),
        "reactions": list(peak.reaction_tags),
        "reactionParticipants": {
            tag: int(chat[tag][ct]) for tag in TAGS if ct is not None and tag in chat and chat[tag][ct] > 0
        },
        "reasons": list(peak.reasons),
        "evidence": peak.evidence,
    }


def _stats(series):
    if not len(series):
        series = np.zeros(1)
    levels = [50, 70, 85, 95, 99.5, 100]
    return {
        ("max" if p == 100 else "p" + str(p).replace(".", "_")): round(float(value), 3)
        for p, value in zip(levels, np.percentile(series, levels), strict=True)
    }


def graph(a, c, delta, duration, counts):
    chat_points = np.where(counts > 0, c["score"], 0)
    length = len(delta)
    step = max(1, math.ceil(length / MAX_POINTS))
    points = []
    for lo in range(0, length, step):
        hi = min(length, lo + step)
        i = lo + int(a["score"][lo:hi].argmax())
        j = lo + int(chat_points[lo:hi].argmax())
        points.append(
            {
                "timestampSeconds": (lo + hi - 1) / 2,
                "audio": {
                    "level": _level(a["score"][i]),
                    "rawDelta": round(float(delta[i]), 3),
                    "peakTimestampSeconds": i,
                },
                "chat": {
                    "level": _level(chat_points[j]),
                    "rawScore": _level(c["activity"][j]),
                    "messageCount10s": int(c["count10"][j]),
                    "peakTimestampSeconds": j,
                },
            }
        )
    return {"durationSeconds": duration, "source": "samples", "maxPoints": MAX_POINTS, "points": points}


def run_v2(
    input_path: Path | None,
    chat_path: Path | None,
    duration: float,
    output_dir: Path,
    feature_dir: Path | None,
    vod_id: str | None,
    offset: float,
    worker: bool,
    verified: dict | None,
    options: Ranking | None = None,
) -> dict:
    # Python callers can supply an integer clock while the CLI supplies a
    # float. Bind equivalent clocks, projections and source hashes identically.
    duration, offset = float(duration), float(offset or 0)
    n = math.ceil(duration)
    inputs = [p.resolve() for p in (input_path, chat_path) if p is not None]
    if feature_dir is not None and any(
        (feature_dir / f"{k}-v{v}.f32").resolve() in inputs for k, v in SIGNAL_VERSIONS.items()
    ):
        raise ValueError("Feature path must be separate from input")
    sources = {}
    digests = {}
    timings = {}

    def acquire(kind, path, fields, extract):
        start = perf_counter()
        if path is not None:
            data, hit, digest = observations(
                path,
                kind,
                fields,
                duration,
                vod_id,
                offset if kind == "chat" else 0,
                feature_dir,
                verified,
                extract,
            )
            sources[kind] = {"status": "available", "cacheHit": hit}
            if digest:
                digests[kind] = digest
        else:
            data = {key: np.full(n, -100 if key in ("db", "peak") else 0, dtype=np.float32) for key in fields}
            sources[kind] = {"status": "missing", "cacheHit": False}
        timings[kind] = round(perf_counter() - start, 6)
        return data

    audio = acquire("audio", input_path, AUDIO_FIELDS, lambda: extract_audio(input_path, duration))
    chat = acquire("chat", chat_path, CHAT_FIELDS, lambda: extract_chat(chat_path, duration, vod_id, offset))
    if chat_path is not None:
        sources["chat"]["messageCount"] = int(chat["count"].sum(dtype=np.float64))
    start = perf_counter()
    settings = options or Ranking()
    a, chat, c = prepare_signals(audio, score_audio(audio), chat, score_chat(chat), settings)
    delta = audio["db"] - a["background"] if input_path else np.zeros(n)
    timings["scoring"] = round(perf_counter() - start, 6)
    start = perf_counter()
    peaks, stats = detect_events(a, chat, c, settings)
    selected = scenes(peaks, a, chat, c, duration, stats["delay"]["seconds"], bool(input_path))
    moments = describe([project(scene, audio, a, chat, c) for scene in selected])
    timings["candidates"] = round(perf_counter() - start, 6)
    start = perf_counter()
    timeline = graph(a, c, delta, duration, chat["count"])
    timings["timeline"] = round(perf_counter() - start, 6)
    if not worker:
        with atomic_text(output_dir / "timeline.csv") as stream:
            writer = csv.writer(stream)
            writer.writerow(
                [
                    "timestamp_seconds",
                    "timestamp",
                    "audio_db",
                    "audio_delta",
                    "audio_score",
                    "chat_message_count",
                    "chat_message_count_10s",
                    "event_chat_score",
                    "speech",
                    "non_speech_risk",
                ]
            )
            for i in range(n):
                writer.writerow(
                    [
                        i,
                        format_event_timestamp(i),
                        round(float(audio["db"][i]), 3),
                        round(float(delta[i]), 3),
                        _level(a["score"][i]),
                        int(chat["count"][i]),
                        int(c["count10"][i]),
                        _level(c["score"][i]),
                        _level(a["speech"][i]),
                        _level(a["risk"][i]),
                    ]
                )
    effective = {
        "algorithm": ALGORITHM_VERSION,
        "scoring": SCORE_VERSION,
        "wording": COPY_VERSION,
        "features": SIGNAL_VERSIONS,
        "interval": 1,
        "ranking": asdict(settings),
    }
    metadata = {
        "algorithmVersion": ALGORITHM_VERSION,
        "featureVersions": SIGNAL_VERSIONS.copy(),
        "scoringVersion": SCORE_VERSION,
        "schemaVersion": PROJECTION_VERSION,
        "wordingVersion": COPY_VERSION,
        "inputSchema": 1,
        "settingsSha256": hashlib.sha256(
            json.dumps(effective, sort_keys=True, allow_nan=False).encode()
        ).hexdigest(),
        "sources": sources,
        "inputSha256": digests,
        "timingsSeconds": timings,
        **stats,
    }
    identity = [
        vod_id,
        duration,
        metadata["settingsSha256"],
        digests,
        offset,
        moments,
    ]
    metadata["baseId"] = hashlib.sha256(
        json.dumps(identity, sort_keys=True, allow_nan=False).encode()
    ).hexdigest()
    payload = {
        "source": "audio" if input_path else "chat",
        "vodId": vod_id,
        "durationSeconds": duration,
        "sampleIntervalSeconds": 1,
        "vodOffsetSeconds": offset,
        "analysis": metadata,
        "scoreStatistics": {"audio": _stats(a["score"] * 100), "chat": _stats(c["score"] * 100)},
        "rawScoreStatistics": {
            "audioDelta": _stats(delta[delta > 0]),
            "eventChatScore": _stats(c["activity"] * 100),
        },
        "momentCandidates": moments,
        "visualizationTimeline": timeline,
    }
    with atomic_text(output_dir / "highlights.json") as stream:
        json.dump(payload, stream, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        stream.write("\n")
    return payload
