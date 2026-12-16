from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import sys
import time
from pathlib import Path

from audio_analysis import AudioAnalysisError, probe_duration
from chat_json import ChatJsonError, compute_chat_metrics
from features import FEATURE_VERSIONS, atomic_text, extract_features
from models import (
    AnalyzerConfig,
    EnhancedHighlightEvent,
    EventHighlightEvent,
    HighlightEvent,
    MomentCandidate,
    SampleMetrics,
)
from scoring import (
    compute_audio_scores,
    compute_enhanced_highlight_scores,
    compute_event_highlight_scores,
    compute_highlight_scores,
    compute_observation_scores,
    compute_raw_score_statistics,
    compute_score_statistics,
    merge_enhanced_peaks,
    merge_event_peaks,
    merge_moment_candidates,
    merge_peaks,
)
from visualization import visualization_timeline

ALGORITHM_VERSION = "2.0.0"


def main() -> int:
    args = build_parser().parse_args()
    try:
        config = AnalyzerConfig.load(Path(args.config))
        apply_cli_overrides(config, args)
        result = run_analysis(
            input_path=Path(args.input).expanduser() if args.input else None,
            chat_path=Path(args.chat_json).expanduser() if args.chat_json else None,
            duration_seconds=args.duration_seconds,
            output_dir=Path(args.output_dir),
            feature_dir=Path(args.feature_dir) if args.feature_dir else None,
            vod_id=args.vod_id,
            vod_offset=args.vod_offset,
            config=config,
            worker=args.worker, algorithm=args.algorithm,
        )
        print(f"{len(result['momentCandidates'])} candidates, {result['durationSeconds']}s")
        print(json.dumps(result["analysis"], ensure_ascii=False))
        return 0
    except (RuntimeError, ValueError, OSError, TypeError) as exc:
        print(f"エラー: {exc}", file=sys.stderr)
        if isinstance(exc, AudioAnalysisError):
            return 3
        if isinstance(exc, ChatJsonError):
            return 4
        return 1


