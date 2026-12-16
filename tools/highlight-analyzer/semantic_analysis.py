"""Conservative topic extraction and contextual re-ranking for optional local ASR."""

from __future__ import annotations

import math
import re
import unicodedata
from bisect import bisect_left, bisect_right
from codecs import BOM_UTF8
from collections import Counter, defaultdict
from itertools import pairwise
from pathlib import Path
from typing import NamedTuple, Protocol

import ijson

from chat_features import COMEBACK_CUE, classify, comment_body, normalize
from chat_json import OFFSET_FIELDS
from scene_bounds import outer_pause
from scoring import format_event_timestamp
from transcription import safe_text

SEMANTIC_VERSION = "jp-topics-8"
READOUT_CHECK = "bigrams-2"
PROMPT_VERSION = "topic-choice-1"
# A safe label must be explicitly supported. An unrecognized transcript cannot
# contribute arbitrary names, pasted chat commands or invented game actions.
_DICTIONARY = {
    "gameAd": ("ゲーム広告", r"げーむ(?:内|中)?(?:の)?広告|広告(?:の|にある|に出る)げーむ"),
    "advertising": ("広告", r"広告|こまーしゃる|宣伝動画"),
    "schedule": ("配信予定", r"配信(?:予定|すけじゅーる|開始時間)|次(?:回|の)の?配信|いつ配信"),
    "comeback": ("逆転", COMEBACK_CUE),
    "subscription": ("サブスク", r"さぶすく|購読|めんばーしっぷ"),
    "phone": ("スマホ", r"すまほ|すまーとふぉん|携帯電話|iphone|あいふぉん|android"),
    "janken": ("じゃんけん", r"じゃんけん|じゃん拳|ぐーちょきぱー"),
    "food": (
        "食べもの",
        r"料理|ごはん|ご飯|食べ|おいし|美味し|らーめん|お菓子|焼肉|寿司|朝食|夕食|昼食|お腹|かれーらいす",
    ),
    "sleep": ("睡眠", r"寝る|寝た|眠たい|眠い|朝起き|お昼寝|寝不足|睡眠"),
    "work": ("仕事", r"仕事|会社|残業|出勤|職場|あるばいと|ばいと先"),
    "school": ("学校", r"学校|大学|高校|中学|授業|先生|同級生"),
    "travel": ("お出かけ", r"旅行|温泉|飛行機|遠足|出かけ|行ってきた|新幹線"),
    "music": ("音楽", r"音楽|曲を|歌う|歌って|からおけ|らいぶ会場|楽器|ぎたー"),
    "anime": ("アニメ・映画", r"あにめ|漫画|まんが|映画|どらま|声優"),
    "pc": ("パソコン", r"ぱそこん|きーぼーど|まうす|もにたー|ぐらぼ|pc環境"),
    "broadcast": ("配信", r"配信(?!者|しゃ)|まいく|音量|画面共有|あーかいぶ|動画編集|録画"),
    "chat": ("コメント", r"こめんと|ちゃっと|りすなー|視聴者|質問が"),
    "game": ("ゲーム", r"げーむ|ぼす戦|すてーじ|らすぼす|くりあ|れべる上げ|らんく戦|対戦"),
    "fear": ("怖い話", r"怖い話|こわい話|ほらー|お化け|心霊"),
    "memories": ("思い出", r"昔は|子供の頃|子どものころ|懐かし|なつかし|思い出"),
    "pet": (
        "ペット",
        r"飼って|ぺっと|ねこちゃん|猫ちゃん|わんちゃん(?=の?(?:散歩|しつけ|えさ|ごはん)|を飼)|動物病院",
    ),
    "shopping": ("買い物", r"買い物|買った|値段|安かった|購入|注文|売り切れ|せーる中"),
}
LABELS = {k: t for k, (t, _) in _DICTIONARY.items()}
PATTERNS = {k: re.compile(r) for k, (_, r) in _DICTIONARY.items()}


class TopicSelector(Protocol):
    """An optional local model or approved external adapter can break ties.

    No client, endpoint or token is configured by default. Only closed codes
    and numeric counts cross this boundary. Free-form model output is rejected.
    """

    def choose(self, version: str, evidence: list[dict]) -> str | None: ...


