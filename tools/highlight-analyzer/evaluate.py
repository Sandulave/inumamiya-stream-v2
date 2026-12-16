"""Evaluate ranked VOD events against independent, provenance-labelled intervals.

No files are changed. Twitch clips and reactions are positive-only references,
not a human-labelled set. Unreviewed scenes never count as false positives.
"""

from __future__ import annotations

import argparse
import json
import math
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from statistics import mean

SOURCES = {"human", "clips", "reaction", "synthetic"}
VERDICTS = {
    "good",
    "missed",
    "false_positive",
    "low",
    "early",
    "late",
    "end",
    "title",
    "category",
}


def _number(value, upper=math.inf) -> float:
    if (
        type(value) not in (int, float)
        or not math.isfinite(value)
        or not 0 <= value <= upper
    ):
        raise ValueError("Out-of-range time or score")
    return float(value)


@dataclass(frozen=True, slots=True)
class Span:
    start: float
    end: float

    def contains(self, point: float, margin: float = 0) -> bool:
        return self.start - margin <= point < self.end + margin

    def iou(self, other: Span) -> float:
        overlap = max(0, min(self.end, other.end) - max(self.start, other.start))
        return overlap / max(
            1e-9, max(self.end, other.end) - min(self.start, other.start)
        )


def _span(row: dict, duration: float) -> Span:
    span = Span(_number(row["start"], duration), _number(row["end"], duration))
    if span.end <= span.start:
        raise ValueError("Expected a non-empty interval")
    return span


def _ratio(a, b):
    return round(a / b, 5) if b else None


def _avg(values):
    return round(mean(values), 4) if values else None


def _union(intervals: list[Span]) -> float:
    end = total = 0.0
    for item in sorted(intervals, key=lambda s: s.start):
        total += max(0, item.end - max(item.start, end))
        end = max(item.end, end)
    return total


def _matches(
    peaks: list[float], targets: list[Span], tolerance: float
) -> dict[int, int]:
    """Maximum cardinality with priority to ranked predictions, then nearest reference."""
    choices = [
        sorted(
            (i for i, ref in enumerate(targets) if ref.contains(t, tolerance)),
            key=lambda i: abs((targets[i].start + targets[i].end) / 2 - t),
        )
        for t in peaks
    ]
    owner: dict[int, int] = {}

    def assign(p: int, visited: set[int]) -> bool:
        for i in choices[p]:
            if i in visited:
                continue
            visited.add(i)
            if i not in owner or assign(owner[i], visited):
                owner[i] = p
                return True
        return False

    for p in range(len(peaks)):
        assign(p, set())
    return {p: i for i, p in owner.items()}


def _version(value: object) -> str | None:
    # Keep model/version identifiers, never copy arbitrary input metadata.
    return (
        value
        if isinstance(value, str) and re.fullmatch(r"[\w.\-+ ]{1,131}", value, re.ASCII)
        else None
    )


def _sha(value: object) -> str | None:
    return (
        value
        if isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value)
        else None
    )


def _versions(meta: dict) -> dict:
    values = {
        "settingsSha256": _sha(meta.get("settingsSha256")),
        "scoringVersion": _version(meta.get("scoringVersion")),
        "wordingVersion": _version(meta.get("wordingVersion")),
    }
    asr = meta.get("recognition")
    if isinstance(asr, dict):
        for key in ("engine", "selectionVersion", "selectorVersion", "readoutCheck"):
            values[key] = _version(asr.get(key))
        values["modelSha256"] = _sha(asr.get("modelSha256"))
        for key in ("selectedSeconds", "maxWindows", "windowSeconds"):
            value = asr.get(key)
            if type(value) is int and 0 <= value <= 1440:
                values[key] = value
        events = asr.get("events")
        if isinstance(events, dict):
            values["acousticVersion"] = _version(events.get("version"))
            values["acousticRanking"] = _version(events.get("ranking"))
            values["acousticModelSha256"] = _sha(events.get("modelSha256"))
            values["acousticStatus"] = _version(events.get("status"))
    return {k: v for k, v in values.items() if v is not None}


