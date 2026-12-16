"""VOD worker entry point. Has no publication credentials or R2 destinations."""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from archive_cache import (
    MIB,
    ArchiveCache,
    CacheBusy,
    CapacityError,
    Limits,
    StaleBase,
    cache_lock,
    digest,
    prune,
    read_json,
    setting,
    size_of,
    write_json,
)


class DownloadError(RuntimeError):
    pass


class ChatDownloadError(DownloadError):
    pass


class ChatTimeout(ChatDownloadError):
    pass


def exit_reason(error: BaseException) -> int:
    """Exit codes are shared with highlight-pipeline.ts. Never parse or print a remote error body."""
    if isinstance(error, StaleBase):
        return 32
    if isinstance(error, CacheBusy):
        return 31
    if isinstance(error, (KeyboardInterrupt, InterruptedError)):
        return 20
    if isinstance(error, MemoryError):
        return 21
    if isinstance(error, (CapacityError, OverflowError)) or (
        isinstance(error, OSError) and error.errno in {errno.ENOSPC, getattr(errno, "EDQUOT", -1)}
    ):
        return 22
    if isinstance(error, (TimeoutError, subprocess.TimeoutExpired, ChatTimeout)):
        return 23
    if isinstance(error, PermissionError):
        return 24
    if isinstance(error, ChatDownloadError):
        return 26
    # Imported only on failure so pruning does not load media tools or NumPy.
    from media_fetch import (
        AcquisitionTimeout,
        LiveArchiveError,
        MediaError,
        _LimitError,
        _RequestRefused,
    )

    if isinstance(error, _RequestRefused) and error.status in (401, 403, 429):
        return 25 if error.status == 429 else 24
    if isinstance(error, AcquisitionTimeout):
        return 23
    if isinstance(error, _LimitError):
        return 22
    if isinstance(error, LiveArchiveError):
        return 27
    if isinstance(error, MediaError):
        return 28
    if type(error).__name__ == "AudioToolError" or isinstance(error, FileNotFoundError):
        return 29
    if isinstance(error, (ValueError, TypeError, DownloadError)) or type(error).__name__ in {
        "ChatJsonError",
        "AudioAnalysisError",
    }:
        return 30
    return 1


def fetch_chat(vod_id: str, duration: int, path: Path, limit: int) -> dict:
    from chat_json import ChatJsonError, validate_chat_download

    cli = os.getenv("TWITCH_DOWNLOADER_CLI", "TwitchDownloaderCLI")
    timeout = setting("CHAT_TIMEOUT_SECONDS", 600, 5, 3600)
    threads = setting("CHAT_THREADS", 1, 1, 4)
    retries = setting("RETRIES", 1, 0, 3)
    path.parent.mkdir(exist_ok=True)
    command = [
        cli,
        "chatdownload",
        "--id",
        vod_id,
        "--output",
        str(path),
        "--threads",
        str(threads),
        "--temp-path",
        str(path.parent),
        "--collision",
        "Exit",
    ]
    for attempt in range(retries + 1):
        path.unlink(missing_ok=True)
        start = time.monotonic()
        try:
            with subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env={**os.environ, "DOTNET_PROCESSOR_COUNT": str(threads)},
            ) as process:
                try:
                    while process.poll() is None:
                        if time.monotonic() - start >= timeout:
                            raise ChatTimeout("TwitchDownloaderCLI chat timeout")
                        if size_of(path.parent) > limit:
                            raise OverflowError("Chat download exceeded disk budget")
                        time.sleep(0.2)
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait()
                if process.returncode or not path.is_file():
                    raise ChatDownloadError(f"TwitchDownloaderCLI chat failed ({process.returncode})")
            if path.stat().st_size > limit:
                raise OverflowError("Chat download exceeded disk budget")
            count = validate_chat_download(path, vod_id, duration)
            return {"method": "TwitchDownloaderCLI", "messageCount": count, "attempts": attempt + 1}
        except (DownloadError, ChatJsonError):
            if attempt == retries:
                raise
            time.sleep(2**attempt)
    raise AssertionError("No attempts")