def topic_counts(text: str):
    normalized = normalize(text)
    counts = Counter(
        {
            key: len(pattern.findall(normalized))
            for key, pattern in PATTERNS.items()
            if pattern.search(normalized)
        }
    )
    # A single compound phrase cannot vote for both its generic parts
    # and the specific topic.
    if counts.get("gameAd"):
        counts.pop("game", None)
        counts.pop("advertising", None)
    return counts


def _fold(text):
    return unicodedata.normalize("NFKC", text).casefold().strip()


class CommentContext(NamedTuple):
    names: set[str]
    topics: dict[str, list[tuple[float, int]]]
    readable: bool


def _comment_rows(path: Path):
    fields = sorted(p.rsplit(".", 1)[-1] for p in OFFSET_FIELDS)
    with path.open("rb") as src:
        if src.peek(3).startswith(BOM_UTF8):
            src.read(3)
        for row in ijson.items(src, "comments.item", use_float=True):
            commenter = row.get("commenter")
            if not isinstance(commenter, dict):
                commenter = {}
            if not commenter.get("name") and row.get("user_name"):
                commenter = {**commenter, "name": row["user_name"]}
            body = comment_body(row)
            when = next((float(row[k]) for k in fields if k in row), None)
            yield when, body, commenter


def read_comment_context(path: Path | None) -> CommentContext:
    names = set()
    topics = defaultdict(list)
    if path is None:
        return CommentContext(names, topics, False)
    readable = True
    for when, body, commenter in _comment_rows(path):
        if when is None or not body.strip():
            # Do not certify readouts when the verified export lacks a body.
            readable = False
        name = _fold(str(commenter.get("name") or ""))
        display = _fold(str(commenter.get("display_name") or ""))
        names.update(v for v in (name, display) if 3 <= len(v) <= 40)
        if not commenter or when is None or not safe_text(body) or classify(normalize(body), name)[1] < 0.5:
            continue
        for tag in topic_counts(body):
            topics[tag].append(
                (when, hash(str(commenter.get("_id") or commenter.get("id") or name or display)))
            )
    return CommentContext(names, topics, readable)


def _pairs(text: str):
    key = re.sub(r"[\W_]+", "", normalize(text))
    return Counter(pairwise(key))


def _mark_readouts(path: Path, segments: list[dict], duration: float) -> None:
    # Only the selected speech stays in memory. Stream the verified comments a
    # second time, including templates and posts excluded from topic scoring.
    probes = []
    for line in sorted(segments, key=lambda s: s["start"]):
        pairs = _pairs(line["text"])
        if pairs.total() >= 7:
            probes.append((line, pairs, max(7, math.ceil(0.65 * pairs.total()))))
    if not probes:
        return
    starts = [line["start"] for line, _, _ in probes]
    for when, body, _ in _comment_rows(path):
        if when is None or not 0 <= when < duration or not isinstance(body, str):
            continue
        # ASR can put the start just before the first spoken word. Allow
        # one second of skew, but don't suppress a later viewer quotation.
        first = bisect_left(starts, when - 1)
        stop = bisect_right(starts, when + 10)
        if first == stop:
            continue
        post = _pairs(body)
        for i in range(first, stop):
            line, pairs, required = probes[i]
            if not line.get("likelyRead") and (post & pairs).total() >= required:
                line["likelyRead"] = True


