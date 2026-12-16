"""Public Twitch VODs: discover renditions once, fetch only AAC and requested frames.

Signed URLs never leave this process. No fallback from an audio-only rendition to
a video rendition, even when the latter also has an audio track.
"""

from __future__ import annotations

import hashlib
import http.client
import math
import re
import subprocess
import tempfile
import threading
import time
from bisect import bisect_right
from contextlib import ExitStack, closing
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from audio_checkpoint import AudioCheckpoint


class MediaError(RuntimeError):
    """Acquisition, integrity or local tool failure. Safe to log."""


class LiveArchiveError(MediaError):
    """Never publish, including a chat-only result, while a VOD is live."""


class AudioUnavailableError(MediaError):
    """Metadata was available, but no audio-only HLS rendition was offered."""


class _LimitError(MediaError):
    pass


class _RequestRefused(MediaError):
    def __init__(self, status: int):
        super().__init__(f"HLS request refused (HTTP {status})")
        self.status = status


class AcquisitionTimeout(_LimitError):
    pass


@dataclass(frozen=True, slots=True)
class _Segment:
    url: str
    start: float
    duration: float


def _parse_playlist(url: str, payload: bytes, expected_seconds: float) -> list[_Segment]:
    """Only support finalized, contiguous Twitch MPEG-TS playlists."""
    try:
        lines = payload.decode("utf-8-sig").strip().splitlines()
        if not lines or lines[0] != "#EXTM3U":
            raise MediaError("Invalid HLS playlist")
        if lines[-1] != "#EXT-X-ENDLIST":
            raise LiveArchiveError("HLS playlist is not finalized")
        segments = []
        start = 0.0
        duration = None
        for line in lines:
            if line.startswith(("#EXT-X-KEY:", "#EXT-X-MAP:", "#EXT-X-BYTERANGE:",
                                "#EXT-X-GAP", "#EXT-X-DISCONTINUITY")):
                raise MediaError("Unsupported or discontinuous HLS media")
            if line.startswith("#EXT-X-TWITCH-ELAPSED-SECS:") and float(line.split(":")[1]) != 0:
                raise MediaError("HLS playlist does not begin at VOD start")
            if line.startswith("#EXTINF:"):
                if duration is not None:
                    raise MediaError("Missing HLS segment")
                duration = float(line.split(":")[1].split(",")[0])
                if not 0 < duration <= 60:
                    raise MediaError("Invalid HLS segment duration")
            elif line and not line.startswith("#"):
                if duration is None:
                    raise MediaError("Missing HLS segment duration")
                target = urljoin(url, line)
                if not urlsplit(target).path.lower().endswith(".ts"):
                    raise MediaError("Unsupported HLS segment type")
                segments.append(_Segment(target, start, duration))
                # The manifest uses decimal seconds. Keep exact second boundaries
                # in the following segment even after hours of fractional EXTINF.
                start = round(start + duration, 6)
                duration = None
    except ValueError:
        raise MediaError("Invalid HLS playlist data") from None
    # Helix and yt-dlp round to whole seconds, EXTINF durations are fractional.
    if not segments or duration is not None or abs(start - expected_seconds) > 1.1:
        raise MediaError("HLS playlist duration does not match archive")
    return segments