def run_analysis(
    *,
    input_path: Path | None,
    chat_path: Path | None,
    duration_seconds: float | None,
    output_dir: Path,
    feature_dir: Path | None = None,
    vod_id: str | None = None,
    vod_offset: float = 0.0,
    config: AnalyzerConfig | None = None,
    worker: bool = False,
    verified_hashes: dict[str, str] | None = None,
    algorithm: str = 'classic',
) -> dict:
    """Analyze local inputs. Never treat an explicitly supplied but corrupt file as missing."""
    if input_path is None and chat_path is None:
        raise ValueError("--inputまたは--chat-jsonを指定してください。")
    # A common raw input name is chat.json, also used by the feature cache.
    targets = [output_dir / "highlights.json"]
    if not worker:
        targets.append(output_dir / "timeline.csv")
    if feature_dir is not None:
        targets.extend(feature_dir / f"{kind}.json" for kind in FEATURE_VERSIONS)
    inputs = {path.resolve() for path in (input_path, chat_path) if path is not None}
    if any(target.resolve() in inputs for target in targets):
        raise ValueError("入力と同じファイルには出力できません。出力先を変更してください。")
    if duration_seconds is None:
        if input_path is None:
            raise ValueError("チャット単独の解析には--duration-secondsが必要です。")
        duration_seconds = probe_duration(input_path)
    config = config or AnalyzerConfig()
    duration = float(duration_seconds)
    validate_config(config, duration, vod_offset)
    interval = config.sample_interval_seconds
    if algorithm == "v2":
        if interval != 1:
            raise ValueError("V2 requires one-second observation intervals")
        from archive_analysis import run_v2
        return run_v2(input_path, chat_path, duration, output_dir, feature_dir, vod_id, vod_offset,
                      worker, verified_hashes)
    if algorithm != "classic":
        raise ValueError("Unknown algorithm")
    samples, sources, timings = extract_features(
        input_path, chat_path, feature_dir, duration, interval, float(vod_offset), vod_id, verified_hashes,
    )
    if chat_path is not None:
        start = time.perf_counter()
        compute_chat_metrics(samples)
        timings["chat"] = round(timings["chat"] + time.perf_counter() - start, 6)

    start = time.perf_counter()
    compute_audio_scores(samples, config.baseline_window_seconds)
    compute_highlight_scores(samples, config.highlight_weights)
    compute_enhanced_highlight_scores(samples, config.enhanced_highlight_weights)
    compute_event_highlight_scores(
        samples, config.event_highlight_weights, config.chat_event_window_before_seconds,
        config.chat_event_window_after_seconds, config.scene_change_penalty_multiplier,
    )
    compute_observation_scores(samples)
    score_statistics = compute_score_statistics(samples)
    raw_score_statistics = compute_raw_score_statistics(samples)
    timings["scoring"] = round(time.perf_counter() - start, 6)

    start = time.perf_counter()
    highlights = merge_peaks(samples, config.merge_window_seconds, config.top_n)
    enhanced = merge_enhanced_peaks(samples, config.merge_window_seconds, config.top_n)
    events = merge_event_peaks(samples, config.merge_window_seconds, config.top_n, config.playback_preroll_seconds)
    moments = merge_moment_candidates(
        samples, config.merge_window_seconds, config.max_audio_candidates,
        config.max_chat_candidates, config.min_audio_candidate_score,
        config.min_chat_candidate_score, config.playback_preroll_seconds,
    )
    timings["candidates"] = round(time.perf_counter() - start, 6)

    start = time.perf_counter()
    timeline = None
    if worker:
        timeline = visualization_timeline(samples, duration)
        timings["timeline"] = round(time.perf_counter() - start, 6)
    else:
        write_timeline_csv(output_dir / "timeline.csv", samples)
        timings["csv"] = round(time.perf_counter() - start, 6)
    analysis = {
        "algorithmVersion": ALGORITHM_VERSION,
        "featureVersions": FEATURE_VERSIONS.copy(),
        # Capture effective settings, including CLI overrides, without publishing
        # paths or copying unrelated keys from a user's legacy config.json.
        "settingsSha256": hashlib.sha256(json.dumps(
            vars(config), sort_keys=True, separators=(",", ":"), allow_nan=False,
        ).encode()).hexdigest(),
        "sources": sources,
        "timingsSeconds": timings,
    }
    return write_highlights_json(
        output_dir / "highlights.json", input_path, duration, interval, highlights,
        enhanced, events, moments, score_statistics, raw_score_statistics,
        str(chat_path) if chat_path else None, vod_offset, vod_id, analysis, timeline,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="音声・チャットからTwitchアーカイブの見どころ候補を解析します。")
    parser.add_argument("--algorithm", choices=("v2", "classic"), default="classic",
                        help="既存CLIはclassic、ワーカーはv2が既定")
    parser.add_argument("--input", help="音声または音声付きローカル動画ファイル")
    parser.add_argument("--duration-seconds", type=float, help="解析対象の秒数。チャット単独では必須")
    parser.add_argument("--config", default="config.json", help="重みやサンプル間隔の設定")
    parser.add_argument("--output-dir", default="output", help="CSV/JSONの出力先")
    parser.add_argument("--worker", action="store_true", help="CSVの代わりに表示用グラフをJSONに格納")
    parser.add_argument("--feature-dir", help="このVOD専用の特徴量キャッシュを保存・再利用")
    parser.add_argument("--chat-json", help="TwitchDownloaderのChat Download(JSON)で保存したJSONファイル")
    parser.add_argument("--vod-offset", type=float, default=0.0, help="動画先頭がVOD全体の何秒地点か。デフォルトは0")
    parser.add_argument("--vod-id", help="Twitch VOD ID。チャット照合、特徴量の再利用、結果JSONに使います")
    parser.add_argument("--sample-interval", type=float, help="解析サンプル間隔（秒）。デフォルトは設定または1.0")
    parser.add_argument("--baseline-window", type=float, help="音量急上昇検出の直前基準時間（秒）")
    parser.add_argument("--merge-window", type=float, help="近接peakを同一イベント扱いにする時間（秒）")
    parser.add_argument("--top", type=int, help="抽出する候補数")
    return parser


def apply_cli_overrides(config: AnalyzerConfig, args: argparse.Namespace) -> None:
    if args.sample_interval is not None:
        config.sample_interval_seconds = args.sample_interval
    if args.baseline_window is not None:
        config.baseline_window_seconds = args.baseline_window
    if args.merge_window is not None:
        config.merge_window_seconds = args.merge_window
    if args.top is not None:
        config.top_n = args.top


