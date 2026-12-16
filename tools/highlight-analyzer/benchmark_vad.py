"""Optional offline reference comparison. Install research-only extras in another venv.
The Silero predictions are a proxy, never human reference labels.
"""

import json
from argparse import ArgumentParser
from pathlib import Path


def boundary_report(analysis: dict, speech) -> dict:
    """Measure cuts with voice activity on both sides, independent of the detector being tested."""
    import math

    import numpy as np

    reference = np.asarray(speech, dtype=float)
    duration = analysis.get("durationSeconds")
    if (
        reference.ndim != 1
        or not len(reference)
        or not np.all(np.isfinite(reference))
        or np.any((reference < 0) | (reference > 1))
        or type(duration) not in (int, float)
        or not math.isfinite(duration)
        or not 0 < duration <= len(reference) + 1
        or duration < len(reference) - 1
        or analysis.get("vodOffsetSeconds", 0) != 0
        or not isinstance(analysis.get("momentCandidates"), list)
    ):
        raise ValueError("Expected a whole-VOD analysis and corresponding per-second reference")
    groups = {key: [] for key in ("peakMinus5", "peakMinus20", "playback", "start", "end", "lastPlus12")}

    def valid(value, low, high):
        return type(value) in (int, float) and math.isfinite(value) and low <= value <= high

    for row in analysis["momentCandidates"]:
        if not isinstance(row, dict):
            raise TypeError("Invalid candidate")
        peak = row.get("timestampSeconds")
        play = row.get("playbackStartSeconds")
        start = row.get("startSeconds")
        stop = row.get("endSeconds")
        chat = row.get("chatPeakTimestampSeconds")
        if (
            not valid(peak, 0, duration)
            or not valid(play, 0, peak)
            or not valid(start, play, peak)
            or not valid(stop, peak, duration)
            or stop <= peak
            or (chat is not None and (not valid(chat, play, duration) or chat >= stop))
        ):
            raise ValueError("Expected bounded V2 candidates on the source clock")
        last = max(peak, chat or 0)
        for name, at in (
            ("peakMinus5", peak - 5),
            ("peakMinus20", peak - 20),
            ("playback", play),
            ("start", start),
            ("end", stop),
            ("lastPlus12", last + 12),
        ):
            index = math.floor(at)
            if 0 < index < len(reference) and 0 < at < duration:
                groups[name].append(min(reference[index - 1], reference[index]))
    return {
        name: {
            "eligible": len(values),
            "bothActive": sum(int(x > 0.4) for x in values),
            "meanMinActivity": round(float(np.mean(values)), 5) if values else None,
        }
        for name, values in groups.items()
    }


def main():
    parser = ArgumentParser()
    parser.add_argument("audio", type=Path)
    parser.add_argument("seconds", type=int)
    parser.add_argument("--onnx", type=Path, required=True)
    parser.add_argument(
        "--analysis",
        type=Path,
        action="append",
        default=[],
        help="Whole-VOD V2 JSON in the same timeline, repeat to compare cuts in one reference pass",
    )
    args = parser.parse_args()
    import time

    import numpy as np
    import onnxruntime as ort
    import webrtcvad

    from audio_analysis import analyze_audio_db
    from audio_features import extract_audio, score_audio

    opt = ort.SessionOptions()
    opt.intra_op_num_threads = 1
    opt.inter_op_num_threads = 1
    p = Path(args.onnx)
    session = ort.InferenceSession(str(p), opt, providers=["CPUExecutionProvider"])

    class Models:
        def __init__(self):
            self.vad = webrtcvad.Vad(2)
            self.state = np.zeros((2, 1, 128), dtype="float32")
            self.sr = np.array(16000, dtype="int64")
            self.remaining = bytes(128)
            self.webrtc = []
            self.silero = []
            self.tw = 0
            self.ts = 0

        def __call__(self, b):
            t = time.perf_counter()
            self.webrtc.append(
                sum(self.vad.is_speech(b[i : i + 640], 16000) for i in range(0, len(b) - 639, 640)) / 50
            )
            self.tw += time.perf_counter() - t
            t = time.perf_counter()
            buf = self.remaining + b
            i = 0
            while i + 1152 <= len(buf):
                x = np.frombuffer(buf[i : i + 1152], dtype="<i2").astype(np.float32).reshape(1, -1) / 32768
                out, self.state = session.run(None, {"input": x, "sr": self.sr, "state": self.state})
                self.silero.append(float(out[0, 0]))
                i += 1024
            self.remaining = buf[i:]
            self.ts += time.perf_counter() - t

        def report(self):
            scores = np.array(self.silero)
            sec = np.arange(len(scores)) * 512 // 16000
            values = np.bincount(sec, weights=scores) / np.bincount(sec)
            web = np.array(self.webrtc)
            return values, web

    models = Models()
    analyze_audio_db(args.audio, args.seconds, 1, on_bucket=models)
    sil, web = models.report()
    data = extract_audio(args.audio, args.seconds)
    n = min(len(sil), len(web), len(data["db"]))
    if n < 1:
        raise ValueError("Audio too short for model comparison")
    ref = sil[:n] > 0.4
    scores = score_audio(data)
    out = {
        "seconds": n,
        "webrtcSeconds": models.tw,
        "sileroSeconds": models.ts,
        "sileroActive": float(ref.mean()),
    }
    for name, gate in {
        "webrtc": web[:n] > 0.4,
        "acoustic": scores["speech"][:n] > 0.4,
        "rms27": data["db"][:n] > -27,
    }.items():
        out[name] = {"active": float(gate.mean()), "agreement": float((ref == gate).mean())}
    for name, series in [("rms", data["db"]), ("acoustic", scores["score"])]:
        chosen = []
        for t in np.argsort(-series[:n]):
            if all(abs(t - i) > 30 for i in chosen):
                chosen.append(t)
            if len(chosen) == 30:
                break
        out[name + "Top30WithSilero"] = int(ref[chosen].sum())
    if args.analysis:
        out["boundaries"] = [
            {"input": path.name, "cuts": boundary_report(json.loads(path.read_bytes()), sil)}
            for path in args.analysis
        ]
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
