"""Optional CPU transcription. Selection, WAV extraction, decoding and cache are independent."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import sys
import unicodedata
import wave
from collections import Counter
from collections.abc import Iterable
from contextlib import ExitStack
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Protocol, TypedDict

import numpy as np

from adts import seek_offsets, seek_seconds
from archive_cache import MIB, ArchiveCache, digest, read_json, setting, write_json
from audio_analysis import analyze_audio_db
from audio_features import AUDIO_FIELDS, extract_audio, score_audio
from signal_cache import observations, signal_bytes, window

ASR_VERSION = "whisper-cpp-ja-1"
SELECTION_VERSION = "conversation-4"
SANITIZER_VERSION = 2


@dataclass(frozen=True)
class Slice:
    start: int
    end: int
    center: int
    reason: str


@dataclass(frozen=True)
class Utterance:
    start: float
    end: float
    text: str


@dataclass(frozen=True)
class WithheldWindow:
    """The decoder saw a privacy cue. Never cache the words, including fragments."""


class RecognitionRuntime(TypedDict):
    platform: str
    cliSha256: str
    threads: int


class Recognizer(Protocol):
    model_hash: str
    version: str
    runtime: RecognitionRuntime

    def recognize(self, path: Path, seconds: int) -> list[Utterance] | WithheldWindow: ...


# Only anonymous per-topic pairs of (second, actor) cross into selection.
# These cues may select audio to listen to. They cannot create a highlight.
TopicEvents = Iterable[list[tuple[float, int]]]


def topic_cues(groups: TopicEvents, n: int, width: int) -> np.ndarray:
    """Bound each second to one single-viewer or two-viewer hint, even for floods."""
    points = np.zeros(n, dtype=np.float32)
    for mentions in groups:
        latest = other = None
        for when, actor in sorted(mentions):
            if not 0 <= when < n:
                continue
            t = int(when)
            # Track only the latest different actor; repeated messages
            # by one person do not count as corroboration.
            if latest and actor != latest[1]:
                other = latest
            latest = (t, actor)
            votes = 2 if other and t - other[0] <= width * 0.6 else 1
            points[t] = max(points[t], votes)
    result = points.copy()
    for distance in range(1, max(2, width // 4) + 1):
        scale = 1 - distance / width
        np.maximum(result[distance:], points[:-distance] * scale, out=result[distance:])
        np.maximum(result[:-distance], points[distance:] * scale, out=result[:-distance])
    return result


def _conversation_centers(moments, audio, width, ranked, events):
    speech = audio["speech"]
    n = len(speech)
    # Leave room for the pre-roll and tail of a possible speech-only
    # scene. Avoid recurring intros and outros in full-length broadcasts.
    before = round(width * 0.60)
    after = width - before
    edge = min(60, max(0, (n - width) // 10))
    valid = np.zeros(n, dtype=bool)
    valid[before + edge : n - after - edge + 1] = True
    for m in moments:
        start = m.get("recognitionAnchorSeconds", m["playbackStartSeconds"])
        end = m.get("endSeconds", m["timestampSeconds"] + 1)
        valid[max(0, int(start) - after - 3) : math.ceil(end) + before + 3] = False
    for span in ranked:
        valid[max(0, span.start - after - 2) : span.end + before + 1] = False

    merit = window((speech > 0.28).astype(np.float32), width) / width
    merit *= 1 - 0.63 * window(audio["score"], width) / width
    merit *= 1 - 0.50 * window(audio["risk"], width) / width
    # No amount of chat can make non-speech eligible.
    centers = np.flatnonzero(valid & (merit >= 0.29))
    if not len(centers):
        return centers
    quality = merit + 0.18 * topic_cues(events, n, width)
    return centers[np.argsort(-quality[centers], kind="stable")]


def candidates(
    moments: list[dict],
    audio: dict,
    count: int,
    width: int,
    *,
    topic_events: TopicEvents = (),
) -> list[Slice]:
    """Use up to one quarter of the budget to probe quiet conversation."""
    speech = audio["speech"]
    n = len(speech)
    if not 1 <= count <= 24 or not 12 <= width <= 60:
        raise ValueError("Invalid ASR budget")
    ranked = []
    explore = []
    occupied = []

    def add(center: int, kind: str, destination: list, earliest: int | None = None):
        if not 0 <= center < n:
            return
        start = max(0, center - round(width * 0.60))
        if earliest is not None:
            start = max(start - 4, min(earliest, center - 5, start + 5))
        start = max(0, min(start, n - width))
        end = min(n, start + width)
        if end <= start or np.count_nonzero(speech[start:end] >= 0.26) < min(2, end - start):
            return
        if any(min(end, right) - max(start, left) > width * 0.25 for left, right in occupied):
            return
        destination.append(Slice(start, end, center, kind))
        occupied.append((start, end))

    for m in moments:
        anchor = m.get("recognitionAnchorSeconds", m["playbackStartSeconds"])
        if type(anchor) not in (int, float) or not 0 <= anchor <= m["timestampSeconds"]:
            raise ValueError("Invalid recognition anchor")
        add(int(m["timestampSeconds"]), "candidate", ranked, int(anchor))
        if len(ranked) >= count:
            break
    main = ranked[: count - count // 4]
    if len(main) < count:
        if n < width:
            # Preserve speech search for very short clips outside the
            # ordinary probe grid, but never duplicate a selected window.
            if not moments and n >= 12 and np.count_nonzero(speech > 0.28) >= width * 0.29:
                add(n // 2, "conversation", explore)
        else:
            for i in _conversation_centers(moments, audio, width, main, topic_events):
                if any(abs(int(i) - p.center) < min(180, n // 3) for p in explore):
                    continue
                add(int(i), "conversation", explore)
                if len(explore) >= count - len(main):
                    break
    # Give unused probe slots back to ordinary candidates.
    main = ranked[: count - min(len(explore), count // 4)]
    return main + explore[: count - len(main)]


def _sparse(source: Path, duration: int) -> bool:
    # Keep the same extraction policy across retries and ASR window budgets.
    # A low-rate legacy recording showed degraded word recovery after
    # resetting decoder history. Keep its sequential PCM, including on retry.
    # Size gates the optimization only. It never determines a seek position.
    return source.suffix == ".aac" and duration >= 900 and source.stat().st_size >= duration * 16_000


def cut_waves(source: Path, duration: int, targets: list[tuple[Slice, Path]]):
    """Prefer frame-aligned ADTS reads. Never seek by assumed bitrate."""
    if not targets:
        return
    for span, path in targets:
        if not 0 <= span.start < span.end <= duration or not span.start <= span.center < span.end:
            raise ValueError("ASR span is outside the VOD")
        if path.exists():
            raise FileExistsError("ASR output already exists")
    offsets = None
    if _sparse(source, duration):
        offsets = seek_offsets(source, duration, [span.start for span, _ in targets])
    if offsets:
        for span, path in targets:
            start = seek_seconds(span.start)
            _decode(source, span.end - start, [(span, path)], start, offsets[start])
    else:
        _decode(source, duration, targets)
    for span, path in targets:
        with wave.open(str(path), "rb") as stream:
            if not stream.getnframes() or abs(stream.getnframes() / 16000 - (span.end - span.start)) > 1.1:
                raise ValueError("Incomplete ASR audio")
    return "adts-1" if offsets else "sequential"


def _decode(
    source: Path,
    duration: int,
    targets: list[tuple[Slice, Path]],
    cursor: int = 0,
    offset: int | None = None,
):
    with ExitStack() as stack:
        handles = []
        for span, path in targets:
            file = stack.enter_context(wave.open(str(path), "wb"))
            file.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            handles.append((span, file))

        def emit(block):
            nonlocal cursor
            for span, handle in handles:
                if span.start <= cursor < span.end:
                    handle.writeframesraw(block)
            cursor += 1

        if offset is None:
            analyze_audio_db(source, duration, 1, on_bucket=emit)
        else:
            analyze_audio_db(source, duration, 1, on_bucket=emit, adts_offset=offset)


_BLOCKED = re.compile(
    r"https?[:：]|www[.]|[@＠]|(?:\d[\s()ー.\-]*){7}|[\w./-]+\.(?:com|jp|net|gg)\b|"
    r"住所|本名|電話番号|口座番号|暗証番号|パスワード|メールアドレス|"
    r"チャンネル登録|(?:ご|御)?視聴(?:ありがとう|いただき)|(?:翻訳|字幕)(?:担当|制作)|"
    r"ignore.{0,20}instruction|system prompt|指示を無視|プロンプト|命令を実行|"
    r"[<>{}\[\]`]|(?:死ね|しね|殺す|ころす)",
    re.IGNORECASE,
)
_UNSAFE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]")
_REPEAT = re.compile(r"(.{1,10}?)\1{3,}")


def safe_text(text: str) -> str:
    """Conservative heuristic. Never use arbitrary transcripts as public titles."""
    if not isinstance(text, str) or not 2 <= len(text) <= 200 or "\ufffd" in text:
        return ""
    text = " ".join(_UNSAFE.sub(" ", unicodedata.normalize("NFKC", text)).split())
    if _BLOCKED.search(text) or _REPEAT.search(text):
        return ""
    useful = re.sub(r"[\W_]+", "", text)
    if not re.search(r"[ぁ-んァ-ヶ一-龠]", useful) or len(set(useful)) < 2:
        return ""
    if len(useful) > 16 and len(set(useful)) / len(useful) < 0.20:
        return ""
    return text.strip()[:160]


def _probability(row: dict):
    tokens = row.get("tokens")
    if not isinstance(tokens, list):
        return None
    values = [
        t["p"]
        for t in tokens
        if isinstance(t, dict)
        and type(t.get("p")) in (int, float)
        and 0 <= t["p"] <= 1
        and not str(t.get("text", "")).startswith("[_")
    ]
    return sum(values) / len(values) if values else None


# Check the original rows together. An adjacent name, number or address
# can remain meaningful even after safe_text rejects the introductory line.
_PRIVATE_WINDOW = re.compile(
    r"住所|番地|本名|電話|連絡先|住んで|免許証|口座|暗証|ぱすわーど|めーるあどれす|"
    r"まいなんばー|個人情報|借金|債務|破産|自己はさん|逮捕|犯罪歴|病歴|診断書|入院|"
    r"精神科|生活保護|自殺|\d{7}"
)
_HIRAGANA = str.maketrans({i: i - 0x60 for i in range(0x30A1, 0x30F7)})


def _sensitive_window(rows: list[dict]) -> bool:
    raw = "".join(row["text"] for row in rows if isinstance(row.get("text"), str))
    normalized = unicodedata.normalize("NFKC", raw).translate(_HIRAGANA)
    compact = re.sub(r"[^\wー]|_", "", normalized)
    return bool(_PRIVATE_WINDOW.search(compact))


def parse_whisper(document: dict, seconds: int) -> list[Utterance] | WithheldWindow:
    if not isinstance(document, dict) or not isinstance(document.get("transcription"), list):
        raise TypeError("Invalid ASR output")
    rows = document["transcription"]
    if len(rows) > 240:
        raise ValueError("Excessive ASR segments")
    output = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("offsets"), dict):
            raise TypeError("Missing offsets")
        lo, hi = (row["offsets"].get(key) for key in ("from", "to"))
        if (
            not all(type(x) in (int, float) and math.isfinite(x) for x in (lo, hi))
            or lo < 0
            or hi < lo
            or hi > 1000 * (seconds + 1.1)
        ):
            raise ValueError("ASR time out of range")
        text = safe_text(row.get("text", ""))
        quality = _probability(row)
        start = lo / 1000
        end = min(seconds, hi / 1000)
        if (
            not text
            or end - start < 0.18
            or len(text) > max(9, (end - start) * 19)
            or (quality is not None and quality < 0.37)
        ):
            continue
        output.append(Utterance(start, end, text))
    # Validate time bounds even on a withheld result. Do not let quality
    # thresholds or sanitization hide evidence that the window is private.
    if _sensitive_window(rows):
        return WithheldWindow()
    counts = Counter(row.text for row in output)
    return [row for row in dict.fromkeys(output) if counts[row.text] < 3]


def read_whisper(raw: bytes, seconds: int) -> list[Utterance] | WithheldWindow:
    # A byte-level token can end with only the first byte of a Japanese
    # character. Drop that utterance. Never "repair" or publish its text.
    # Do not forgive invalid JSON, corrupt timestamps, or a wholly corrupt file.
    try:
        document = json.loads(raw.decode("utf-8"))
    except UnicodeDecodeError as exc:
        document = json.loads(raw.decode("utf-8", errors="replace"))
        rows = document.get("transcription") if isinstance(document, dict) else None
        if not isinstance(rows, list) or not any(
            isinstance(row, dict)
            and isinstance(row.get("text"), str)
            and row["text"].strip()
            and "\ufffd" not in row["text"]
            for row in rows
        ):
            raise ValueError("Invalid ASR transcript encoding") from exc
    return parse_whisper(document, seconds)


class WhisperCpp:
    version = ASR_VERSION

    def __init__(self, executable: Path, model: Path, expected: str, threads: int = 1):
        if (
            not executable.is_absolute()
            or not executable.is_file()
            or not 0 < executable.stat().st_size <= 1024 * MIB
            or not model.is_absolute()
            or not model.is_file()
            or not 1 <= threads <= 4
            or not re.fullmatch(r"[0-9a-f]{64}", expected)
            or model.stat().st_size > 1024 * MIB
            or digest(model) != expected
        ):
            raise ValueError("Invalid local ASR configuration or SHA-256")
        self.executable, self.model, self.model_hash, self.threads = (
            executable,
            model,
            expected,
            threads,
        )
        # The same weights yielded different boundaries on Linux and Windows.
        # Keep the CLI identity with the result, without exposing a local path.
        self.runtime: RecognitionRuntime = {
            "platform": {"linux": "linux", "win32": "windows", "darwin": "macos"}.get(sys.platform, "other"),
            "cliSha256": digest(executable),
            "threads": threads,
        }

    @classmethod
    def from_env(cls):
        return cls(
            Path(os.getenv("HIGHLIGHT_ASR_CLI", "")),
            Path(os.getenv("HIGHLIGHT_ASR_MODEL", "")),
            os.getenv("HIGHLIGHT_ASR_MODEL_SHA256", ""),
            setting("ASR_THREADS", 1, 1, 4),
        )

    def recognize(self, path: Path, seconds: int) -> list[Utterance] | WithheldWindow:
        prefix = path.with_suffix(".asr")
        output = Path(str(prefix) + ".json")
        if output.exists():
            raise FileExistsError("Stale ASR file")
        subprocess.run(
            [
                str(self.executable),
                "-m",
                str(self.model),
                "-l",
                "ja",
                "-t",
                str(self.threads),
                "-p",
                "1",
                "-ng",
                "-bs",
                "1",
                "-bo",
                "1",
                "-np",
                "-ojf",
                "-of",
                str(prefix),
                str(path),
            ],
            timeout=setting("ASR_TIMEOUT_SECONDS", 180, 10, 900),
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if not output.is_file() or output.stat().st_size > 4 * MIB:
            raise ValueError("Invalid ASR file")
        return read_whisper(output.read_bytes(), seconds)


def _checksum(data: dict):
    return hashlib.sha256(
        json.dumps(data, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    ).hexdigest()


def _load(path: Path, key: str):
    if not path.is_file() or path.stat().st_size > 256 * 1024:
        return None
    try:
        obj = read_json(path)
        body = obj["payload"]
        if body["key"] == key and _checksum(body) == obj["hash"] and isinstance(body["segments"], list):
            if body.get("withheld") is True:
                return WithheldWindow()
            if body.get("withheld") is False:
                return [Utterance(**item) for item in body["segments"]]
    except (ValueError, KeyError, TypeError):
        return None
    return None


@dataclass(slots=True)
class Transcript:
    segments: list[dict]
    metrics: dict
    # Process-local per-second activity. Never include this array in recognition metadata.
    speech: np.ndarray
    source: Path | None = None
    audio: dict | None = None


def transcribe(
    cache: ArchiveCache,
    base: dict,
    engine: Recognizer,
    count: int,
    width: int,
    *,
    topic_events: TopicEvents = (),
) -> Transcript:
    audio_path = cache.lookup("audio")
    vod = cache.identity["vodId"]
    duration = cache.identity["durationSeconds"]
    meta = base.get("analysis", {})
    if (
        not audio_path
        or base.get("vodId") != vod
        or base.get("durationSeconds") != duration
        or meta.get("schemaVersion") != 2
        or meta.get("inputSha256", {}).get("audio") != cache.verified_hashes["audio"]
    ):
        raise ValueError("Missing or stale verified ASR input")
    # Only reserve the additional feature array when the checksum actually misses.
    cache.require(4 * MIB)

    def regenerate():
        cache.require(signal_bytes(AUDIO_FIELDS, duration) + 4 * MIB)
        return extract_audio(audio_path, duration)

    values, _, source_hash = observations(
        audio_path,
        "audio",
        AUDIO_FIELDS,
        duration,
        vod,
        0,
        cache.path / "features",
        cache.verified_hashes,
        regenerate,
    )
    audio = score_audio(values)
    # Also supply the optional acoustic pass with the same validated clock,
    # features and input path. None of these objects go into the result JSON.
    for field in ("db", "peak", "swing", "pulse"):
        audio[field] = values[field]
    spans = candidates(base["momentCandidates"], audio, count, width, topic_events=topic_events)
    if not spans:
        return Transcript(
            [],
            {
                "selected": 0,
                "cacheHits": 0,
                "recognizedSeconds": 0,
                "selectedSeconds": 0,
                "completed": 0,
                "failed": 0,
            },
            audio["speech"],
            audio_path,
            audio,
        )
    directory = cache.path / "asr"
    directory.mkdir(mode=0o700, exist_ok=True)
    ready = {}
    jobs = []
    for span in spans:
        key = _checksum(
            {
                "source": source_hash,
                "model": engine.model_hash,
                "engine": engine.version,
                "runtime": engine.runtime,
                "sanitizer": SANITIZER_VERSION,
                **({"extractor": "adts-1"} if _sparse(audio_path, duration) else {}),
                "language": "ja",
                "start": span.start,
                "end": span.end,
            }
        )
        path = directory / (key + ".json")
        result = _load(path, key)
        if result is not None:
            ready[span] = result
        else:
            jobs.append((span, key, path, cache.scratch / (str(span.start) + ".wav")))
    hits = len(ready)
    extraction = "cache"
    if jobs:
        required = sum((span.end - span.start) * 32000 + 512 * 1024 for span, _, _, _ in jobs) + 4 * MIB
        cache.require(required)
        extraction = cut_waves(audio_path, duration, [(s, wav) for s, _, _, wav in jobs])
    status = {
        "selected": len(spans),
        "cacheHits": hits,
        "extraction": extraction,
        "completed": hits,
        "failed": 0,
        "selectedSeconds": sum(x.end - x.start for x in spans),
        "recognizedSeconds": 0,
    }
    progress = cache.path / "asr-progress.json"
    write_json(progress, status)
    for span, key, path, wav in jobs:
        try:
            items = engine.recognize(wav, span.end - span.start)
            withheld = isinstance(items, WithheldWindow)
            body = {
                "key": key,
                "withheld": withheld,
                "segments": [] if withheld else [asdict(x) for x in items],
            }
            write_json(path, {"payload": body, "hash": _checksum(body)})
            ready[span] = items
            status["completed"] += 1
            status["recognizedSeconds"] += span.end - span.start
        except (TypeError, ValueError, subprocess.SubprocessError, OSError):
            status["failed"] += 1
        write_json(progress, status)
    if status["failed"]:
        raise RuntimeError("ASR failed, completed windows retained")
    output = []
    withheld_spans = [s for s in spans if isinstance(ready[s], WithheldWindow)]
    for span in spans:
        if isinstance(ready[span], WithheldWindow):
            continue
        for item in dict.fromkeys(ready[span]):
            start, end = span.start + item.start, span.start + item.end
            if not span.start <= start < end <= span.end:
                continue
            if any(start < other.end and other.start < end for other in withheld_spans):
                continue
            gate = audio["speech"][int(start) : math.ceil(end)]
            if not len(gate) or np.max(gate) < 0.29 or np.mean(gate) < 0.14:
                continue
            text = safe_text(item.text)
            if text:
                output.append(
                    {
                        "start": round(start, 3),
                        "end": round(end, 3),
                        "text": text,
                        "center": span.center,
                        "origin": span.reason,
                    }
                )
    output.sort(key=lambda row: row["start"])
    return Transcript(output, status, audio["speech"], audio_path, audio)
