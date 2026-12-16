import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from analyze import run_analysis
from audio_analysis import AudioAnalysisError, AudioToolError, analyze_audio_db


def write_audio(path, levels):
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        for level in levels:
            output.writeframes(level.to_bytes(2, "little", signed=True) * 16000)


class ProcessTests(unittest.TestCase):
    def test_decode_affinity_is_opt_in_and_restored_even_on_spawn_failure(self):
        with (
            patch("audio_analysis.os.sched_getaffinity", return_value={3, 7}, create=True) as read,
            patch("audio_analysis.os.sched_setaffinity", create=True) as bind,
            patch("audio_analysis.subprocess.Popen", side_effect=OSError("missing")),
            patch.dict(os.environ, HIGHLIGHT_DECODE_SINGLE_CPU="false", HIGHLIGHT_FFMPEG_THREADS="1"),
        ):
            with self.assertRaises(AudioToolError):
                analyze_audio_db(Path("audio"), 1, 1)
            read.assert_not_called()
            os.environ["HIGHLIGHT_DECODE_SINGLE_CPU"] = "true"
            with self.assertRaises(AudioToolError):
                analyze_audio_db(Path("audio"), 1, 1)
            self.assertEqual(len(bind.call_args_list), 2)
            first, restored = bind.call_args_list
            self.assertIn(first.args, [(0, {3}), (0, {7})])
            self.assertEqual(restored.args, (0, {3, 7}))
            os.environ["HIGHLIGHT_FFMPEG_THREADS"] = "2"
            with self.assertRaises(AudioToolError):
                analyze_audio_db(Path("audio"), 1, 1)
            read.assert_called_once_with(0)

    def test_missing_executable_is_not_bad_input(self):
        with patch.dict(os.environ, FFMPEG_PATH="ffmpeg-does-not-exist-v2"), self.assertRaises(AudioToolError):
            analyze_audio_db(Path("audio"), 1.0, 1.0)

    def test_timeout_kills_blocked_reader_and_preserves_input(self):
        real_popen = subprocess.Popen
        children = []

        def stalled_command(_args, **kwargs):
            child = real_popen([sys.executable, "-c", "import time; time.sleep(15)"], **kwargs)
            children.append(child)
            return child

        with (
            patch("audio_analysis.subprocess.Popen", side_effect=stalled_command),
            patch.dict(os.environ, HIGHLIGHT_FFMPEG_TIMEOUT_SECONDS="0.05"),
            self.assertRaises(AudioToolError),
        ):
            analyze_audio_db(Path("audio"), 10.0, 1.0)
        self.assertIsNotNone(children[0].returncode)

    def test_ffmpeg_failure_after_valid_pcm_fails_closed(self):
        real_popen = subprocess.Popen

        def failed_command(_args, **kwargs):
            command = "import sys; sys.stdout.buffer.write(bytes(32000)); sys.exit(9)"
            return real_popen([sys.executable, "-c", command], **kwargs)

        with (
            patch("audio_analysis.subprocess.Popen", side_effect=failed_command),
            self.assertRaisesRegex(AudioAnalysisError, "9"),
        ):
            analyze_audio_db(Path("audio"), 1.0, 1.0)


