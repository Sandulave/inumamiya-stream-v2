"""Fuse independent candidate streams and rank only locally supported events."""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass

import numpy as np

from chat_features import TAGS, score_chat
from reaction_delay import DEFAULT_DELAY, distribution, pair_weight
from signal_cache import unit, window


@dataclass(frozen=True)
class Ranking:
    # Alternate configurations are for offline ablations, never web parameters.
    delay: str = "adaptive"
    chat_content: bool = True
    diversity: bool = True
    rms_only: bool = False
    count_only: bool = False
    max_per_hour: float = 7.5
    audio_share: float = 0.42
    max_candidates: int = 72


@dataclass(slots=True)
class Peak:
    second: int
    audio: int | None
    chat: int | None
    score: float
    category: str
    categories: tuple[str, ...]
    reasons: tuple[str, ...]
    evidence: str
    reaction_tags: tuple[str, ...]
    pair: float
    features: dict
    rank_score: float = 0.0


def maxima(values: np.ndarray, floor: float):
    """First point of a plateau, including both VOD edges."""
    left, right = np.r_[-1.0, values[:-1]], np.r_[values[1:], -1.0]
    return np.flatnonzero((values >= floor) & (values > left) & (values >= right))


def classify_tags(counts: dict, users: int, reactors: int) -> tuple[tuple, tuple]:
    if users < 2 or reactors < 2:
        return (), ()
    # A single pun or sarcastic 'great' cannot label the entire event.
    tags = tuple(k for k, v in sorted(counts.items(), key=lambda x: -x[1]) if v >= 2)
    categories = []
    for tag in tags:
        if tag == "laugh":
            kind = "laugh"
        elif tag in ("surprise", "mishap", "confusion"):
            kind = "surprise"
        elif tag in ("praise", "cheer", "tension"):
            kind = "excitement"
        else:
            kind = "interaction"
        if kind not in categories:
            categories.append(kind)
    return tuple(categories[:3]), tags[:3]


