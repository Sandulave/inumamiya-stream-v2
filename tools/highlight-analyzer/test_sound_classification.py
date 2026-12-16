import tempfile
import unittest
from itertools import pairwise
from pathlib import Path
from unittest.mock import patch

import numpy as np

import sound_classification as sound
from acoustic_scenes import add_events, supplement_events
from archive_cache import MIB, ArchiveCache, Limits, read_json, write_json
from transcription import Transcript


class FrameGridTests(unittest.TestCase):
    def test_non_contiguous_seconds_stay_on_the_full_recording_clock(self):
        count = 26
        selected = np.zeros(count, dtype=bool)
        selected[[0, 1, 3, 9, 10, 11, 24, 25]] = True
        samples = (np.arange(sound.RATE * count - 4700) % 27001).astype("<i2")
        positions = []

        def predict(pcm):
            positions.append(np.round(pcm * 32768).astype("<i2"))
            out = np.zeros(521)
            out[6] = 0.28
            out[18] = 0.56
            out[19] = 0.96
            return out

        stream = sound.EventFrames(selected, predict)
        for offset in range(0, len(samples), sound.RATE):
            stream.push(samples[offset : offset + sound.RATE].tobytes())
            self.assertLess(len(stream.tail), 2 * sound.FRAME)
        wanted = [
            samples[start : start + sound.FRAME]
            for start in range(0, len(samples) - sound.FRAME + 1, sound.STEP)
            if selected[(start + sound.FRAME // 2) // sound.RATE]
        ]
        self.assertEqual(stream.frames, len(wanted))
        for actual, reference in zip(positions, wanted, strict=True):
            np.testing.assert_array_equal(actual, reference)
        # The partial last second contains no complete frame centered at 25.
        self.assertEqual([row[0] for row in stream.hits()], [0, 1, 3, 9, 10, 11, 24])
        np.testing.assert_allclose(stream.hits()[0][1:], [0.56, 0.28])

    def test_no_model_calls_when_masked_and_invalid_activation_is_rejected(self):
        stream = sound.EventFrames(np.array([False, True]), lambda pcm: np.full(521, np.nan))
        stream.push(bytes(sound.RATE * 2))
        self.assertEqual(stream.frames, 0)
        with self.assertRaises(ValueError):
            stream.push(bytes(sound.RATE * 2))

    def test_selection_caps_ties_skips_edges_silence_and_risky_sounds(self):
        a = {"db": np.full(500, -11.0), "risk": np.zeros(500)}
        a["risk"][15:22] = 0.4
        selected = sound.active_seconds(a)
        self.assertEqual(np.flatnonzero(selected).tolist(), list(range(22, 47)))
        a["db"].fill(-50)
        self.assertFalse(sound.active_seconds(a).any())
        a["db"][[3, 200, 499]] = -8
        self.assertEqual(np.flatnonzero(sound.active_seconds(a)).tolist(), [200])


class EventTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = ArchiveCache(root, "45", 500, Limits(7, 128 * MIB, 1, 64 * MIB, 8 * MIB, MIB))
        self.cache.verified_hashes["audio"] = "f" * 64
        self.source = self.cache.path / "audio.m4a"
        self.model = root / "yamnet.tflite"
        self.audio = {
            "speech": np.zeros(500),
            "db": np.full(500, -60.0),
            "score": np.full(500, 0.7),
            "risk": np.zeros(500),
        }
        self.audio["db"][[100, 120, 200]] = -12
        self.transcript = Transcript([], {}, self.audio["speech"], self.source, self.audio)
        self.base = [{"timestampSeconds": 70, "playbackStartSeconds": 52, "endSeconds": 80, "rankScore": 87}]

    def test_blocked_seconds_are_spent_only_on_uncovered_bursts(self):
        a = self.audio
        a["peak"] = np.zeros(500)
        a["swing"] = np.zeros(500)
        a["pulse"] = np.zeros(500)
        # Set a high upper quantile without admitting additional primary hits.
        a["db"][370:400] = -12
        a["risk"][370:400] = 0.9
        a["db"][[5, 40, 91, 222, 270, 340, 488, 490]] = -24
        a["swing"][270] = 12
        a["pulse"][270] = 4
        a["pulse"][340] = 20
        a["risk"][222] = 0.5
        mask, loud = sound.event_seconds(a, self.base)
        self.assertEqual(np.flatnonzero(loud).tolist(), [100, 120, 200])
        self.assertEqual(np.flatnonzero(mask).tolist(), [120, 200, 270])
        # The blocked 100 is inside the 32-second margin. A second
        # overlapping scene never releases that same second twice.
        self.assertTrue(np.array_equal(mask, sound.event_seconds(a, self.base * 2)[0]))
        self.assertTrue(np.array_equal(loud, sound.event_seconds(a, [])[0]))
        a["risk"][270] = 0.3
        self.assertEqual(np.flatnonzero(sound.event_seconds(a, self.base)[0]).tolist(), [120, 200, 340])
        a["db"][[270, 340]] = -80
        self.assertEqual(np.flatnonzero(sound.event_seconds(a, self.base)[0]).tolist(), [120, 200])

    def test_reserve_preserves_primary_events_before_filling_only_laugh_slots(self):
        loud = sound.active_seconds(self.audio)
        # 155 would displace 120 if sorted by activation alone, 412
        # would be another shout if reserve hits could supply both types.
        hits = [[120, 0.3, 0], [155, 0.9, 0], [200, 0, 0.4], [290, 0.2, 0], [412, 0, 0.9]]
        actual = add_events(self.base, hits, self.audio, loud)
        self.assertEqual(
            {(m["timestampSeconds"], m["category"]) for m in actual if m.get("origin")},
            {(120, "laugh"), (200, "voice"), (290, "laugh")},
        )
        self.assertIs(actual[0], self.base[0])

    def test_mask_respects_edges_and_the_budget_with_realistic_plateaus(self):
        rng = np.random.default_rng(15)
        for n in (8, 26, 32, 91, 512, 54000):
            a = {
                "db": rng.integers(-60, -6, n),
                "risk": rng.random(n),
                "peak": rng.uniform(-3, 0, n),
                "swing": rng.uniform(0, 90, n),
                "pulse": rng.integers(0, 16, n),
            }
            mask, loud = sound.event_seconds(a, self.base)
            self.assertLessEqual(mask.sum(), loud.sum())
            self.assertLessEqual(mask.sum(), np.ceil(n * 0.05))
            self.assertFalse(mask[:15].any() or mask[-12:].any())
            self.assertFalse(mask[37:103].any())
            self.assertTrue(np.all((a["db"][mask] >= -45) & (a["risk"][mask] < 0.3)))

    def test_hash_mismatch_never_imports_the_optional_runtime(self):
        self.model.write_bytes(bytes(4126810))
        with self.assertRaises(ValueError):
            sound.checked_model(self.model)
        with self.assertRaises(ValueError):
            sound.checked_model(Path("yamnet.tflite"))
        original, report = supplement_events(self.cache, self.transcript, self.base, str(self.model))
        self.assertIs(original, self.base)
        self.assertEqual((report["status"], report["added"]), ("unavailable", 0))

    def test_corrupt_summary_runtime_and_different_input_trigger_new_inference(self):
        def decode(source, n, interval, on_bucket):
            for _ in range(n):
                on_bucket(bytes(sound.RATE * 2))

        def predict(pcm):
            values = np.zeros(521)
            values[13] = 0.25
            return values

        with (
            patch.object(sound, "checked_model", return_value=b""),
            patch.object(sound, "version", return_value="1") as runtime,
            patch.object(sound, "predictor", return_value=predict),
            patch.object(sound, "analyze_audio_db", side_effect=decode) as reader,
        ):

            def run():
                return sound.classify(self.cache, self.source, self.audio, self.model)

            first = run()
            self.assertEqual(first[0], [[t, 0.25, 0.0] for t in [100, 120, 200]])
            self.assertFalse(first[3])
            self.assertTrue(run()[3])
            self.assertEqual(reader.call_count, 1)
            cachepath = self.cache.path / "events-v1.json"
            payload = read_json(cachepath)
            payload["payload"]["hits"][0][0] = 80
            write_json(cachepath, payload)
            self.assertEqual(first, run())
            runtime.return_value = "2"
            self.assertEqual(first, run())
            self.cache.verified_hashes["audio"] = "e" * 64
            self.assertEqual(first, run())
            self.assertEqual(reader.call_count, 4)
            self.audio["risk"][200] = 1
            hits, selected, _, was_cached = run()
            self.assertEqual(selected, 2)
            self.assertFalse(was_cached)
            self.assertEqual(len(hits), 2)
            self.assertEqual(reader.call_count, 5)
            for invalid in (np.ones(500, dtype=bool), np.zeros(500), np.zeros(499, dtype=bool)):
                with self.assertRaises(ValueError):
                    sound.classify(self.cache, self.source, self.audio, self.model, mask=invalid)

    def test_optional_failure_keeps_the_transcript_and_too_long_skips_even_opening_model(self):
        with patch("acoustic_scenes.classify", side_effect=ImportError("private")) as model:
            for failure in [
                ImportError("private"),
                ValueError("private"),
                OSError("private"),
                RuntimeError("private"),
            ]:
                model.side_effect = failure
                moments, meta = supplement_events(self.cache, self.transcript, self.base, "/nope")
                self.assertIs(moments, self.base)
                self.assertEqual(meta["status"], "unavailable")
                self.assertNotIn("private", str(meta))
            self.cache.identity["durationSeconds"] = sound.MAX_SECONDS + 1
            _, meta = supplement_events(self.cache, self.transcript, self.base, "/nope")
            self.assertEqual(meta["status"], "over_budget")
            self.assertEqual(model.call_count, 4)

    def test_only_one_laugh_can_rise_below_three_existing_results(self):
        existing = [
            {
                **self.base[0],
                "timestampSeconds": t,
                "playbackStartSeconds": t - 8,
                "endSeconds": t + 9,
                "rankScore": score,
            }
            for t, score in [(300, 90), (350, 70), (400, 52), (450, 48)]
        ]
        self.audio["score"][90] = 0.95
        hits = [[25, 0.98, 0], [90, 0.77, 0], [200, 0, 1]]
        rows = add_events(existing, hits, self.audio)
        self.assertEqual(rows[:3], existing[:3])
        self.assertEqual(rows[3]["timestampSeconds"], 90)
        self.assertEqual(rows[3]["rankScore"], 51.999)
        self.assertEqual(rows[3]["importance"], 41.6)
        self.assertEqual(rows[4], existing[-1])
        self.assertTrue(all(r["rankScore"] == r["importance"] for r in rows[5:]))
        # No mandatory placement if stronger evidence is available.
        for row in existing:
            row["rankScore"] = 85
        self.assertEqual(add_events(existing, hits, self.audio)[:4], existing)
        existing[1]["rankScore"] = 26
        self.assertEqual(add_events(existing[:2], hits, self.audio)[:2], existing[:2])

    def test_distant_limited_additions_leave_prior_moments_and_input_unchanged(self):
        hits = [
            [14, 0.92, 0],
            [92, 0.99, 0],
            [120, 0.4, 0.8],
            [125, 0.39, 0.95],
            [175, 0.15, 0.9],
            [228, 0.5, 0],
            [300, 0.38, 0.75],
            [355, 0, 0.71],
            [440, 0.02, 0.07],
            [499, 0.6, 0.6],
        ]
        rows = add_events(self.base, hits, self.audio)
        self.assertEqual(len(self.base), 1)
        self.assertEqual(rows[:1], self.base)
        self.assertEqual(
            [(r["timestampSeconds"], r["category"]) for r in rows[1:]],
            [(228, "laugh"), (120, "laugh"), (175, "voice"), (300, "voice")],
        )
        ordered = sorted(rows, key=lambda r: r["timestampSeconds"])
        for before, after in pairwise(ordered):
            self.assertLessEqual(before["endSeconds"], after["playbackStartSeconds"])
        for row in rows[1:]:
            self.assertEqual(row["origin"], "acoustic")
            self.assertEqual(row["evidence"], "tentative")
            self.assertEqual(row["evidenceTimes"], [{"source": "audio", "seconds": row["timestampSeconds"]}])
            self.assertIsNone(row["chatPeakTimestampSeconds"])
        self.assertEqual(len(add_events(self.base * 96, hits, self.audio)), 96)
        self.assertEqual(add_events([], [], self.audio), [])