@unittest.skipUnless(shutil.which(os.getenv("FFMPEG_PATH", "ffmpeg")), "FFmpeg required")
class AudioCoverageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "テスト.wav"
        write_audio(self.path, [500] * 10 + [16384] + [500] * 8 + [0])

    def test_complete_audio_keeps_last_sample_and_dbfs(self):
        result = analyze_audio_db(self.path, 20.0, 1.0)
        self.assertEqual(len(result), 20)
        self.assertAlmostEqual(result[10], -6.0206, places=4)
        self.assertEqual(result[19], -100.0)

    def test_decode_affinity_failure_does_not_discard_real_audio(self):
        with (
            patch("audio_analysis.os.sched_getaffinity", return_value={1, 2}, create=True),
            patch("audio_analysis.os.sched_setaffinity", side_effect=PermissionError, create=True) as bind,
            patch.dict(os.environ, HIGHLIGHT_DECODE_SINGLE_CPU="true", HIGHLIGHT_FFMPEG_THREADS="1"),
        ):
            self.test_complete_audio_keeps_last_sample_and_dbfs()
            bind.assert_called_once()

    @unittest.skipUnless(hasattr(os, "sched_getaffinity"), "Linux affinity required")
    def test_decode_restores_real_cpu_mask_after_success_and_failure(self):
        initial = os.sched_getaffinity(0)
        seen = []

        def record(_):
            seen.append(os.sched_getaffinity(0))

        with patch.dict(os.environ, HIGHLIGHT_DECODE_SINGLE_CPU="true", HIGHLIGHT_FFMPEG_THREADS="1"):
            result = analyze_audio_db(self.path, 20, 1, on_bucket=record)
            self.assertEqual(len(result), 20)
            self.assertEqual(os.sched_getaffinity(0), initial)
            self.assertTrue(seen and all(len(mask) == 1 and mask <= initial for mask in seen))
            with self.assertRaises(AudioAnalysisError):
                analyze_audio_db(self.path, 30, 1)
            self.assertEqual(os.sched_getaffinity(0), initial)

    def test_final_rounding_tolerated_and_partial_archives_rejected(self):
        self.assertEqual(len(analyze_audio_db(self.path, 20.01, 1.0)), 21)
        for duration in (44457, 22, 18):
            with self.subTest(duration=duration), self.assertRaises(AudioAnalysisError):
                analyze_audio_db(self.path, duration, 1.0)

    def test_corrupt_media_rejected_and_no_partial_output(self):
        self.path.write_bytes(b"corrupt")
        with self.assertRaises(AudioAnalysisError):
            run_analysis(input_path=self.path, chat_path=None, duration_seconds=20,
                         output_dir=self.root, feature_dir=self.root / "features")
        self.assertFalse((self.root / "highlights.json").exists())
        self.assertFalse((self.root / "features/audio.json").exists())

    @unittest.skipUnless(shutil.which(os.getenv("FFPROBE_PATH", "ffprobe")), "ffprobe required")
    def test_ffprobe_audio_only_no_video_or_chat(self):
        result = run_analysis(input_path=self.path, chat_path=None, duration_seconds=None,
                              output_dir=self.root, worker=True)
        self.assertEqual(result["durationSeconds"], 20)
        self.assertEqual(result["analysis"]["sources"]["chat"]["status"], "missing")
        self.assertEqual(result["momentCandidates"][0]["timestampSeconds"], 10)
        self.assertEqual(result["momentCandidates"][0]["chatScore"], 0)

    def test_delayed_chat_alignment_and_resume_after_failure(self):
        chat = self.root / "chat.json"
        args = {
            "input_path": self.path, "chat_path": chat, "duration_seconds": 20, "vod_offset": 90,
            "output_dir": self.root, "feature_dir": self.root / "features", "worker": True,
        }
        chat.write_text('{"comments":[', encoding="utf-8")
        from chat_json import ChatJsonError
        with self.assertRaises(ChatJsonError):
            run_analysis(**args)
        self.assertTrue((self.root / "features/audio.json").exists())
        self.assertFalse((self.root / "features/chat.json").exists())
        chat.write_text(json.dumps({"comments": [{"content_offset_seconds": 106.2}] * 15}), encoding="utf-8")
        with patch("features.analyze_audio_db", side_effect=AssertionError("unnecessary decode")):
            result = run_analysis(**args)
        self.assertTrue(result["analysis"]["sources"]["audio"]["cacheHit"])
        points = result["visualizationTimeline"]["points"]
        self.assertEqual(points[10]["audio"]["level"], 100)
        self.assertEqual(points[15]["chat"]["messageCount10s"], 0)
        self.assertEqual(points[16]["chat"]["messageCount10s"], 15)
        self.assertEqual(result["momentCandidates"][0]["eventChatPeakOffsetSeconds"], 6)
        self.assertFalse(result["momentCandidates"][0]["possibleSceneChange"])


if __name__ == "__main__":
    unittest.main()
