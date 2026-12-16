from __future__ import annotations

import math
from bisect import bisect_left, bisect_right, insort
from codecs import BOM_UTF8
from collections import deque
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import ijson

from models import SampleMetrics
from scoring import clamp, median_sorted, percentile_sorted


class ChatJsonError(RuntimeError):
    pass


CHAT_JSON_SCORE_WEIGHTS = {
    "activity_percentile": 0.70,
    "local_burst": 0.30,
}
LOCAL_BASELINE_WINDOW_SECONDS = 120.0
LOW_ACTIVITY_COUNT_10S = 2.0
STRONG_ACTIVITY_COUNT_10S = 10.0
LOW_ACTIVITY_COUNT_30S = 4.0
STRONG_ACTIVITY_COUNT_30S = 18.0


@dataclass(frozen=True)
class ChatComment:
    timestamp_seconds: float
    body: str
    user_name: str | None = None


OFFSET_FIELDS = {
    "comments.item.content_offset_seconds",
    "comments.item.contentOffsetSeconds",
    "comments.item.offset_seconds",
    "comments.item.offsetSeconds",
}


def _seconds(value: object) -> float:
    try:
        if isinstance(value, bool):
            raise TypeError
        seconds = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ChatJsonError("チャットの時刻が不正です。") from exc
    if not math.isfinite(seconds):
        raise ChatJsonError("チャットの時刻が不正です。")
    return seconds


def iter_comment_times(path: Path, vod_id: str | None = None, expected_duration: float | None = None) -> Iterator[float]:
    """Read offsets only. Exhaust the parser to detect a truncated JSON tail."""
    metadata = {}
    found = False
    offset = None
    identity = {}
    tail_clock = None
    try:
        with path.open("rb") as stream:
            if stream.peek(3).startswith(BOM_UTF8):
                stream.read(3)
            for prefix, event, value in ijson.parse(stream, use_float=True):
                if prefix == "comments":
                    if event == "start_array" and not found:
                        found = True
                    elif event != "end_array":
                        raise ChatJsonError("Chat JSONのcomments配列が不正です。")
                elif prefix == "comments.item":
                    if event == "start_map":
                        offset = None
                        identity.clear()
                    elif event == "end_map":
                        if offset is None:
                            raise ChatJsonError("コメントのcontent_offset_secondsがありません。")
                        # For a delayed final post, require its own VOD
                        # identity and an independent wall-clock timestamp.
                        if expected_duration is not None and offset > expected_duration + 2:
                            if (
                                str(identity.get("comments.item.content_id")) != vod_id
                                or identity.get("comments.item.content_type") != "video"
                            ):
                                raise ChatJsonError("終了後のコメントのVODを確認できません。")
                            tail_clock = (offset, identity.get("comments.item.created_at"))
                        yield offset
                    elif event != "map_key":
                        raise ChatJsonError("コメントの形式が不正です。")
                elif prefix in OFFSET_FIELDS:
                    # The feature extractor reads objects, the validator streams fields.
                    # Ambiguous timestamps must never give the two different answers.
                    if offset is not None:
                        raise ChatJsonError("コメントの時刻が重複しています。")
                    offset = _seconds(value)
                elif expected_duration is not None and prefix in (
                    "comments.item.content_id", "comments.item.content_type", "comments.item.created_at",
                ):
                    if prefix in identity:
                        raise ChatJsonError("コメントのVOD情報が重複しています。")
                    identity[prefix] = value
                elif prefix in ("video.id", "video.start", "video.end", "video.length", "video.created_at"):
                    if prefix in metadata:
                        raise ChatJsonError("Chat JSONのVOD情報が重複しています。")
                    metadata[prefix] = value
    except (ijson.JSONError, OSError, UnicodeError, OverflowError) as exc:
        raise ChatJsonError(f"Chat JSONを読み込めません: {path.name}") from exc

    if not found:
        raise ChatJsonError("JSON直下にcomments配列が必要です。")
    if vod_id and "video.id" in metadata and str(metadata["video.id"]) != vod_id:
        raise ChatJsonError("Chat JSONのVOD IDが異なります。")
    # A local clip can use the entire VOD's chat. Enforce the full metadata
    # contract only at the acquisition boundary, before promoting a download.
    if expected_duration is not None:
        if "video.id" not in metadata or _seconds(metadata.get("video.start")) != 0:
            raise ChatJsonError("Chat JSONのVOD情報または開始時刻が不正です。")
        for key in ("video.end", "video.length"):
            duration = _seconds(metadata.get(key))
            if duration <= 0 or abs(duration - expected_duration) > 1:
                raise ChatJsonError("Chat JSONの取得範囲がアーカイブの長さと一致しません。")

        if tail_clock is not None:
            tail_offset, posted = tail_clock
            try:
                start = datetime.fromisoformat(str(metadata.get("video.created_at")))
                end = datetime.fromisoformat(str(posted))
                if not start.tzinfo or not end.tzinfo or abs((end - start).total_seconds() - tail_offset) > 2:
                    raise ValueError
            except (ValueError, OverflowError) as exc:
                raise ChatJsonError("終了後のコメントの実時刻が一致しません。") from exc


