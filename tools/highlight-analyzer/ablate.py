"""Compare V2 scoring variants on one validated local source, without publishing."""

from __future__ import annotations

import argparse
import hashlib
import json
import tempfile
from pathlib import Path

from analyze import validate_config
from archive_analysis import run_v2
from evaluate import evaluate
from event_detection import Ranking
from models import AnalyzerConfig

VARIANTS = {
    "combined": Ranking(),
    "audioOnly": Ranking(),
    "chatOnly": Ranking(),
    "noReactionTags": Ranking(chat_content=False),
    "countInsteadOfChat": Ranking(count_only=True),
    "rmsInsteadOfAudio": Ranking(rms_only=True),
    "concurrent": Ranking(delay="none"),
    "fixedDelay": Ranking(delay="fixed"),
    "noDiversity": Ranking(diversity=False),
}


def compare(audio: Path, chat: Path, seconds: int, reference: dict, top: int = 5):
    validate_config(AnalyzerConfig(), seconds, 0)
    key = reference["vodId"]
    digests = {}
    for name, path in (("audio", audio), ("chat", chat)):
        with path.open("rb") as stream:
            digests[name] = hashlib.file_digest(stream, "sha256").hexdigest()
    with tempfile.TemporaryDirectory(prefix="archive-ranking-") as folder:
        base = Path(folder)
        report = {}
        for name, options in VARIANTS.items():
            result = run_v2(
                None if name == "chatOnly" else audio,
                None if name == "audioOnly" else chat,
                seconds,
                base / name,
                base / "features",
                key,
                0,
                True,
                digests,
                options,
            )
            metrics = evaluate(result, reference, top=top)
            metrics["matchedWithin15s"] = evaluate(result, reference, tolerance=15, top=top)["matched"]
            metrics["delay"] = result["analysis"]["delay"]
            report[name] = metrics
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("reference", type=Path)
    parser.add_argument("audio", type=Path)
    parser.add_argument("chat", type=Path)
    parser.add_argument("seconds", type=int)
    parser.add_argument("--top", type=int, default=5)
    args = parser.parse_args()
    print(
        json.dumps(
            compare(args.audio, args.chat, args.seconds, json.loads(args.reference.read_bytes()), args.top),
            ensure_ascii=False,
            indent=2,
        )
    )
