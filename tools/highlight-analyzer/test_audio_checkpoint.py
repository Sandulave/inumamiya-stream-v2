"""Checkpoint recovery and real FFmpeg round trips. No external downloads."""

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from archive_cache import MIB, ArchiveCache, Limits
from archive_pipeline import acquire
from audio_checkpoint import AudioCheckpoint
from media_fetch import MediaError, TwitchMedia, _Transfer

LIMITS = Limits(7, 128 * MIB, 0, 110 * MIB, 1 * MIB, MIB)
PLAYLIST = b"#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts\n#EXT-X-ENDLIST\n"
ORIGIN = "https://example.ttvnw.net/123/audio_only/"


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.partial = self.root / "audio.partial.aac"
        self.identity = {"vodId": "123", "durationSeconds": 20, "playlistSha256": "abc"}

    def test_rejects_modified_counters_even_when_audio_hash_still_matches(self):
        for field, value in [("tsBytes", 11), ("seconds", 10.01), ("segments", 2)]:
            with self.subTest(field):
                state = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
                self.partial.write_bytes(b"good")
                state.commit(1, 10, 10)
                record = json.loads(state.manifest.read_bytes())
                record[field] = value
                state.manifest.write_text(json.dumps(record))
                resumed = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
                self.assertEqual(resumed.segments, 0)
                self.assertEqual(self.partial.stat().st_size, 0)

    def test_older_cursor_must_match_the_end_of_its_segment(self):
        state = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
        self.partial.write_bytes(b"good")
        state.commit(1, 10, 10)
        record = json.loads(state.manifest.read_bytes())
        record.pop("metadataSha256")
        state.manifest.write_text(json.dumps(record))
        self.assertEqual(AudioCheckpoint(self.partial, self.identity, (10, 20), 100).segments, 1)
        record["segments"] = 2
        state.manifest.write_text(json.dumps(record))
        self.assertEqual(AudioCheckpoint(self.partial, self.identity, (10, 20), 100).segments, 0)

    def test_bad_final_time_keeps_last_valid_prefix_for_retry(self):
        state = AudioCheckpoint(self.partial, self.identity, (10, 20.9), 100)
        self.partial.write_bytes(b"good")
        state.commit(1, 10, 10)
        self.partial.write_bytes(b"goodextra")
        with self.assertRaisesRegex(ValueError, "timing"):
            state.commit(2, 11.3, 10)
        resumed = AudioCheckpoint(self.partial, self.identity, (10, 20.9), 100)
        self.assertEqual(resumed.segments, 1)
        self.assertEqual(self.partial.read_bytes(), b"good")

    def test_verified_prefix_survives_uncommitted_tail(self):
        state = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
        self.partial.write_bytes(b"good")
        state.commit(1, 10, 10)
        self.partial.write_bytes(b"goodbroken")
        resumed = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
        self.assertEqual(self.partial.read_bytes(), b"good")
        self.assertEqual((resumed.segments, resumed.seconds, resumed.transferred), (1, 10, 10))
        self.partial.write_bytes(b"goodnew")
        resumed.commit(2, 10, 15)
        self.assertEqual(AudioCheckpoint(self.partial, self.identity, (10, 20), 100).segments, 2)

    def test_rejects_corrupt_or_foreign_prefix(self):
        for failure in ("token", "content", "short", "manifest", "budget"):
            with self.subTest(failure):
                state = AudioCheckpoint(self.partial, self.identity, (10, 20), 100)
                self.partial.write_bytes(b"good")
                state.commit(1, 10, 10)
                identity = self.identity
                if failure == "token":
                    identity = {**self.identity, "playlistSha256": "different"}
                if failure == "content":
                    self.partial.write_bytes(b"oops")
                if failure == "short":
                    self.partial.write_bytes(b"goo")
                if failure == "manifest":
                    state.manifest.write_bytes(b"{")
                result = AudioCheckpoint(self.partial, identity, (10, 20), 5 if failure == "budget" else 100)
                self.assertEqual(result.segments, 0)
                self.assertEqual(self.partial.stat().st_size, 0)

    def test_switches_to_adts_and_reuses_only_a_completed_receipt(self):
        cache = ArchiveCache(self.root, "123", 3600, LIMITS)
        cache.partial_audio.write_bytes(b"partial")
        self.assertIsNone(cache.lookup("audio"))
        with patch("archive_pipeline.media_client") as client:
            def download(path):
                self.assertEqual(path, cache.partial_audio)
                path.write_bytes(b"finished")
                return {"container": "adts", "resumedSegments": 1}
            client.return_value.download_resumable_audio.side_effect = download
            paths, _ = acquire(cache, "audio", False)
            self.assertEqual(paths["audio"].name, "audio.aac")
            self.assertFalse(cache.partial_audio.exists())
            offline, report = acquire(ArchiveCache(self.root, "123", 3600, LIMITS), "audio", True)
            self.assertTrue(report["audio"]["cacheHit"])
            self.assertEqual(offline["audio"].read_bytes(), b"finished")
            client.return_value.download_audio.assert_not_called()
            client.return_value.download_resumable_audio.assert_called_once()

    def test_corrupt_cursor_does_not_block_future_acquisition(self):
        media = TwitchMedia("123", 20)
        media._formats = [{"url": ORIGIN + "index.m3u8", "vcodec": "none"}]

        def remux(transfer, segments, destination, *, append_aac):
            with destination.open("ab") as stream:
                stream.write(bytes([int(segments[0].start)]))
            transfer.bytes_read += 10
            return 10.0

        with patch.object(_Transfer, "get", return_value=PLAYLIST), patch.object(media, "_remux", side_effect=remux):
            media.download_resumable_audio(self.partial, 10)
            manifest = self.partial.with_suffix(".progress.json")
            data = json.loads(manifest.read_bytes())
            data["segments"] = 1
            manifest.write_text(json.dumps(data))
            result = media.download_resumable_audio(self.partial, 10)
            self.assertEqual(result["resumedSegments"], 0)
            self.assertEqual(self.partial.read_bytes(), bytes([0, 10]))

    def test_change_of_playlist_discards_part_and_never_persists_urls(self):
        media = TwitchMedia("123", 20)
        media._formats = [{"url": ORIGIN + "index.m3u8?secret=1", "vcodec": "none"}]
        def remux(transfer, segments, destination, *, append_aac):
            if segments[0].start == 10:
                raise MediaError("connection lost")
            destination.write_bytes(b"good")
            transfer.bytes_read += 10
            return 10.0
        for attempt, playlist in enumerate([PLAYLIST, PLAYLIST.replace(b"0.ts", b"0-muted.ts")]):
            with patch.object(_Transfer, "get", return_value=playlist), \
                    patch.object(media, "_remux", side_effect=remux) as copy, self.assertRaises(MediaError):
                media.download_resumable_audio(self.partial, 10)
            self.assertEqual(copy.call_count, 2, attempt)
            raw = self.partial.with_suffix(".progress.json").read_text()
            self.assertEqual(json.loads(raw)["segments"], 1)
            self.assertNotIn("secret", raw)
            self.assertNotIn("https", raw)
            self.assertNotIn(".ts", raw)

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is not installed")
    def test_real_ffmpeg_resume_matches_uninterrupted_pcm(self):
        # FFmpeg creates continuous audio with segment boundaries off the AAC
        # frame grid. Interrupt after the first group, rotate query tokens and
        # verify there is no duplicate transfer, dropped frame or padded sample.
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
            "sine=frequency=440:sample_rate=48000:duration=24.4", "-threads", "1", "-c:a", "aac",
            "-b:a", "128k", "-f", "hls", "-hls_time", "4", "-hls_list_size", "0",
            "-hls_segment_filename", str(self.root / "%d.ts"), str(self.root / "audio.m3u8"),
        ], check=True, timeout=15)
        playlist = (self.root / "audio.m3u8").read_bytes()
        count = playlist.count(b"#EXTINF:")
        self.assertGreaterEqual(count, 5)
        media = TwitchMedia("123", 24)
        media._formats = [{"url": ORIGIN + "index.m3u8", "vcodec": "none"}]
        requests = []

        def get(transfer, url, _limit):
            name = url.split("?")[0].rsplit("/", 1)[1]
            if name == "index.m3u8":
                return playlist.replace(b".ts", b".ts?rotated=2") if requests else playlist
            index = int(name[:-3])
            if index == 3 and len(requests) == 3:
                requests.append(-1)
                raise MediaError("interrupted")
            requests.append(index)
            body = (self.root / name).read_bytes()
            transfer.bytes_read += len(body)
            transfer.remaining -= len(body)
            return body

        with patch.object(_Transfer, "get", new=get):
            with self.assertRaisesRegex(MediaError, "interrupted"):
                media.download_resumable_audio(self.partial, 7)
            self.assertEqual(requests, [0, 1, 2, -1])
            info = media.download_resumable_audio(self.partial, 7)
            self.assertEqual(info["resumedSegments"], 2)
            self.assertEqual(requests[4:], list(range(2, count)))
            media.download_audio(self.root / "continuous.m4a")

        def pcm(path):
            return subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-ar", "16000",
                "-ac", "1", "-f", "s16le", "pipe:1",
            ], capture_output=True, check=True, timeout=10).stdout
        decoded = pcm(self.partial)
        self.assertGreater(len(decoded), 24 * 32000)
        self.assertTrue(decoded == pcm(self.root / "continuous.m4a"))


if __name__ == "__main__":
    unittest.main()