def _match_topics(
    items: list[dict],
    chat: dict,
    frequencies: Counter,
    total: int,
    selector: TopicSelector | None,
    begin: float,
    stop: float,
):
    support = defaultdict(list)
    occurrences = Counter()
    seen = set()
    for line in items:
        text = normalize(line["text"])
        if text in seen:
            continue
        seen.add(text)
        counts = topic_counts(text)
        occurrences.update(counts)
        for key in counts:
            support[key].append(line)
    scores = []
    linked_times = {}
    for key, lines in support.items():
        first = lines[0]["start"]
        last = lines[-1]["end"]
        # The streamer can also be responding to chat. Do not assume
        # causation or reach back through the previous scene boundary.
        links = [
            (time, actor)
            for time, actor in chat.get(key, ())
            if max(begin, first - 8) <= time <= last + 15 and time < stop
        ]
        # A comment can also occur on the audio track (read aloud or
        # synthesized). Do not give one such message a second vote. Support
        # must come from another actor, a later response or distinct ASR.
        actors = {actor for _, actor in links}
        early = {actor for time, actor in links if time < last + 1}
        copies = sum(bool(line.get("likelyRead")) for line in lines)
        users = len(actors) - min(len(early), max(1, copies))
        if copies == len(lines):
            # Two read-aloud posts alone are not a conversation. A chat-led
            # exchange needs distinct viewers and other speech in between
            # or immediately following the readouts. Never name the speaker.
            responses = {
                normalize(x["text"])
                for x in items
                if first < x["start"] <= last + 5 and not x.get("likelyRead")
            }
            if len(actors) < 2 or len(lines) < 2 or len(responses) < 2:
                continue
        linked_times[key] = min((t for t, _ in links), default=None)
        distinct = len(lines)
        repeated = distinct >= 2 or (occurrences[key] >= 2 and len(lines[0]["text"]) >= 12 and not early)
        if not repeated and users == 0:
            continue
        rarity = math.log((total + 1) / (frequencies[key] + 1))
        independent = distinct - copies
        mentions = occurrences[key] if not copies else independent + 1
        weight = round(1.2 * independent + 0.6 * min(mentions, 4) + 0.9 * min(2, users) + 0.25 * rarity, 4)
        scores.append(
            {
                "code": key,
                "lines": distinct,
                "mentions": occurrences[key],
                "viewers": users,
                "weight": weight,
            }
        )
    if not scores:
        return None
    scores.sort(key=lambda row: -row["weight"])
    topic = scores[0]["code"]
    if selector and len(scores) > 1:
        try:
            allowed = [v for v in scores if v["weight"] >= 0.75 * scores[0]["weight"]]
            choice = selector.choose(PROMPT_VERSION, [dict(v) for v in allowed])
            if type(choice) is str and any(v["code"] == choice for v in allowed):
                topic = choice
        except Exception:  # noqa: BLE001 - isolate optional backends, never log their private payloads
            topic = scores[0]["code"]
    chosen = next(v for v in scores if v["code"] == topic)
    lines = support[topic]
    return {
        "topic": LABELS[topic],
        "topicCode": topic,
        "first": lines[0]["start"],
        "last": lines[-1]["end"],
        "support": chosen["lines"],
        "readout": any(x.get("likelyRead") for x in lines),
        "chatLed": all(x.get("likelyRead") for x in lines),
        "chatAt": linked_times[topic],
        "contentScore": min(100, round(20 + 11 * chosen["weight"], 2)),
    }


def _quiet(center, items, info, duration):
    # A quiet supplementary scene requires a real topic plus multiple
    # utterances. Expose it as conversation, without fabricated sound peaks.
    at = int(info["first"])
    start = max(0, math.floor(items[0]["start"]) - 1)
    play = max(0, start - 2)
    return {
        "timestampSeconds": at,
        "timestamp": format_event_timestamp(at),
        "playbackStartSeconds": play,
        "playbackStartTimestamp": format_event_timestamp(play),
        "causeSeconds": at,
        "startSeconds": start,
        "endSeconds": min(duration, math.ceil(items[-1]["end"]) + 2),
        "audioScore": 0,
        "chatScore": 0,
        "reactionScore": 0,
        "participantCount": 0,
        "reactorCount": 0,
        "audioPeakTimestampSeconds": None,
        "chatPeakTimestampSeconds": None,
        "rankScore": 32,
        "importance": 36,
        "eventHighlightScore": 36,
        "boundary": "speech",
        "category": "talk",
        "categories": ["talk"],
        "reasons": ["speechLike"],
        "reactions": [],
        "evidence": "tentative",
        "evidenceTimes": [],
        "wording": "transcript",
        "origin": "conversation",
        "probeCenter": center,
    }


