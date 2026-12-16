"""Safe public wording generated from numeric evidence and a closed vocabulary."""

from __future__ import annotations

from collections import Counter

COPY_VERSION = "ja-5"

_HEADINGS = {
    "laugh": ("チャットに笑いが広がる", "笑いのコメントが続いた場面", "笑いでにぎわうチャット"),
    "surprise": ("驚きの声が重なる", "一斉に届いた驚きの反応", "チャットに広がる驚き"),
    "excitement": ("応援や称賛が集まる", "チャットに熱が入る場面", "声援が続いたところ"),
    "interaction": ("チャットがにぎわう10秒間", "コメントが次々と届く", "コメントが重なったところ"),
    "voice": ("ひときわ声が響く場面", "話し声が際立つ瞬間", "声が大きく聞こえるところ"),
}
TAG_WORDS = {
    "laugh": "笑い",
    "surprise": "驚き",
    "mishap": "ハプニングを思わせる反応",
    "praise": "称賛",
    "cheer": "応援",
    "tension": "緊張をうかがわせる反応",
    "confusion": "戸惑い",
    "retort": "ツッコミ",
    "empathy": "共感",
}


def _voice_title(sound, pitch, lag, count, fallback):
    strong = sound.get("strongSeconds", 0)
    bursts = sound.get("bursts", 0)
    after_pause = sound.get("precedingPause")
    if lag >= 2 and count >= 2:
        return f"声が響き、約{lag}秒後にコメント"
    if count >= 2:
        return "声が響き、コメントも届く"
    if strong >= 3:
        if after_pause:
            return f"間を置いて約{strong}秒響く声"
        return f"声が際立つ約{strong}秒間"
    if bursts >= 2:
        return f"声が{bursts}度強まる{sound['window']}秒間"
    if after_pause:
        return "ひと息置いて響く声" if not pitch else "間を置いてひときわ高い声"
    left = sound.get("beforeWindow", 0)
    right = sound.get("window", 0) - left - 1
    if right >= 4 and sound.get("before", 0) >= 4 and sound.get("after", 0) <= 1:
        return "話し声の終わりに響く高い音" if pitch else "話し声の終わりに音量が上がる"
    if left >= 4 and sound.get("before", 0) <= 1 and sound.get("after", 0) >= 4:
        return "声が弾み、そのまま続く話し声" if pitch else "声が大きくなり、話し声が続く"
    if sound.get("nearby", 0) >= 7 and pitch:
        return "話し声の中で音が高くなるところ"
    if sound.get("onset", 0) >= 70:
        if strong == 1 and pitch and left >= 2 and right >= 2:
            return "一瞬だけ高く響く声"
        return "声の高さと音量が一気に変わる" if pitch else "急に大きく響く声"
    return "声の高さに変化があったところ" if pitch else fallback


