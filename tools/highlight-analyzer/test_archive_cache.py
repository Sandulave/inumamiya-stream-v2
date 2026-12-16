"""Optional page-cache hints must never change the media or its checksum."""

import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from archive_cache import (
    LONG_AUDIO,
    MARKER,
    digest,
    large_private_audio,
    owned,
    release_read_pages,
)


class AudioCacheHintTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.entry = self.root / "123"
        self.entry.mkdir()
        self.marker = self.entry / MARKER
        self.marker.write_bytes(b"123")
        self.path = self.entry / LONG_AUDIO
        self.data = bytes(range(256)) * 515
        self.path.write_bytes(self.data)
        self.enterContext(patch("archive_cache.MIB", 1024))
        self.advise = self.enterContext(patch.object(os, "posix_fadvise", create=True))
        self.flag = self.enterContext(patch.object(os, "POSIX_FADV_DONTNEED", 4, create=True))

    def test_reclaim_only_large_adts_of_an_owned_entry(self):
        self.assertTrue(large_private_audio(self.path))
        for name in ("audio.m4a", "model.aac", "voice.wav"):
            other = self.entry / name
            other.write_bytes(self.data)
            self.assertFalse(large_private_audio(other))
        pending = self.entry / "audio.partial.aac"
        pending.write_bytes(self.data)
        self.assertTrue(large_private_audio(pending))
        pending.write_bytes(self.data[: 128 * 1024 - 1])
        self.assertFalse(large_private_audio(pending))
        self.marker.write_bytes(b"124")
        self.assertFalse(large_private_audio(self.path))
        self.marker.write_bytes(b"123" * 100)
        with patch.object(Path, "read_bytes", side_effect=AssertionError("invalid length")):
            self.assertFalse(owned(self.entry))
        self.marker.unlink()
        self.assertFalse(large_private_audio(self.path))

    def test_do_not_reclaim_pages_of_another_file_or_shared_inode(self):
        other = self.root / "outside"
        self.path.rename(other)
        try:
            self.path.hardlink_to(other)
        except OSError:
            self.skipTest("Hard links unavailable")
        self.assertFalse(large_private_audio(self.path))
        self.assertEqual(digest(self.path), hashlib.sha256(self.data).hexdigest())
        self.advise.assert_not_called()

    def test_symbolic_link_does_not_count_as_private_audio(self):
        other = self.root / "outside"
        self.path.rename(other)
        try:
            self.path.symlink_to(other)
        except OSError:
            self.skipTest("Symlinks unavailable")
        self.assertFalse(large_private_audio(self.path))

    def test_offsets_use_only_complete_blocks_and_do_not_move_the_reader(self):
        step = 16 * 1024
        with self.path.open("rb") as source:
            source.seek(step - 1)
            self.assertEqual(release_read_pages(source, 0), 0)
            self.advise.assert_not_called()
            source.seek(3 * step + 7)
            self.assertEqual(release_read_pages(source, step), 3 * step)
            self.advise.assert_called_once_with(source.fileno(), step, 2 * step, self.flag)
            self.assertEqual(source.tell(), 3 * step + 7)

    def test_exact_sha_on_supported_and_unsupported_filesystems(self):
        expected = hashlib.sha256(self.data).hexdigest()
        for error in (None, OSError("not supported")):
            self.advise.reset_mock()
            self.advise.side_effect = error
            self.assertEqual(digest(self.path), expected)
            self.assertEqual(self.advise.call_count, 8)
            self.assertEqual(self.path.read_bytes(), self.data)
            self.assertEqual(
                [call.args[1:3] for call in self.advise.call_args_list],
                [(i * 16384, 16384) for i in range(8)],
            )
