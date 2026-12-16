"""The harmonic stimulus is a proxy for modulation, not labeled human speech."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

from audio_features import AUDIO_FIELDS, extract_audio, frame_statistics, score_audio
from signal_cache import observations

RATE = 16000


def audio_cases():
    rng = np.random.default_rng(129)
    t = np.arange(16000) / RATE
    tone = np.sin(2 * np.pi * 730 * t)
    bass = np.sin(2 * np.pi * 62 * t)
    f = 170 + 18 * np.sin(t * 17) + 7 * np.sin(t * 42)
    phi = 2 * np.pi * np.cumsum(f) / RATE
    voice = (
        0.65 * np.sin(phi) + 0.24 * np.sin(2 * phi) + 0.12 * np.sin(3 * phi) + 0.08 * np.sin(7 * phi)
    ) * (0.55 + 0.37 * np.sin(t * 34) + 0.07 * np.sin(t * 47))
    noise = rng.uniform(-1, 1, len(t))
    melody = 0.25 * (np.sin(2 * np.pi * 220 * t) + np.sin(2 * np.pi * 330 * t) + np.sin(2 * np.pi * 440 * t))
    ping = np.where(t < 0.16, tone * 0.85 * np.exp(-t * 12), 0)
    impulse = np.where((t > 0.3) & (t < 0.36), noise * 0.8, 0)
    return {
        "voice": voice,
        "tone": tone,
        "low": bass,
        "noise": noise,
        "music": melody,
        "ping": ping,
        "impact": impulse,
        "mute": np.zeros(RATE),
    }


def sample(kind, gain=0.4):
    waves = audio_cases()
    buf = np.tile(waves["voice"] * 0.11, (180, 1))
    buf[86:89] = waves[kind] * gain
    data = frame_statistics((buf * 32767).astype(np.int16))
    data["db"] = 10 * np.log10(np.maximum(1e-10, (buf**2).mean(axis=1)))
    return data


class AcousticTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = {k: sample(k) for k in audio_cases()}

    def test_reusing_waveform_preserves_signed_spectrum_and_input(self):
        # Rectifying the waveform before windowing would double this 250 Hz tone.
        samples = (16000 * np.sin(2 * np.pi * 250 * np.arange(RATE) / RATE)).astype("<i2")
        samples[0] = -32768
        pcm = np.tile(samples, 16)
        before = pcm.tobytes()
        batched = frame_statistics(pcm)
        self.assertEqual(pcm.tobytes(), before)
        self.assertEqual(batched["peak"][0], 0)
        np.testing.assert_allclose(batched["pitchBand"], 8, atol=1e-5)
        single = frame_statistics(np.frombuffer(before[:2 * RATE], dtype="<i2"))
        for key in single:
            np.testing.assert_allclose(batched[key], np.repeat(single[key], 16), atol=1e-6)

    def test_modulation_beats_louder_effects(self):
        voice = score_audio(self.data["voice"])
        self.assertGreater(voice["score"][86], 0.45)
        self.assertGreater(voice["speech"][86], 0.35)
        for kind, data in self.data.items():
            if kind == "voice":
                continue
            with self.subTest(kind=kind):
                result = score_audio(data)
                self.assertLess(result["score"][86:89].max(), 0.18)
                self.assertGreater(result["risk"][86], 0.7)

    def test_stable_under_changes_in_gain(self):
        original = self.data["voice"]
        lower = {**original, "db": original["db"] - 9, "peak": original["peak"] - 9}
        a, b = (score_audio(d)["score"] for d in (original, lower))
        self.assertEqual(np.argmax(a), np.argmax(b))
        self.assertAlmostEqual(float(a[86]), float(b[86]), places=4)

    def test_no_floor_for_extended_silence_or_fixed_tone(self):
        for kind in ["tone", "mute", "music", "low"]:
            pcm = np.tile(audio_cases()[kind], (32, 1))
            data = frame_statistics((pcm * 32767).astype(np.int16))
            data["db"] = 10 * np.log10(np.maximum(1e-10, (pcm**2).mean(axis=1)))
            result = score_audio(data)
            self.assertLess(result["score"].max(), 0.05)
            self.assertTrue(all(np.isfinite(v).all() for v in result.values()))

    def test_odd_length_one_decode_and_independent_cache(self):
        def decode(_file, _duration, _interval, on_bucket):
            for i in range(17):
                on_bucket(bytes(32000))
            on_bucket(bytes(16000))
            return [-100.0] * 18

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch("audio_features.analyze_audio_db", side_effect=decode) as decoder,
        ):
            path = Path(tmp) / "input.aac"
            path.write_bytes(b"fingerprint")

            def run():
                return observations(
                    path,
                    "audio",
                    AUDIO_FIELDS,
                    17.5,
                    "98",
                    0,
                    path.parent,
                    None,
                    lambda: extract_audio(path, 17.5),
                )

            data, hit, key = run()
            self.assertFalse(hit)
            self.assertEqual(len(data["active"]), 18)
            self.assertEqual(data["db"].min(), -100)
            self.assertEqual(data["peak"][-1], -100)
            self.assertTrue(run()[1])
            self.assertEqual(decoder.call_count, 1)
            path.write_bytes(b"replacement")
            self.assertNotEqual(run()[2], key)
            self.assertEqual(decoder.call_count, 2)

    def test_caps_one_or_two_seconds_and_steady_gain(self):
        for n in (1, 2):
            data = {k: np.zeros(n, dtype=np.float32) for k in AUDIO_FIELDS}
            data["db"].fill(-100)
            result = score_audio(data)
            self.assertEqual(result["score"].max(), 0)
            self.assertEqual(result["speech"].max(), 0)
