import csv
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from analyze import run_analysis
from chat_json import ChatJsonError, validate_chat_download
from compare_analysis import compare
from features import FEATURE_VERSIONS, atomic_text
from models import AnalyzerConfig, SampleMetrics
from visualization import visualization_timeline


class ChatInputTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "input.json"
        self.metadata = {"id": "83", "start": 0, "end": 25, "length": 25}
        self.write_chat([])
        self.options = {
            "input_path": None, "chat_path": self.path, "duration_seconds": 25, "vod_id": "83",
            "output_dir": self.root / "out", "feature_dir": self.root / "features",
        }

    def write_chat(self, comments, **metadata):
        data = {"comments": comments, "video": {**self.metadata, **metadata}}
        self.path.write_text(json.dumps(data), encoding="utf-8-sig")

    def test_zero_messages_is_distinct_from_missing_source(self):
        self.assertEqual(validate_chat_download(self.path, "83", 25), 0)
        result = run_analysis(**self.options, worker=True)
        sources = result["analysis"]["sources"]
        self.assertEqual(sources["chat"], {"status": "available", "cacheHit": False, "messageCount": 0})
        self.assertEqual(sources["audio"]["status"], "missing")
        self.assertEqual(result["momentCandidates"], [])
        self.assertEqual(len(result["visualizationTimeline"]["points"]), 25)
        self.assertFalse((self.root / "out/timeline.csv").exists())

    def test_download_rejects_wrong_id_partial_export_and_invalid_offsets(self):
        for video in ({"id": "82"}, {"start": 2}, {"end": 15}, {"length": 45}, {"end": None}):
            self.write_chat([], **video)
            with self.subTest(video=video), self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 25)
        for comment in ({}, None, [], {"offsetSeconds": "NaN"}, {"offset_seconds": -1}, {"offsetSeconds": 99}):
            self.write_chat([comment])
            with self.subTest(comment=comment), self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 25)

    def test_single_late_tail_requires_a_complete_export_and_valid_messages(self):
        def write(times, **metadata):
            self.write_chat([{"content_offset_seconds": t} for t in times], end=11994, length=11994, **metadata)

        write([6, 11993.75, 11995, 11996])
        self.assertEqual(validate_chat_download(self.path, "83", 11994), 4)
        for offsets in ([11996], [11994, 11996], [6, 11996, 11996], [6, 11996, 7], [6, 11996.01]):
            write(offsets)
            with self.subTest(offsets=offsets), self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 11994)
        for metadata in ({"id": "84"}, {"start": 2}):
            write([6, 11996], **metadata)
            with self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 11994)
        self.write_chat([{"offsetSeconds": 1, "content_offset_seconds": 200}, {"offsetSeconds": 2}])
        with self.assertRaises(ChatJsonError):
            validate_chat_download(self.path, "83", 25)
        self.path.write_text(
            '{"comments":[],"video":{"id":"84","id":"83","start":0,"end":25,"length":25}}',
            encoding="utf-8",
        )
        with self.assertRaises(ChatJsonError):
            validate_chat_download(self.path, "83", 25)

    def test_delayed_post_requires_nearby_activity_video_and_clock(self):
        meta = {"created_at": "2026-11-09T11:24:57Z", "length": 4083, "end": 4083}
        near = {"content_offset_seconds": 4079}
        tail = {
            "content_id": "83", "content_type": "video", "content_offset_seconds": 4095,
            "created_at": "2026-11-09T12:33:13.346Z",
        }
        self.write_chat([near, tail], **meta)
        self.assertEqual(validate_chat_download(self.path, "83", 4083), 2)
        for override in (
            {"content_id": "84"}, {"content_type": "clip"}, {"created_at": ""},
            {"created_at": "2026-11-09T12:33:13"}, {"created_at": "2026-11-09T12:33:19Z"},
            {"content_offset_seconds": 4114, "created_at": "2026-11-09T12:33:31Z"},
        ):
            self.write_chat([near, {**tail, **override}], **meta)
            with self.subTest(override=override), self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 4083)
        for rows in ([tail], [near, tail, near], [near, tail, tail], [{"offsetSeconds": 1}, tail]):
            self.write_chat(rows, **meta)
            with self.assertRaises(ChatJsonError):
                validate_chat_download(self.path, "83", 4083)

    def test_truncated_or_malformed_chat_preserves_previous_report(self):
        run_analysis(**self.options)
        output = self.root / "out/highlights.json"
        before = output.read_bytes()
        for invalid in ('{"comments":[],', '{"comments":null}', '{}', '[]', '{"comments":{}}'):
            self.path.write_text(invalid, encoding="utf-8")
            with self.subTest(invalid=invalid), self.assertRaises(ChatJsonError):
                run_analysis(**self.options)
            self.assertEqual(before, output.read_bytes())

    def test_clip_filter_and_decimal_timestamps_csv(self):
        self.write_chat([{"offsetSeconds": "0.3"}, {"offset_seconds": 0.05}, {"contentOffsetSeconds": 0.8}])
        options = {**self.options, "vod_offset": 0.1, "duration_seconds": 0.45}
        result = run_analysis(**options, config=AnalyzerConfig(sample_interval_seconds=0.1))
        self.assertEqual(result["analysis"]["sources"]["chat"]["messageCount"], 1)
        with (self.root / "out/timeline.csv").open(encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual([int(r["chat_message_count"]) for r in rows], [0, 0, 1, 0, 0])
        self.assertTrue(all(float(r["chat_motion_score"]) == 0 for r in rows))

    def test_no_inputs_and_excess_samples_fail_before_allocating(self):
        for override in ({"duration_seconds": None}, {"chat_path": None}, {"duration_seconds": float("nan")}):
            with self.subTest(override=override), self.assertRaises(ValueError):
                run_analysis(**{**self.options, **override})
        with (
            patch.dict(os.environ, HIGHLIGHT_MAX_SAMPLES="20"),
            self.assertRaisesRegex(ValueError, "MAX_SAMPLES"),
        ):
            run_analysis(**self.options)

    def test_old_config_ignores_roi_and_converts_legacy_weight(self):
        config_path = self.root / "config.json"
        config_path.write_text(json.dumps({
            "chat_roi": {"width": -1},
            "enhanced_highlight_weights": {"chat_motion": 0.15, "chat_json": 0.45},
        }), encoding="utf-8")
        config = AnalyzerConfig.load(config_path)
        self.assertEqual(config.enhanced_highlight_weights, AnalyzerConfig().enhanced_highlight_weights)
        run_analysis(**self.options, config=config)

    def test_effective_settings_identify_rescores_without_invalidating_inputs(self):
        first = run_analysis(**self.options)["analysis"]
        again = run_analysis(**self.options, worker=True)["analysis"]
        changed = run_analysis(**self.options, config=AnalyzerConfig(merge_window_seconds=7))["analysis"]
        self.assertEqual(first["settingsSha256"], again["settingsSha256"])
        self.assertNotEqual(first["settingsSha256"], changed["settingsSha256"])
        self.assertTrue(changed["sources"]["chat"]["cacheHit"])

    def test_compare_identifies_new_settings_even_when_all_candidate_lists_are_empty(self):
        first, second = self.root / "first", self.root / "second"
        run_analysis(**{**self.options, "output_dir": first}, worker=True)
        run_analysis(**{**self.options, "output_dir": second}, worker=True, config=AnalyzerConfig(top_n=3))
        report = compare(first, second)
        self.assertEqual(report["counts"], [0, 0])
        self.assertEqual(report["graph"]["differentPoints"], 0)
        self.assertNotEqual(*report["settingsSha256"])
        self.assertEqual(report["sources"][0], {"audio": "missing", "chat": "available"})
        run_analysis(**{**self.options, "output_dir": second, "vod_offset": 1})
        with self.assertRaises(ValueError):
            compare(first, second)

    def test_cache_hit_on_rescore_and_invalidation(self):
        def cached(**kwargs):
            result = run_analysis(**{**self.options, **kwargs}, worker=True)
            return result["analysis"]["sources"]["chat"]["cacheHit"]

        self.assertFalse(cached())
        self.assertTrue(cached(config=AnalyzerConfig(merge_window_seconds=1)))
        self.assertFalse(cached(vod_offset=1))
        self.assertFalse(cached(duration_seconds=22))
        self.assertFalse(cached(config=AnalyzerConfig(sample_interval_seconds=2)))
        self.assertFalse(cached())
        self.write_chat([{"content_offset_seconds": 13}])
        self.assertFalse(cached())
        with patch.dict(FEATURE_VERSIONS, chat=2):
            self.assertFalse(cached())
            self.assertTrue(cached())
        self.assertFalse(cached())
        path = self.root / "features/chat.json"
        data = json.loads(path.read_text())
        data["values"][5] += 1
        path.write_text(json.dumps(data))
        self.assertFalse(cached())
        path.write_text("{")
        self.assertFalse(cached())
        self.assertTrue(cached())
        digest = hashlib.sha256(self.path.read_bytes()).hexdigest()
        with patch("features.hashlib.file_digest", side_effect=AssertionError("duplicate hash")):
            self.assertTrue(cached(verified_hashes={"chat": digest}))

    def test_interrupted_write_keeps_previous_cache(self):
        before = self.path.read_bytes()
        with self.assertRaises(KeyboardInterrupt), atomic_text(self.path) as handle:
            handle.write("partial")
            raise KeyboardInterrupt
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_output_paths_cannot_replace_raw_chat(self):
        source = self.root / "chat.json"
        before = self.path.read_bytes()
        source.write_bytes(before)
        with self.assertRaises(ValueError):
            run_analysis(**{**self.options, "chat_path": source, "feature_dir": self.root})
        self.assertEqual(source.read_bytes(), before)


class VisualizationTest(unittest.TestCase):
    def test_matches_ts_worker_graph_fixture(self):
        rows = [
            SampleMetrics(i, str(i), audio_delta=delta, event_chat_score=score, chat_message_count_10s=count)
            for i, (delta, score, count) in enumerate([(0, 0, 0), (10, 3, 2), (5, 9, 4)])
        ]
        result = visualization_timeline(rows, 2)
        self.assertEqual(result["maxPoints"], 1800)
        self.assertEqual(result["durationSeconds"], 2)
        self.assertEqual(result["points"][1], {
            "timestampSeconds": 1,
            "audio": {"level": 100, "rawDelta": 10, "peakTimestampSeconds": 1},
            "chat": {"level": 50, "messageCount10s": 2, "rawScore": 3, "peakTimestampSeconds": 1},
        })

    def test_buckets_use_rounded_values_and_keep_first_peak_on_ties(self):
        rows = [SampleMetrics(i, str(i)) for i in range(3601)]
        rows[0].audio_delta, rows[1].audio_delta = 10.0001, 10.0003
        rows[1].chat_message_count_10s = rows[2].chat_message_count_10s = 3
        rows[1].event_chat_score, rows[2].event_chat_score = 80.2, 85.1
        points = visualization_timeline(rows, len(rows))["points"]
        self.assertEqual(len(points), 1201)
        self.assertEqual(points[0]["timestampSeconds"], 1)
        self.assertEqual(points[0]["audio"]["peakTimestampSeconds"], 0)
        self.assertEqual(points[0]["chat"]["peakTimestampSeconds"], 2)
        self.assertEqual(points[-1]["timestampSeconds"], 3600)


if __name__ == "__main__":
    unittest.main()
