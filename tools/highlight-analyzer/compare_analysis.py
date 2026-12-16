"""Read-only comparison of two highlights JSONs or analyzer output directories."""
from __future__ import annotations

import argparse
import csv
import json
from collections import Counter
from itertools import zip_longest
from pathlib import Path


def timeline_changes(before: Path, after: Path) -> dict:
    signals = (
        "audio_db", "audio_delta", "audio_score", "chat_message_count",
        "chat_message_count_10s", "event_chat_score", "chat_score",
        "event_highlight_score", "possible_scene_change", "speech", "non_speech_risk",
    )
    changes = Counter()
    total = paired = 0
    with before.open(encoding="utf-8-sig", newline="") as a, after.open(encoding="utf-8-sig", newline="") as b:
        before_rows, after_rows = csv.DictReader(a), csv.DictReader(b)
        old_fields, new_fields = set(before_rows.fieldnames or ()), set(after_rows.fieldnames or ())
        if "timestamp_seconds" not in old_fields & new_fields:
            raise ValueError("CSV has no timestamp_seconds column")
        comparable = [field for field in signals if field in old_fields & new_fields]
        for old, new in zip_longest(before_rows, after_rows):
            total += 1
            if old is None or new is None or float(old["timestamp_seconds"]) != float(new["timestamp_seconds"]):
                continue
            paired += 1
            for key in comparable:
                if key == "possible_scene_change":
                    different = old[key] != new[key]
                else:
                    different = float(old[key]) != float(new[key])
                if different:
                    changes[key] += 1
    return {
        "sameTimestampRows": paired, "unpairedRows": total - paired, "changedRowsByField": dict(changes),
        "compared": comparable, "onlyBefore": sorted(old_fields - new_fields), "onlyAfter": sorted(new_fields - old_fields),
    }


def graph_changes(before: list[dict], after: list[dict]) -> dict:
    paired = different = 0
    changes = Counter()
    max_delta = {}
    for left, right in zip_longest(before, after):
        if left == right:
            paired += 1
            continue
        different += 1
        if not left or not right or left["timestampSeconds"] != right["timestampSeconds"]:
            continue
        paired += 1
        for signal in ("audio", "chat"):
            lhs, rhs = left.get(signal) or {}, right.get(signal) or {}
            for key in lhs.keys() | rhs.keys():
                a, b = lhs.get(key), rhs.get(key)
                if a == b:
                    continue
                field = f"{signal}.{key}"
                changes[field] += 1
                if isinstance(a, (float, int)) and isinstance(b, (float, int)):
                    max_delta[field] = max(max_delta.get(field, 0), round(abs(a - b), 6))
    return {
        "counts": [len(before), len(after)],
        "sameTimestampPoints": paired,
        "differentPoints": different,
        "changedPointsByField": dict(changes),
        "maxAbsoluteChange": max_delta,
    }


def compare(before: Path, after: Path) -> dict:
    def load(path: Path) -> dict:
        result = path / "highlights.json" if path.is_dir() else path
        return json.loads(result.read_text(encoding="utf-8-sig"))

    a, b = load(before), load(after)
    if a.get("vodId") and b.get("vodId") and a["vodId"] != b["vodId"]:
        raise ValueError("Cannot compare different VODs")
    if a.get("vodOffsetSeconds", 0) != b.get("vodOffsetSeconds", 0):
        raise ValueError("Cannot compare different VOD offsets")

    def index(doc: dict) -> dict:
        moments = doc["momentCandidates"]
        by_time = {m["timestampSeconds"]: m for m in moments}
        if len(by_time) != len(moments):
            raise ValueError("Duplicate moment timestamps")
        return by_time

    old, new = index(a), index(b)
    shared = old.keys() & new.keys()
    changes = Counter()
    for timestamp in shared:
        left, right = old[timestamp], new[timestamp]
        for key in sorted(left.keys() | right.keys()):
            if key not in left or key not in right or left[key] != right[key]:
                changes[key] += 1
    report = {
        "vodId": a.get("vodId") or b.get("vodId"),
        "durationSeconds": [a.get("durationSeconds"), b.get("durationSeconds")],
        "sampleIntervalSeconds": [a.get("sampleIntervalSeconds"), b.get("sampleIntervalSeconds")],
        "algorithmVersion": [doc.get("analysis", {}).get("algorithmVersion") for doc in (a, b)],
        "featureVersions": [doc.get("analysis", {}).get("featureVersions") for doc in (a, b)],
        "settingsSha256": [doc.get("analysis", {}).get("settingsSha256") for doc in (a, b)],
        "sources": [{
            kind: details.get("status") for kind, details in doc.get("analysis", {}).get("sources", {}).items()
        } for doc in (a, b)],
        "counts": [len(old), len(new)],
        "sharedTimestamps": len(shared),
        "sameOrder": list(old) == list(new),
        "removedSeconds": sorted(old.keys() - new.keys()),
        "addedSeconds": sorted(new.keys() - old.keys()),
        "changedCandidatesByField": dict(changes),
    }
    if (before / "timeline.csv").is_file() and (after / "timeline.csv").is_file():
        report["timeline"] = timeline_changes(before / "timeline.csv", after / "timeline.csv")
    if a.get("visualizationTimeline") and b.get("visualizationTimeline"):
        report["graph"] = graph_changes(a["visualizationTimeline"]["points"], b["visualizationTimeline"]["points"])
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    args = parser.parse_args()
    print(json.dumps(compare(args.before, args.after), indent=2))
