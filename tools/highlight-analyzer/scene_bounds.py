"""Context-aware playback and end times. All positions are on the VOD clock."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import pairwise

import numpy as np

from event_detection import Peak
from signal_cache import unit, window


@dataclass(slots=True)
class Scene:
    peak: Peak
    start: float
    cause: float
    playback: float
    end: float
    boundary: str
    recognition_anchor: int | None = None


def _cause(peak: Peak, speech, onset, delay: int, have_audio: bool):
    # Chat-only evidence points to a likely preceding cause, never to the
    # exact words or an action that cannot be observed.
    anchor = peak.audio if peak.audio is not None else max(0, peak.second - delay)
    if not have_audio:
        return anchor, "reactionEstimate"
    earliest = max(0, anchor - 32)
    # Preserve a longer lead-in in continuing conversation. A pause followed
    # by clear activity is preferable to a cut through the utterance.
    for i in range(anchor, earliest, -1):
        if i < 2:
            continue
        if max(speech[i - 2 : i]) < 0.22 and max(speech[i : min(len(speech), i + 3)]) >= 0.35:
            # A new utterance can itself be the response. Keep the setup
            # across a short breath, especially for a shared reaction.
            if anchor - i <= 5 and i >= 5:
                prior = speech[max(0, i - 14) : i - 2]
                if len(prior) and np.count_nonzero(prior > 0.38) >= 3 and max(prior[-5:]) > 0.38:
                    for j in range(i - 3, max(1, i - 19), -1):
                        if max(speech[j - 2 : j]) < 0.22 and speech[j] >= 0.28:
                            return j, "precedingTurn"
                    return max(0, i - 12), "precedingTurn"
            return i, "pause"
    if anchor <= 3:
        return 0, "edge"
    first = max(0, anchor - 13)
    targets = onset[first : anchor - 1]
    if len(targets) and float(targets.max()) >= 0.6:
        return first + int(targets.argmax()), "onset"
    context = float(np.mean(speech[first:anchor]))
    return max(0, anchor - (12 if context > 0.40 else 6)), "context"


def shifted_lead(lead: int, start: int, peak: int, prior: int, speech) -> int:
    """Avoid splitting a phrase in the padding before the estimated scene."""
    if lead < 2 or min(speech[lead - 1], speech[lead]) < 0.25:
        return lead
    # Do not enter the preceding scene or shorten an already brief lead.
    latest = min(start, max(lead, peak - 7))
    if latest <= prior:
        return lead

    def cost(second: int) -> float:
        left, right = float(speech[second - 1]), float(speech[second])
        return 0.7 * min(left, right) + 0.3 * max(left, right) + 0.065 * abs(second - lead)

    return min(range(max(1, prior, lead - 3), latest + 1), key=cost)


def outer_pause(cut: int, limit: int, speech) -> int:
    """Only extend a transcript-derived boundary, and only to a nearby pause."""
    step = 1 if limit > cut else -1
    for at in range(cut, cut + step * (min(8, abs(limit - cut)) + 1), step):
        if at <= 0 or at >= len(speech):
            break
        if min(speech[at - 1], speech[at]) < 0.25:
            return at
    return cut


def scenes(peaks: list[Peak], a: dict, chat: dict, c: dict, duration: float, delay: int, have_audio: bool):
    speech = a["speech"]
    responses = window(chat["responses"], 5)
    quiet = unit(1 - 0.6 * speech - 0.2 * a["score"] - 0.2 * c["score"])
    result = []
    for p in sorted(peaks, key=lambda e: e.second):
        cause, kind = _cause(p, speech, a["onset"], delay, have_audio)
        start = max(0, cause - (2 if kind in ("context", "reactionEstimate") else 1))
        playback = max(0, start - (2 if kind in ("pause", "onset", "edge") else 3))
        if kind == "pause" and p.second - playback < 7:
            playback = max(0, p.second - 7)
        last = max(p.second, p.chat if p.chat is not None else 0)
        end = min(duration, last + 12)
        if have_audio:
            # Extend through responses with a ceiling. If no break is found,
            # leave a short tail rather than automatically selecting 30 s.
            for i in range(last + 4, min(len(speech) - 1, last + 29)):
                if max(speech[i : i + 2]) < 0.25 and responses[i] <= 0.5 and c["score"][i] < 0.30:
                    end = min(duration, i + 1)
                    break
                if responses[i] > 0.8 or c["score"][i] > 0.48:
                    end = min(duration, i + 4)
        else:
            for i in range(last + 4, min(len(speech), last + 21)):
                if responses[i] <= 0.5 and c["score"][i] < 0.22:
                    end = min(duration, i + 2)
                    break
        result.append(Scene(p, start, cause, playback, end, kind))

    # Split two distinct contexts at a low-activity point, preserving both
    # anchors. A crossed pair is handled at event deduplication.
    for left, right in pairwise(result):
        if left.end <= right.playback:
            continue
        lo = max(left.peak.second, left.peak.chat or 0) + 1
        hi = right.peak.second
        if hi < lo:
            continue
        # Leave both a reaction tail and a lead-in even when the quietest
        # spot is right on the next peak.
        margin = hi - lo
        earliest = lo + min(3, margin // 3)
        latest = hi - min(7, margin // 2)
        center = (earliest + latest) / 2
        candidates = np.arange(earliest, latest + 1)
        quality = quiet[earliest : latest + 1] - 0.25 * np.abs(candidates - center) / max(1, margin)
        cut = earliest + int(quality.argmax())
        left.end = min(left.end, cut)
        right.playback = max(right.playback, cut)
        right.start = max(right.start, right.playback)
        if right.cause < right.start:
            right.cause = right.start
            right.boundary = "neighbor"
    if have_audio:
        # Adjust the player lead only after resolving overlaps. Moving a lead
        # must never remove the preceding event's reaction tail.
        prior = 0
        for scene in result:
            # A player-only padding change must not move the waveform used
            # for recognition, invalidate prior transcripts or shift topics.
            scene.recognition_anchor = int(scene.playback)
            scene.playback = shifted_lead(
                int(scene.playback), int(scene.start), scene.peak.second, prior, speech
            )
            prior = int(scene.end)
    return sorted(result, key=lambda item: -item.peak.rank_score)
