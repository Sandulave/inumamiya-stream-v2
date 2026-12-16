"""Japanese chat signals. No bodies, display names or user identifiers leave extraction."""

from __future__ import annotations

import math
import re
import unicodedata
from codecs import BOM_UTF8
from collections import Counter, deque
from pathlib import Path

import ijson
import numpy as np

from chat_json import OFFSET_FIELDS, ChatJsonError, iter_comment_times
from signal_cache import local_stats, unit, window

_KANA = str.maketrans({i: i - 0x60 for i in range(0x30A1, 0x30F7)})
_REPEAT = re.compile(r"(.)\1{2,}")
_SPACE = re.compile(r"[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+")
_BOT = re.compile(
    r"^(?:nightbot|moobot|streamelements|streamlabs|commanderroot|wizebot|botrix|fossabot|soundalerts)$"
)
_GREETING = re.compile(
    r"^(?:(?:おはよ[うー]?(?:ございます)?|こんにち[はわ]|こんば[んわ][はわ]?|こん|おやすみ(?:なさい)?|"
    r"ども|どうも|初見です|(?:配信)?お(?:つ|疲)(?:かれ|れ)?(?:様|さま)?(?:です|でした)?|乙|わこつ(?:です)?|"
    r"またね|ぽやしみ|inumam(?:domo|poyasimi))[!?ー。~〜っ]*)+$"
)
_RAID = re.compile(r"れいど|raid(?:ed)?|から来ました|からきました|初見さんいらっしゃい")
_EMOJI = re.compile(r"[\U0001f300-\U0001faff\u2600-\u27ff]")
_LINK = re.compile(r"https?://|^![a-z]")
# A title containing the word for a comeback is not a reaction to one.
# Require an independent word or an expression about the outcome.
COMEBACK_CUE = r"(?:逆転|ぎゃくてん)(?=$|[!?。、「」]|勝|負け|劇|し|する|すれ|でき|され|だ|狙|ねら|ある|な[いしら]|に成功|の(?:一|芽|勝|可能|ふらぐ))"
# These words also describe routine game mechanics. Mark them provisionally
# until we can check the number of distinct participants in a short burst.
_BREAKAGE = re.compile(r"(?:壊|こわ)(?:れ|した|して|[さす])|故障|ばぐった|割れた")
_REACTIONS = {
    "laugh": r"草|笑(?:った|う|える|$)|わろ[たす]|わらた|おもろ|おもしろ|面白|爆笑|[😂🤣😆]|(?<![a-z])w+(?![a-z])",
    "surprise": r"^(?:え[ぇえー]*|は|あ[あー]*|まじ|うそ|嘘|おっ?)[!?。~〜]*$|びっくり|驚|まじか|まさか|うわ[ぁあ]|[!?][!?]|[😱😲]|叫[びぶん]|絶叫",
    "retort": r"なんでや|なんだ(?:それ|こいつ)|どういうこと|おいおい|おかしい|じゃね[えぇー]|それはそう|なにして|何して|お前[がも]|つっこみ",
    "praise": r"ないす|上手|うま[いすっ]|すご[いすっ]|すげ|最高|天才|さすが|流石|おめで|神[プぷ]|お見事|^gg[!]*$|👏",
    "cheer": r"きた[あぁー!]|きたきた|きちゃ|きたー|いけ[ぇえー!]|うお[ぉおー]|熱い|あつい|がんば|頑張|おお[ー!]|🔥",
    "empathy": r"わかる|分かる|それな|ほんとそれ|確かに|たしかに|あるある|共感|なるほど",
    "confusion": r"^ん[?ー]+$|^\?+$|困惑|どうして|なぜ|わからん|意味不明|どうなっ|なんだこれ",
    "mishap": r"事故|やらか|おわった|終わった|やば[いすっ]|まさかの|嘘だろ|予想外|悲鳴|鼓膜|耳が",
    "tension": rf"惜し|おしい|ぎりぎり|あと少し|あとちょ|{COMEBACK_CUE}|接戦|緊張|どきどき|あぶな|危な|勝った|負けた|clutch",
}
PATTERNS = {name: re.compile(pattern) for name, pattern in _REACTIONS.items()}
TAGS = tuple(PATTERNS)
_PENDING = 1 << len(TAGS)
_MISHAP = 1 << TAGS.index("mishap")
CHAT_FIELDS = (
    "count",
    "effective",
    "unique10",
    "unique30",
    "reactors10",
    "responses",
    "emote",
    "echo",
    "template",
    "repeat",
    "short",
    "close",
) + TAGS
# Compact storage also permits out-of-order comments. Only salted, in-process
# hashes are used for equality. They never enter the cache.
_DTYPE = [
    ("time", "f8"),
    ("actor", "i8"),
    ("phrase", "i8"),
    ("tags", "u2"),
    ("length", "u2"),
    ("quality", "f4"),
    ("emote", "u1"),
]


