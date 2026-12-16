"""Integration at the cache boundary, with no Twitch or R2 traffic."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from archive_cache import (
    MARKER,
    MIB,
    ArchiveCache,
    CacheBusy,
    Limits,
    cache_lock,
    prune,
)
from archive_pipeline import (
    ChatDownloadError,
    DownloadError,
    acquire,
    exit_reason,
    fetch_chat,
    prepare,
    thumbnails,
)
from audio_analysis import AudioAnalysisError, AudioToolError
from media_fetch import AudioUnavailableError, LiveArchiveError, MediaError

LIMITS = Limits(3, 256 * MIB, 1, 128 * MIB, 16 * MIB, 1 * MIB)


def fake_chat(vod, duration, path, limit):
    path.parent.mkdir(exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "video": {
                    "id": vod,
                    "length": duration,
                    "start": 0,
                    "end": duration,
                    "chapters": [{"startMilliseconds": 0, "description": "chapter"}],
                },
                "comments": [],
            }
        ),
        encoding="utf-8",
    )
    return {"messageCount": 0}


def fake_audio(path):
    path.write_bytes(b"complete")
    return {"method": "fixture"}


class ArchivePipelineTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = ArchiveCache(self.root, "123", 30, LIMITS)
        self.client = self.enterContext(patch("archive_pipeline.media_client")).return_value
        self.audio = self.client.download_audio
        self.audio.side_effect = fake_audio
        self.chat = self.enterContext(patch("archive_pipeline.fetch_chat", side_effect=fake_chat))
        self.enterContext(patch.dict(os.environ, {"HIGHLIGHT_FETCH_WORKERS": "1"}))

    def test_bounded_failure_reasons_ignore_external_error_messages(self):
        from archive_cache import CapacityError
        from media_fetch import AcquisitionTimeout, _RequestRefused

        for err, code in [
            (InterruptedError(), 20),
            (MemoryError(), 21),
            (CapacityError(), 22),
            (AcquisitionTimeout(), 23),
            (_RequestRefused(403), 24),
            (_RequestRefused(429), 25),
            (ChatDownloadError(), 26),
            (LiveArchiveError(), 27),
            (MediaError(), 28),
            (AudioToolError(), 29),
            (AudioAnalysisError(), 30),
            (CacheBusy(), 31),
            (RuntimeError("403 confidential detail"), 1),
        ]:
            self.assertEqual(exit_reason(err), code)
        p = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).with_name("archive_pipeline.py")),
                "prepare",
                "--cache-root",
                str(self.root),
                "--vod-id",
                "123",
                "--duration-seconds",
                "30",
                "--offline",
            ],
            capture_output=True,
            check=False,
            timeout=20,
        )
        self.assertEqual(p.returncode, 30)
        self.assertEqual(p.stderr.strip(), b"[VOD] pipeline exit 30")
        self.assertNotIn(str(self.root).encode(), p.stdout + p.stderr)

    def test_reserve_counts_all_signal_arrays_before_download(self):
        from audio_features import AUDIO_FIELDS
        from chat_features import CHAT_FIELDS

        duration = 48 * 3600
        cache = ArchiveCache(self.root, "737", duration, LIMITS)
        with patch.object(cache, "budget", return_value=1) as budget, self.assertRaises(RuntimeError):
            acquire(cache, "auto", False)
        self.assertGreaterEqual(
            budget.call_args[0][0],
            LIMITS.audio_bytes
            + LIMITS.chat_bytes
            + 16 * MIB
            + duration * 4 * (len(AUDIO_FIELDS) + len(CHAT_FIELDS)),
        )
        self.audio.assert_not_called()
        self.chat.assert_not_called()

    def test_reuse_and_independent_invalidation(self):
        paths, _ = acquire(self.cache, "auto", False)
        paths["audio"].write_bytes(b"replaced")  # same length, different digest
        with self.assertRaises(DownloadError):
            acquire(self.cache, "auto", True)
        _, report = acquire(self.cache, "auto", False)
        self.assertEqual(self.audio.call_count, 2)
        self.assertTrue(report["chat"]["cacheHit"])
        self.assertEqual(self.chat.call_count, 1)
        (self.cache.path / "chat.receipt.json").write_text("{")
        acquire(self.cache, "auto", False)
        self.assertEqual(self.chat.call_count, 2)
        self.assertEqual(self.audio.call_count, 2)
        longer = ArchiveCache(self.root, "123", 120, LIMITS)
        self.assertIsNone(longer.lookup("chat"))
        self.assertIsNone(longer.lookup("audio"))

    def test_interrupted_chat_leaves_verified_audio(self):
        def fail(vod, duration, path, limit):
            path.parent.mkdir(exist_ok=True)
            path.write_text("{}")
            raise DownloadError("interrupted")

        self.chat.side_effect = fail
        with self.assertRaises(DownloadError):
            prepare(self.cache, "auto", False, {})
        progress = json.loads((self.cache.path / "progress.json").read_bytes())
        self.assertEqual(progress["failedAt"], "acquiring")
        self.assertIsNone(self.cache.lookup("chat"))
        self.assertIsNotNone(self.cache.lookup("audio"))
        self.chat.side_effect = fake_chat
        restarted = ArchiveCache(self.root, "123", 30, LIMITS)
        acquire(restarted, "auto", False)
        self.assertEqual(self.audio.call_count, 1)
        self.assertEqual(self.chat.call_count, 2)

    def test_explicit_partial_after_repeated_chat_outage(self):
        self.chat.side_effect = DownloadError("unavailable")
        paths, report = acquire(self.cache, "auto", False, allow_missing_chat=True)
        self.assertTrue(paths["audio"].is_file())
        self.assertIsNone(paths["chat"])
        self.assertEqual(report["chat"]["status"], "chat-unavailable")
        self.assertFalse((self.cache.path / "chat.receipt.json").exists())
        with self.assertRaises(DownloadError):
            acquire(self.cache, "chat", False, allow_missing_chat=True)
        self.cache.invalidate("audio")
        self.audio.side_effect = AudioUnavailableError("no format")
        with self.assertRaises(DownloadError):
            acquire(self.cache, "auto", False, allow_missing_chat=True)

    def test_parallel_failure_preserves_completed_sibling(self):
        self.audio.side_effect = MediaError("segment failed")
        with patch.dict(os.environ, {"HIGHLIGHT_FETCH_WORKERS": "2"}), self.assertRaises(MediaError):
            acquire(self.cache, "auto", False)
        self.assertIsNone(self.cache.lookup("audio"))
        self.assertIsNotNone(self.cache.lookup("chat"))

    def test_live_or_deleted_is_fatal(self):
        for error in [LiveArchiveError("live"), MediaError("404")]:
            self.audio.side_effect = error
            with self.assertRaises(MediaError):
                acquire(self.cache, "auto", False)
            self.chat.assert_not_called()

    def test_missing_audio_valid_empty_chat_and_offline_replay(self):
        self.audio.side_effect = AudioUnavailableError("no audio")
        with patch("builtins.print"):
            prepare(self.cache, "auto", False, {"streamId": "55", "createdAt": "2026-12-01T00:00:00Z"})
            prepare(self.cache, "chat", True, {"streamId": None, "createdAt": None})
        progress = json.loads((self.cache.path / "progress.json").read_bytes())
        self.assertEqual(progress["streamId"], "55")
        self.assertEqual(progress["createdAt"], "2026-12-01T00:00:00Z")
        self.assertIn("merge_window_seconds", progress["settings"])
        for name in ("highlights", "chapters"):
            contents = (self.cache.output / (name + ".json")).read_bytes()
            self.assertEqual(progress[name + "Sha256"], hashlib.sha256(contents).hexdigest())
        result = json.loads((self.cache.output / "highlights.json").read_bytes())
        sources = result["analysis"]["sources"]
        self.assertEqual(sources["audio"]["status"], "missing")
        self.assertEqual(sources["chat"], {"status": "available", "messageCount": 0, "cacheHit": True})
        self.assertEqual(result["momentCandidates"], [])
        self.assertEqual(len(result["visualizationTimeline"]["points"]), 30)
        self.assertEqual(
            json.loads((self.cache.output / "chapters.json").read_bytes())["nodes"][0]["description"],
            "chapter",
        )
        self.chat.assert_called_once()
        self.audio.assert_called_once()

    def test_late_comment_is_retained_and_counted_separately_on_fresh_and_cached_runs(self):
        def download(vod, duration, path, limit):
            fake_chat(vod, duration, path, limit)
            content = json.loads(path.read_bytes())
            content["comments"] = [{"content_offset_seconds": t} for t in [1, duration, duration + 2]]
            path.write_text(json.dumps(content), encoding="utf-8")
            return {"messageCount": 3}

        self.chat.side_effect = download
        with patch("builtins.print"):
            for offline in (False, True):
                prepare(self.cache, "chat", offline, {})
                state = json.loads((self.cache.path / "progress.json").read_bytes())
                self.assertEqual(state["inputs"]["chat"]["messageCount"], 3)
                self.assertEqual(state["inputs"]["chat"]["excludedMessageCount"], 2)
                self.assertEqual(state["analysis"]["sources"]["chat"]["messageCount"], 1)
                self.assertEqual(len(json.loads((self.cache.path / "chat.json").read_bytes())["comments"]), 3)

    def test_corruption_invalidates_only_audio_but_tool_outage_retains_it(self):
        with (
            patch("analyze.run_analysis", side_effect=AudioToolError("missing")),
            self.assertRaises(AudioToolError),
        ):
            prepare(self.cache, "auto", False, {})
        self.assertIsNotNone(self.cache.lookup("audio"))
        with (
            patch("analyze.run_analysis", side_effect=AudioAnalysisError("truncated")),
            self.assertRaises(AudioAnalysisError),
        ):
            prepare(self.cache, "auto", False, {})
        self.assertIsNone(self.cache.lookup("audio"))
        self.assertIsNotNone(self.cache.lookup("chat"))
        self.audio.assert_called_once()

    def test_no_space_or_too_many_samples_aborts_before_transfer(self):
        with patch.dict(os.environ, {"HIGHLIGHT_MAX_SAMPLES": "2"}), self.assertRaises(ValueError):
            prepare(self.cache, "auto", False, {})
        self.cache.limits = Limits(3, MIB, MIB, MIB, MIB, MIB)
        with self.assertRaises(RuntimeError):
            acquire(self.cache, "auto", False)
        self.audio.assert_not_called()
        self.chat.assert_not_called()

    def test_prune_only_marked_entries_preserves_unrelated_files(self):
        unmanaged = self.root / "999"
        unmanaged.mkdir()
        (unmanaged / "notes.txt").write_text("do not remove")
        with self.assertRaises(RuntimeError):
            ArchiveCache(self.root, "999", 10, LIMITS)
        with self.assertRaises(ValueError):
            ArchiveCache(self.root, "../outside", 10, LIMITS)
        os.utime(self.cache.path / MARKER, (0, 0))
        current = ArchiveCache(self.root, "456", 30, LIMITS)
        prune(self.root, LIMITS)
        self.assertFalse(self.cache.path.exists())
        self.assertTrue(current.path.exists())
        self.assertEqual((unmanaged / "notes.txt").read_text(), "do not remove")

    def test_prune_lru(self):
        (self.cache.path / "payload").write_bytes(b"a" * 100)
        os.utime(self.cache.path / MARKER, (100, 100))
        current = ArchiveCache(self.root, "456", 30, LIMITS)
        prune(self.root, Limits(3, 50, 1, 10, 10, 10), keep=current.path)
        self.assertFalse(self.cache.path.exists())
        self.assertTrue(current.path.exists())

    def test_child_crash_releases_lock_and_partial_not_used(self):
        script = """
