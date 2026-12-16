import unittest

import numpy as np

from benchmark_vad import boundary_report


class TestBoundaryReport(unittest.TestCase):
    def setUp(self):
        self.voice = np.zeros(60)
        self.voice[3:7] = [0.99, 0.6, 0.4, 0.6]
        self.voice[13:16] = 0.9
        self.voice[41:43] = 0.82
        self.row = {
            "timestampSeconds": 25,
            "chatPeakTimestampSeconds": 30,
            "playbackStartSeconds": 14,
            "startSeconds": 16,
            "endSeconds": 40,
        }
        self.base = {"durationSeconds": 60, "momentCandidates": [self.row]}

    def test_comparison_uses_same_events_and_last_observed_peak(self):
        report = boundary_report(self.base, self.voice)
        self.assertEqual(report["playback"]["bothActive"], 1)
        self.assertEqual(report["peakMinus20"]["bothActive"], 0)
        self.assertEqual(report["peakMinus20"]["meanMinActivity"], 0.4)
        self.assertEqual(report["lastPlus12"]["bothActive"], 1)
        self.assertEqual(report["start"]["bothActive"], 0)
        self.assertEqual(report["end"]["bothActive"], 0)

    def test_no_evidence_at_edges(self):
        self.row.update(timestampSeconds=4, playbackStartSeconds=0, startSeconds=1, endSeconds=60)
        report = boundary_report(self.base, self.voice)
        for key in ("peakMinus5", "peakMinus20", "playback", "end"):
            self.assertEqual(report[key]["eligible"], 0)
            self.assertIsNone(report[key]["meanMinActivity"])

    def test_reject_other_clock_invalid_reference_and_broken_bounds(self):
        for values in (self.voice[:-2], [float("nan")] * 60, [1.1] * 60, []):
            with self.assertRaises(ValueError):
                boundary_report(self.base, values)
        with self.assertRaises(TypeError):
            boundary_report({**self.base, "momentCandidates": [1]}, self.voice)
        for change in ({"vodOffsetSeconds": 5}, {"durationSeconds": "60"}):
            with self.assertRaises(ValueError):
                boundary_report({**self.base, **change}, self.voice)
        for change in ({"playbackStartSeconds": -1}, {"endSeconds": 30}, {"timestampSeconds": None}):
            with self.assertRaises(ValueError):
                boundary_report(
                    {"durationSeconds": 60, "momentCandidates": [{**self.row, **change}]}, self.voice
                )
