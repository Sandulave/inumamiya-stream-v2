"""Private, bounded VOD cache. Never walk or prune the worker's legacy temp tree."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import shutil
import stat
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

MIB = 1024**2
MARKER = ".highlight-cache-v2"
FILES = {"audio": "audio.m4a", "chat": "chat.json"}
LONG_AUDIO = "audio.aac"
SCHEMA = 1


class StaleBase(RuntimeError):
    """The published analysis no longer matches the private cache."""


class CacheBusy(RuntimeError):
    """Another process is still working on a cache entry."""


class CapacityError(RuntimeError):
    """An operation would exceed the configured disk limits."""


def setting(name: str, default: int, low: int, high: int) -> int:
    value = int(os.getenv(f"HIGHLIGHT_{name}", default))
    if not low <= value <= high:
        raise ValueError(f"HIGHLIGHT_{name} must be between {low} and {high}")
    return value


@dataclass(frozen=True)
class Limits:
    ttl_days: int
    cache_bytes: int
    free_bytes: int
    audio_bytes: int
    chat_bytes: int
    thumbnail_bytes: int

    @classmethod
    def from_env(cls) -> Limits:
        return cls(
            setting("CACHE_DAYS", 7, 1, 90),
            setting("CACHE_MIB", 4096, 64, 102400) * MIB,
            setting("MIN_FREE_MIB", 1024, 32, 102400) * MIB,
            setting("AUDIO_MIB", 2048, 1, 8192) * MIB,
            setting("CHAT_MIB", 64, 1, 1024) * MIB,
            setting("THUMBNAIL_MIB", 64, 1, 1024) * MIB,
        )


def write_json(path: Path, value: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as out:
        json.dump(value, out, ensure_ascii=False, allow_nan=False)
        out.flush()
        os.fsync(out.fileno())
    tmp.replace(path)


def read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def large_private_audio(path: Path) -> bool:
    # This is only a cache hint for single-owner, remuxed ADTS. Never evict
    # pages belonging to a model, an external source or an unrelated service.
    if not (
        hasattr(os, "posix_fadvise")
        and hasattr(os, "POSIX_FADV_DONTNEED")
        and path.name in {LONG_AUDIO, "audio.partial.aac"}
        and owned(path.parent)
    ):
        return False
    info = path.lstat()
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size >= 128 * MIB


def release_read_pages(source, released: int) -> int:
    """Suggest reclaiming only complete 16 MiB blocks already read. Never required for correctness."""
    stride = 16 * MIB
    end = released
    try:
        end = source.tell() // stride * stride
        if end > released:
            os.posix_fadvise(source.fileno(), released, end - released, os.POSIX_FADV_DONTNEED)
            return end
    except OSError:
        # Unsupported mounts should not pay one failed syscall per subsequent read.
        return end
    return released


def digest(path: Path) -> str:
    with path.open("rb") as source:
        if not large_private_audio(path):
            return hashlib.file_digest(source, "sha256").hexdigest()
        hasher = hashlib.sha256()
        released = 0
        while block := source.read(MIB):
            hasher.update(block)
            released = release_read_pages(source, released)
        return hasher.hexdigest()


def linked(path: Path) -> bool:
    # Python 3.11 on Windows also needs to exclude directory junctions.
    return path.is_symlink() or bool(
        getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def size_of(directory: Path) -> int:
    total = 0
    for entry in directory.iterdir():
        try:
            if linked(entry):
                raise RuntimeError("Refusing links in the private VOD cache")
            total += size_of(entry) if entry.is_dir() else entry.stat().st_size
        except FileNotFoundError:
            continue  # The CLI can remove temporary files while size is sampled.
    return total


@contextmanager
def cache_lock(root: Path):
    # Held even when a parent Node process dies. OS releases it on Python exit.
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if linked(root):
        raise RuntimeError("Refusing a linked cache root")
    with (root / ".lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EACCES):
                raise CacheBusy("Another process is using the archive cache") from exc
            raise
        yield


def owned(directory: Path) -> bool:
    return (
        re.fullmatch(r"[0-9]+", directory.name) is not None
        and directory.is_dir()
        and not linked(directory)
        and (directory / MARKER).is_file()
        and not linked(directory / MARKER)
        and (directory / MARKER).stat().st_size == len(directory.name)
        and (directory / MARKER).read_bytes() == directory.name.encode("ascii")
    )


def prune(root: Path, limits: Limits, keep: Path | None = None, reserve: int = 0) -> int:
    """Expire whole entries and make room before downloads. Caller holds cache_lock."""
    entries = []
    total = 0
    for entry in root.iterdir():
        if not owned(entry):
            continue
        size = size_of(entry)
        total += size
        if entry != keep:
            entries.append(((entry / MARKER).stat().st_mtime, entry, size))
    cutoff = time.time() - limits.ttl_days * 86400
    for modified, entry, size in sorted(entries):
        if (
            modified >= cutoff
            and total + reserve <= limits.cache_bytes
            and (shutil.disk_usage(root).free >= limits.free_bytes + reserve)
        ):
            break
        if owned(entry) and entry.resolve().parent == root.resolve():
            shutil.rmtree(entry)
            total -= size
    return total


class ArchiveCache:
    """Independent completion receipts commit only fully downloaded, verified inputs."""

    def __init__(self, root: Path, vod_id: str, duration: int, limits: Limits):
        if not re.fullmatch(r"[0-9]+", vod_id) or duration <= 0:
            raise ValueError("Invalid VOD id/duration")
        self.root = root
        self.limits = limits
        self.path = root / vod_id
        self.verified_hashes: dict[str, str] = {}
        self.identity = {"schema": SCHEMA, "vodId": vod_id, "durationSeconds": duration}
        self.partial_audio = self.path / "audio.partial.aac"
        if self.path.exists():
            if not owned(self.path):
                raise RuntimeError("Refusing to use an unmanaged VOD directory")
            size_of(self.path)
            (self.path / MARKER).touch()
        else:
            self.path.mkdir(mode=0o700)
            (self.path / MARKER).write_bytes(vod_id.encode("ascii"))
        self.scratch = self.path / "work"
        if self.scratch.exists():
            shutil.rmtree(self.scratch)
        self.scratch.mkdir(mode=0o700)
        self.output = self.path / "result"

    def budget(self, reserve: int = 0) -> int:
        if reserve + size_of(self.path) > self.limits.cache_bytes:
            raise CapacityError("VOD exceeds cache budget")
        used = prune(self.root, self.limits, keep=self.path, reserve=reserve)
        return min(self.limits.cache_bytes - used, shutil.disk_usage(self.path).free - self.limits.free_bytes)

    def require(self, reserve: int) -> None:
        if self.budget(reserve) < reserve:
            raise CapacityError("Insufficient private cache space or disk reserve")

    def lookup(self, signal: str) -> Path | None:
        receipt = read_json(self.path / f"{signal}.receipt.json")
        # Only fixed, local names may be selected by a persisted receipt.
        long_audio = signal == "audio" and receipt.get("file") == LONG_AUDIO
        path = self.path / (LONG_AUDIO if long_audio else FILES[signal])
        if (
            all(receipt.get(k) == v for k, v in self.identity.items())
            and path.is_file()
            and path.stat().st_size == receipt.get("bytes", 0) > 0
            and receipt.get("sha256") == digest(path)
        ):
            self.verified_hashes[signal] = receipt["sha256"]
            return path
        return None

    def invalidate(self, signal: str) -> None:
        self.verified_hashes.pop(signal, None)
        (self.path / f"{signal}.receipt.json").unlink(missing_ok=True)
        (self.path / FILES[signal]).unlink(missing_ok=True)
        if signal == "audio":
            (self.path / LONG_AUDIO).unlink(missing_ok=True)

    def store(self, signal: str, pending: Path, details: dict) -> Path:
        long_audio = signal == "audio" and pending == self.partial_audio
        destination = self.path / (LONG_AUDIO if long_audio else FILES[signal])
        receipt = {
            **self.identity,
            "fetchedAt": time.time(),
            "bytes": pending.stat().st_size,
            "file": destination.name,
            "sha256": digest(pending),
            "details": details,
        }
        if receipt["bytes"] <= 0:
            raise ValueError("Empty input")
        pending.replace(destination)
        write_json(self.path / f"{signal}.receipt.json", receipt)
        if long_audio:
            self.partial_audio.with_suffix(".progress.json").unlink(missing_ok=True)
        self.verified_hashes[signal] = receipt["sha256"]
        return destination
