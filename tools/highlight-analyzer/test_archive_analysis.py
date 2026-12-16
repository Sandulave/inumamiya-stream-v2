import json
import random
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from analyze import run_analysis
from archive_analysis import project, run_v2
from compare_analysis import compare
from evaluate import evaluate
from event_detection import Ranking, find_events
from scene_bounds import scenes
from test_detection import fixture


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.chat = self.folder / "chat.json"
        self.chat.write_text(
            json.dumps(
                {
                    "video": {"id": "42"},
                    "comments": [
                        {
                            "content_offset_seconds": t + i * 0.4,
                            "commenter": {"_id": i + 100, "name": "private"},
                            "message": {"body": body + "非公開コメント"},
                        }
                        for t, body in ((40, "草"), (170, "すごい"), (398, "まじか"))
                        for i in range(5)
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf8",
        )

    def test_last_audio_bucket_survives_fractional_duration(self):
        for n in (1, 101):
            audio, a, chat, c = fixture(n, [n - 1])
            events, stats = find_events(audio, a, chat, c)
            scene, = scenes(events, a, chat, c, n - 0.2, stats["delay"]["seconds"], True)
            row = project(scene, audio, a, chat, c)
            self.assertEqual(row["endSeconds"], n - 0.2)
            self.assertEqual(row["audioPeakTimestampSeconds"], n - 1)
            self.assertGreater(row["speechContext"]["strongSeconds"], 0)

    def run_at(self, duration=400, worker=True):
        return run_analysis(
            input_path=None,
            chat_path=self.chat,
            duration_seconds=duration,
            output_dir=self.folder / "result",
            feature_dir=self.folder / "features",
            vod_id="42",
            worker=worker,
            algorithm="v2",
        )

    def test_real_parser_to_public_schema_and_scored_synthetic_truth(self):
        result = self.run_at()
        self.assertEqual(result["analysis"]["sources"]["audio"]["status"], "missing")
        self.assertEqual(result["analysis"]["sources"]["chat"]["messageCount"], 15)
        self.assertNotIn("非公開", json.dumps(result, ensure_ascii=False))
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(len(result["visualizationTimeline"]["points"]), 400)
        self.assertFalse((self.folder / "result/timeline.csv").exists())
        self.assertTrue(all(p["audio"]["level"] == 0 for p in result["visualizationTimeline"]["points"]))
        synthetic = {
            "vodId": "42",
            "source": "synthetic",
            "complete": True,
            "events": [
                {"start": 28, "end": 52, "verdict": "good"},
                {"start": 158, "end": 182, "verdict": "good"},
                {"start": 383, "end": 400, "verdict": "good"},
            ],
        }
        report = evaluate(result, synthetic, top=3)
        self.assertEqual(report["f1"], 1.0)
        self.assertEqual(report["duplicateRate"], 0.0)
        self.assertLess(report["startMaeSeconds"], 5)
        self.assertLess(report["endMaeSeconds"], 6)
        self.assertGreater(report["meanIoU"], 0.55)
        self.assertEqual(
            {m["category"] for m in result["momentCandidates"]}, {"laugh", "excitement", "surprise"}
        )
        self.assertEqual(report["ndcgAtK"], 1.0)
        self.assertEqual(report["precisionAtK"], 1.0)

    def test_offline_comparison_handles_mixed_and_current_timelines(self):
        self.run_at(worker=False)
        before, after = self.folder / "old", self.folder / "result"
        run_analysis(
            input_path=None, chat_path=self.chat, duration_seconds=400, output_dir=before, vod_id="42"
        )
        report = compare(before, after)["timeline"]
        self.assertIn("speech", report["onlyAfter"])
        self.assertIn("chat_score", report["onlyBefore"])
        self.assertEqual(report["sameTimestampRows"], 400)
        same = compare(after, after)["timeline"]
        self.assertIn("non_speech_risk", same["compared"])
        self.assertEqual(same["changedRowsByField"], {})

    def test_uncached_worker_binds_input_even_without_moments(self):
        keys = set()
        for t in [20, 40]:
            self.chat.write_text(
                json.dumps({"video": {"id": "42"}, "comments": [{"content_offset_seconds": t}]})
            )
            payload = run_v2(None, self.chat, 90, self.folder / "out", None, "42", 0, True, None)
            self.assertEqual(len(payload["analysis"]["inputSha256"]["chat"]), 64)
            self.assertFalse(payload["momentCandidates"])
            keys.add(payload["analysis"]["baseId"])
        self.assertEqual(len(keys), 2)

    def test_reuse_and_never_promote_bad_inputs(self):
        result = self.run_at()
        with patch("archive_analysis.extract_chat", side_effect=AssertionError("unexpected extraction")):
            second = self.run_at()
        self.assertTrue(second["analysis"]["sources"]["chat"]["cacheHit"])
        self.assertEqual(second["momentCandidates"], result["momentCandidates"])
        self.chat.write_text("not json")
        with self.assertRaises(RuntimeError):
            self.run_at()
        self.assertEqual(json.loads((self.folder / "result/highlights.json").read_bytes()), second)

    def test_long_graph_buckets_and_settings_hash_independent_of_cache(self):
        result = self.run_at(44457)
        points = result["visualizationTimeline"]["points"]
        self.assertEqual(len(points), 1779)
        self.assertTrue(any(p["chat"]["level"] > 40 for p in points))
        for i, p in enumerate(points):
            self.assertLess(p["chat"]["peakTimestampSeconds"], (i + 1) * 25)
            self.assertGreaterEqual(p["audio"]["peakTimestampSeconds"], i * 25)
        experiment = run_v2(
            None,
            self.chat,
            44457,
            self.folder / "other",
            self.folder / "features",
            "42",
            0,
            True,
            None,
            Ranking(audio_share=0.51),
        )
        self.assertNotEqual(result["analysis"]["settingsSha256"], experiment["analysis"]["settingsSha256"])
        self.assertTrue(experiment["analysis"]["sources"]["chat"]["cacheHit"])

    def test_supplements_bind_to_identical_clocks_across_cli_and_library(self):
        baseline = self.run_at()["analysis"]["baseId"]
        with_float = run_v2(
            None, self.chat, 400.0, self.folder / "other", self.folder / "features", "42", 0.0, True, None
        )
        self.assertEqual(with_float["analysis"]["baseId"], baseline)
        shifted = run_v2(
            None, self.chat, 400, self.folder / "offset", self.folder / "features", "42", 0.1, True, None
        )
        self.assertNotEqual(shifted["analysis"]["baseId"], baseline)

    def test_legacy_switch_and_exact_latest_graph_on_reanalysis(self):
        first = self.run_at(worker=False)
        self.assertTrue((self.folder / "result/timeline.csv").is_file())
        classic = run_analysis(
            input_path=None,
            chat_path=self.chat,
            duration_seconds=400,
            output_dir=self.folder / "classic",
            feature_dir=self.folder / "features",
            worker=True,
            vod_id="42",
        )
        self.assertEqual(classic["analysis"]["algorithmVersion"], "2.0.0")
        self.assertEqual(first["analysis"]["algorithmVersion"], "2.1.3")
        self.assertEqual(first["visualizationTimeline"], self.run_at()["visualizationTimeline"])

    def test_random_vod_lengths_and_close_scene_splits(self):
        rng = random.Random(177)
        for length in [1, 2, 3, 16, 55, 321, 770, 4400, 10800]:
            for _ in range(5):
                count = min(length, 1 + length // 12)
                data = fixture(length, rng.sample(range(length), count), rng.sample(range(length), count))
                events, stats = find_events(*data)
                rows = scenes(events, data[1], data[2], data[3], length, stats["delay"]["seconds"], True)
                last = 0
                for scene in sorted(rows, key=lambda r: r.peak.second):
                    p = scene.peak
                    self.assertTrue(
                        last <= scene.playback <= scene.start <= scene.cause <= p.second < scene.end <= length
                    )
                    if p.chat is not None:
                        self.assertTrue(scene.start <= p.chat < scene.end)
                    last = scene.end