def validate_config(config: AnalyzerConfig, duration: float, vod_offset: float) -> None:
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("--duration-secondsは正の秒数が必要です。")
    if not math.isfinite(vod_offset) or vod_offset < 0:
        raise ValueError("--vod-offsetは0以上の秒数を指定してください。")
    if not 0.001 <= config.sample_interval_seconds <= 60:
        raise ValueError("--sample-intervalは0.001〜60秒を指定してください。")
    if duration / config.sample_interval_seconds > int(os.getenv("HIGHLIGHT_MAX_SAMPLES", "172800")):
        raise ValueError("HIGHLIGHT_MAX_SAMPLESを超えています。サンプル間隔を調整してください。")
    for value in vars(config).values():
        if isinstance(value, dict):
            if not all(math.isfinite(w) and w >= 0 for w in value.values()) or sum(value.values()) <= 0:
                raise ValueError("スコアの重みには合計が正になる非負の数値を指定してください。")
        elif not math.isfinite(value):
            raise ValueError("設定には有限の数値を指定してください。")
    if config.baseline_window_seconds <= 0:
        raise ValueError("--baseline-windowは0より大きい値を指定してください。")
    if config.merge_window_seconds < 0:
        raise ValueError("--merge-windowは0以上の値を指定してください。")
    if config.top_n <= 0:
        raise ValueError("--topは1以上の値を指定してください。")
    if config.chat_event_window_before_seconds < 0 or config.chat_event_window_after_seconds < 0:
        raise ValueError("chat event windowは0以上の秒数を指定してください。")
    if config.scene_change_penalty_multiplier < 0:
        raise ValueError("scene_change_penalty_multiplierは0以上の値を指定してください。")
    if config.playback_preroll_seconds < 0:
        raise ValueError("playback_preroll_secondsは0以上の値を指定してください。")
    if config.max_audio_candidates <= 0 or config.max_chat_candidates <= 0:
        raise ValueError("max_*_candidatesは1以上の値を指定してください。")
    if config.min_audio_candidate_score < 0 or config.min_chat_candidate_score < 0:
        raise ValueError("min_*_candidate_scoreは0以上の値を指定してください。")


def write_timeline_csv(path: Path, samples: list[SampleMetrics]) -> None:
    fields = [
        "timestamp_seconds",
        "timestamp",
        "chat_motion_raw",
        "chat_motion_score",
        "audio_score",
        "audio_raw_score",
        "chat_score",
        "chat_raw_score",
        "chat_message_count",
        "chat_message_count_5s",
        "chat_message_count_10s",
        "chat_message_count_30s",
        "chat_message_rate",
        "chat_activity_percentile_score",
        "chat_local_burst_score",
        "chat_json_score",
        "audio_loudness_dbfs",
        "audio_db",
        "audio_delta",
        "audio_eligible",
        "audio_level_score",
        "audio_spike_score",
        "highlight_score",
        "enhanced_highlight_score",
        "possible_scene_change",
        "event_chat_score",
        "event_chat_peak_offset_seconds",
        "event_highlight_score",
        "scene_change_penalty_applied",
    ]
    # Avoid dataclasses.asdict's recursive copies for every second of a long VOD.
    columns = {"chat_score": "observation_chat_score", "audio_loudness_dbfs": "audio_db"}
    attrs = [columns.get(field, field) for field in fields]
    with atomic_text(path, encoding="utf-8-sig") as stream:
        writer = csv.writer(stream)
        writer.writerow(fields)
        for sample in samples:
            values = (getattr(sample, name) for name in attrs)
            writer.writerow(round(v, 3) if isinstance(v, float) else v for v in values)