def normalize(value: str) -> str:
    text = unicodedata.normalize("NFKC", value[:1024]).casefold().translate(_KANA)
    return _REPEAT.sub(r"\1\1", _SPACE.sub("", text))


def classify(text: str, name: str = "", has_emote: bool = False) -> tuple[int, float, bool]:
    tags = sum(1 << i for i, pattern in enumerate(PATTERNS.values()) if pattern.search(text))
    emote = has_emote or bool(_EMOJI.search(text))
    quality = 1.0
    if _BOT.fullmatch(name.casefold()) or _LINK.search(text):
        quality = 0.035
    elif _GREETING.fullmatch(text) or _RAID.search(text):
        quality = 0.22 if tags else 0.12
    elif not text and not emote:
        quality = 0.35
    return tags, quality, emote


def comment_body(comment: dict) -> str:
    """Use the same text for reaction counts and for screening spoken readouts."""
    raw = comment.get("message")
    message = raw if isinstance(raw, dict) else {}
    for value in (message.get("body"), comment.get("body"), raw):
        if isinstance(value, str) and value.strip():
            return value
    fragments = message.get("fragments")
    if isinstance(fragments, list) and all(
        isinstance(x, dict) and isinstance(x.get("text"), str) for x in fragments
    ):
        return "".join(x["text"] for x in fragments)
    return ""


def _events(path: Path, duration: float, offset: float, vod_id: str | None):
    # Use the same strict full-file check as acquisition and classic scoring,
    # including the tail, before materializing individual small comment objects.
    for _ in iter_comment_times(path, vod_id):
        pass
    fields = tuple(sorted(prefix.rsplit(".", 1)[1] for prefix in OFFSET_FIELDS))
    try:
        with path.open("rb") as source:
            if source.peek(3).startswith(BOM_UTF8):
                source.read(3)
            for comment in ijson.items(source, "comments.item", use_float=True):
                when = float(next(comment[k] for k in fields if k in comment)) - offset
                if not 0 <= when < duration:
                    continue
                raw = comment.get("message")
                message = raw if isinstance(raw, dict) else {}
                viewer = comment.get("commenter")
                viewer = viewer if isinstance(viewer, dict) else {}
                name = str(viewer.get("name") or viewer.get("display_name") or comment.get("user_name") or "")
                identity = str(viewer.get("_id") or viewer.get("id") or name.casefold())
                # Treat missing IDs as a single unknown participant.
                actor = hash(identity)
                text = normalize(comment_body(comment))
                tags, quality, emote = classify(text, name, bool(message.get("emoticons")))
                if quality >= 0.5 and _BREAKAGE.search(text):
                    tags |= _PENDING
                yield when, actor, hash(text), tags, len(text), quality, emote
    except (ijson.JSONError, OSError, UnicodeError, ValueError, TypeError, OverflowError) as exc:
        raise ChatJsonError("チャット特徴量を取得できません。") from exc


def _resolve_breakage(events: np.ndarray) -> None:
    """Promote only posts covered by a ten-second, multi-viewer response.

    Events are time-sorted. Each matching post enters and leaves the window
    at most once. Overlapping windows mark an event at most once.
    """
    masks = events["tags"]
    eligible = np.flatnonzero(masks & _PENDING)
    if not len(eligible):
        return
    masks[eligible] ^= _PENDING
    if len(eligible) < 3:
        return
    actors, phrases = Counter(), Counter()
    left = covered = 0
    for right, index in enumerate(eligible):
        current = events[index]
        while current["time"] - events[eligible[left]]["time"] >= 10:
            old = events[eligible[left]]
            for counter, key in ((actors, old["actor"]), (phrases, old["phrase"])):
                counter[key] -= 1
                if not counter[key]:
                    del counter[key]
            left += 1
        actors[current["actor"]] += 1
        phrases[current["phrase"]] += 1
        if len(actors) >= 3 and len(phrases) >= 2:
            masks[eligible[max(covered, left) : right + 1]] |= _MISHAP
            covered = right + 1


