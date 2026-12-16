import unittest

import numpy as np

from audio_features import AUDIO_FIELDS, score_audio
from chat_features import CHAT_FIELDS, score_chat
from event_detection import Ranking, find_events, maxima, prepare_signals
from reaction_delay import DEFAULT_DELAY, distribution
from scene_bounds import outer_pause, scenes, shifted_lead


def fixture(n, audio_peaks=(), reactions=()):
    audio = {key: np.zeros(n, dtype=np.float32) for key in AUDIO_FIELDS}
    audio["db"][:] = -36
    chat = {key: np.zeros(n, dtype=np.float32) for key in CHAT_FIELDS}
    for t in reactions:
        for field in ("count", "effective", "responses", "short", "laugh"):
            chat[field][t] = 4
        for field in ("unique10", "unique30", "reactors10"):
            chat[field][max(0, t - 4) : t + 6] = 4
    a = score_audio(audio)
    for t in audio_peaks:
        a["score"][t] = 0.95
        a["rise"][t] = 0.9
        a["onset"][t] = 0.9
        a["speech"][max(t - 6, 0) : t + 4] = 0.9
        a["risk"][t] = 0
    return audio, a, chat, score_chat(chat)


class ReactionModelTests(unittest.TestCase):
    def test_removed_signals_are_not_reused_for_boundaries_or_display(self):
        audio, a, chat, c = fixture(300, [80], [85])
        tested, raw, scored = prepare_signals(audio, a, chat, c, Ranking(rms_only=True, count_only=True))
        self.assertFalse(any(tested["onset"]))
        self.assertFalse(any(tested["speech"]))
        self.assertFalse(any(raw["responses"]))
        self.assertFalse(any(scored["reaction"]))
        self.assertFalse(any(raw["unique10"]))
        self.assertEqual(scored["count10"][85], 4)
        self.assertGreater(scored["score"][85], 0)
        _, untagged, without = prepare_signals(audio, a, chat, c, Ranking(chat_content=False))
        self.assertFalse(any(untagged["responses"]))
        self.assertFalse(any(without["reaction"]))
        self.assertEqual(untagged["unique10"][85], 4)
        self.assertTrue(any(a["onset"]))
        self.assertTrue(any(chat["responses"]))

    def test_synthetic_delays_and_noise(self):
        rng = np.random.default_rng(99)
        speech = rng.random(3000) * 0.08
        feedback = rng.random(3000) * 0.1
        times = rng.choice(np.arange(20, 2950), size=50, replace=False)
        speech[times] = 1.0
        for shift in (3, 7, 11, 14):
            reactions = feedback.copy()
            reactions[times + shift] = 1.0
            self.assertLessEqual(abs(distribution(speech, reactions)["seconds"] - shift), 1)
            self.assertEqual(distribution(speech, reactions)["method"], "crossCorrelation")
        for noise in [np.zeros(3000), rng.random(3000), np.roll(speech, -10)]:
            self.assertEqual(distribution(speech, noise), {"seconds": DEFAULT_DELAY, "method": "fallback"})

    def test_sparse_or_periodic_not_a_delay(self):
        regular = np.zeros(1000)
        regular[5::20] = 1
        self.assertEqual(distribution(regular, np.roll(regular, 9))["method"], "fallback")
        one = np.zeros(1000)
        one[20:30] = 1
        self.assertEqual(distribution(regular, one)["method"], "fallback")

    def test_multisignal_beats_loud_only_and_separates_events(self):
        data = fixture(3600, [60, 80, 205, 207, 900], [213, 908])
        events, stats = find_events(*data)
        self.assertEqual({e.second for e in events[:2]} & {205, 207, 900}, {e.second for e in events[:2]})
        self.assertEqual(len([e for e in events if 203 <= e.second <= 208]), 1)
        self.assertEqual(events[0].category, "laugh")
        self.assertEqual(events[0].evidence, "multiple")
        self.assertLessEqual(len(events), 10)
        self.assertGreater(stats["supportedCandidates"], len(events))

    def test_silence_and_partial_inputs(self):
        self.assertFalse(find_events(*fixture(100))[0])
        self.assertFalse(find_events(*fixture(1))[0])
        c = find_events(*fixture(100, [], [10]))[0]
        self.assertIsNone(c[0].audio)
        a = find_events(*fixture(100, [35], []))[0]
        self.assertIsNone(a[0].chat)
        self.assertEqual(a[0].category, "voice")
        self.assertTrue(all(e.evidence != "multiple" for e in c + a))

    def test_variable_delay_and_no_lookahead_on_reverse(self):
        data = fixture(3000, [100, 400, 700, 1000], [103, 409, 713, 970])
        events, _ = find_events(*data)
        self.assertEqual(
            sorted(e.chat - e.audio for e in events if e.audio is not None and e.chat is not None), [3, 9, 13]
        )
        self.assertFalse(any(e.audio == 1000 and e.chat == 970 for e in events))
        with self.assertRaises(ValueError):
            find_events(*data, Ranking(delay="future"))

    def test_actual_response_required_even_at_vod_end_or_ablation(self):
        for sound, post, n in [(196, 195, 200), (200, 217, 400), (200, 202, 400)]:
            for delay in ("adaptive", "none", "fixed"):
                events, _ = find_events(*fixture(n, [sound], [post]), Ranking(delay=delay))
                self.assertTrue(events)
                for item in events:
                    if item.chat is not None:
                        self.assertEqual(item.chat, post)
                    if item.audio is not None and item.chat is not None:
                        self.assertGreaterEqual(post, sound)

    def test_no_diversity_keeps_the_audio_cap(self):
        inputs = fixture(600, [30, 100, 200, 300, 400])
        self.assertEqual(len(find_events(*inputs, Ranking(diversity=False))[0]), 1)

    def test_edges_and_plateau(self):
        self.assertEqual(list(maxima(np.array([2, 1, 3, 3, 0, 4]), 1)), [0, 2, 5])
        data = fixture(600, [0, 590], [4, 599])
        peaks, _ = find_events(*data)
        self.assertEqual(sorted(p.second for p in peaks), [0, 590])

    def test_pause_cut_and_adjacent_intervals(self):
        data = fixture(3600, [0, 60, 75, 135, 3595], [3, 65, 82, 142, 3599])
        events, stats = find_events(*data)
        result = scenes(events, data[1], data[2], data[3], 3600, stats["delay"]["seconds"], True)
        ordered = sorted(result, key=lambda item: item.peak.second)
        self.assertEqual(ordered[0].playback, 0)
        self.assertEqual(ordered[-1].end, 3600)
        self.assertGreater(len(ordered), 3)
        for i, item in enumerate(ordered):
            self.assertLessEqual(item.playback, item.start)
            self.assertLessEqual(item.start, item.cause)
            self.assertLessEqual(item.cause, item.peak.second)
            self.assertGreater(item.end, max(item.peak.second, item.peak.chat or 0))
            if i:
                self.assertGreaterEqual(item.playback, ordered[i - 1].end)
        target = next(r for r in result if r.peak.second == 135)
        self.assertEqual(target.cause, 129)
        self.assertIn(target.playback, [126, 127])
        self.assertTrue(target.end < 155)

    def test_lead_prefers_a_pause_without_losing_context(self):
        activity = np.full(40, 0.85)
        activity[12:14] = 0.03
        self.assertEqual(shifted_lead(11, 13, 24, 0, activity), 13)
        # The event is closer. Moving to 13 would miss the seven-second lead.
        self.assertLessEqual(shifted_lead(11, 13, 19, 0, activity), 12)
        activity[12:14] = 0.85
        activity[7:9] = 0.03
        self.assertEqual(shifted_lead(11, 13, 24, 0, activity), 8)
        self.assertEqual(shifted_lead(11, 13, 24, 10, activity), 11)
        self.assertEqual(shifted_lead(11, 11, 12, 11, activity), 11)

    def test_transcript_padding_is_bounded_to_the_first_break_and_the_neighbor(self):
        speech = np.ones(30)
        speech[5] = speech[18] = 0.10
        self.assertEqual(outer_pause(10, 4, speech), 6)
        self.assertEqual(outer_pause(10, 7, speech), 10)
        self.assertEqual(outer_pause(10, 25, speech), 18)
        self.assertEqual(outer_pause(10, 17, speech), 10)
        self.assertEqual(outer_pause(8, 20, speech), 8)
        self.assertEqual(outer_pause(5, 0, speech), 5)
        self.assertEqual(outer_pause(0, 0, speech), 0)
        self.assertEqual(outer_pause(30, 30, speech), 30)

    def test_leave_a_quiet_cut_and_vod_edge_unchanged(self):
        activity = np.full(30, 0.95)
        self.assertEqual(shifted_lead(0, 1, 7, 0, activity), 0)
        self.assertEqual(shifted_lead(9, 12, 19, 0, activity), 9)
        activity[8] = 0.11
        activity[10:12] = 0
        self.assertEqual(shifted_lead(9, 12, 19, 0, activity), 9)

    def test_chat_only_pre_roll_and_end(self):
        data = fixture(600, [], [10, 599])
        items, _ = find_events(*data)
        result = scenes(items, data[1], data[2], data[3], 600, 7, False)
        self.assertEqual(min(s.playback for s in result), 0)
        self.assertEqual(max(s.end for s in result), 600)
        self.assertTrue(all(s.boundary == "reactionEstimate" for s in result))
