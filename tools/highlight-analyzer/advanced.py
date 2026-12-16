"""Build a private supplement. No network, publication path, title override or credentials."""

from __future__ import annotations

import os
import re
import time

from archive_cache import ArchiveCache, StaleBase, read_json, setting, write_json
from semantic_analysis import READOUT_CHECK, read_comment_context, understand
from transcription import SELECTION_VERSION, Recognizer, WhisperCpp, transcribe


def enhance(
    cache: ArchiveCache,
    engine: Recognizer | None = None,
    *,
    run_id: str | None = None,
    expected_base_id: str | None = None,
) -> dict:
    start = time.perf_counter()
    base = read_json(cache.output / "highlights.json")
    base_id = base.get("analysis", {}).get("baseId")
    if expected_base_id is not None and base_id != expected_base_id:
        raise StaleBase("Cached basic result does not match the publication")
    if not isinstance(base_id, str) or not re.fullmatch("[a-f0-9]{64}", base_id):
        raise ValueError("A current base analysis is required")
    recognizer = engine or WhisperCpp.from_env()
    windows = setting("ASR_WINDOWS", 6, 1, 24)
    width = setting("ASR_WINDOW_SECONDS", 28, 12, 60)
    chat_path = cache.lookup("chat")
    if cache.verified_hashes.get("chat") != base["analysis"].get("inputSha256", {}).get("chat"):
        chat_path = None
    comments = read_comment_context(chat_path)
    transcript = transcribe(cache, base, recognizer, windows, width, topic_events=comments.topics.values())
    chapters = read_json(cache.output / "chapters.json").get("nodes")
    context = understand(
        base,
        transcript.segments,
        chat_path=chat_path,
        chapter_nodes=chapters,
        comments=comments,
        speech=transcript.speech,
    )
    events = {}
    model = os.getenv("HIGHLIGHT_EVENT_MODEL")
    if model:
        from acoustic_scenes import supplement_events

        context["moments"], events["events"] = supplement_events(cache, transcript, context["moments"], model)
    recognition = {
        "language": "ja",
        "engine": recognizer.version,
        "runtime": recognizer.runtime,
        "modelSha256": recognizer.model_hash,
        "mode": "selected",
        "selectionVersion": SELECTION_VERSION,
        "maxWindows": windows,
        "windowSeconds": width,
        **transcript.metrics,
        **({"readoutCheck": READOUT_CHECK} if chat_path is not None and comments.readable else {}),
        **events,
        "accepted": len(context["segments"]),
        "seconds": round(time.perf_counter() - start, 3),
    }
    supplement = {
        "schema": 1,
        "vodId": base["vodId"],
        "durationSeconds": base["durationSeconds"],
        "baseId": base_id,
        "recognition": recognition,
        **context,
    }
    write_json(cache.output / "enhancement.json", {**supplement, **({"runId": run_id} if run_id else {})})
    print({"vodId": base["vodId"], "recognition": recognition}, flush=True)
    return supplement