def read_chapters(path: Path) -> list[dict]:
    """Read only video metadata, including for very large chat exports."""
    import ijson

    with path.open("rb") as source:
        if source.peek(3).startswith(b"\xef\xbb\xbf"):
            source.read(3)
        video = next(ijson.items(source, "video", use_float=True), {})
    chapters = video.get("chapters") if isinstance(video, dict) else None
    if not isinstance(chapters, list):
        return []
    # Match the node format used by the existing TwitchDownloader info parser.
    return [
        {
            "positionMilliseconds": item.get("startMilliseconds"),
            "durationMilliseconds": item.get("lengthMilliseconds"),
            "type": item.get("type"),
            "description": item.get("description"),
            "subDescription": item.get("subDescription"),
            "thumbnailURL": item.get("thumbnailUrl"),
            "details": {
                "game": {
                    "id": item.get("gameId"),
                    "displayName": item.get("gameDisplayName"),
                    "boxArtURL": item.get("gameBoxArtUrl"),
                }
            },
        }
        for item in chapters
        if isinstance(item, dict)
    ]


def media_client(cache: ArchiveCache, audio_budget: int, thumbnail_budget: int):
    from media_fetch import TwitchMedia

    return TwitchMedia(
        cache.identity["vodId"],
        cache.identity["durationSeconds"],
        max_audio_bytes=audio_budget,
        max_thumbnail_bytes=thumbnail_budget,
        timeout_seconds=setting("MEDIA_TIMEOUT_SECONDS", 3600, 5, 21600),
        retries=setting("RETRIES", 1, 0, 3),
        ffmpeg=os.getenv("FFMPEG_PATH", "ffmpeg"),
    )


