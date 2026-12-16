import json
import unittest

from evaluate import evaluate, with_supplement

RESULT = {
    "vodId": "91",
    "durationSeconds": 100,
    "momentCandidates": [
        {"timestampSeconds": 21, "playbackStartSeconds": 11, "endSeconds": 31},
        {"timestampSeconds": 22, "playbackStartSeconds": 12, "endSeconds": 32},
        {"timestampSeconds": 75, "playbackStartSeconds": 65, "endSeconds": 80},
    ],
}
REFERENCE = {
    "vodId": "91",
    "source": "synthetic",
    "complete": True,
    "events": [
        {"start": 10, "end": 30, "importance": 5, "verdict": "good"},
        {"start": 40, "end": 55, "category": "quiet", "verdict": "missed"},
        {"start": 71, "end": 77, "verdict": "false_positive", "reason": "music"},
    ],
}


class EvaluationTests(unittest.TestCase):
    def test_match_for_top_k_is_independent_of_later_predictions(self):
        items = [{"timestampSeconds": 10}, {"timestampSeconds": 11}]
        labels = dict(
            REFERENCE,
            events=[
                {"start": 8, "end": 12, "importance": 5},
                {"start": 8, "end": 24, "importance": 1},
            ],
        )
        for rows in [items[:1], items]:
            report = evaluate(dict(RESULT, momentCandidates=rows), labels, top=1)
            self.assertEqual(report["ndcgAtK"], 1.0)
            self.assertEqual(report["precisionAtK"], 1.0)
        with self.assertRaisesRegex(ValueError, "offset"):
            evaluate(dict(RESULT, vodOffsetSeconds=50), labels)
        self.assertTrue(
            evaluate(
                dict(RESULT, vodOffsetSeconds=50), dict(labels, vodOffsetSeconds=50)
            )
        )

    def test_supplement_pairing_preserves_version_and_does_not_expose_private_metadata(
        self,
    ):
        basic = dict(
            RESULT,
            analysis={
                "algorithmVersion": "2.1.3",
                "baseId": "a" * 64,
                "scoringVersion": "fusion-2",
                "settingsSha256": "b" * 64,
                "paths": ["test-secret"],
            },
        )
        rows = [
            {
                "timestampSeconds": 49,
                "playbackStartSeconds": 40,
                "endSeconds": 55,
                "origin": "conversation",
            }
        ]
        extra = {
            "schema": 1,
            "baseId": "a" * 64,
            "vodId": RESULT["vodId"],
            "durationSeconds": 100,
            "version": "jp-topics-8",
            "moments": rows + basic["momentCandidates"],
            "segments": [{"text": "test-secret"}],
            "recognition": {
                "engine": "whisper-cpp-ja-1",
                "modelSha256": "c" * 64,
                "selectedSeconds": 168,
                "selectionVersion": "../test-secret",
                "events": {
                    "version": "yamnet-2",
                    "ranking": "laugh-1",
                    "status": "ready",
                },
                "runtime": {"path": "test-secret"},
            },
        }
        report = evaluate(with_supplement(basic, extra), REFERENCE)
        self.assertEqual(report["matched"], 2)
        self.assertEqual(report["version"], "2.1.3 + jp-topics-8")
        self.assertEqual(report["scoringVersion"], "fusion-2")
        self.assertEqual(report["modelSha256"], "c" * 64)
        self.assertEqual(report["settingsSha256"], "b" * 64)
        self.assertEqual(report["acousticRanking"], "laugh-1")
        self.assertNotIn("test-secret", json.dumps(report))
        self.assertEqual(evaluate(basic, REFERENCE)["matched"], 1)
        for patch in [
            {"baseId": "d" * 64},
            {"vodId": "92"},
            {"durationSeconds": 101},
            {"vodOffsetSeconds": 10},
            {"recognition": {}},
            {"moments": rows},
            {"moments": rows + extra["moments"]},
            {"moments": [dict(rows[0], origin="unknown")] + basic["momentCandidates"]},
        ]:
            with self.subTest(patch), self.assertRaises(ValueError):
                with_supplement(basic, {**extra, **patch})

    def test_single_credit_duplicate_and_duration(self):
        report = evaluate(RESULT, REFERENCE, top=2)
        self.assertEqual(report["matched"], 1)
        self.assertEqual(report["precision"], 0.33333)
        self.assertEqual(report["recall"], 0.5)
        self.assertEqual(report["f1"], 0.4)
        self.assertEqual(report["precisionAtK"], 0.5)
        self.assertEqual(report["duplicateRate"], 0.33333)
        self.assertEqual(report["extractedRatio"], 0.36)
        self.assertEqual(report["startMaeSeconds"], 1)
        self.assertEqual(report["endMaeSeconds"], 1)
        self.assertAlmostEqual(report["meanIoU"], 19 / 21, places=4)
        self.assertEqual(report["unmatchedReferenceKinds"], {"quiet": 1})
        self.assertEqual(report["falsePositiveReasons"], {"music": 1, "unmatched": 1})
        self.assertGreater(report["ndcgAtK"], 0.95)

    def test_one_tap_feedback_does_not_rate_inferred_boundaries(self):
        items = [
            {
                "start": 11,
                "end": 31,
                "verdict": "good",
                "startConfirmed": False,
                "endConfirmed": False,
            }
        ]
        labels = dict(REFERENCE, events=items, source="human", complete=False)
        report = evaluate(RESULT, labels)
        self.assertEqual(report["matched"], 1)
        self.assertEqual(report["confirmedPairs"], {"start": 0, "end": 0, "iou": 0})
        self.assertIsNone(report["startMaeSeconds"])
        self.assertIsNone(report["meanIoU"])
        items[0].update(endConfirmed=True, end=29)
        report = evaluate(RESULT, labels)
        self.assertEqual(report["endMaeSeconds"], 2)
        self.assertIsNone(report["meanIoU"])

    def test_no_accuracy_claims_for_clips_or_incomplete_reviews(self):
        for source in ["clips", "reaction", "human"]:
            report = evaluate(RESULT, dict(REFERENCE, source=source, complete=False))
            for key in ["precision", "recall", "f1", "precisionAtK", "ndcgAtK"]:
                self.assertIsNone(report[key])
            self.assertEqual(report["referenceCoverage"], 0.5)
            self.assertEqual(
                report["judgedPrecision"], 0.5 if source == "human" else None
            )
        with self.assertRaises(ValueError):
            evaluate(RESULT, dict(REFERENCE, source="clips"))

    def test_reassign_ambiguous_match_without_duplicating_hits(self):
        report = evaluate(
            RESULT,
            dict(
                REFERENCE, events=[{"start": 20, "end": 23}, {"start": 10, "end": 22}]
            ),
        )
        self.assertEqual(report["matchedRankAndIndex"], [[1, 1], [2, 0]])

    def test_ranking_matters_and_unavailable_boundaries_are_not_invented(self):
        limited = dict(
            RESULT, momentCandidates=[{"timestampSeconds": 1}, {"timestampSeconds": 21}]
        )
        report = evaluate(limited, REFERENCE, top=1)
        self.assertEqual(report["ndcgAtK"], 0)
        self.assertIsNone(report["meanIoU"])
        self.assertIsNone(report["extractedRatio"])
        self.assertEqual(
            evaluate(dict(RESULT, momentCandidates=[]), REFERENCE)["recall"], 0
        )

    def test_wrong_archive_time_range_or_provenance_is_rejected(self):
        for patch in [
            {"vodId": "42"},
            {"durationSeconds": 500},
            {"events": [{"start": 4, "end": 109}]},
            {"source": "generated"},
            {"source": "human", "events": [{"start": 1, "end": 2}]},
        ]:
            with self.subTest(patch), self.assertRaises(ValueError):
                evaluate(RESULT, {**REFERENCE, **patch})

    def test_explicit_review_and_tolerance(self):
        partial = dict(
            REFERENCE,
            complete=False,
            source="human",
            events=[
                {"start": 17, "end": 20, "verdict": "good"},
                {"start": 21, "end": 22, "verdict": "title"},
            ],
            reviewedRanges=[{"start": 65, "end": 90}],
        )
        self.assertEqual(evaluate(RESULT, partial)["matched"], 0)
        report = evaluate(RESULT, partial, tolerance=2)
        self.assertEqual(report["matched"], 1)
        self.assertEqual(report["unjudged"], 1)
        self.assertEqual(report["judgedPrecision"], 0.5)
        self.assertEqual(report["reviewIssues"], {"title": 1})