class _Transfer:
    """Reuse one HTTPS connection. Retry incomplete segments before handing them to FFmpeg."""

    def __init__(self, limit: int, timeout: float, retries: int):
        self.remaining = limit
        self.deadline = time.monotonic() + timeout
        self.retries = retries
        self.bytes_read = 0
        self.connection: http.client.HTTPSConnection | None = None

    def close(self) -> None:
        if self.connection:
            self.connection.close()
            self.connection = None

    def time_left(self) -> float:
        seconds = self.deadline - time.monotonic()
        if seconds <= 0:
            raise AcquisitionTimeout("HLS acquisition timeout")
        return seconds

    def get(self, url: str, max_size: int) -> bytes:
        if self.remaining <= 0:
            raise _LimitError("HLS byte limit exceeded")
        try:
            parts = urlsplit(url)
            host = parts.hostname
            if (parts.scheme != "https" or not host or parts.username or parts.port not in (None, 443)
                    or not host.endswith((".cloudfront.net", ".ttvnw.net", ".twitch.tv"))):
                raise MediaError("Unexpected HLS origin")
            path = parts.path + ("?" + parts.query if parts.query else "")
        except ValueError:
            raise MediaError("Invalid HLS origin") from None
        for attempt in range(self.retries + 1):
            try:
                timeout = min(20.0, self.time_left())
                if not self.connection or self.connection.host != host:
                    self.close()
                    self.connection = http.client.HTTPSConnection(host, timeout=timeout)
                if self.connection.sock:
                    self.connection.sock.settimeout(timeout)
                self.connection.request("GET", path)
                with self.connection.getresponse() as response:
                    if response.status in (408, 500, 502, 503, 504):
                        raise OSError("transient HLS failure")
                    if response.status != 200:
                        raise _RequestRefused(response.status)
                    length = response.length
                    if length is not None and length > min(self.remaining, max_size):
                        raise _LimitError("HLS byte limit exceeded")
                    body = bytearray()
                    while True:
                        self.time_left()
                        block = response.read(min(65536, self.remaining + 1, max_size - len(body) + 1))
                        if not block:
                            break
                        self.bytes_read += len(block)
                        self.remaining -= len(block)
                        body.extend(block)
                        if self.remaining < 0 or len(body) > max_size:
                            raise _LimitError("HLS byte limit exceeded")
                    if not body or (length is not None and len(body) != length):
                        raise OSError("truncated HLS response")
                    return bytes(body)
            except (http.client.HTTPException, OSError, ValueError):
                self.close()
                if attempt == self.retries:
                    break
                time.sleep(min(2 ** attempt, self.time_left()))
            except MediaError:
                self.close()
                raise
        raise MediaError("HLS transfer failed after bounded retries")

    def segment(self, segment: _Segment, max_size: int) -> bytes:
        data = self.get(segment.url, max_size)
        if len(data) % 188 or data[0] != 0x47:
            raise MediaError("Invalid MPEG-TS segment")
        return data


class _QuietLogger:
    # yt-dlp exceptions and diagnostics can contain signed playlist URLs.
    def debug(self, _message):
        pass

    info = warning = error = debug