def acquire(
    cache: ArchiveCache, sources: str, offline: bool, allow_missing_chat: bool = False
) -> tuple[dict, dict]:
    from media_fetch import AudioUnavailableError

    vod_id, duration = cache.identity["vodId"], cache.identity["durationSeconds"]
    wanted = ["audio", "chat"] if sources == "auto" else [sources]
    paths = {signal: cache.lookup(signal) for signal in wanted}
    missing = [signal for signal in wanted if not paths[signal]]
    if missing and offline:
        raise DownloadError("No verified cache for: " + ", ".join(missing))
    for signal in missing:
        cache.invalidate(signal)

    # Budget includes room for results, feature arrays and atomic replacements.
    chat_limit = min(cache.limits.chat_bytes, cache.limits.cache_bytes // 4) if "chat" in missing else 0
    # Existing feature files and partial inputs already count toward cache size.
    # During atomic replacement the full new file must fit beside the old one.
    from audio_features import AUDIO_FIELDS
    from chat_features import CHAT_FIELDS
    from signal_cache import signal_bytes

    reserve = 16 * MIB + chat_limit
    for key, fields in (("audio", AUDIO_FIELDS), ("chat", CHAT_FIELDS)):
        if key in wanted:
            reserve += signal_bytes(fields, duration)
    estimate = min(cache.limits.audio_bytes, duration * 28000) if "audio" in missing else 0
    resumable = duration >= 3600 and "audio" in missing
    retained = cache.partial_audio.stat().st_size if resumable and cache.partial_audio.is_file() else 0
    needed = reserve + max(0, estimate - retained)
    available = cache.budget(needed)
    audio_limit = min(cache.limits.audio_bytes, available - reserve + retained)
    if available < needed:
        raise CapacityError("Insufficient VOD cache space or disk reserve")
    report = {
        key: {"cacheHit": True, "bytes": path.stat().st_size}
        for key, path in paths.items()
        if path is not None
    }
    if "chat" in report:
        details = read_json(cache.path / "chat.receipt.json").get("details")
        if isinstance(details, dict) and type(details.get("messageCount")) is int:
            report["chat"]["messageCount"] = details["messageCount"]

    def download(signal: str) -> tuple[Path | None, dict]:
        start = time.monotonic()
        if signal == "chat":
            pending = cache.scratch / "chat" / "download.json"
            try:
                info = fetch_chat(vod_id, duration, pending, chat_limit)
            except DownloadError:
                # Only an explicitly retried job may be downgraded. Invalid
                # content, a live stream or a disk error must still abort.
                if not allow_missing_chat or sources != "auto":
                    raise
                return None, {"status": "chat-unavailable", "seconds": round(time.monotonic() - start, 3)}
        else:
            pending = cache.partial_audio if resumable else cache.scratch / "download.m4a"
            try:
                client = media_client(cache, audio_limit, cache.limits.thumbnail_bytes)
                info = (
                    client.download_resumable_audio(pending) if resumable else client.download_audio(pending)
                )
            except AudioUnavailableError:
                if sources != "auto":
                    raise
                return None, {"status": "no-audio-format", "seconds": round(time.monotonic() - start, 3)}
        result = cache.store(signal, pending, info)
        return result, {
            **info,
            "cacheHit": False,
            "bytes": result.stat().st_size,
            "seconds": round(time.monotonic() - start, 3),
        }

    # One worker by default. A completed sibling is committed even if the other fails.
    workers = setting("FETCH_WORKERS", 1, 1, 2)
    if workers == 1 or len(missing) < 2:
        for key in missing:
            paths[key], report[key] = download(key)
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            jobs = {key: pool.submit(download, key) for key in missing}
            for key, job in jobs.items():
                paths[key], report[key] = job.result()
    if not any(paths.values()):
        raise DownloadError("No verified input signal")
    return paths, report


def prepare(cache: ArchiveCache, sources: str, offline: bool, metadata: dict) -> None:
    from analyze import run_analysis, validate_config
    from audio_analysis import AudioAnalysisError
    from chat_json import ChatJsonError
    from models import AnalyzerConfig

    started = time.monotonic()
    progress = cache.path / (
        "preview-progress.json" if cache.output.name == "result-preview" else "progress.json"
    )
    previous = read_json(progress)
    same_vod = all(previous.get(key) == value for key, value in cache.identity.items())
    context = {
        key: metadata.get(key) or (previous.get(key) if same_vod else None)
        for key in ("createdAt", "streamId")
    }
    state = {**cache.identity, **context, "stage": "acquiring", "startedAt": time.time()}
    if metadata.get("runId"):
        state["runId"] = metadata["runId"]
    write_json(progress, state)
    try:
        config = AnalyzerConfig.load(Path(__file__).with_name("config.json"))
        validate_config(config, cache.identity["durationSeconds"], 0)
        state["settings"] = vars(config)
        paths, inputs = acquire(cache, sources, offline, bool(metadata.get("allowMissingChat")))
        state.update(stage="analyzing", inputs=inputs)
        write_json(progress, state)
        try:
            payload = run_analysis(
                input_path=paths.get("audio"),
                chat_path=paths.get("chat"),
                duration_seconds=cache.identity["durationSeconds"],
                vod_id=cache.identity["vodId"],
                output_dir=cache.output,
                feature_dir=cache.path / "features",
                config=config,
                worker=True,
                verified_hashes=cache.verified_hashes,
                algorithm=metadata.get("algorithm", "v2"),
            )
        except AudioAnalysisError:
            cache.invalidate("audio")
            raise
        except ChatJsonError:
            cache.invalidate("chat")
            raise
        # Twitch sometimes returns a final offset just beyond the integer VOD
        # length. Preserve that record in chat.json, never shift it to a peak.
        chat = inputs.get("chat", {})
        if "messageCount" in chat:
            used = payload["analysis"]["sources"]["chat"]["messageCount"]
            chat["excludedMessageCount"] = chat["messageCount"] - used
        chapters = read_chapters(paths["chat"]) if paths.get("chat") else []
        write_json(cache.output / "chapters.json", {"nodes": chapters})
        state.update(
            stage="analyzed",
            analysis=payload["analysis"],
            # The worker reads both files after this process releases the cache lock.
            # Bind their exact bytes to this invocation, even for a same-duration retry.
            highlightsSha256=digest(cache.output / "highlights.json"),
            chaptersSha256=digest(cache.output / "chapters.json"),
            seconds=round(time.monotonic() - started, 3),
        )
        write_json(progress, state)
        print(
            json.dumps(
                {k: v for k, v in state.items() if k not in ("settings", "runId")}, ensure_ascii=False
            ),
            flush=True,
        )
    except Exception as exc:
        state.update(failedAt=state["stage"], stage="failed", error=type(exc).__name__)
        write_json(progress, state)
        raise


def thumbnails(cache: ArchiveCache, times: list[int], run_id: str | None = None) -> None:
    times = sorted(set(times))
    duration = cache.identity["durationSeconds"]
    if not times or len(times) > 250 or times[0] < 0 or times[-1] >= duration:
        raise ValueError("Invalid thumbnail timestamps")
    directory = cache.path / "thumbnails"
    directory.mkdir(exist_ok=True)
    # Existing published images are filtered by Node. Keep complete local files for upload retries.
    pending = [t for t in times if not valid_webp(directory / f"{t}.webp")]
    report = {"generated": [], "failed": [], "bytesTransferred": 0}
    if pending:
        limit = min(cache.limits.thumbnail_bytes, cache.budget())
        if limit <= 0:
            raise CapacityError("Insufficient thumbnail cache space")
        client = media_client(cache, cache.limits.audio_bytes, limit)
        report = client.thumbnails(pending, cache.scratch)
        for t in report["generated"]:
            source = cache.scratch / f"{t}.webp"
            if t in pending and valid_webp(source):
                source.replace(directory / source.name)
    report["cacheHits"] = len(times) - len(pending)
    if run_id:
        report["runId"] = run_id
    write_json(cache.path / "thumbnails.json", report)
    print(json.dumps({k: v for k, v in report.items() if k != "runId"}), flush=True)


def valid_webp(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size < 20:
        return False
    with path.open("rb") as source:
        header = source.read(12)
    return (
        header[:4] == b"RIFF"
        and header[8:] == b"WEBP"
        and int.from_bytes(header[4:8], "little") + 8 == path.stat().st_size
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("acquire", "prepare", "thumbnails", "prune", "advanced"))
    parser.add_argument("--cache-root", required=True, type=Path)
    parser.add_argument("--vod-id")
    parser.add_argument("--run-id", help="Per-invocation receipt for the private worker")
    parser.add_argument("--expected-base-id", help="Bind offline ASR to the published analysis")
    parser.add_argument("--duration-seconds", type=int)
    parser.add_argument("--created-at")
    parser.add_argument("--stream-id")
    parser.add_argument("--timestamps", type=int, nargs="+")
    parser.add_argument("--allow-missing-chat", action="store_true")
    parser.add_argument("--preview", action="store_true", help="Keep the base used by ASR intact")
    parser.add_argument("--offline", action="store_true", help="Re-score validated cached inputs only")
    parser.add_argument(
        "--algorithm", choices=("classic", "v2"), default=os.getenv("HIGHLIGHT_ALGORITHM", "v2")
    )
    parser.add_argument(
        "--sources", choices=("audio", "chat", "auto"), default=os.getenv("HIGHLIGHT_SOURCES", "auto")
    )
    args = parser.parse_args()
    if args.run_id is not None and (
        args.action not in ("prepare", "advanced", "thumbnails")
        or not re.fullmatch("[0-9a-f]{32}", args.run_id)
    ):
        parser.error("Expected a worker run ID")
    if args.expected_base_id is not None and (
        args.action != "advanced" or not re.fullmatch("[0-9a-f]{64}", args.expected_base_id)
    ):
        parser.error("Expected basic analysis ID")
    if args.preview and args.action != "prepare":
        parser.error("--preview requires prepare")
    if args.offline and args.action not in ("acquire", "prepare", "advanced"):
        parser.error("--offline is only valid with acquire, prepare or advanced")
    if args.action == "advanced" and not args.offline:
        parser.error("advanced requires --offline")
    limits = Limits.from_env()
    root = args.cache_root.absolute()
    with cache_lock(root):
        if args.action == "prune":
            prune(root, limits)
            return
        if (
            not args.vod_id
            or not args.vod_id.isascii()
            or not args.vod_id.isdigit()
            or not args.duration_seconds
            or args.sources not in ("audio", "chat", "auto")
        ):
            parser.error("Expected --vod-id, --duration-seconds and valid sources")
        if args.action == "advanced" and not (root / args.vod_id / "audio.receipt.json").is_file():
            raise DownloadError("Missing verified basic audio")
        if args.action in ("acquire", "prepare"):
            prune(root, limits)
        cache = ArchiveCache(root, args.vod_id, args.duration_seconds, limits)
        if args.preview:
            cache.output = cache.path / "result-preview"
        try:
            if args.action == "acquire":
                _, report = acquire(cache, args.sources, args.offline)
                print(json.dumps(report), flush=True)
            elif args.action == "advanced":
                from advanced import enhance

                enhance(cache, run_id=args.run_id, expected_base_id=args.expected_base_id)
            elif args.action == "prepare":
                prepare(
                    cache,
                    args.sources,
                    args.offline,
                    {
                        "createdAt": args.created_at,
                        "streamId": args.stream_id,
                        "allowMissingChat": args.allow_missing_chat,
                        "algorithm": args.algorithm,
                        "runId": args.run_id,
                    },
                )
            else:
                thumbnails(cache, args.timestamps or [], args.run_id)
        finally:
            shutil.rmtree(cache.scratch, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:  # noqa: BLE001 - map all CLI errors to safe exit codes
        code = exit_reason(error)
        print(f"[VOD] pipeline exit {code}", file=sys.stderr)
        sys.exit(code)
