"""Measure an isolated, offline CLI run. Only this tool needs psutil."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from time import perf_counter, sleep


def instrument() -> int:
    # Load the chosen checkout ahead of this file's directory. Wrap top-level
    # calls only, without adding per-frame logging or changing the algorithm.
    _, _, source, report, *args = sys.argv
    sys.path[0] = source
    sys.argv = ["analyze.py", *args]
    import analyze

    seconds: dict[str, float] = {}

    def track(function, stage):
        def wrapped(*args, **kwargs):
            start = perf_counter()
            try:
                return function(*args, **kwargs)
            finally:
                seconds[stage] = seconds.get(stage, 0.0) + perf_counter() - start
        return wrapped

    stages = {
        "probe": ["get_video_info"],
        "video": ["analyze_video"],
        "chat": ["attach_chat_json"],
        "audio": ["attach_audio"],
        "scoring": [
            "compute_audio_scores", "compute_highlight_scores",
            "compute_enhanced_highlight_scores", "compute_event_highlight_scores",
            "compute_observation_scores", "compute_score_statistics", "compute_raw_score_statistics",
        ],
        "candidates": ["merge_peaks", "merge_enhanced_peaks", "merge_event_peaks", "merge_moment_candidates"],
        "csv": ["write_timeline_csv"],
        "json": ["write_highlights_json"],
        "plot": ["write_timeline_png"],
    }
    for stage, names in stages.items():
        for name in names:
            if hasattr(analyze, name):
                setattr(analyze, name, track(getattr(analyze, name), stage))
    result = analyze.main()
    Path(report).write_text(json.dumps(seconds), encoding="utf-8")
    return result


def directory_bytes(folder: Path) -> int:
    total = 0
    for path in folder.rglob("*"):
        try:
            if path.is_file():
                total += path.stat().st_size
        except FileNotFoundError:
            pass  # Atomic rename during the sample.
    return total


def measure(command: list[str], workspace: Path, log: Path, timeout: int) -> dict:
    import psutil

    peak_rss = peak_disk = 0
    cpu: dict[int, float] = {}
    start = perf_counter()
    with log.open("xb") as out, subprocess.Popen(
        command, stdout=out, stderr=subprocess.STDOUT,
        env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"},
    ) as run:
        root = psutil.Process(run.pid)
        try:
            while run.poll() is None:
                if perf_counter() - start > timeout:
                    raise TimeoutError(f"Exceeded {timeout} s")
                rss = 0
                try:
                    processes = [root, *root.children(recursive=True)]
                except psutil.NoSuchProcess:
                    break
                for process in processes:
                    try:
                        times = process.cpu_times()
                        cpu[process.pid] = times.user + times.system
                        rss += process.memory_info().rss
                    except psutil.NoSuchProcess:
                        continue
                peak_rss = max(peak_rss, rss)
                peak_disk = max(peak_disk, directory_bytes(workspace))
                sleep(0.02)
            status = run.wait()
        finally:
            if run.poll() is None:
                try:
                    children = root.children(recursive=True)
                except psutil.NoSuchProcess:
                    children = []
                for process in reversed([root, *children]):
                    try:
                        process.kill()
                    except psutil.NoSuchProcess:
                        pass
    elapsed = perf_counter() - start
    if status:
        raise RuntimeError(f"Analyzer exited with status {status}. See {log}")
    return {
        "wallSeconds": elapsed,
        "sampledCpuSeconds": sum(cpu.values()),
        "sampledCpuPercentOfOneCore": sum(cpu.values()) * 100 / elapsed,
        "sampledPeakTreeRssBytes": peak_rss,
        "sampledPeakWorkspaceBytes": max(peak_disk, directory_bytes(workspace)),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--chat-json", type=Path, required=True)
    parser.add_argument("--vod-id", required=True)
    parser.add_argument("--output-dir", type=Path, required=True, help="Must be a new directory")
    parser.add_argument("--config", type=Path)
    parser.add_argument("--legacy-dir", type=Path, help="Trusted pre-V2 analyzer checkout")
    parser.add_argument("--duration-seconds", type=float)
    parser.add_argument("--worker", action="store_true", help="Measure embedded timeline instead of CSV")
    parser.add_argument("--algorithm", choices=("classic", "v2"), help="Defaults to classic for Phase 1 comparisons")
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args()
    if args.legacy_dir and (args.duration_seconds is not None or args.worker or args.algorithm):
        parser.error("--duration-seconds, --algorithm and --worker require the local analyzer")
    source = args.legacy_dir.resolve() if args.legacy_dir else Path(__file__).resolve().parent
    for path in (args.input, args.chat_json, source / "analyze.py", args.config):
        if path is not None and not path.is_file():
            parser.error(f"Missing input: {path}")
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    root = args.output_dir.resolve()
    root.mkdir(parents=True, exist_ok=False)
    stages = ["legacy"] if args.legacy_dir else ["cold", "warm"]
    for stage in stages:
        work = root / stage
        work.mkdir()
        output = work / "output"
        cache = work / "features"
        if stage == "warm":
            (root / "cold" / "features").rename(cache)
        timing = root / f"{stage}.timings.json"
        command = [
            sys.executable, str(Path(__file__).resolve()), "_run", str(source), str(timing),
            "--input", str(args.input.resolve()), "--chat-json", str(args.chat_json.resolve()),
            "--vod-id", args.vod_id, "--output-dir", str(output),
            "--config", str(args.config.resolve() if args.config else source / "config.json"),
        ]
        if not args.legacy_dir:
            command.extend(["--feature-dir", str(cache), "--algorithm", args.algorithm or "classic"])
            if args.duration_seconds is not None:
                command.extend(["--duration-seconds", str(args.duration_seconds)])
            if args.worker:
                command.append("--worker")
        report = measure(command, work, root / f"{stage}.log", args.timeout)
        analysis = json.loads((output / "highlights.json").read_text(encoding="utf-8"))
        metadata = analysis.get("analysis", {})
        report.update({
            "algorithm": "legacy" if args.legacy_dir else args.algorithm or "classic",
            "worker": args.worker,
            "algorithmVersion": metadata.get("algorithmVersion"),
            "scoringVersion": metadata.get("scoringVersion"),
            "featureVersions": metadata.get("featureVersions"),
            "settingsSha256": metadata.get("settingsSha256"),
            "baseId": metadata.get("baseId"),
            "inputBytes": args.input.stat().st_size,
            "chatBytes": args.chat_json.stat().st_size,
            "outputBytes": directory_bytes(output),
            "featureBytes": directory_bytes(cache),
            "durationSeconds": analysis["durationSeconds"],
            "candidates": len(analysis["momentCandidates"]),
            "featureCacheHits": {
                k: v["cacheHit"] for k, v in analysis.get("analysis", {}).get("sources", {}).items()
            },
            "instrumentedSeconds": json.loads(timing.read_text(encoding="utf-8")),
            "analyzerTimings": analysis.get("analysis", {}).get("timingsSeconds", {}),
        })
        summary = json.dumps(report, indent=2)
        (root / f"{stage}.json").write_text(summary + "\n", encoding="utf-8")
        print(stage, summary)


if __name__ == "__main__":
    if sys.argv[1:2] == ["_run"]:
        raise SystemExit(instrument())
    main()