def write_highlights_json(
    path: Path,
    input_path: Path | None,
    duration_seconds: float,
    sample_interval_seconds: float,
    highlights: list[HighlightEvent],
    enhanced_highlights: list[EnhancedHighlightEvent],
    event_highlights: list[EventHighlightEvent],
    moment_candidates: list[MomentCandidate],
    score_statistics: dict[str, dict[str, float]],
    raw_score_statistics: dict[str, dict[str, float]],
    chat_json_path: str | None,
    vod_offset_seconds: float,
    vod_id: str | None,
    analysis: dict | None = None,
    timeline: dict | None = None,
) -> dict:
    payload = {
        "source": input_path.name if input_path else "chat",
        "durationSeconds": round(duration_seconds, 3),
        "sampleIntervalSeconds": sample_interval_seconds,
        "chatJsonSource": Path(chat_json_path).name if chat_json_path else None,
        "vodOffsetSeconds": vod_offset_seconds,
        "scoreStatistics": {
            signal: {key: round(value, 3) for key, value in stats.items()}
            for signal, stats in score_statistics.items()
        },
        "rawScoreStatistics": {
            signal: {key: round(value, 3) for key, value in stats.items()}
            for signal, stats in raw_score_statistics.items()
        },
        "momentCandidates": [
            {
                "timestampSeconds": round(item.timestamp_seconds, 3),
                "timestamp": item.timestamp,
                "playbackStartSeconds": round(item.playback_start_seconds, 3),
                "playbackStartTimestamp": item.playback_start_timestamp,
                "audioScore": round(item.audio_score, 3),
                "audioRawScore": round(item.audio_raw_score, 3),
                "chatScore": round(item.chat_score, 3),
                "chatRawScore": round(item.chat_raw_score, 3),
                "audioPeakTimestampSeconds": round(item.audio_peak_timestamp_seconds, 3) if item.audio_peak_timestamp_seconds is not None else None,
                "audioPeakTimestamp": item.audio_peak_timestamp,
                "chatPeakTimestampSeconds": round(item.chat_peak_timestamp_seconds, 3) if item.chat_peak_timestamp_seconds is not None else None,
                "chatPeakTimestamp": item.chat_peak_timestamp,
                "audioSpikeScore": round(item.audio_spike_score, 3),
                "audioLevelScore": round(item.audio_level_score, 3),
                "audioDb": round(item.audio_db, 3),
                "audioDelta": round(item.audio_delta, 3),
                "chatJsonScore": round(item.chat_json_score, 3),
                "eventChatScore": round(item.event_chat_score, 3),
                "chatActivityPercentileScore": round(item.chat_activity_percentile_score, 3),
                "chatLocalBurstScore": round(item.chat_local_burst_score, 3),
                "chatMessageCount10s": item.chat_message_count_10s,
                "chatMessageCount30s": item.chat_message_count_30s,
                "eventChatPeakOffsetSeconds": round(item.event_chat_peak_offset_seconds, 3),
                "possibleSceneChange": item.possible_scene_change,
                "eventHighlightScore": round(item.event_highlight_score, 3),
            }
            for item in moment_candidates
        ],
        "highlights": [
            {
                "timestampSeconds": round(item.timestamp_seconds, 3),
                "timestamp": item.timestamp,
                "score": round(item.score, 3),
                "chatScore": round(item.chat_score, 3),
                "audioSpikeScore": round(item.audio_spike_score, 3),
                "audioLevelScore": round(item.audio_level_score, 3),
                "audioDb": round(item.audio_db, 3),
                "audioDelta": round(item.audio_delta, 3),
            }
            for item in highlights
        ],
        "enhancedHighlights": [
            {
                "timestampSeconds": round(item.timestamp_seconds, 3),
                "timestamp": item.timestamp,
                "enhancedScore": round(item.enhanced_score, 3),
                "chatJsonScore": round(item.chat_json_score, 3),
                "chatMotionScore": round(item.chat_motion_score, 3),
                "audioSpikeScore": round(item.audio_spike_score, 3),
                "audioLevelScore": round(item.audio_level_score, 3),
                "chatMessageCount": item.chat_message_count,
                "chatMessageCount10s": item.chat_message_count_10s,
                "chatMessageCount30s": item.chat_message_count_30s,
                "chatMessageRate": round(item.chat_message_rate, 3),
                "chatActivityPercentileScore": round(item.chat_activity_percentile_score, 3),
                "chatLocalBurstScore": round(item.chat_local_burst_score, 3),
                "possibleSceneChange": item.possible_scene_change,
            }
            for item in enhanced_highlights
        ],
        "eventHighlights": [
            {
                "timestampSeconds": round(item.timestamp_seconds, 3),
                "timestamp": item.timestamp,
                "playbackStartSeconds": round(item.playback_start_seconds, 3),
                "playbackStartTimestamp": item.playback_start_timestamp,
                "eventHighlightScore": round(item.event_highlight_score, 3),
                "eventChatScore": round(item.event_chat_score, 3),
                "eventChatPeakOffsetSeconds": round(item.event_chat_peak_offset_seconds, 3),
                "chatJsonScore": round(item.chat_json_score, 3),
                "chatMessageCount10s": item.chat_message_count_10s,
                "chatMessageCount30s": item.chat_message_count_30s,
                "audioSpikeScore": round(item.audio_spike_score, 3),
                "audioLevelScore": round(item.audio_level_score, 3),
                "chatMotionScore": round(item.chat_motion_score, 3),
                "possibleSceneChange": item.possible_scene_change,
                "sceneChangePenaltyApplied": item.scene_change_penalty_applied,
            }
            for item in event_highlights
        ],
    }
    if vod_id is not None:
        payload["vodId"] = vod_id
    if analysis is not None:
        payload["analysis"] = analysis
    if timeline is not None:
        payload["visualizationTimeline"] = timeline
    with atomic_text(path) as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=None if timeline else 2, allow_nan=False)
        stream.write("\n")
    return payload


if __name__ == "__main__":
    raise SystemExit(main())
