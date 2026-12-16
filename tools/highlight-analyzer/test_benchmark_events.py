import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

from audio_features import AUDIO_FIELDS
from benchmark_events import Frames, measure_selected, production_mask, selected_seconds
from signal_cache import observations
from sound_classification import FRAME, RATE, STEP


class AudioWindowTest(unittest.TestCase):
    def test_candidate_windows_use_union_across_overlaps_and_clip_edges(self):
        sample = {"durationSeconds": 40, "momentCandidates": [{"timestampSeconds": at} for at in (1, 10, 37)]}
        selected = selected_seconds(sample, 40)
        self.assertEqual(np.flatnonzero(selected).tolist(), [*range(16), *range(31, 40)])
        for bad in (
            {"vodOffsetSeconds": 1},
            {"durationSeconds": 41},
            {"momentCandidates": [{"timestampSeconds": 40}]},
            {"momentCandidates": [{"timestampSeconds": float("nan")}]},
        ):
            with self.assertRaises(ValueError):
                selected_seconds({**sample, **bad}, 40)

    def test_worker_mask_is_read_only_and_bound_to_the_verified_input(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        source = root / "audio.aac"
        source.write_bytes(b"sample")
        features = root / "features"
        analysis = {"durationSeconds": 90, "vodId": "42"}
        with self.assertRaises(ValueError):
            production_mask(source, analysis, 90, features)
        self.assertFalse(features.exists())
        raw = {key: np.zeros(90, dtype=np.float32) for key in AUDIO_FIELDS}
        raw["db"].fill(-90)
        _, _, digest = observations(source, "audio", AUDIO_FIELDS, 90, "42", 0, features, None, lambda: raw)
        analysis["analysis"] = {"inputSha256": {"audio": digest}}
        self.assertFalse(production_mask(source, analysis, 90, features).any())
        analysis["analysis"]["baseId"] = "f" * 64
        scene = {"timestampSeconds": 47, "playbackStartSeconds": 35, "endSeconds": 61}
        extra = {
            "vodId": "42",
            "durationSeconds": 90,
            "baseId": "f" * 64,
            "moments": [scene, {"origin": "acoustic"}],
        }
        with patch("benchmark_events.event_seconds", return_value=(np.zeros(90), None)) as choose:
            production_mask(source, analysis, 90, features, extra)
            self.assertEqual(choose.call_args.args[1], [scene])
            production_mask(
                source, analysis, 90, features, {**extra, "moments": [{**scene, "endSeconds": 90.0}]}
            )
            self.assertIs(type(choose.call_args.args[1][0]["endSeconds"]), int)
        for bad in [
            {"baseId": "1" * 64},
            {"durationSeconds": 87},
            {"vodId": "41"},
            {"moments": [{**scene, "endSeconds": 46}]},
            {"moments": [{**scene, "endSeconds": 73.5}]},
            {"moments": [None]},
            {"moments": [scene] * 97},
        ]:
            with self.assertRaises(ValueError):
                production_mask(source, analysis, 90, features, {**extra, **bad})
        path = next(features.glob("*.f32"))
        original = path.read_bytes()
        for update in (
            {"durationSeconds": 89},
            {"vodOffsetSeconds": 2},
            {"vodId": "32"},
            {"analysis": {}},
        ):
            with self.subTest(update=update), self.assertRaises(ValueError):
                production_mask(source, {**analysis, **update}, 90, features)
        source.write_bytes(b"another")
        with self.assertRaises(ValueError):
            production_mask(source, analysis, 90, features)
        self.assertEqual(path.read_bytes(), original)

    def test_worker_comparison_rejects_conflicting_predictions(self):
        def decode(_, n, interval, on_bucket):
            for i in range(n):
                on_bucket(np.full(RATE, 100 + i, dtype="<i2").tobytes())

        mask = np.array([False, True, False, True])

        def predict(pcm):
            return np.full(521, 0.25)

        with patch("benchmark_events.analyze_audio_db", side_effect=decode):
            quick = measure_selected(Path("audio"), mask, predict, False)
            checked = measure_selected(Path("audio"), mask, predict, True)
            self.assertLess(checked["frames"], checked["fullFrames"])
            self.assertEqual(quick["frames"], checked["frames"])
            self.assertEqual(checked["hitSeconds"], {"laughter": 2, "shouts": 2})
            self.assertEqual(checked["selectedSeconds"], 2)
            sequence = iter(range(100))
            with self.assertRaisesRegex(ValueError, "do not match"):
                measure_selected(Path("audio"), mask, lambda pcm: np.full(521, next(sequence) / 100), True)

    def test_partial_frames_do_not_cross_unselected_seconds(self):
        first = []

        def predict(block):
            first.append(round(float(block[0]) * 32768))
            self.assertEqual(block.shape, (FRAME,))
            self.assertEqual(block.dtype, np.float32)
            self.assertNotIn(300, np.round(block * 32768))
            score = np.zeros(521)
            score[13] = 0.3
            return score

        frames = Frames([True, True, False, True], predict)
        for sample in (100, 200, 300, 400):
            frames.push(np.full(RATE, sample, dtype="<i2").tobytes())
        self.assertEqual(first, [100, 100, 100, 400])
        self.assertEqual(frames.frames, 2 + (2 * RATE - FRAME) // STEP)
        self.assertEqual(frames.hits, {"laughter": 4, "speech": 0, "shouts": 0})