def extract_chat(path: Path, duration: float, vod_id: str | None = None, offset: float = 0) -> dict:
    size = math.ceil(duration)
    data = {name: np.zeros(size, dtype=np.float32) for name in CHAT_FIELDS}
    events = np.fromiter(_events(path, duration, offset, vod_id), dtype=_DTYPE)
    if len(events) > 1 and np.any(events["time"][1:] < events["time"][:-1]):
        # Structured sorting would use the random actor/phrase hashes to
        # break ties. Preserve source order for simultaneous comments.
        events = events[np.argsort(events["time"], kind="stable")]
    _resolve_breakage(events)
    actors, phrases = {}, {}
    recent = deque()

    # Difference arrays cover only a participant's union of affected windows.
    def participate(field: str, t: int, width: int, previous: int):
        lo, hi = max(0, t - (width - 1) // 2, previous + width // 2 + 1), min(size, t + width // 2 + 1)
        if lo < hi:
            data[field][lo] += 1
            if hi < size:
                data[field][hi] -= 1

    prior_time = -100.0
    for when, actor, phrase, mask, length, reliability, emote in events:
        t, mask, quality = int(when), int(mask), float(reliability)
        while recent and recent[0][0] < when - 35:
            old, person, text = recent.popleft()
            if person in actors and actors[person][0] == old:
                actors.pop(person, None)
            if text in phrases and phrases[text][0] == old:
                phrases.pop(text, None)
        last, last_text, prior_reaction, last_valid, prior_tags = actors.get(
            actor, (-100.0, None, -100, -100, {})
        )
        streak = when - last
        repeat = (streak < 12 and phrase == last_text) or streak < 4
        strength = quality * (
            0.12 if repeat and phrase == last_text else 0.32 if repeat else 0.7 if streak < 8 else 1.0
        )
        same = phrases.get(phrase)
        shared = same is not None and same[1] != actor and when - same[0] < 12 and length >= 2
        if shared and length > 15:
            strength *= 0.35
        if shared and length <= 15 and quality >= 0.5:
            data["echo"][t] += strength
        if quality >= 0.5:
            participate("unique10", t, 10, last_valid)
            participate("unique30", t, 30, last_valid)
            last_valid = t
            if mask or emote:
                participate("reactors10", t, 10, prior_reaction)
                prior_reaction = t
        data["count"][t] += 1
        data["effective"][t] += strength
        data["template"][t] += quality < 0.5
        data["repeat"][t] += repeat
        data["short"][t] += strength * (0 < length <= 7)
        data["close"][t] += strength * (when - prior_time < 2)
        data["emote"][t] += strength * bool(emote)
        data["responses"][t] += strength * (1.0 if mask else 0.48 if emote else 0.0)
        # Use one vote per person, per tag, in each ten-second window.
        # Two unrelated replies are not evidence of two people laughing.
        if mask and quality >= 0.5:
            for i, tag in enumerate(TAGS):
                if mask & (1 << i):
                    participate(tag, t, 10, prior_tags.get(tag, -100))
                    prior_tags[tag] = t
        actors[actor] = (when, phrase, prior_reaction, last_valid, prior_tags)
        phrases[phrase] = (when, actor)
        recent.append((when, actor, phrase))
        prior_time = when

    for key in ("unique10", "unique30", "reactors10", *TAGS):
        np.cumsum(data[key], out=data[key])
    return data


def score_chat(data: dict) -> dict:
    effective = data["effective"]
    c5, c10, c30, c60 = (window(effective, w) for w in (5, 10, 30, 60))
    u10, u30, r10 = (data[k] for k in ("unique10", "unique30", "reactors10"))
    replies = window(data["responses"], 10)
    med, mad = local_stats(c10, 240)
    # A robust spread cannot fall to zero in sparse chat. Shrink to an
    # empirical counting-noise floor and an absolute multi-person threshold.
    scale = np.maximum(1.4826 * mad, np.sqrt(1 + med))
    burst = unit((c10 - med) / (3.4 * scale))
    global_high = max(3.5, float(np.quantile(c10, 0.98)))
    level = unit(c10 / global_high)
    focus = unit((0.55 * c5 + 0.45 * c10 - 0.18 * c30) / (1.5 + 0.22 * c60))
    spread = unit(u10 / np.maximum(2, window(data["count"], 10)))
    participation = unit((u10 - 0.6) / 3.4) * 0.78 + unit((u30 - 1) / 5) * 0.22
    response = unit((0.5 * replies + 0.5 * r10 + 0.25 * window(data["echo"], 10)) / 2.8)
    compact = unit(window(data["short"] + data["close"], 5) / (1 + c5))
    activity = 0.38 * burst + 0.26 * level + 0.22 * focus + 0.14 * compact
    support = (0.30 + 0.70 * unit((u10 - 1) / 2)) * (0.70 + 0.30 * spread)
    # Do not create a ten-second flat peak between actual comments.
    center = 0.66 + 0.34 * unit(effective + 0.4 * window(effective, 3))
    score = unit((0.59 * activity + 0.41 * response) * support + 0.14 * participation) * center
    return {
        "score": score,
        "activity": activity,
        "people": participation,
        "reaction": response,
        "burst": burst,
        "median": med,
        "count10": window(data["count"], 10),
    }
