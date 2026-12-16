from __future__ import annotations

import math
import os
import subprocess
import tempfile
import threading
from collections.abc import Callable
from contextlib import ExitStack, suppress
from pathlib import Path

from archive_cache import large_private_audio, release_read_pages


class AudioAnalysisError(RuntimeError):
    """Invalid or incomplete media. Re-acquisition may be appropriate."""


class AudioToolError(RuntimeError):
    """Transient or installation error. Preserve the downloaded media."""


def probe_duration(input_path: Path) -> float:
    """Only local CLI input needs probing. The worker supplies a trusted VOD length."""
    try:
        result = subprocess.run(
            [os.getenv("FFPROBE_PATH", "ffprobe"), "-v", "error", "-protocol_whitelist", "file",
             "-show_entries", "format=duration", "-of", "csv=p=0", str(input_path.resolve())],
            capture_output=True, timeout=30, check=True,
        )
        duration = float(result.stdout)
        if math.isfinite(duration) and duration > 0:
            return duration
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AudioToolError("ffprobeを実行できません。FFPROBE_PATHを確認してください。") from exc
    except (subprocess.CalledProcessError, ValueError) as exc:
        raise AudioAnalysisError(f"ffprobeで長さを取得できません: {input_path.name}") from exc
    raise AudioAnalysisError("有効な長さを--duration-secondsで指定してください。")


def _limit_decode_cpu(stack: ExitStack, threads: int) -> None:
    """Keep FFmpeg's helper threads on one allowed CPU for a quota-limited decoder.

    Only this calling thread and the child it starts inherit the narrower mask.
    The supervisor, load checks, and later recognition keep their own CPU sets.
    """
    if threads != 1 or os.getenv("HIGHLIGHT_DECODE_SINGLE_CPU") != "true":
        return
    if not hasattr(os, "sched_getaffinity") or not hasattr(os, "sched_setaffinity"):
        return
    try:
        allowed = os.sched_getaffinity(0)
        if len(allowed) < 2:
            return
        # Rotate across jobs. Do not assume CPU 0 is available or dedicated.
        cpu = sorted(allowed)[os.getpid() % len(allowed)]
        os.sched_setaffinity(0, {cpu})
    except OSError:
        return  # A container can disallow affinity changes.

    @stack.callback
    def restore():
        # A host can change its allowed set during a long decode.
        with suppress(OSError):
            os.sched_setaffinity(0, allowed)


def analyze_audio_db(
    input_path: Path,
    duration_seconds: float,
    sample_interval_seconds: float,
    sample_rate: int = 16000,
    *, on_bucket: Callable[[bytes], None] | None = None,
    adts_offset: int | None = None,
) -> list[float]:
    """Decode just the first audio stream, keeping one PCM bucket in memory."""
    threads = int(os.getenv("HIGHLIGHT_FFMPEG_THREADS", "1"))
    timeout = float(os.getenv("HIGHLIGHT_FFMPEG_TIMEOUT_SECONDS", "1800"))
    if threads < 1 or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("FFmpegのスレッド数と制限時間は正の値が必要です。")
    stream_adts = adts_offset is None and large_private_audio(input_path)
    command = [
        os.getenv("FFMPEG_PATH", "ffmpeg"), "-nostdin", "-v", "error", "-xerror",
        "-threads", str(threads), "-filter_threads", "1", "-protocol_whitelist", "pipe" if stream_adts else "file",
        *(["-f", "aac"] if stream_adts or adts_offset is not None else []),
        *(["-skip_initial_bytes", str(adts_offset)] if adts_offset is not None else []),
        "-i", "pipe:0" if stream_adts else str(input_path.resolve()), "-map", "0:a:0", "-vn",
        *(["-t", str(duration_seconds)] if adts_offset is not None else []),
        # Batch tiny AAC frames after resampling. Do not pad the final second.
        "-af", f"aresample={sample_rate}:ochl=mono:osf=s16,asetnsamples=n={sample_rate}:p=0",
        "-ac", "1", "-ar", str(sample_rate), "-f", "s16le", "pipe:1",
    ]
    # A second unread pipe can deadlock the PCM reader on corrupt input.
    with tempfile.TemporaryFile() as errors, ExitStack() as stack:
        _limit_decode_cpu(stack, threads)
        bucket = on_bucket
        source = None
        if stream_adts:
            # The child reads the file descriptor directly. The shared file
            # position tells us how much it has consumed, without guessing a
            # bitrate, adding a feeder thread or buffering a second copy.
            source = stack.enter_context(input_path.open("rb", buffering=0))
            released = ticks = 0

            def consume(block):
                nonlocal released, ticks
                ticks += 1
                if ticks % 32 == 0:
                    released = release_read_pages(source, released)
                if on_bucket is not None:
                    on_bucket(block)

            bucket = consume
        try:
            process = subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE, stderr=errors)
        except OSError as exc:
            raise AudioToolError("FFmpegを起動できません。FFMPEG_PATHを確認してください。") from exc
        timed_out = threading.Event()

        def expire() -> None:
            timed_out.set()
            process.kill()

        watchdog = threading.Timer(timeout, expire)
        watchdog.daemon = True
        watchdog.start()
        try:
            assert process.stdout is not None
            values, seconds = _read_pcm(process.stdout, duration_seconds, sample_interval_seconds, sample_rate, bucket)
            code = process.wait()
            if timed_out.is_set():
                raise AudioToolError(f"FFmpegが{timeout:g}秒の制限時間を超えました。")
            if code:
                errors.seek(0)
                message = errors.read(1024).decode("utf-8", errors="replace").strip()
                raise AudioAnalysisError(f"FFmpeg音声デコード失敗 ({code}): {message}")
        finally:
            watchdog.cancel()
            if process.poll() is None:
                process.kill()
            process.wait()
            process.stdout.close()

    # Helix supplies whole seconds, whereas AAC frames have fractional duration.
    # Never silently pad a partial download or accept audio from a much longer VOD.
    if not values or abs(seconds - duration_seconds) > min(1.1, duration_seconds * 0.1):
        raise AudioAnalysisError(f"音声の長さが一致しません: decoded={seconds:.3f}s, expected={duration_seconds:.3f}s")
    count = math.ceil(duration_seconds / sample_interval_seconds)
    return values + [-100.0] * (count - len(values))


def _read_pcm(stream, duration: float, interval: float, rate: int, on_bucket=None) -> tuple[list[float], float]:
    values: list[float] = []
    frames_read = 0
    while True:
        # Round absolute boundaries to avoid cumulative drift at fractional intervals.
        end = min((len(values) + 1) * interval, duration)
        frames = round(rate * end) - frames_read
        size = min(frames, 60 * rate) if frames > 0 else rate
        data = stream.read(size * 2)
        if not data:
            break
        if len(data) % 2:
            raise AudioAnalysisError("PCMデータが途中で切れています。")
        if frames > 0:
            if on_bucket is not None:
                on_bucket(data)
            values.append(_pcm16_chunk_to_db(data))
        frames_read += len(data) // 2
        if frames_read > (duration + 1.1) * rate:
            raise AudioAnalysisError("指定された長さよりも音声が長すぎます。")
    return values, frames_read / rate


def _pcm16_chunk_to_db(chunk: bytes) -> float:
    import numpy as np

    audio = np.frombuffer(chunk, dtype="<i2").astype(np.float32)
    audio /= 32768.0
    np.square(audio, out=audio)
    rms = float(np.sqrt(np.mean(audio)))
    return max(-100.0, 20.0 * math.log10(rms)) if rms > 0 else -100.0