def _seeds(a, c, chat, estimate, opt: Ranking):
    score = a["score"]
    chatter = c["score"]
    n = len(score)
    # Distributed audio thresholds retain only unusual peaks in an active VOD.
    high = float(np.quantile(score, 0.985))
    very_high = float(np.quantile(score, 0.996))
    a_floor = max(0.47, min(0.85, high))
    solo = max(0.63, min(0.965, very_high))
    over_bed = window(score, 17) / 17
    sustained = window(score, 5) / 5
    chat_points = np.where(chat["count"] > 0, chatter, 0)
    audio_points = maxima(score, a_floor)
    chat_peaks = maxima(chat_points, 0.25)
    c30 = window(chat["count"], 30)
    tagged = {key: chat[key] for key in TAGS} if opt.chat_content and not opt.count_only else {}
    if opt.delay == "none":
        shifts = range(1)
    elif opt.delay == "fixed":
        shifts = (DEFAULT_DELAY,)
    else:
        shifts = range(1, 17)

    def weight(lag):
        return pair_weight(lag, estimate) if opt.delay == "adaptive" else 1.0

    def select(at: int | None, ct: int | None, factor: float = 0):
        sound = float(score[at]) if at is not None else 0.0
        feedback = float(chat_points[ct]) if ct is not None else 0.0
        participants = int(chat["unique10"][ct]) if ct is not None else 0
        people = int(c["count10"][ct]) if opt.count_only and ct is not None else participants
        reactors = int(chat["reactors10"][ct]) if ct is not None else 0
        reactive = float(c["reaction"][ct]) if opt.chat_content and ct is not None else 0.0
        voice = float(a["speech"][at]) if at is not None else 0.0
        contrast = float(sound - over_bed[at]) if at is not None else 0
        impulse = float(a["risk"][at]) if at is not None else 0.0
        lift = float(a["lift"][at]) if at is not None else 0.0
        simultaneous = at is not None and ct is not None and factor >= 0.24
        # Incidental matches get little credit. Compared with audio alone,
        # independent multi-person reactions can rescue a quieter moment.
        paired = (
            simultaneous
            and people >= 2
            and feedback >= 0.30
            and sound >= 0.34
            and impulse < 0.60
            and contrast > 0.08
            and (reactors >= 1 or people >= 3 or sound >= a_floor)
        )
        collective = (people >= 3 and feedback >= 0.48) or (reactors >= 2 and feedback >= 0.37)
        if opt.count_only:
            collective = feedback >= 0.5
        exceptional = (
            at is not None
            and sound >= solo
            and impulse < 0.48
            and voice > 0.35
            and (contrast > 0.26 or (contrast > 0.15 and lift > 0.20))
            and (sustained[at] > 0.18 or voice > 0.68)
        )
        if not (paired or collective or exceptional):
            return
        if not paired:
            if collective:
                at = None
                sound = voice = lift = contrast = impulse = 0.0
            elif exceptional:
                ct = None
                feedback = reactive = 0.0
                people = participants = reactors = 0
        pair = (min(sound, feedback) * factor * (0.55 + 0.45 * reactive)) if paired else 0.0
        if paired and estimate["method"] == "fallback":
            pair *= 0.68
        sound_merit = 0.69 * sound + 0.12 * voice + 0.12 * max(0, contrast) + 0.07 * lift
        crowd_merit = 0.71 * feedback + 0.17 * reactive + 0.12 * min(1, people / 5)
        dominant = max(0.87 * sound_merit, crowd_merit)
        mixture = opt.audio_share * sound_merit + (1 - opt.audio_share) * crowd_merit
        strength = 0.60 * dominant + 0.40 * mixture + 0.22 * pair
        if paired and (reactors >= 2 or sound >= a_floor):
            strength += 0.035
        if strength < 0.31:
            return
        categories, tags = classify_tags(
            {k: float(v[ct]) for k, v in tagged.items()} if ct is not None else {}, people, reactors
        )
        reasons = []
        if at is not None:
            reasons.append("audioRise")
            if voice >= 0.6:
                reasons.append("speechLike")
            if lift > 0.45:
                reasons.append("pitchChange")
        if ct is not None:
            reasons.append("manyParticipants" if participants >= 3 else "chatActivity")
            if reactors >= 2 and opt.chat_content:
                reasons.append("sharedReaction")
            if paired:
                reasons.append("delayedResponse" if ct > at else "coincident")
        category = (
            categories[0]
            if categories
            else ("interaction" if people >= 3 or reactors >= 2 else "voice" if at is not None else "other")
        )
        when = at if at is not None else ct
        features = {
            "reaction": reactive,
            "participants": participants,
            "reactors": reactors,
            "chat30": int(c30[ct]) if ct is not None else 0,
            "speech": voice,
            "contrast": max(0, contrast),
            "risk": impulse,
        }
        tier = (
            "multiple"
            if paired and pair >= 0.14 and (reactors >= 2 or people >= 4)
            else ("single" if exceptional or collective else "tentative")
        )
        yield Peak(
            when,
            at,
            ct,
            float(strength),
            category,
            categories or (category,),
            tuple(reasons),
            tier,
            tags,
            float(pair),
            features,
        )

    # Bidirectional search: a modest audio peak can be found from strong chat
    # and a modest reaction can be found from strong audio. No global top-50 cut.
    for point in chat_peaks:
        t = int(point)
        choices = ((float(score[t - j]) * weight(j), j) for j in shifts if t >= j)
        _, lag = max(choices, default=(0, None))
        yield from select(t - lag if lag is not None else None, t, weight(lag) if lag is not None else 0.0)
    for point in audio_points:
        t = int(point)
        choices = (
            (float(chat_points[t + j]) * weight(j), j)
            for j in shifts
            if t + j < n and chat["count"][t + j] > 0
        )
        _, lag = max(choices, default=(0, None))
        yield from select(t, t + lag if lag is not None else None, weight(lag) if lag is not None else 0.0)


