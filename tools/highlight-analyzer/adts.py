"""Sparse seek points for the 48 kHz AAC-LC that the HLS remuxer writes."""

from __future__ import annotations

from pathlib import Path

from archive_cache import large_private_audio, release_read_pages


# At 48 kHz, 375 AAC frames of 1024 samples contain eight whole seconds.
# Landing here preserves both the one-second feature grid and the phase of
# the 16 kHz resampler. Leave at least one second of decoder pre-roll.
def seek_seconds(start: int) -> int:
    return max(0, (start - 1) // 8 * 8)


def seek_offsets(source: Path, duration: int, starts: list[int]) -> dict[int, int] | None:
    """Return only requested offsets. Unsupported streams use the full decoder."""
    wanted = {t // 8 * 375: t for t in map(seek_seconds, starts)}
    offsets = {}
    reclaim = large_private_audio(source)
    frames = position = block_start = released = 0
    with source.open("rb") as handle:
        # A block boundary can fall inside either a header or a payload.
        while chunk := handle.read(512 * 1024):
            i = position - block_start
            while i + 7 <= len(chunk):
                # MPEG-4, layer 0, no CRC, LC, 48 kHz, stereo, one raw block.
                if chunk[i : i + 3] != b"\xff\xf1\x4c" or chunk[i + 3] & 0xC0 != 0x80 or chunk[i + 6] & 3:
                    return None
                length = ((chunk[i + 3] & 3) << 11) + (chunk[i + 4] << 3) + (chunk[i + 5] >> 5)
                if length <= 7:
                    return None
                if frames in wanted:
                    offsets[wanted[frames]] = block_start + i
                frames += 1
                if frames * 1024 > (duration + 1.1) * 48000:
                    return None
                i += length
            position = block_start + i
            if i < len(chunk):
                if len(chunk) < 512 * 1024:
                    return None
                handle.seek(position)
                block_start = position
            else:
                block_start += len(chunk)
            if reclaim:
                released = release_read_pages(handle, released)
    if position != block_start or abs(frames * 1024 / 48000 - duration) > min(1.1, duration * 0.1):
        return None
    if len(offsets) != len(wanted):
        return None
    return offsets