def validate_chat_download(path: Path, vod_id: str, duration_seconds: float) -> int:
    # The archive can stop before chat does. Keep at most one late
    # post, only in the acquisition receipt. Longer tails need a nearby
    # in-bounds post plus the VOD and clock checks above. Never clamp.
    count = 0
    latest = -1.0
    late_tail = False
    for offset in iter_comment_times(path, vod_id, duration_seconds):
        late = offset > duration_seconds + 1
        if (
            late_tail or offset < 0 or offset > duration_seconds + 30
            or (late and latest < 0)
            or (offset > duration_seconds + 2 and latest < duration_seconds - 30)
        ):
            raise ChatJsonError("コメントがVODの時間範囲外です。")
        late_tail = late
        if offset < duration_seconds:
            latest = max(latest, offset)
        count += 1
    return count


def bucket_comment_times(
    timestamps: Iterable[float],
    size: int,
    interval: float,
    vod_offset: float,
    duration: float,
) -> list[int]:
    counts = [0] * size
    for timestamp in timestamps:
        local = timestamp - vod_offset
        if 0 <= local < duration:
            # Avoid assigning e.g. 0.3 to bucket 2 at 0.1s resolution.
            index = min(size - 1, int(local / interval + 1e-9))
            counts[index] += 1
    return counts


def attach_chat_json_metrics(
    samples: list[SampleMetrics],
    comments: Iterable[ChatComment],
    sample_interval_seconds: float,
    vod_offset_seconds: float = 0.0,
) -> None:
    counts = bucket_comment_times(
        (comment.timestamp_seconds for comment in comments), len(samples),
        sample_interval_seconds, vod_offset_seconds, len(samples) * sample_interval_seconds,
    )
    for sample, count in zip(samples, counts, strict=True):
        sample.chat_message_count = count
    compute_chat_metrics(samples)


def compute_chat_metrics(samples: list[SampleMetrics]) -> None:
    counts_5s = rolling_counts(samples, 5.0)
    counts_10s = rolling_counts(samples, 10.0)
    counts_30s = rolling_counts(samples, 30.0)
    for sample, count_5s, count_10s, count_30s in zip(
        samples,
        counts_5s,
        counts_10s,
        counts_30s,
    ):
        sample.chat_message_count_5s = count_5s
        sample.chat_message_count_10s = count_10s
        sample.chat_message_count_30s = count_30s
        sample.chat_message_rate = sample.chat_message_count_10s / 10.0

    scores = compute_chat_json_scores(samples)
    for sample, score in zip(samples, scores):
        sample.chat_json_score = score
        sample.chat_score = score  # Signal for the legacy ranking only.


def rolling_count(samples: list[SampleMetrics], index: int, window_seconds: float) -> int:
    current_time = samples[index].timestamp_seconds
    start_time = current_time - window_seconds
    return sum(
        sample.chat_message_count
        for sample in samples[: index + 1]
        if sample.timestamp_seconds > start_time
    )


def rolling_counts(samples: list[SampleMetrics], window_seconds: float) -> list[int]:
    """Return chronological rolling counts with the same exclusive start as rolling_count."""
    totals: list[int] = []
    left = 0
    total = 0
    for index, sample in enumerate(samples):
        total += sample.chat_message_count
        start_time = sample.timestamp_seconds - window_seconds
        while left <= index and samples[left].timestamp_seconds <= start_time:
            total -= samples[left].chat_message_count
            left += 1
        totals.append(total)
    return totals