def understand(
    base: dict,
    segments: list[dict],
    chat_path: Path | None = None,
    chapter_nodes: list | None = None,
    selector: TopicSelector | None = None,
    *,
    comments: CommentContext | None = None,
    speech=None,
):
    """Produce reversible metadata. No input object or edited display row is mutated."""
    context_data = comments if comments is not None else read_comment_context(chat_path)
    names, chat = context_data.names, context_data.topics
    private = set()
    groups = defaultdict(list)
    clean = []
    seen = set()
    for line in segments:
        text = safe_text(line["text"])
        comparable = _fold(text)
        if not text or any(name in comparable for name in names):
            private.add(line["center"])
            continue
        if not 0 <= line["start"] < line["end"] <= base["durationSeconds"]:
            continue
        if re.search(
            r"(?:[ぁ-んァ-ヶ一-龠a-zA-Z0-9]{2,})(?:さん|君|くん|ちゃん|様)(?:が|は|の|を|、|に)", text
        ):
            private.add(line["center"])
            continue
        key = line["start"], line["end"], comparable
        if key in seen:
            continue
        seen.add(key)
        item = {**line, "text": text}
        clean.append(item)
        groups[item["center"]].append(item)
    # Removing a name can leave the rest of the same sentence in another
    # segment. Keep the safe lines for local topics, never for public text.
    if private:
        ranges = {
            center: (
                min(s["start"] for s in segments if s["center"] == center),
                max(s["end"] for s in segments if s["center"] == center),
            )
            for center in private
        }
        for line in clean:
            if any(line["start"] < end and begin < line["end"] for begin, end in ranges.values()):
                line["privateWindow"] = True
    if chat_path is not None:
        # Even an incomplete export can prove a particular line was copied.
        # Do not give a readout more weight because another post was blank.
        _mark_readouts(chat_path, clean, base["durationSeconds"])
    frequencies = Counter(
        key for group in groups.values() for key in set().union(*(topic_counts(line["text"]) for line in group))
    )
    existing = sorted(base["momentCandidates"], key=lambda m: m["timestampSeconds"])
    lookup = {row["timestampSeconds"]: i for i, row in enumerate(existing)}
    moments = [dict(m) for m in existing]
    changes = []
    extra = []
    # Expand all existing scenes first. A later ASR boundary may otherwise
    # move back into an earlier, newly added quiet scene.
    ordered = sorted(groups.items(), key=lambda pair: (pair[1][0]["origin"] != "candidate", pair[0]))
    for center, items in ordered:
        items.sort(key=lambda item: item["start"])
        index = lookup.get(center)
        if index is not None and items[0]["origin"] == "candidate":
            row = moments[index]
            # Only the phrase close to the supported event can influence
            # boundaries. Keep the entire chat reaction and both neighbors.
            nearby = [i for i in items if i["start"] <= center + 1 and i["end"] >= center - 4]
            if nearby:
                first = nearby[0]["start"]
                prior = moments[index - 1]["endSeconds"] if index else 0
                if first < row["causeSeconds"]:
                    row["causeSeconds"] = max(prior, math.floor(first))
                    row["startSeconds"] = max(prior, row["causeSeconds"] - 1)
                    row["playbackStartSeconds"] = min(
                        row["playbackStartSeconds"], max(prior, row["startSeconds"] - 2)
                    )
                    row["playbackStartTimestamp"] = format_event_timestamp(row["playbackStartSeconds"])
                    row["boundary"] = "speech"
                limit = (
                    existing[index + 1]["playbackStartSeconds"]
                    if index + 1 < len(existing)
                    else base["durationSeconds"]
                )
                row["endSeconds"] = min(limit, max(row["endSeconds"], math.ceil(nearby[-1]["end"]) + 2))
            # An ASR probe can overlap the next event. Do not borrow its topic.
            items = [
                line
                for line in items
                if row["playbackStartSeconds"] <= line["start"] < line["end"] <= row["endSeconds"]
            ]
            info = _match_topics(
                items,
                chat,
                frequencies,
                len(groups),
                selector,
                row["playbackStartSeconds"],
                row["endSeconds"],
            )
            if not info:
                continue
            last_anchor = max(center + 5, row.get("chatPeakTimestampSeconds") or center)
            if info["first"] > last_anchor:
                # A later reply still needs a matching comment in the event's
                # immediate reaction window. Never borrow an unrelated tail.
                cue = info["chatAt"]
                if cue is None or cue >= last_anchor + 5 or not 0 <= info["first"] - cue <= 8:
                    continue
        elif items[0]["origin"] == "conversation" and len(items) >= 2:
            info = _match_topics(
                items,
                chat,
                frequencies,
                len(groups),
                selector,
                max(0, math.floor(items[0]["start"]) - 3),
                min(base["durationSeconds"], math.ceil(items[-1]["end"]) + 2),
            )
            if not info or info["support"] < 2:
                continue
            row = _quiet(center, items, info, base["durationSeconds"])
            if any(
                m["playbackStartSeconds"] < row["endSeconds"]
                and m["endSeconds"] > row["playbackStartSeconds"]
                for m in moments + extra
            ):
                continue
            extra.append(row)
        else:
            continue
        topic = info["topic"]
        linked = info["chatAt"] is not None
        category = row.get("category")
        if info["topicCode"] == "comeback":
            # 逆転 can be a game title, a hope, or an outcome. Label
            # the word only, never assert that a reversal occurred.
            title = "キーワードは「逆転」"
        elif info["chatLed"]:
            title = f"チャットで話題の{topic}"
        elif row.get("origin") == "conversation":
            title = f"{topic}の話"
        elif category == "laugh":
            title = f"{topic}の話題と笑いの反応"
        elif category == "surprise":
            title = f"{topic}の話題と驚きの反応"
        elif linked:
            title = f"チャットでも話題の{topic}"
        else:
            title = f"{topic}が話題に"
        context = "音声認識から、" + topic + "の話題と推定。"
        if linked:
            context += (
                "直前のコメントの読み上げを含む可能性があります。"
                if info["readout"] or info["chatAt"] < info["first"]
                else "同じ話題のコメントも届きました。"
            )
        # Chapters only provide context. They cannot establish an in-game action.
        # A probe is just an acquisition window. Its center may be outside
        # the spoken scene, even in a different chapter.
        anchor = row["timestampSeconds"]
        chapter = next(
            (
                v
                for v in (chapter_nodes or [])
                if isinstance(v, dict)
                and type(v.get("positionMilliseconds")) in (float, int)
                and type(v.get("durationMilliseconds")) in (float, int)
                and v["positionMilliseconds"]
                <= anchor * 1000
                < v["positionMilliseconds"] + v["durationMilliseconds"]
            ),
            None,
        )
        context_type = None
        if chapter and isinstance(chapter.get("details"), dict):
            game = chapter["details"].get("game")
            if isinstance(game, dict) and isinstance(game.get("displayName"), str):
                context_type = (
                    "talk" if game["displayName"].casefold() in ("just chatting", "雑談") else "category"
                )
        evidence = [*row["evidenceTimes"], {"source": "transcript", "seconds": info["first"]}]
        if linked:
            evidence.append({"source": "chatTopic", "seconds": info["chatAt"]})
        if context_type:
            evidence.append({"source": "chapter", "seconds": anchor})
        value = info["contentScore"]
        row.update(
            title=title,
            description=(context + (row.get("description") or ""))[:180],
            topic=topic,
            topicCode=info["topicCode"],
            chapterContext=context_type,
            wording="transcript",
            contentScore=value,
            categories=list(dict.fromkeys([*row["categories"], "talk"])),
            reasons=[*row["reasons"], "topicInBoth" if linked else "topicRepeated"],
            evidenceTimes=evidence,
            rankScore=round(min(100, row["rankScore"] + 0.09 * value), 3),
        )
        changes.append({"seconds": info["first"], "topic": topic, "source": "transcript"})
    if speech is not None:
        # ASR boundaries may move into the preceding or following phrase.
        # Preserve all supporting speech and all unchanged basic cuts.
        ordered_scenes = sorted(moments + extra, key=lambda m: m["timestampSeconds"])
        previous_end = 0
        for i, row in enumerate(ordered_scenes):
            original = lookup.get(row["timestampSeconds"])
            source = existing[original] if original is not None else None
            lead, end = row["playbackStartSeconds"], row["endSeconds"]
            if (not source or lead < source["playbackStartSeconds"]) and lead == int(lead):
                lead = outer_pause(int(lead), math.ceil(previous_end), speech)
                row["playbackStartSeconds"] = lead
                row["playbackStartTimestamp"] = format_event_timestamp(lead)
            if (
                (not source or end > source["endSeconds"])
                and end < base["durationSeconds"]
                and end == int(end)
            ):
                limit = (
                    ordered_scenes[i + 1]["playbackStartSeconds"]
                    if i + 1 < len(ordered_scenes)
                    else base["durationSeconds"]
                )
                row["endSeconds"] = outer_pause(int(end), math.floor(limit), speech)
            previous_end = row["endSeconds"]

    if not context_data.readable:
        # An incomplete comparison cannot certify any window for the index.
        for item in clean:
            item.pop("likelyRead", None)
    return {
        "version": SEMANTIC_VERSION,
        "selectorVersion": PROMPT_VERSION,
        "segments": sorted(clean, key=lambda line: line["start"]),
        "moments": sorted(moments + extra, key=lambda row: -row["rankScore"]),
        "topics": sorted(changes, key=lambda row: row["seconds"]),
    }
