import io
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from media_fetch import (
    AudioUnavailableError,
    LiveArchiveError,
    MediaError,
    TwitchMedia,
    _parse_playlist,
    _Transfer,
)

BASE = "https://example.cloudfront.net/vod/"
PLAYLIST = b"#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:9.990,\n1.ts\n#EXT-X-ENDLIST\n"
AUDIO = {"protocol": "m3u8_native", "url": BASE + "audio.m3u8", "vcodec": "none", "acodec": "mp4a"}
VIDEO = {"protocol": "m3u8_native", "url": BASE + "video.m3u8", "height": 360, "vcodec": "h264"}


class FakeResponse(io.BytesIO):
    def __init__(self, body, status=200, length=None):
        super().__init__(body)
        self.length = length if length is not None else len(body)
        self.status = status


class PlaylistTests(unittest.TestCase):
    def test_partial_and_live(self):
        with self.assertRaises(LiveArchiveError):
            _parse_playlist(BASE, PLAYLIST.split(b"#EXT-X-ENDLIST")[0], 20)
        with self.assertRaises(MediaError):
            _parse_playlist(BASE, PLAYLIST, 25)

    def test_invalid_or_unsupported(self):
        for marker in (b"#EXT-X-DISCONTINUITY", b"#EXT-X-KEY:METHOD=AES-128", b"#EXT-X-GAP",
                       b"#EXT-X-TWITCH-ELAPSED-SECS:12", b"#EXT-X-BYTERANGE:32@0", b"#EXTINF:nan,"):
            with self.subTest(marker), self.assertRaises(MediaError):
                _parse_playlist(BASE, PLAYLIST.replace(b"0.ts", marker + b"\n0.ts"), 20)

    def test_starts_and_relative_urls(self):
        segments = _parse_playlist(BASE + "index.m3u8", PLAYLIST, 20)
        self.assertEqual([(s.start, s.url) for s in segments], [(0, BASE + "0.ts"), (10, BASE + "1.ts")])


class TransferTests(unittest.TestCase):
    def test_retries_short_read_without_duplicating_partial_data(self):
        transfer = _Transfer(100, 10, 1)
        with patch("media_fetch.http.client.HTTPSConnection") as https, patch("media_fetch.time.sleep"):
            https.return_value.getresponse.side_effect = [FakeResponse(b"part", length=8), FakeResponse(b"complete")]
            self.assertEqual(transfer.get(BASE, 10), b"complete")
            self.assertEqual(transfer.bytes_read, 12)
            self.assertEqual(https.call_count, 2)

    def test_refusals_never_retry_or_expose_signed_url(self):
        for code in (302, 401, 403, 404, 429):
            transfer = _Transfer(1000, 10, 2)
            with self.subTest(code), patch("media_fetch.http.client.HTTPSConnection") as https:
                https.return_value.getresponse.return_value = FakeResponse(b"", status=code)
                with self.assertRaises(MediaError) as caught:
                    transfer.get(BASE + "?secret=sensitive", 100)
                self.assertNotIn("sensitive", str(caught.exception))
                self.assertEqual(https.call_count, 1)

    def test_budget_timeout_and_origin_fail_before_download(self):
        with patch("media_fetch.http.client.HTTPSConnection") as https:
            for url in ("http://example.cloudfront.net", "https://localhost/file", "https://user@a.ttvnw.net"):
                with self.subTest(url), self.assertRaises(MediaError):
                    _Transfer(100, 10, 0).get(url, 10)
            with self.assertRaises(MediaError):
                _Transfer(100, 0, 0).get(BASE, 10)
            https.assert_not_called()
            https.return_value.getresponse.return_value = FakeResponse(b"0123456789")
            with self.assertRaisesRegex(MediaError, "byte limit"):
                _Transfer(9, 10, 0).get(BASE, 10)


class MediaTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name)
        self.media = TwitchMedia("123", 20)
        self.media._formats = [VIDEO, AUDIO]

    def test_metadata_live_wrong_or_unavailable(self):
        extractor = MagicMock()
        module = types.SimpleNamespace(YoutubeDL=extractor)
        result = extractor.return_value.__enter__.return_value.extract_info
        with patch.dict(sys.modules, {"yt_dlp": module}):
            for changes, error in [
                ({"is_live": True}, LiveArchiveError),
                ({"live_status": "post_live"}, LiveArchiveError),
                ({"duration": 7}, MediaError),
                ({"id": "v456"}, MediaError),
                ({"formats": []}, MediaError),
            ]:
                result.return_value = {"id": "v123", "duration": 20, "formats": [AUDIO], **changes}
                with self.subTest(changes), self.assertRaises(error):
                    TwitchMedia("123", 20).resolve()
            result.side_effect = ValueError("signed URL")
            with self.assertRaises(MediaError) as caught:
                TwitchMedia("123", 20).resolve()
            self.assertNotIn("signed", str(caught.exception))

    def test_no_mixed_fallback(self):
        self.media._formats = [VIDEO]
        with patch.object(_Transfer, "get", return_value=PLAYLIST) as get, self.assertRaises(AudioUnavailableError):
            self.media.download_audio(self.tmp / "audio.m4a")
        self.assertEqual(get.call_count, 1)
        self.assertEqual(get.call_args.args[0], VIDEO["url"])

    def test_no_chat_only_fallback_while_video_is_growing(self):
        self.media._formats = [VIDEO]
        open_playlist = PLAYLIST.split(b"#EXT-X-ENDLIST")[0]
        with patch.object(_Transfer, "get", return_value=open_playlist), self.assertRaises(LiveArchiveError):
            self.media.download_audio(self.tmp / "audio.m4a")

    def test_failed_download_cleans_partial_only(self):
        path = self.tmp / "audio.m4a"

        def interrupt(_transfer, _segments, destination):
            destination.write_bytes(b"partial")
            raise MediaError("interrupted")

        with patch.object(_Transfer, "get", return_value=PLAYLIST), patch.object(self.media, "_remux", interrupt):
            with self.assertRaises(MediaError):
                self.media.download_audio(path)
            self.assertFalse(path.exists())
            path.write_bytes(b"existing")
            with self.assertRaises(MediaError):
                self.media.download_audio(path)
            self.assertEqual(path.read_bytes(), b"existing")

    def test_shared_thumbnail_segments(self):
        with patch.object(_Transfer, "get", return_value=PLAYLIST) as get, \
                patch.object(_Transfer, "segment") as segment, patch.object(self.media, "_frame", return_value=True) as frame:
            result = self.media.thumbnails([0, 3, 3, 10, 17, 20], self.tmp)
            self.assertEqual(result["generated"], [0, 3, 10, 17])
            self.assertEqual(result["failed"], [20])
            self.assertEqual(segment.call_count, 2)
            self.assertEqual([c.args[1] for c in frame.call_args_list], [0, 3, 0, 7])
            self.assertEqual(get.call_args.args[0], VIDEO["url"])

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is not installed")
    def test_thumbnail_time_across_fractional_segment_boundaries(self):
        # Each frame has a known luma value. Check actual pixels, so returning
        # the first frame of a segment or the previous segment cannot pass.
        def encode(first, stop):
            pixels = 160 * 90
            frames = b"".join(bytes([22 + index * 5]) * pixels + b"\x80" * (pixels // 2)
                              for index in range(first, stop))
            return subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p",
                "-s", "160x90", "-r", "10", "-i", "pipe:0", "-threads", "1",
                "-c:v", "mpeg2video", "-f", "mpegts", "pipe:1",
            ], input=frames, capture_output=True, check=True, timeout=10).stdout

        playlist = (b"#EXTM3U\n#EXTINF:1.5,\n0.ts\n#EXTINF:1.5,\n1.ts\n"
                    b"#EXTINF:1,\n2.ts\n#EXT-X-ENDLIST\n")
        self.media.duration = 4
        with patch.object(_Transfer, "get",
                          side_effect=[playlist, encode(0, 15), encode(15, 30), encode(30, 40)]) as get:
            result = self.media.thumbnails([3, 1, 2, 2, 0, 4], self.tmp)
        self.assertEqual(result["generated"], [0, 1, 2, 3])
        self.assertEqual(result["failed"], [4])
        self.assertEqual([call.args[0] for call in get.call_args_list[1:]],
                         [BASE + f"{index}.ts" for index in range(3)])
        for second in range(4):
            with self.subTest(second=second):
                raw = subprocess.run([
                    "ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
                    "-i", str(self.tmp / f"{second}.webp"), "-frames:v", "1", "-pix_fmt", "yuv420p",
                    "-f", "rawvideo", "pipe:1",
                ], capture_output=True, check=True, timeout=10).stdout
                self.assertEqual(len(raw), 480 * 270 * 3 // 2)
                self.assertAlmostEqual(sum(raw[:480 * 270]) / (480 * 270), 22 + second * 50, delta=3)

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is not installed")
    def test_local_ts_through_real_remux_and_webp_encoder(self):
        # No external requests. Deliberately feed a TS containing *both* streams
        # to check that FFmpeg can only save the audio track as an M4A.
        data = subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=25",
            "-f", "lavfi", "-i", "sine=frequency=500", "-t", "2", "-threads", "1",
            "-c:v", "mpeg2video", "-c:a", "aac", "-f", "mpegts", "pipe:1",
        ], capture_output=True, check=True, timeout=10).stdout
        self.media.duration = 2
        playlist = b"#EXTM3U\n#EXTINF:2,\n0.ts\n#EXT-X-ENDLIST\n"
        with patch.object(_Transfer, "get", side_effect=[playlist, data, playlist, data]):
            path = self.tmp / "test.m4a"
            report = self.media.download_audio(path)
            self.assertAlmostEqual(report["durationSeconds"], 2, delta=0.1)
            self.assertIn(b"soun", path.read_bytes())
            self.assertNotIn(b"vide", path.read_bytes())
            self.assertEqual(self.media.thumbnails([1], self.tmp)["generated"], [1])
            self.assertEqual((self.tmp / "1.webp").read_bytes()[8:12], b"WEBP")


if __name__ == "__main__":
    unittest.main()