def compute_chat_json_scores(
    samples: list[SampleMetrics],
    baseline_window_seconds: float = LOCAL_BASELINE_WINDOW_SECONDS,
) -> list[float]:
    activity_scores = compute_activity_percentile_scores(samples)
    burst_scores = compute_local_burst_scores(samples, baseline_window_seconds)
    activity_weight = CHAT_JSON_SCORE_WEIGHTS["activity_percentile"]
    burst_weight = CHAT_JSON_SCORE_WEIGHTS["local_burst"]
    total = activity_weight + burst_weight
    scores: list[float] = []
    for sample, activity_score, burst_score in zip(samples, activity_scores, burst_scores):
        sample.chat_activity_percentile_score = activity_score
        sample.chat_local_burst_score = burst_score
        scores.append(clamp((activity_score * activity_weight + burst_score * burst_weight) / total))
    return scores


def compute_activity_percentile_scores(samples: list[SampleMetrics]) -> list[float]:
    sorted_count_10s_values = sorted(sample.chat_message_count_10s for sample in samples)
    sorted_count_30s_values = sorted(sample.chat_message_count_30s for sample in samples)
    p90_30s = percentile_sorted(sorted_count_30s_values, 90) if samples else 0.0
    dynamic_strong_30s = max(STRONG_ACTIVITY_COUNT_30S, p90_30s)

    scores: list[float] = []
    for sample in samples:
        rank_10s = percentile_rank_sorted(
            sorted_count_10s_values,
            float(sample.chat_message_count_10s),
        )
        rank_30s = percentile_rank_sorted(
            sorted_count_30s_values,
            float(sample.chat_message_count_30s),
        )
        percentile_score = rank_10s * 0.35 + rank_30s * 0.65
        count_gate_10s = soft_activity_gate(
            float(sample.chat_message_count_10s),
            LOW_ACTIVITY_COUNT_10S,
            STRONG_ACTIVITY_COUNT_10S,
        )
        count_gate_30s = soft_activity_gate(
            float(sample.chat_message_count_30s),
            LOW_ACTIVITY_COUNT_30S,
            dynamic_strong_30s,
        )
        activity_gate = count_gate_10s * 0.35 + count_gate_30s * 0.65
        scores.append(clamp(percentile_score * activity_gate / 100.0))
    return scores


def compute_local_burst_scores(samples: list[SampleMetrics], baseline_window_seconds: float) -> list[float]:
    scores: list[float] = []
    baseline_samples: deque[tuple[float, float]] = deque()
    sorted_baseline_counts: list[float] = []
    for sample in samples:
        start_time = sample.timestamp_seconds - baseline_window_seconds
        while baseline_samples and baseline_samples[0][0] < start_time:
            _, expired_count = baseline_samples.popleft()
            del sorted_baseline_counts[bisect_left(sorted_baseline_counts, expired_count)]

        if not sorted_baseline_counts:
            scores.append(0.0)
        else:
            baseline = median_sorted(sorted_baseline_counts)
            current = float(sample.chat_message_count_10s)
            delta = max(0.0, current - baseline)
            if delta <= 0.0:
                scores.append(0.0)
            else:
                needed_delta = max(6.0, baseline * 3.0)
                burst_ratio_score = clamp(delta / needed_delta * 100.0)
                absolute_count_gate = soft_activity_gate(
                    current,
                    LOW_ACTIVITY_COUNT_10S,
                    STRONG_ACTIVITY_COUNT_10S,
                )
                scores.append(clamp(burst_ratio_score * absolute_count_gate / 100.0))

        current = float(sample.chat_message_count_10s)
        baseline_samples.append((sample.timestamp_seconds, current))
        insort(sorted_baseline_counts, current)
    return scores


def percentile_rank(values: list[float], value: float) -> float:
    if not values:
        return 0.0
    below = sum(1 for item in values if item < value)
    equal = sum(1 for item in values if item == value)
    return (below + equal * 0.5) / len(values) * 100.0


def percentile_rank_sorted(sorted_values: list[float], value: float) -> float:
    if not sorted_values:
        return 0.0
    below = bisect_left(sorted_values, value)
    equal = bisect_right(sorted_values, value) - below
    return (below + equal * 0.5) / len(sorted_values) * 100.0


def soft_activity_gate(value: float, low: float, strong: float) -> float:
    if strong <= low:
        return 100.0 if value > low else 0.0
    return clamp((value - low) / (strong - low) * 100.0)
