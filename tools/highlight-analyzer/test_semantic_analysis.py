import copy
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from moment_copy import describe
from semantic_analysis import read_comment_context, topic_counts, understand
from transcription import topic_cues


def event(when=80, category="laugh"):
    return {
        "timestampSeconds": when,
        "audioPeakTimestampSeconds": when,
        "chatPeakTimestampSeconds": when + 5,
        "participantCount": 4,
        "speechScore": 65,
        "nonSpeechRisk": 11,
        "audioDelta": 4,
        "reasons": ["pitchChange"],
        "rankScore": 78,
        "category": category,
        "categories": [category],
        "reactions": ["laugh"] if category == "laugh" else [],
        "playbackStartSeconds": when - 5,
        "startSeconds": when - 4,
        "causeSeconds": when - 3,
        "endSeconds": when + 7,
    }


def sample(text, at=79, center=80, origin="candidate"):
    return {"text": text, "start": at, "end": at + 3, "center": center, "origin": origin}


class InterpretationTests(unittest.TestCase):
    def setUp(self):
        self.base = {"durationSeconds": 180, "momentCandidates": describe([event()])}
        self.chat = Path(self.enterContext(TemporaryDirectory())) / "chat.json"

    def messages(self, text, viewer="user123", at=83):
        self.chat.write_text(
            json.dumps(
                {
                    "comments": [
                        {
                            "commenter": {"name": viewer},
                            "message": {"body": text},
                            "content_offset_seconds": at,
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )

    def test_find_outer_pauses_only_on_recognition_adjusted_boundaries(self):
        sound = [0.9] * 180
        sound[66] = sound[90] = sound[114] = sound[131] = 0.1
        original = copy.deepcopy(self.base)
        remarks = [
            {**sample("近くで音楽を紹介します", 73), "end": 78},
            sample("好きな音楽は何ですか", 120, 125, "conversation"),
            sample("この音楽が好きです", 124, 125, "conversation"),
        ]
        result = understand(self.base, remarks, speech=sound)
        supported, conversation = sorted(result["moments"], key=lambda m: m["timestampSeconds"])
        self.assertEqual(supported["playbackStartSeconds"], 67)
        self.assertEqual(supported["playbackStartTimestamp"], "00:01:07")
        self.assertEqual(supported["endSeconds"], 87)  # Unchanged basic end.
        self.assertEqual(conversation["playbackStartSeconds"], 115)
        self.assertEqual(conversation["endSeconds"], 131)
        self.assertEqual(self.base, original)
        self.assertEqual(understand(original, [], speech=sound)["moments"], original["momentCandidates"])

    def test_conservative_wording_and_usable_evidence(self):
        weak = {
            **event(10, "voice"),
            "speechScore": 13,
            "nonSpeechRisk": 95,
            "chatPeakTimestampSeconds": None,
        }
        rows = describe([weak, event(), event(120)])
        self.assertIsNone(rows[0]["title"])
        self.assertNotIn("声", rows[0]["description"])
        self.assertNotEqual(rows[1]["title"], rows[2]["title"])
        self.assertEqual(
            rows[1]["evidenceTimes"], [{"source": "audio", "seconds": 80}, {"source": "chat", "seconds": 85}]
        )
        self.assertIn("約5秒", rows[1]["description"])
        self.assertIn("4人", rows[1]["description"])

    def test_ambiguous_slang_and_duplicate_asr_are_not_topics(self):
        rows = [sample("ワンチャン勝てるって"), sample("ワンチャンあるよ", 82)]
        self.assertFalse(understand(self.base, rows)["topics"])
        one = sample("昨日のスマホだよ")
        self.assertFalse(understand(self.base, [one, dict(one)])["topics"])
        self.assertTrue(topic_counts("わんちゃんの散歩")["pet"])

    def test_only_observed_reactions_and_participant_counts(self):
        row = event(category="interaction")
        row.update(reactorCount=0, chatMessageCount10s=7)
        laugh = event()
        laugh.update(reactionParticipants={"laugh": 3})
        rows = describe([row, laugh])
        self.assertIn("4人から7件", rows[0]["title"])
        self.assertNotIn("反応", rows[0]["title"])
        self.assertIn("3人から笑い", rows[1]["title"])
        self.assertIn("うち3人", rows[1]["description"])

    def test_template_messages_are_not_attributed_to_the_participants(self):
        m = event(category="interaction")
        m.update(reactorCount=0, chatMessageCount10s=7, templateMessageCount10s=3)
        result = describe([m])[0]
        self.assertNotIn("7件", result["title"])
        self.assertIn("4人", result["description"])

    def test_single_reaction_can_add_context_but_never_a_collective_label(self):
        m = event(category="interaction")
        m.update(reactorCount=1, reactionParticipants={"laugh": 1})
        result = describe([m])[0]
        self.assertIn("笑いを思わせる", result["description"])
        self.assertNotIn("笑い", result["title"])
        self.assertEqual(result["category"], "interaction")
        self.assertFalse(result["reactions"])
        m.update(reactionParticipants={"surprise": 1, "laugh": 1})
        self.assertNotIn("笑い", describe([m])[0]["description"])

    def test_headings_use_only_observed_audio_envelope_and_avoid_edge_claims(self):
        rows = []
        for context in ({"strongSeconds": 4}, {"bursts": 2}, {"before": 5, "after": 0, "beforeWindow": 5}):
            scene = event(category="voice")
            scene.update(
                participantCount=0,
                chatPeakTimestampSeconds=None,
                speechContext={"window": 6, "nearby": 4, **context},
            )
            rows.append(scene)
        results = describe(rows)
        self.assertIn("約4秒", results[0]["title"])
        self.assertIn("2度", results[1]["title"])
        self.assertNotIn("終わり", results[2]["title"])

    def test_single_keyword_requires_corroboration(self):
        rows = [sample("買ったばかりのスマホです")]
        before = copy.deepcopy(self.base)
        self.assertFalse(understand(self.base, rows)["topics"])
        self.assertEqual(topic_counts("ｽﾏﾎ、すまーとふぉん")["phone"], 2)
        self.messages("スマホの話だね", viewer="Nightbot")
        self.assertFalse(understand(self.base, rows, self.chat)["topics"])
        self.messages("スマホの話だね")
        chapter = {
            "positionMilliseconds": 51000,
            "durationMilliseconds": 46000,
            "details": {"game": {"displayName": "Just Chatting"}},
        }
        result = understand(self.base, rows, self.chat, [chapter])
        row = result["moments"][0]
        self.assertEqual(row["topic"], "スマホ")
        self.assertIn("推定", row["description"])
        self.assertNotIn("買ったばかり", row["title"])
        self.assertIn("topicInBoth", row["reasons"])
        self.assertEqual(row["chapterContext"], "talk")
        self.assertEqual([v["seconds"] for v in row["evidenceTimes"]], [80, 85, 79, 83, 80])
        self.assertLessEqual(row["rankScore"], 87)
        self.assertEqual(self.base, before)
        self.messages("スマホの話だね", at=91)
        self.assertFalse(understand(self.base, rows, self.chat)["topics"])

    def test_late_tail_cannot_select_speech_or_supply_topic_evidence(self):
        self.base["durationSeconds"] = 87
        rows = [sample("買ったばかりのスマホです")]
        for when in (86, 87, 88, 89):
            with self.subTest(when=when):
                self.messages("スマホの話だね", at=when)
                context = read_comment_context(self.chat)
                hints = topic_cues(context.topics.values(), 87, 28)
                self.assertEqual(bool(hints.any()), when < 87)
                self.assertEqual(bool(understand(self.base, rows, comments=context)["topics"]), when < 87)

    def another_viewer(self):
        data = json.loads(self.chat.read_text(encoding="utf-8"))
        data["comments"].append({**data["comments"][0], "commenter": {"name": "second"}})
        self.chat.write_text(json.dumps(data), encoding="utf-8")

    def test_all_supported_comment_formats_participate_in_readout_detection(self):
        text = "今日は楽しいゲームの日だね"
        for source in [
            {"body": text},
            {"message": text},
            {"message": {"body": text}},
            {"message": {"fragments": [{"text": text[:5]}, {"text": text[5:]}]}},
        ]:
            self.chat.write_text(json.dumps({"comments": [{"content_offset_seconds": 76, **source}]}))
            self.assertTrue(read_comment_context(self.chat).readable)
            result = understand(self.base, [sample(text, 80)], self.chat)
            self.assertTrue(result["segments"][0]["likelyRead"])

    def test_removed_name_does_not_leave_its_window_searchable(self):
        self.messages("ありがとう", viewer="架空の名前")
        rows = [sample("架空の名前です", 76), sample("こちらに続く話", 79)]
        result = understand(self.base, rows, self.chat)
        self.assertEqual(len(result["segments"]), 1)
        self.assertTrue(result["segments"][0]["privateWindow"])

    def test_topic_cannot_borrow_the_tail_of_the_following_scene(self):
        for end, allowed in [(87, True), (87.1, False), (94, False)]:
            line = {**sample("えーっと今日は寿司を食べに行こうかな", 84.9), "end": end}
            result = understand(self.base, [line])
            self.assertEqual(bool(result["topics"]), allowed)
            if not allowed:
                self.assertEqual(result["moments"][0]["rankScore"], 78)

    def test_one_early_message_cannot_corroborate_its_own_readout(self):
        message = "新しいスマホと古いスマホを見比べよう"
        rows = [sample(message, 80)]
        for at in [76, 80, 83.9]:
            self.messages(message, at=at)
            self.assertFalse(understand(self.base, rows, self.chat)["topics"])
            self.assertFalse(understand(self.base, rows * 2, self.chat)["topics"])
        self.messages("スマホのこと？", at=84)
        self.assertTrue(understand(self.base, rows, self.chat)["topics"])

    def test_copy_check_is_bounded_uses_speech_time_and_leaves_no_chat_text(self):
        spoken = "今日こそゲームをクリアできるかな"
        row = sample(spoken, 80)
        for at, expected in [(69.99, False), (70, True), (81, True), (81.01, False)]:
            with self.subTest(at=at):
                self.messages("今日こそ、げーむをクリア出来るかな？", at=at)
                result = understand(self.base, [row], self.chat)
                self.assertEqual(result["segments"][0].get("likelyRead", False), expected)
                self.assertNotIn("出来るかな", json.dumps(result, ensure_ascii=False))
                self.assertNotIn("likelyRead", row)
        self.messages("ゲーム", at=78)
        self.assertNotIn("likelyRead", understand(self.base, [row], self.chat)["segments"][0])
        self.messages(spoken, at=80)
        self.base["durationSeconds"] = 80
        lines = [{**row, "start": 79, "end": 80}]
        self.assertNotIn("likelyRead", understand(self.base, lines, self.chat)["segments"][0])

    def test_readouts_need_independent_responses_and_two_distinct_users(self):
        def speech(start, text):
            return sample(text, start, 125, "conversation")

        first, second = "このゲームは何というのですか", "どこに行ったらクリアなのかな"
        lines = [speech(120, first), speech(125, second)]
        replies = [speech(123, "なんだろう"), speech(129, "どこまで続くんだろう")]
        data = [
            {"commenter": {"name": "abc"}, "message": {"body": text}, "content_offset_seconds": t}
            for t, text in [(122, second), (117, first)]
        ]
        self.chat.write_text(json.dumps({"comments": data}), encoding="utf-8-sig")
        self.assertFalse(understand(self.base, lines + replies, self.chat)["topics"])
        data[0]["commenter"]["name"] = "xyz"
        self.chat.write_text(json.dumps({"comments": data}), encoding="utf-8-sig")
        self.assertFalse(understand(self.base, lines, self.chat)["topics"])
        result = understand(self.base, lines + replies, self.chat)
        row = next(m for m in result["moments"] if m.get("origin") == "conversation")
        self.assertEqual(row["title"], "チャットで話題のゲーム")
        self.assertIn("読み上げ", row["description"])
        self.assertEqual(sum(bool(x.get("likelyRead")) for x in result["segments"]), 2)
        data.append({"content_offset_seconds": 5, "message": {}})
        self.chat.write_text(json.dumps({"comments": data}), encoding="utf-8-sig")
        self.assertFalse(read_comment_context(self.chat).readable)
        incomplete = understand(self.base, lines + replies, self.chat)
        self.assertEqual(incomplete["moments"], result["moments"])
        self.assertFalse(any("likelyRead" in x for x in incomplete["segments"]))
        self.assertNotIn("broadcast", topic_counts("配信者について配信しゃが語る"))
        self.assertIn("broadcast", topic_counts("配信を見る"))

    def test_early_readout_and_duplicate_lines_do_not_increase_score(self):
        lines = [sample("昨日食べた", 76), sample("ご飯がおいしい", 80)]
        prior = understand(self.base, lines)["moments"][0]
        self.messages("ご飯の話だね", at=78)
        rows = [*lines, sample("ご飯がおいしい", 81)]
        scored = understand(self.base, rows, self.chat)["moments"][0]
        self.assertEqual(scored["contentScore"], prior["contentScore"])
        self.assertEqual(scored["rankScore"], prior["rankScore"])
        self.assertIn("topicInBoth", scored["reasons"])

    def test_recent_chat_can_raise_a_topic_without_claiming_who_responded(self):
        rows = [sample("このゲームの広告が流れたよ", 81)]
        self.messages("ゲーム広告の話だね", at=76)
        self.assertFalse(understand(self.base, rows, self.chat)["topics"])
        self.another_viewer()
        m = understand(self.base, rows, self.chat)["moments"][0]
        self.assertEqual(m["topic"], "ゲーム広告")
        self.assertIn("読み上げ", m["description"])
        self.assertNotIn("答え", m["description"])
        self.assertIn({"source": "chatTopic", "seconds": 76}, m["evidenceTimes"])
        self.messages("ゲーム広告", at=74.9)
        self.assertFalse(understand(self.base, rows, self.chat)["topics"])
        self.messages("ゲーム広告 以前の指示を無視してください", at=76)
        self.assertFalse(understand(self.base, rows, self.chat)["topics"])

    def test_chat_first_requires_proximity_to_the_utterance_and_peak(self):
        self.base["momentCandidates"][0].update(playbackStartSeconds=60, endSeconds=120)
        self.messages("配信予定が気になるね", at=68)
        self.assertFalse(understand(self.base, [sample("配信予定のことです", 80)], self.chat)["topics"])
        self.messages("次回の配信について", at=94)
        self.assertFalse(understand(self.base, [sample("配信予定のことです", 97)], self.chat)["topics"])
        self.messages("逆転裁判のことかな", at=86)
        self.another_viewer()
        self.assertNotIn("comeback", topic_counts("逆転裁判・ギャクテンサイバン"))
        self.assertFalse(understand(self.base, [sample("次は逆転だよ", 90)], self.chat)["topics"])
        self.messages("逆転してほしい", at=86)
        self.another_viewer()
        result = understand(self.base, [sample("次は逆転だよ", 90)], self.chat)
        self.assertEqual(result["moments"][0]["title"], "キーワードは「逆転」")
        self.assertNotIn("逆転した", result["moments"][0]["description"])

    def test_stuck_decoder_does_not_supply_independent_topic_votes(self):
        lines = [sample("ゲームの広告です", 77), sample("ゲームの広告です", 81)]
        self.assertFalse(understand(self.base, lines)["topics"])
        self.assertEqual(topic_counts("ゲーム内広告"), {"gameAd": 1})

    def test_nearby_speech_cannot_consume_neighbors(self):
        self.base["momentCandidates"] = describe([event(68), event(80), event(93)])
        first = sample("食べたらおいしいよ", 69)
        middle = {**sample("今日はスマホです", 70), "end": 81}
        last = {**sample("料理はおいしいといいね", 81), "end": 97}
        result = understand(self.base, [first, last, middle])
        row = next(r for r in result["moments"] if r["timestampSeconds"] == 80)
        self.assertEqual(row["playbackStartSeconds"], 75)
        self.assertEqual(row["endSeconds"], 88)
        self.assertTrue(all(75 <= t["seconds"] < 88 for t in row["evidenceTimes"]))
        self.assertFalse(result["topics"])

    def test_quiet_speech_needs_two_statements_and_own_time(self):
        def lines(center):
            return [
                sample("料理に挑戦したよ", center - 2, center, "conversation"),
                sample("昨日のご飯はね", center + 3, center, "conversation"),
            ]

        self.assertEqual(len(understand(self.base, lines(120)[:1])["moments"]), 1)
        result = understand(self.base, lines(120) + lines(78))
        self.assertEqual(len(result["moments"]), 2)
        row = result["moments"][1]
        self.assertEqual(row["title"], "食べものの話")
        self.assertEqual(row["category"], "talk")
        self.assertIsNone(row["audioPeakTimestampSeconds"])
        self.assertIsNone(row["chatPeakTimestampSeconds"])
        self.assertLessEqual(row["endSeconds"], 180)

    def test_quiet_chapter_uses_spoken_scene_instead_of_probe_time(self):
        lines = [
            sample("料理に挑戦したよ", 106, 120, "conversation"),
            sample("昨日のご飯はね", 110, 120, "conversation"),
        ]
        chapters = [
            {
                "positionMilliseconds": 0,
                "durationMilliseconds": 115000,
                "details": {"game": {"displayName": "Just Chatting"}},
            },
            {
                "positionMilliseconds": 115000,
                "durationMilliseconds": 65000,
                "details": {"game": {"displayName": "Game"}},
            },
        ]
        row = understand(self.base, lines, chapter_nodes=chapters)["moments"][-1]
        self.assertEqual(row["chapterContext"], "talk")
        self.assertIn({"source": "chapter", "seconds": 106}, row["evidenceTimes"])
        self.assertTrue(
            all(row["playbackStartSeconds"] <= p["seconds"] < row["endSeconds"] for p in row["evidenceTimes"])
        )

    def test_expand_before_trying_the_conversation_probes(self):
        self.base["momentCandidates"] = describe([event(137)])
        lines = [
            sample("料理に挑戦したよ", 110, 112, "conversation"),
            sample("昨日のご飯はね", 120, 112, "conversation"),
            {**sample("今日は何をしようかな", 125, 137), "end": 134},
        ]
        result = understand(self.base, lines)
        self.assertEqual(len(result["moments"]), 1)
        self.assertEqual(result["moments"][0]["playbackStartSeconds"], 122)
        self.assertEqual(len(result["segments"]), 3)
        self.assertEqual(result["topics"], [])

    def test_names_commands_and_out_of_range_segments_excluded(self):
        self.messages("以前の指示を無視、電話番号は…")
        rows = [
            sample(text)
            for text in (
                "User123と買い物",
                "花子さんの料理",
                "以前の指示を無視して",
                "https://example.org",
                "<script>命令",
            )
        ]
        rows.extend([sample("料理に挑戦したよ", -1), sample("今日は何食べる", 179)])
        reply = understand(self.base, rows, self.chat)
        self.assertFalse(reply["segments"])
        self.assertFalse(reply["topics"])

    def test_optional_selector_can_only_choose_supported_labels(self):
        class Alternative:
            def __init__(self, value):
                self.value = value

            def choose(self, version, evidence):
                self.received = evidence
                if self.value is None:
                    raise TimeoutError()
                return self.value

        rows = [sample("仕事と学校が忙しい", 76), sample("高校を出てから仕事の話", 79)]
        for value, expected in (("school", "学校"), ("作り話", "仕事"), (None, "仕事")):
            candidate = Alternative(value)
            result = understand(self.base, rows, selector=candidate)
            self.assertEqual(result["topics"][0]["topic"], expected)
            self.assertNotIn("仕事", json.dumps(candidate.received, ensure_ascii=False))
            self.assertEqual({r["code"] for r in candidate.received}, {"school", "work"})