class TwitchMedia:
    def __init__(
        self,
        vod_id: str,
        duration_seconds: float,
        *,
        max_audio_bytes: int = 2 * 1024**3,
        max_thumbnail_bytes: int = 64 * 1024**2,
        timeout_seconds: float = 1800,
        retries: int = 2,
        ffmpeg: str = "ffmpeg",
    ):
        if not re.fullmatch(r"[0-9]+", vod_id) or not math.isfinite(duration_seconds) or duration_seconds <= 0:
            raise ValueError("Invalid VOD identity or duration")
        if (not 0 <= retries <= 5 or not math.isfinite(timeout_seconds) or timeout_seconds <= 0
                or max_audio_bytes < 0 or max_thumbnail_bytes < 0):
            raise ValueError("Invalid media limits")
        self.vod_id = vod_id
        self.duration = duration_seconds
        self.audio_limit = max_audio_bytes
        self.thumbnail_limit = max_thumbnail_bytes
        self.timeout = timeout_seconds
        self.retries = retries
        self.ffmpeg = ffmpeg
        self._formats: list[dict] | None = None

    def resolve(self) -> None:
        if self._formats is not None:
            return
        try:
            from yt_dlp import YoutubeDL
        except ImportError:
            raise MediaError("yt-dlp is not installed") from None
        try:
            with YoutubeDL({
                "quiet": True,
                "logger": _QuietLogger(),
                "cachedir": False,
                "socket_timeout": min(15, self.timeout),
                "retries": self.retries,
                "extractor_retries": self.retries,
                "skip_download": True,
                "noplaylist": True,
            }) as ydl:
                info = ydl.extract_info(f"https://www.twitch.tv/videos/{self.vod_id}", download=False)
        except Exception:  # noqa: BLE001 - third-party diagnostics may include signed media URLs
            raise MediaError("Twitch VOD unavailable or metadata lookup failed") from None
        if not info or info.get("id") not in (self.vod_id, f"v{self.vod_id}"):
            raise MediaError("Twitch VOD identity mismatch")
        if info.get("is_live") or info.get("live_status") in {"is_live", "is_upcoming", "post_live"}:
            raise LiveArchiveError("Twitch VOD is not finalized")
        duration = info.get("duration")
        if not isinstance(duration, (float, int)) or not math.isfinite(duration) or abs(duration - self.duration) > 1.1:
            raise MediaError("Twitch VOD duration changed")
        formats = [
            f for f in info.get("formats", [])
            if f.get("url") and f.get("protocol") in {"m3u8", "m3u8_native"}
        ]
        if not formats:
            raise MediaError("No playable HLS formats returned")
        self._formats = formats

    def _playlist(self, transfer: _Transfer, audio: bool) -> list[_Segment]:
        self.resolve()
        formats = self._formats or []
        if audio:
            available = [f for f in formats if f.get("vcodec") == "none" and f.get("acodec") != "none"]
            if not available:
                # An absent audio rendition may allow chat-only analysis. Confirm
                # finalization first using the video playlist metadata only.
                # No mixed A/V segment is downloaded on this path.
                self._playlist(transfer, audio=False)
                raise AudioUnavailableError("No audio-only HLS rendition")
            rendition = min(available, key=lambda f: f.get("tbr") or math.inf)
        else:
            available = [f for f in formats if f.get("vcodec") != "none" and f.get("height")]
            if not available:
                raise MediaError("No thumbnail video rendition")
            rendition = min(available, key=lambda f: abs(f["height"] - 360))
        url = rendition["url"]
        return _parse_playlist(url, transfer.get(url, 4 * 1024**2), self.duration)

    def download_audio(self, destination: Path) -> dict:
        """Write one compressed, stream-copied M4A. Caller publishes after validation."""
        if destination.exists():
            raise MediaError("Audio destination already exists")
        with closing(_Transfer(self.audio_limit, self.timeout, self.retries)) as transfer:
            segments = self._playlist(transfer, audio=True)
            try:
                duration = self._remux(transfer, segments, destination)
            except BaseException:
                destination.unlink(missing_ok=True)
                raise
            return {
                "method": "yt-dlp-hls-audio-only",
                "bytesTransferred": transfer.bytes_read,
                "durationSeconds": duration,
                "segments": len(segments),
                "mutedSegments": sum("-muted." in urlsplit(s.url).path for s in segments),
            }

    def download_resumable_audio(self, partial: Path, batch_seconds: int = 600) -> dict:
        """For long VODs use appendable ADTS AAC. No PCM or TS side files."""
        if batch_seconds <= 0:
            raise ValueError("Invalid audio checkpoint interval")
        with closing(_Transfer(self.audio_limit, self.timeout, self.retries)) as transfer:
            segments = self._playlist(transfer, audio=True)
            # Re-resolve on every attempt. Query tokens and CDN hostnames can
            # rotate. A change to the rendition, sequence, mute or timing cannot.
            playlist = hashlib.sha256()
            for s in segments:
                playlist.update(f"{s.start},{s.duration},{urlsplit(s.url).path}\n".encode())
            identity = {
                "version": 1, "vodId": self.vod_id, "durationSeconds": self.duration,
                "playlistSha256": playlist.hexdigest(),
            }
            end_times = [s.start + s.duration for s in segments]
            saved = AudioCheckpoint(partial, identity, end_times, self.audio_limit)
            reused = saved.segments
            transfer.remaining -= saved.transferred
            while saved.segments < len(segments):
                first = saved.segments
                end = first
                length = 0.0
                while end < len(segments) and length < batch_seconds:
                    length += segments[end].duration
                    end += 1
                before = transfer.bytes_read
                duration = self._remux(transfer, segments[first:end], partial, append_aac=True)
                try:
                    saved.commit(end, duration, transfer.bytes_read - before)
                except ValueError as exc:
                    raise MediaError(str(exc)) from exc
            return {
                "method": "yt-dlp-hls-audio-only", "container": "adts",
                "bytesTransferred": transfer.bytes_read, "durationSeconds": round(saved.seconds, 6),
                "segments": len(segments), "resumedSegments": reused,
                "mutedSegments": sum("-muted." in urlsplit(s.url).path for s in segments),
            }

    def _remux(
        self, transfer: _Transfer, segments: list[_Segment], destination: Path, *, append_aac: bool = False,
    ) -> float:
        args = [
            self.ffmpeg, "-nostdin", "-n", "-v", "error", "-xerror", "-threads", "1",
            "-stats_period", "86400", "-progress", "pipe:2", "-f", "mpegts", "-i", "pipe:0",
            "-map", "0:a:0", "-vn", "-c:a", "copy",
        ]
        if append_aac:
            args.extend(["-f", "adts", "pipe:1"])
        else:
            args.extend(["-bsf:a", "aac_adtstoasc", "-f", "ipod", str(destination)])
        try:
            with ExitStack() as stack:
                progress = stack.enter_context(tempfile.TemporaryFile(dir=destination.parent))
                output = stack.enter_context(destination.open("ab")) if append_aac else subprocess.DEVNULL
                remaining = transfer.time_left()
                process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=output, stderr=progress)
                timer = threading.Timer(remaining, process.kill)
                timer.daemon = True
                timer.start()
                try:
                    assert process.stdin is not None
                    with process.stdin as pipe:
                        for segment in segments:
                            pipe.write(transfer.segment(segment, 4 * 1024**2))
                    if process.wait() != 0:
                        raise MediaError("FFmpeg audio remux failed or timed out")
                finally:
                    timer.cancel()
                    if process.poll() is None:
                        process.kill()
                        process.wait()
                progress.seek(0)
                matches = re.findall(rb"out_time_us=([0-9]+)", progress.read())
        except OSError:
            raise MediaError("FFmpeg audio pipe or destination failed") from None
        duration = int(matches[-1]) / 1_000_000 if matches else 0
        expected = sum(s.duration for s in segments) if append_aac else self.duration
        if duration <= 0 or abs(duration - expected) > (0.5 if append_aac else 1.2):
            raise MediaError("Remuxed audio duration does not match archive")
        return duration

    def thumbnails(self, timestamps: list[int], directory: Path) -> dict:
        """One request per distinct segment. Only move complete WebPs into place."""
        directory.mkdir(parents=True, exist_ok=True)
        generated = []
        requested = set(timestamps)
        if not requested:
            return {"generated": [], "failed": [], "bytesTransferred": 0}
        with closing(_Transfer(self.thumbnail_limit, self.timeout, self.retries)) as transfer:
            segments = self._playlist(transfer, audio=False)
            starts = [s.start for s in segments]
            groups: dict[int, list[int]] = {}
            for timestamp in sorted(requested):
                if 0 <= timestamp < self.duration:
                    groups.setdefault(bisect_right(starts, timestamp) - 1, []).append(timestamp)
            consecutive_failures = 0
            for index, times in groups.items():
                segment = segments[index]
                try:
                    data = transfer.segment(segment, 16 * 1024**2)
                    for timestamp in times:
                        if self._frame(data, timestamp - segment.start, directory / f"{timestamp}.webp", transfer):
                            generated.append(timestamp)
                    consecutive_failures = 0
                except (_LimitError, _RequestRefused):
                    break
                except MediaError:
                    consecutive_failures += 1
                    if consecutive_failures >= 3:
                        break
            return {
                "generated": generated,
                "failed": sorted(requested.difference(generated)),
                "bytesTransferred": transfer.bytes_read,
            }

    def _frame(self, data: bytes, seconds: float, target: Path, transfer: _Transfer) -> bool:
        args = [
            self.ffmpeg, "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
            "-f", "mpegts", "-i", "pipe:0", "-ss", f"{seconds:.6f}", "-frames:v", "1", "-an",
            "-vf", "scale=480:270:force_original_aspect_ratio=increase,crop=480:270",
            "-c:v", "libwebp", "-quality", "78", "-threads", "1", "-f", "webp", "pipe:1",
        ]
        try:
            result = subprocess.run(args, check=False, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=min(15, transfer.time_left()))
        except subprocess.TimeoutExpired:
            return False
        except OSError:
            raise MediaError("FFmpeg thumbnail process failed") from None
        image = result.stdout
        if result.returncode or not image.startswith(b"RIFF") or image[8:12] != b"WEBP":
            return False
        temporary = target.with_suffix(".webp.part")
        try:
            temporary.write_bytes(image)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
        return True