import os,sys
from archive_cache import ArchiveCache, Limits, cache_lock
from pathlib import Path
root=Path(sys.argv[1])
with cache_lock(root):
    cache=ArchiveCache(root,'123',30,Limits.from_env())
    (cache.scratch/'download.m4a').write_bytes(b'partial')
    print('ready',flush=True)
    sys.stdin.read(1)
    # Simulate a crash without leaving the context manager. On Windows a venv
    # python.exe may be a redirector, so killing the launcher leaves the owner alive.
    os._exit(42)
"""
        with subprocess.Popen(
            [sys.executable, "-c", script, str(self.root)],
            cwd=Path(__file__).parent,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as child:
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                competing = subprocess.run(
                    [
                        sys.executable,
                        str(Path(__file__).with_name("archive_pipeline.py")),
                        "prune",
                        "--cache-root",
                        str(self.root),
                    ],
                    capture_output=True,
                    check=False,
                    timeout=15,
                )
                self.assertEqual(competing.returncode, 31)
                with self.assertRaises(CacheBusy), cache_lock(self.root):
                    self.fail("duplicate lock")
            finally:
                child.communicate("x", timeout=10)
                self.assertEqual(child.returncode, 42)
        with cache_lock(self.root):
            cache = ArchiveCache(self.root, "123", 30, LIMITS)
            self.assertIsNone(cache.lookup("audio"))
            self.assertFalse((cache.scratch / "download.m4a").exists())

    def test_reuses_complete_webp_only(self):
        def images(times, directory):
            for t in times:
                (directory / f"{t}.webp").write_bytes(b"RIFF\x0c\x00\x00\x00WEBP12345678")
            return {"generated": times, "failed": [], "bytesTransferred": 100}

        self.client.thumbnails.side_effect = images
        with patch("builtins.print"):
            thumbnails(self.cache, [3, 4, 3])
            (self.cache.path / "thumbnails" / "4.webp").write_bytes(b"RIFF")
            thumbnails(self.cache, [3, 4])
            thumbnails(self.cache, [3, 4])
        self.assertEqual([c.args[0] for c in self.client.thumbnails.call_args_list], [[3, 4], [4]])

    def test_chat_retries_nonzero_exit_and_checks_metadata(self):
        destination = self.cache.scratch / "chat" / "download.json"
        with (
            patch("archive_pipeline.subprocess.Popen") as popen,
            patch("archive_pipeline.time.sleep"),
            patch.dict(os.environ, {"HIGHLIGHT_RETRIES": "1"}),
        ):
            proc = popen.return_value.__enter__.return_value
            proc.poll.return_value = 1
            proc.returncode = 1
            with self.assertRaises(DownloadError):
                fetch_chat("123", 30, destination, MIB)
            self.assertEqual(popen.call_count, 2)
            proc.returncode = 0
            proc.poll.side_effect = lambda: fake_chat("123", 30, destination, MIB) and 0
            self.assertEqual(fetch_chat("123", 30, destination, MIB)["messageCount"], 0)


if __name__ == "__main__":
    unittest.main()
