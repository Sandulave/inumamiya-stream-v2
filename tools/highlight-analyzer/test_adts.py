import os
import shutil
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

from adts import seek_offsets, seek_seconds
from transcription import Slice, cut_waves


def packet(length: int) -> bytes:
    return bytes([255, 241, 76, 128 | (length >> 11), (length >> 3) & 255, (length & 7) << 5, 252]) + bytes(
        length - 7
    )


class ADTSSeekTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.root / "入力.aac"

    def test_variable_sizes_chunk_boundary_and_pre_roll(self):
        # Frame 128 begins three bytes before our 512KiB read boundary.
        frames = [packet(4096)] * 127 + [packet(4093)] + [packet(21 + i % 37) for i in range(1125 - 128)]
        self.path.write_bytes(b"".join(frames))
        self.assertEqual(seek_seconds(0), 0)
        self.assertEqual(seek_seconds(8), 0)
        self.assertEqual(seek_seconds(9), 8)
        self.assertEqual(seek_seconds(16), 8)
        self.assertEqual(
            seek_offsets(self.path, 24, [0, 5, 9, 12, 19]),
            {0: 0, 8: sum(map(len, frames[:375])), 16: sum(map(len, frames[:750]))},
        )
        self.assertIsNone(seek_offsets(self.path, 21, [0]))
        self.assertIsNone(seek_offsets(self.path, 27, [0]))
        self.assertIsNone(seek_offsets(self.path, 24, [26]))

    def test_invalid_or_unsupported_frames_do_not_yield_partial_indexes(self):
        valid = packet(70) * 375
        for invalid in [
            valid[:-1],
            valid + b"\xff",
            valid + packet(7),
            valid + b"\xff\xf1\x50" + packet(32)[3:],
            valid + packet(32)[:6] + b"\xfd" + bytes(25),
            valid[:-70] + bytes(70),
        ]:
            self.path.write_bytes(invalid)
            self.assertIsNone(seek_offsets(self.path, 8, [1]))
        with (
            patch("transcription._sparse", return_value=True),
            patch("transcription._decode", side_effect=RuntimeError("fallback")) as decode,
            self.assertRaisesRegex(RuntimeError, "fallback"),
        ):
            cut_waves(self.path, 1280, [(Slice(95, 100, 96, "candidate"), self.root / "first.wav")])
        self.assertEqual(decode.call_args.args[1], 1280)
        self.assertEqual(len(decode.call_args.args), 3)

    def test_low_rate_legacy_archive_stays_sequential(self):
        self.path.write_bytes(packet(170) * 750)
        with (
            patch("transcription.seek_offsets", side_effect=AssertionError("unexpected sparse read")),
            patch("transcription._decode", side_effect=RuntimeError("sequential")),
            self.assertRaisesRegex(RuntimeError, "sequential"),
        ):
            cut_waves(self.path, 40000, [(Slice(45, 64, 55, "candidate"), self.root / "low.wav")])

    @unittest.skipUnless(shutil.which(os.getenv("FFMPEG_PATH", "ffmpeg")), "FFmpeg required")
    def test_real_vbr_windows_align_to_sequential_decode(self):
        subprocess.run(
            [
                os.getenv("FFMPEG_PATH", "ffmpeg"),
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anoisesrc=color=pink:sample_rate=48000:duration=40:seed=123",
                "-ac",
                "2",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-f",
                "adts",
                str(self.path),
            ],
            check=True,
            timeout=30,
        )

        def jobs(kind):
            return [
                (Slice(t, t + 4, t + 1, "candidate"), self.root / f"{kind}-{t}.wav") for t in [0, 9, 23, 36]
            ]

        slow = jobs("reference")
        direct = jobs("stream")
        fast = jobs("sparse")
        self.assertEqual(cut_waves(self.path, 40, slow), "sequential")
        with (
            patch("audio_analysis.large_private_audio", return_value=True),
            patch("audio_analysis.release_read_pages", return_value=0) as release,
        ):
            self.assertEqual(cut_waves(self.path, 40, direct), "sequential")
        release.assert_called_once()
        with patch("transcription._sparse", return_value=True):
            self.assertEqual(cut_waves(self.path, 40, fast), "adts-1")

        def pcm(path):
            with wave.open(str(path)) as w:
                self.assertEqual((w.getframerate(), w.getnchannels(), w.getnframes()), (16000, 1, 64000))
                return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float64)

        for (_, a), (_, same) in zip(slow, direct, strict=True):
            np.testing.assert_array_equal(pcm(a), pcm(same))
        for (_, a), (_, b) in zip(slow, fast, strict=True):
            x, y = pcm(a), pcm(b)
            self.assertGreater(np.corrcoef(x, y)[0, 1], 0.97)
            self.assertGreater(np.dot(x, y), max(np.dot(x[1:], y[:-1]), np.dot(x[:-1], y[1:])))