def separate(seeds: list[Peak], audio_score: np.ndarray, chat_score: np.ndarray) -> list[Peak]:
    """Suppress the same burst while retaining separate peaks across a trough."""
    accepted = []
    bins = {}
    for item in sorted(seeds, key=lambda e: (-e.score, e.second)):
        bucket = item.second // 30
        merge = False
        for neighbor in range(bucket - 1, bucket + 2):
            for other in bins.get(neighbor, ()):
                left, right = sorted((item.second, other.second))
                distance = right - left
                if distance > 29:
                    continue
                same_reaction = (
                    item.chat is not None and other.chat is not None and abs(item.chat - other.chat) <= 6
                )
                crossed = item.chat if item.second == left else other.chat
                if distance <= 7 or same_reaction or (crossed is not None and crossed >= right):
                    merge = True
                    break
                if distance < 14 or (item.category == other.category and distance <= 24):
                    bridge = np.maximum(audio_score[left + 2 : right - 1], chat_score[left + 2 : right - 1])
                    low = float(np.min(window(bridge, 3)[1:-1] / 3)) if len(bridge) > 2 else 1
                    if low >= 0.19 or (item.category == other.category and distance < 12):
                        merge = True
                        break
            if merge:
                break
        if not merge:
            accepted.append(item)
            bins.setdefault(bucket, []).append(item)
    return accepted


def rank(peaks: list[Peak], seconds: int, opt: Ranking):
    # Only an upper bound. No filler moments for a quiet or muted archive.
    cap = min(opt.max_candidates, max(1, math.ceil(2 + seconds * opt.max_per_hour / 3600)))
    chosen = []
    by_kind = Counter()
    by_window = Counter()
    # A small penalty spreads the first page over types and time. Repeated
    # voice-only anomalies must not crowd out other kinds of evidence.
    solo_limit = max(1, math.ceil(seconds / 3600 * 2.4))
    voice_only = 0
    pool = list(peaks)
    while pool and len(chosen) < cap:
        best = None
        best_value = -1
        for i, p in enumerate(pool):
            if voice_only >= solo_limit and p.chat is None:
                continue
            penalty = 0.10 * min(2, by_kind[p.category]) + 0.16 * min(2, by_window[p.second // 180])
            value = p.score / (1 + penalty) if opt.diversity else p.score
            if value > best_value:
                best = i
                best_value = value
        if best is None or best_value < 0.345:
            break
        p = pool.pop(best)
        p.rank_score = best_value
        chosen.append(p)
        voice_only += int(p.chat is None)
        by_kind[p.category] += 1
        by_window[p.second // 180] += 1
    return chosen


def prepare_signals(audio: dict, a: dict, chat: dict, c: dict, opt: Ranking):
    """Apply an ablation to every consumer, including boundaries and projection."""
    if (
        opt.delay not in ("adaptive", "fixed", "none")
        or not 0 <= opt.audio_share <= 1
        or not 1 <= opt.max_candidates <= 200
        or not 0 < opt.max_per_hour <= 60
    ):
        raise ValueError("Invalid ranking parameters")
    if opt.rms_only:
        rms = unit((audio["db"] + 35) / 20)
        change = unit(np.diff(rms, prepend=rms[:1]))
        a = {
            "score": rms,
            "speech": rms,
            "rise": change,
            "onset": change,
            "risk": rms * 0,
            "lift": rms * 0,
            "background": np.full_like(rms, -35),
        }
    if opt.count_only:
        count = chat["count"]
        empty = np.zeros_like(count)
        count10 = window(count, 10)
        score = unit(count10 / max(4, float(np.quantile(count10, 0.99))))
        # Count is a scoring proxy only. Never present it as an observed user count.
        chat = {"count": count, "responses": empty, "unique10": empty, "reactors10": empty}
        c = {"score": score, "activity": score, "reaction": empty, "burst": empty, "count10": count10}
    elif not opt.chat_content:
        empty = np.zeros_like(chat["count"])
        chat = {**chat, **{k: empty for k in ("responses", "echo", "reactors10", *TAGS)}}
        c = score_chat(chat)
    return a, chat, c


def find_events(audio: dict, a: dict, chat: dict, c: dict, options: Ranking | None = None):
    opt = options or Ranking()
    return detect_events(*prepare_signals(audio, a, chat, c, opt), opt)


def detect_events(a: dict, chat: dict, c: dict, opt: Ranking):
    estimate = (
        distribution(a["score"], chat["responses"] + c["score"] * unit(chat["count"]))
        if opt.delay == "adaptive"
        else {"method": opt.delay, "seconds": DEFAULT_DELAY if opt.delay == "fixed" else 0}
    )
    seeds = list(_seeds(a, c, chat, estimate, opt))
    unique = separate(seeds, a["score"], c["score"])
    selected = rank(unique, len(a["score"]), opt)
    return selected, {"delay": estimate, "supportedCandidates": len(seeds), "distinctEvents": len(unique)}
