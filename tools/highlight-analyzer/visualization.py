"""The legacy worker's CSV-to-graph projection, directly from chronological samples."""

import math

from models import SampleMetrics

MAX_POINTS = 1800


def _js_round(number: float) -> float:
    # JS Math.round breaks half ties toward +infinity, unlike round() in Python.
    scaled = number * 1000
    lower = math.floor(scaled)
    return (lower + (scaled - lower >= 0.5)) / 1000


def visualization_timeline(samples: list[SampleMetrics], duration: float) -> dict:
    # Preserve the three-decimal input and first-on-tie semantics of timeline.csv.
    max_delta = max((round(s.audio_delta, 3) for s in samples), default=0)
    max_chat = max((s.chat_message_count_10s for s in samples), default=0)
    step = max(1, math.ceil(len(samples) / MAX_POINTS))
    points = []
    for start in range(0, len(samples), step):
        bucket = samples[start:start + step]
        audio = max(bucket, key=lambda s: round(s.audio_delta, 3))
        delta = round(audio.audio_delta, 3)
        chat = max(bucket, key=lambda s: (s.chat_message_count_10s, round(s.event_chat_score, 3)))
        count = chat.chat_message_count_10s
        first, last = round(bucket[0].timestamp_seconds, 3), round(bucket[-1].timestamp_seconds, 3)
        points.append({
            "timestampSeconds": _js_round((first + last) / 2),
            "audio": {
                "level": _js_round(max(0, delta) / max_delta * 100) if max_delta > 0 else 0,
                "rawDelta": delta,
                "peakTimestampSeconds": round(audio.timestamp_seconds, 3),
            },
            "chat": {
                "level": _js_round(count / max_chat * 100) if max_chat > 0 else 0,
                "messageCount10s": count,
                "rawScore": round(chat.event_chat_score, 3),
                "peakTimestampSeconds": round(chat.timestamp_seconds, 3),
            },
        })
    return {
        "durationSeconds": round(duration, 3),
        "maxPoints": MAX_POINTS,
        "source": "samples",
        "points": points,
    }
