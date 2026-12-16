"""Commit complete groups of AAC frames without keeping a second TS copy."""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Sequence
from pathlib import Path
from typing import BinaryIO

from archive_cache import read_json, write_json


def _metadata_digest(values: dict) -> str:
    encoded = json.dumps(values, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


class AudioCheckpoint:
    """The manifest describes a durable prefix. Uncommitted bytes are never reused."""

    def __init__(self, data: Path, identity: dict, end_times: Sequence[float], byte_limit: int):
        self.data = data
        self.manifest = data.with_suffix(".progress.json")
        self.identity = identity
        self.end_times = end_times
        self.hasher = hashlib.sha256()
        self.segments = 0
        self.size = 0
        self.transferred = 0
        self.seconds = 0.0
        if not data.exists():
            self.manifest.unlink(missing_ok=True)
            return

        saved = read_json(self.manifest)
        # The AAC digest alone cannot catch a damaged cursor. Also check the
        # position against the playlist for older records without a checksum.
        metadata_digest = saved.pop("metadataSha256", None)
        n, size = saved.get("segments"), saved.get("bytes")
        transferred, seconds = saved.get("tsBytes"), saved.get("seconds")
        with data.open("r+b") as stream:
            if (
                saved.get("identity") == identity
                and (metadata_digest is None or metadata_digest == _metadata_digest(saved))
                and type(size) is int and 0 < size <= data.stat().st_size
                and type(transferred) is int and size <= transferred <= byte_limit
                and self._valid_position(n, seconds)
            ):
                self._hash(stream, size)
                if self.hasher.hexdigest() == saved.get("sha256"):
                    self.segments, self.size = n, size
                    self.transferred, self.seconds = transferred, seconds
            # A crash may leave output beyond the most recent atomic manifest.
            stream.truncate(self.size)
        if not self.size:
            self.hasher = hashlib.sha256()
            self.manifest.unlink(missing_ok=True)

    def _valid_position(self, end: int, seconds: float) -> bool:
        if type(end) is not int or not 0 < end <= len(self.end_times):
            return False
        expected = self.end_times[end - 1]
        if type(seconds) not in (int, float) or not 0 < seconds <= expected + 1.1:
            return False
        if end == len(self.end_times) and abs(seconds - self.identity["durationSeconds"]) > 1.2:
            return False
        return abs(seconds - expected) <= 1.1

    def _hash(self, stream: BinaryIO, length: int) -> None:
        while length:
            chunk = stream.read(min(length, 1024 ** 2))
            if not chunk:
                raise OSError("Unexpected EOF in audio checkpoint")
            self.hasher.update(chunk)
            length -= len(chunk)

    def commit(self, end: int, duration: float, transferred: int) -> None:
        if end <= self.segments or duration <= 0 or not self._valid_position(end, self.seconds + duration):
            raise ValueError("Invalid timing for compressed audio checkpoint")
        size = self.data.stat().st_size
        if size <= self.size or size - self.size > transferred:
            raise ValueError("Invalid size for compressed audio checkpoint")
        with self.data.open("r+b") as stream:
            os.fsync(stream.fileno())
            stream.seek(self.size)
            self._hash(stream, size - self.size)
        self.size = size
        self.segments = end
        self.seconds += duration
        self.transferred += transferred
        record = {
            "identity": self.identity, "segments": end, "bytes": size,
            "tsBytes": self.transferred, "seconds": self.seconds, "sha256": self.hasher.hexdigest(),
        }
        write_json(self.manifest, {**record, "metadataSha256": _metadata_digest(record)})