def with_supplement(base: dict, supplement: dict) -> dict:
    """Pair private, unedited artifacts for evaluation only. Never publish or copy transcripts."""
    meta = base.get("analysis") or {}
    base_id = _sha(meta.get("baseId"))
    asr = supplement.get("recognition")
    version = _version(supplement.get("version"))
    if (
        not base_id
        or supplement.get("schema") != 1
        or supplement.get("baseId") != base_id
        or supplement.get("vodId") != base["vodId"]
        or _number(supplement.get("durationSeconds"))
        != _number(base["durationSeconds"])
        or _number(supplement.get("vodOffsetSeconds", 0))
        != _number(base.get("vodOffsetSeconds", 0))
        or not version
        or not _version(meta.get("algorithmVersion"))
        or not isinstance(asr, dict)
        or not _sha(asr.get("modelSha256"))
    ):
        raise ValueError("Supplement does not match the basic analysis")
    rows = supplement.get("moments")
    if (
        not isinstance(rows, list)
        or len(rows) > 96
        or not all(isinstance(m, dict) for m in rows)
    ):
        raise ValueError("Invalid supplement scene list")
    retained = {m["timestampSeconds"] for m in base["momentCandidates"]}
    seen = set()
    for row in rows:
        at = _number(row.get("timestampSeconds"))
        if (
            at in seen
            or row.get("playbackStartSeconds") is None
            or row.get("endSeconds") is None
        ):
            raise ValueError("Invalid or duplicate supplement scene")
        if at in retained:
            if "origin" in row:
                raise ValueError("A new scene cannot replace a basic scene")
            retained.remove(at)
        elif row.get("origin") not in ("acoustic", "conversation"):
            raise ValueError("Unidentified supplement scene")
        seen.add(at)
    if retained:
        raise ValueError("Supplement omitted a basic scene")
    return {
        **base,
        "momentCandidates": rows,
        "analysis": {
            **meta,
            "algorithmVersion": f"{meta['algorithmVersion']} + {version}",
            "recognition": {
                **asr,
                "selectorVersion": supplement.get("selectorVersion"),
            },
        },
    }


