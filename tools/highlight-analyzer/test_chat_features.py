import json
import random
import tempfile
import unittest
from pathlib import Path

import numpy as np

from chat_features import (
    CHAT_FIELDS,
    TAGS,
    classify,
    extract_chat,
    normalize,
    score_chat,
)
from chat_json import ChatJsonError
from signal_cache import local_stats, observations, window


class ChatSignals(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.path = self.folder / "chat.json"

    def write(self, items):
        self.path.write_text(
            json.dumps(
                {
                    "video": {"id": "123"},
                    "comments": [
                        {"content_offset_seconds": t, "commenter": {"name": actor}, "message": {"body": text}}
                        for t, actor, text in items
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8-sig",
        )

    def extract(self, items, dur=200):
        self.write(items)
        return extract_chat(self.path, dur, "123")

    def test_real_world_variants(self):
        for tag, strings in {
            "laugh": ["ｗｗｗｗ", "草", "🤣", "笑った", "おもろ", "オモロ", "ﾜﾛﾀ"],
            "surprise": ["ええええ！？", "は？", "マジか", "😱"],
            "praise": ["ナイス", "ないす", "ＧＧ", "最高"],
            "empathy": ["わかる", "それな"],
            "retort": ["なんだこいつは"],
            "tension": ["惜しい", "ギリギリ"],
            "confusion": ["ん？"],
        }.items():
            for s in strings:
                mask, _, _ = classify(normalize(s))
                self.assertTrue(mask & (1 << TAGS.index(tag)), s)
        self.assertFalse(classify("awesome")[0])
        self.assertFalse(classify("wow")[0])

    def test_comeback_in_a_title_is_not_a_viewer_reaction(self):
        mark = 1 << TAGS.index("tension")
        for body in ("逆転裁判の新作", "逆転検事3", "ギャクテンサイバン"):
            self.assertFalse(classify(normalize(body))[0] & mark)
        for body in ("ここで逆転！", "逆転した！", "大逆転の可能性", "逆転勝利"):
            self.assertTrue(classify(normalize(body))[0] & mark)

    def test_breakage_requires_distinct_people_and_different_posts_in_ten_seconds(self):
        messages = [(30, "one", "壊れた"), (33, "two", "壊してる")]
        for time, viewer in ((40, "three"), (37, "two"), (34, "Nightbot")):
            obs = self.extract(messages + [(time, viewer, "こわれてる")])
            self.assertFalse(obs["mishap"].any())
            self.assertFalse(obs["reactors10"].any())
            self.assertFalse(obs["responses"].any())
        echo = self.extract([(34, name, "壊した") for name in ("one", "two", "three")])
        self.assertFalse(echo["mishap"].any())
        obs = self.extract([(39.9, "three", "こわれてる"), *messages, (80, "four", "故障みたい")])
        self.assertEqual(obs["mishap"][35], 3)
        self.assertEqual(obs["mishap"][80], 0)
        self.assertEqual(obs["reactors10"][80], 0)

    def test_overlapping_breakage_windows_preserve_prior_reactions_and_deduplicate(self):
        events = [
            (30, "A", "壊れた"),
            (32, "B", "故障した"),
            (34, "C", "壊れた"),
            (39, "D", "なんで壊した"),
            (41, "E", "こわれた"),
            (49, "A", "故障"),
            (75, "A", "壊れたｗｗ"),
        ]
        data = self.extract(events)
        self.assertEqual(data["mishap"][35], 4)
        self.assertEqual(data["mishap"][41], 2)
        self.assertEqual(data["mishap"][49], 0)
        self.assertEqual(data["laugh"][75], 1)
        self.assertEqual(data["mishap"][75], 0)
        self.assertEqual(data["responses"].sum(), 6)

    def test_greeting_raid_bot_spam_and_sparse_floors(self):
        def strength(s, count=6, person=None):
            return float(
                score_chat(self.extract([(90 + 0.8 * i, person or str(i), s) for i in range(count)]))[
                    "score"
                ].max()
            )

        good = strength("おもろｗｗｗ")
        self.assertGreater(good, 0.85)
        for s in (
            "こんばんは",
            "inumamDomo " * 4,
            "inumamPoyasimi",
            "レイドから来ました",
            "おはようございます",
            "お疲れ様でした！！",
            "おつかれさまでした",
            "わこつ",
        ):
            self.assertLess(strength(s), 0.19, s)
        self.assertLess(strength("草", 30, "nightbot"), 0.15)
        self.assertLess(strength("草", 20, "one"), 0.26)
        self.assertLess(strength("草", 1), 0.2)
        self.assertLess(strength("この文章を全員で繰り返し投稿しています"), strength("草"))

    def test_rolling_unique_matches_reference_with_reordering_and_ties(self):
        rng = random.Random(9)
        events = [(rng.randint(0, 499), str(rng.randint(0, 19)), "草") for _ in range(650)]
        data = self.extract(events, 500)
        for w in [10, 30]:
            expected = [
                len({actor for t, actor, _ in events if i - w // 2 <= t < i + w // 2}) for i in range(500)
            ]
            np.testing.assert_array_equal(data["unique" + str(w)], expected)
        self.assertEqual(data["reactors10"].max(), data["unique10"].max())
        self.assertEqual(int(data["count"].sum()), 650)

    def test_consensus_counts_people_per_label_and_tie_order_is_stable(self):
        items = [(90, "a", "草"), (94, "a", "笑った"), (95, "b", "すごい")]
        result = self.extract(items)
        self.assertEqual(result["reactors10"][94], 2)
        self.assertEqual(result["laugh"][94], 1)
        self.assertEqual(result["praise"][94], 1)
        self.assertEqual(self.extract(items + [(95, "b", "笑った")])["laugh"][94], 2)
        simultaneous = [(90, "u", "こんばんは"), (90, "u", "草"), (94, "v", "草")]
        reference = self.extract([(1, "u", "うん")] + simultaneous)
        early = self.extract(simultaneous + [(1, "u", "うん")])
        for field in CHAT_FIELDS:
            np.testing.assert_array_equal(reference[field], early[field])

    def test_unknown_identity_and_fragments(self):
        self.path.write_text(
            json.dumps(
                {
                    "comments": [
                        {"contentOffsetSeconds": i, "message": {"fragments": [{"text": "草"}]}}
                        for i in range(10)
                    ]
                }
            ),
            encoding="utf-8",
        )
        result = extract_chat(self.path, 10)
        self.assertEqual(result["unique10"].max(), 1)
        self.assertGreater(result["laugh"].sum(), 1)
        self.assertLess(score_chat(result)["score"].max(), 0.3)

    def test_no_shift_on_missing_fields_late_events_bom_and_offsets(self):
        self.write([(0, "a", "1"), (3.5, "b", "2"), (4, "c", "3"), (5, "d", "4")])
        np.testing.assert_array_equal(extract_chat(self.path, 2, "123", 2)["count"], [0, 1])
        with self.assertRaises(ChatJsonError):
            extract_chat(self.path, 5, "345")
        self.path.write_text('{"comments":[{"content_offset_seconds":1},{}]}')
        with self.assertRaises(ChatJsonError):
            extract_chat(self.path, 5)
        self.path.write_text('{"comments":[]}bad')
        with self.assertRaises(ChatJsonError):
            extract_chat(self.path, 5)

    def test_conversation_baseline_and_consensus(self):
        usual = [(i, str(i % 7), "さっきの話の続き") for i in range(0, 600, 3)]
        responses = [(300 + i, "react" + str(i), "マジか") for i in range(5)]
        data = self.extract(usual + responses, 600)
        result = score_chat(data)
        self.assertGreater(result["score"][298:308].max(), result["score"][40:240].max() + 0.5)
        self.assertGreater(data["echo"][300:305].sum(), 0)
        self.assertGreater(result["median"][300], 2)
        self.assertLess(score_chat(self.extract([]))["score"].max(), 0.001)

    def test_only_aggregates_cached_and_all_key_changes_invalidate(self):
        self.write([(2, "private-name", "sensitive-content"), (2, "b", "草")])

        def run(id="123", seconds=25, offset=0):
            return observations(
                self.path,
                "chat",
                CHAT_FIELDS,
                seconds,
                id,
                offset,
                self.folder,
                None,
                lambda: extract_chat(self.path, seconds, id, offset),
            )

        first, hit, digest = run()
        self.assertFalse(hit)
        self.assertEqual(len(digest), 64)
        second, hit, _ = run()
        self.assertTrue(hit)
        for key in first:
            np.testing.assert_array_equal(first[key], second[key])
        cache = next(self.folder.glob("*.f32"))
        raw = cache.read_bytes()
        for data in [b"sensitive-content", b"private-name"]:
            self.assertNotIn(data, raw)
        cache.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
        self.assertFalse(run()[1])
        self.assertFalse(run(seconds=26)[1])
        self.assertFalse(run(seconds=26, offset=1)[1])
        self.write([(3, "new", "new")])
        self.assertFalse(run(seconds=26, offset=1)[1])

    def test_robust_statistics_and_window_alignment(self):
        for n in [1, 2, 20, 300, 3600]:
            values = np.ones(n, dtype=np.float32)
            median, mad = local_stats(values)
            np.testing.assert_array_equal(median, np.ones(n))
            np.testing.assert_array_equal(mad, np.zeros(n))
            result = score_chat(self.extract([(0, "a", "a")], n))
            self.assertTrue(all(np.isfinite(arr).all() for arr in result.values()))
        seq = np.arange(14)
        np.testing.assert_array_equal(window(seq, 10), [seq[max(0, t - 5) : t + 5].sum() for t in range(14)])
        seq = np.ones(240)
        seq[120] = 800
        self.assertEqual(local_stats(seq)[0][120], 1)
        self.assertGreater(window(seq, 120)[120] / 120, 5)