def describe(moments: list[dict]):
    seen = Counter()
    for row in moments:
        kind = row["category"]
        at = row["audioPeakTimestampSeconds"]
        ct = row["chatPeakTimestampSeconds"]
        facts = []
        count = row["participantCount"]
        source = []
        primary = next(iter(row["reactions"]), None)
        votes = row.get("reactionParticipants", {}).get(primary, 0)
        lag = ct - at if ct is not None and at is not None else 0
        voice = at is not None and row["speechScore"] >= 55 and row["nonSpeechRisk"] < 45
        sound = row.get("speechContext") or {}
        pitch = "pitchChange" in row["reasons"]
        sudden = sound.get("onset", 0) >= 70
        active = sound.get("nearby", 0)
        flowing = active >= 7
        if at is not None:
            source.append({"source": "audio", "seconds": at})
            if voice:
                if sound.get("precedingPause"):
                    facts.append("少し間を置いて、声が際立ちます")
                elif flowing:
                    facts.append(f"前後{sound['window']}秒のうち約{active}秒に声の特徴があります")
                elif sudden:
                    facts.append("直前の数秒に比べて、声のような音が急に強まります")
                else:
                    facts.append("声の高さに変化がみられます" if pitch else "話し声に似た音が強まります")
            elif row["audioDelta"] > 1:
                facts.append("周囲に比べて音量が上がります")
        if ct is not None:
            source.append({"source": "chat", "seconds": ct})
            prefix = f"約{lag}秒後を中心に、" if lag >= 2 and facts else ""
            if count >= 2:
                facts.append(f"{prefix}10秒間に{count}人がコメント")
            if row["reactions"]:
                tag = TAG_WORDS[primary]
                if votes >= 2 and primary in ("laugh", "cheer", "retort", "praise", "empathy"):
                    facts.append(f"うち{votes}人から{tag}のコメントが届きます")
                else:
                    facts.append(f"{tag}が重なります")
            elif row.get("reactorCount", 0) and count >= 2:
                # A single expression can add context, but it cannot
                # change the category or imply a shared reaction.
                votes_by_tag = row.get("reactionParticipants", {})
                if len(votes_by_tag) == 1:
                    label, n = next(iter(votes_by_tag.items()))
                    if n == 1 and label in ("laugh", "praise", "cheer", "empathy"):
                        facts.append(f"{TAG_WORDS[label]}を思わせる表現も見られます")
        title = None
        if kind in _HEADINGS and (kind != "voice" or voice):
            variants = _HEADINGS[kind]
            index = seen[kind]
            if kind == "laugh" and votes >= 2 and index % 3 == 0:
                title = f"10秒間に{votes}人から笑いのコメント"
            elif kind == "laugh" and voice and lag >= 2 and index % 3 == 1:
                title = f"声が響いて約{lag}秒後、チャットに笑い"
            elif kind == "surprise" and primary == "surprise" and votes >= 2 and index % 2 == 0:
                title = f"{votes}人から驚きのコメント"
            elif kind == "surprise" and primary in ("confusion", "mishap"):
                title = (
                    "戸惑いのコメントが続く"
                    if row["reactions"][0] == "confusion"
                    else "予想外の展開を思わせる反応"
                )
            elif kind == "interaction" and row["reactions"] and row["reactions"][0] in ("retort", "empathy"):
                title = (
                    "ツッコミが続くチャット" if row["reactions"][0] == "retort" else "共感のコメントが続く"
                )
            elif kind == "interaction" and count >= 2:
                # Raw counts include bots, greetings and raids that
                # contributed no participants. Do not credit them to viewers.
                messages = 0 if row.get("templateMessageCount10s") else row.get("chatMessageCount10s", 0)
                if row.get("reactorCount", 0) == 0:
                    if messages > count:
                        title = f"{count}人から{messages}件のコメント"
                    elif voice and lag >= 2:
                        title = f"声が響いて約{lag}秒後、{count}人がコメント"
                    else:
                        title = f"10秒間に{count}人がコメント"
                elif voice and pitch and index % 2 == 0:
                    title = f"声の変化と{count}人のコメント"
                elif messages > count + 1 and index % 3 != 1:
                    title = f"10秒で{messages}件のコメント"
                elif index % 3 == 1:
                    title = f"{count}人のコメントが集まった瞬間"
                elif voice and ct is not None and ct - at >= 2:
                    title = f"声が響いて約{ct - at}秒後、チャットに反応"
                else:
                    title = variants[index % len(variants)]
            elif kind == "voice":
                title = _voice_title(sound, pitch, lag, count, variants[index % len(variants)])
            elif kind == "excitement" and row["reactions"]:
                tag = row["reactions"][0]
                title = {
                    "cheer": "応援が集まるところ",
                    "praise": "称賛の言葉が続く",
                    "tension": "緊張感が伝わるチャット",
                }.get(tag)
                if votes >= 2 and tag in ("cheer", "praise") and index % 2 == 0:
                    title = f"{votes}人から{TAG_WORDS[tag]}のコメント"
            else:
                title = variants[index % len(variants)]
            seen[kind] += 1
        row.update(
            title=title,
            description=("。".join(facts) + "。") if facts else None,
            evidenceTimes=source,
            wording="signals",
        )
    return moments