def evaluate(
    analysis: dict, reference: dict, *, top: int = 5, tolerance: float = 0
) -> dict:
    if reference.get("vodId") != analysis.get("vodId") or not analysis.get("vodId"):
        raise ValueError("VOD mismatch")
    if _number(analysis.get("vodOffsetSeconds", 0)) != _number(
        reference.get("vodOffsetSeconds", 0)
    ):
        raise ValueError("VOD offset mismatch")
    source = reference.get("source")
    if source not in SOURCES or not 1 <= top <= 200 or not 0 <= tolerance <= 60:
        raise ValueError(
            "Specify evidence source, K and an explicit tolerance (0–60 s)"
        )
    duration = _number(analysis["durationSeconds"])
    if duration <= 0 or (
        reference.get("durationSeconds") is not None
        and abs(duration - _number(reference["durationSeconds"])) > 1.1
    ):
        raise ValueError("Duration mismatch")
    complete = reference.get("complete") is True
    if complete and source not in {"human", "synthetic"}:
        raise ValueError("Proxy references cannot provide exhaustive labels")
    reviewed = [_span(r, duration) for r in reference.get("reviewedRanges", [])]
    if reviewed and source not in {"human", "synthetic"}:
        raise ValueError("A proxy cannot supply reviewed ranges")
    positive, negative, issues = [], [], Counter()
    confirmed = []
    for row in reference["events"]:
        verdict = row.get("verdict", "good" if source != "human" else None)
        if verdict not in VERDICTS:
            raise ValueError("Unknown review verdict")
        span = _span(row, duration)
        if verdict in {"good", "missed"}:
            weight = _number(row.get("importance", 1), 5)
            if weight < 1:
                raise ValueError("Expected importance 1–5")
            positive.append((span, weight, str(row.get("category") or "unclassified")))
            # A one-tap judgment accepts a scene, not the proposed boundaries.
            confirmed.append(
                (
                    row.get("startConfirmed", True) is True,
                    row.get("endConfirmed", True) is True,
                )
            )
        elif verdict == "false_positive":
            negative.append((span, str(row.get("reason") or "unspecified")[:120]))
        else:
            issues[verdict] += 1
    if len(analysis["momentCandidates"]) > 500:
        raise ValueError("Too many candidates for one VOD")
    peaks, spans, predictions = [], [], []
    for row in analysis["momentCandidates"]:
        t = _number(row["timestampSeconds"], duration)
        start = _number(row.get("playbackStartSeconds", t), duration)
        end = row.get("endSeconds")
        if (
            t >= duration
            or start > t
            or (end is not None and _number(end, duration) <= t)
        ):
            raise ValueError("Invalid predicted event")
        if end is not None:
            spans.append(Span(start, end))
        peaks.append(t)
        predictions.append((row, start, end))

    targets = [item[0] for item in positive]
    matched = _matches(peaks, targets, tolerance)
    found = set(matched.values())
    explicit_fp = Counter()
    labelled = set(matched)
    missed_by_type = Counter(
        label for i, (_, _, label) in enumerate(positive) if i not in found
    )
    for i, t in enumerate(peaks):
        if i in matched:
            continue
        failure = next((label for area, label in negative if area.contains(t)), None)
        if (
            failure is not None
            or complete
            or any(area.contains(t) for area in reviewed)
        ):
            explicit_fp[failure or "unmatched"] += 1
            labelled.add(i)
    k = min(top, len(peaks))
    # A lower-ranked prediction must never displace the top K to a different reference.
    leading = _matches(peaks[:k], targets, tolerance) if k < len(peaks) else matched
    top_hits = len(leading)
    start_errors, end_errors, ious = [], [], []
    for i, j in matched.items():
        row, start, end = predictions[i]
        if "playbackStartSeconds" in row and confirmed[j][0]:
            start_errors.append(abs(start - targets[j].start))
        if end is not None and confirmed[j][1]:
            end_errors.append(abs(end - targets[j].end))
            if "playbackStartSeconds" in row and confirmed[j][0]:
                ious.append(Span(start, end).iou(targets[j]))
    duplicates = sum(
        any(span.iou(prev) >= 0.5 for prev in spans[:i]) for i, span in enumerate(spans)
    )
    dcg = sum((2 ** positive[j][1] - 1) / math.log2(i + 2) for i, j in leading.items())
    ideal = sum(
        (2**w - 1) / math.log2(i + 2)
        for i, w in enumerate(sorted((p[1] for p in positive), reverse=True)[:top])
    )
    precision = _ratio(len(matched), len(peaks)) if complete else None
    recall = _ratio(len(matched), len(positive)) if complete else None
    return {
        "vodId": analysis["vodId"],
        "source": source,
        "complete": complete,
        "toleranceSeconds": tolerance,
        "durationSeconds": duration,
        "vodOffsetSeconds": analysis.get("vodOffsetSeconds", 0),
        "version": _version((analysis.get("analysis") or {}).get("algorithmVersion")),
        **_versions(analysis.get("analysis") or {}),
        "candidates": len(peaks),
        "references": len(positive),
        "matched": len(matched),
        "topK": top,
        "topHits": top_hits,
        "referenceCoverage": _ratio(len(matched), len(positive)),
        "precision": precision,
        "recall": recall,
        "f1": _ratio(2 * len(matched), len(peaks) + len(positive))
        if complete
        else None,
        "precisionAtK": _ratio(top_hits, k) if complete else None,
        "ndcgAtK": _ratio(dcg, ideal) if complete else None,
        "judgedPrecision": _ratio(len(matched), len(labelled))
        if source == "human"
        else None,
        "unjudged": len(peaks) - len(labelled),
        "falsePositiveReasons": dict(explicit_fp),
        "unmatchedReferenceKinds": dict(missed_by_type),
        "reviewIssues": dict(issues),
        "matchedRankAndIndex": [[i + 1, j] for i, j in sorted(matched.items())],
        "confirmedPairs": {
            "start": len(start_errors),
            "end": len(end_errors),
            "iou": len(ious),
        },
        "startMaeSeconds": _avg(start_errors),
        "endMaeSeconds": _avg(end_errors),
        "meanIoU": _avg(ious),
        "duplicateRate": _ratio(duplicates, len(spans)),
        "extractedRatio": _ratio(_union(spans), duration)
        if len(spans) == len(peaks)
        else None,
    }


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("results", type=Path, nargs="+")
    parser.add_argument(
        "--supplement",
        type=Path,
        action="append",
        default=[],
        help="Also score this private enhancement.json against the last basic result (repeatable)",
    )
    parser.add_argument("--top", type=int, default=5)
    parser.add_argument("--tolerance", type=float, default=0)
    args = parser.parse_args()
    ref = read_json(args.reference)
    reports = []
    for path in args.results:
        basic = read_json(path)
        reports.append(evaluate(basic, ref, top=args.top, tolerance=args.tolerance))
    for path in args.supplement:
        enhanced = with_supplement(basic, read_json(path))
        reports.append(evaluate(enhanced, ref, top=args.top, tolerance=args.tolerance))
    print(
        json.dumps(
            reports,
            indent=2,
            ensure_ascii=False,
            allow_nan=False,
        )
    )
