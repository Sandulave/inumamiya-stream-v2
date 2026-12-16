"""Private, verified generations. Restore only into a new, empty path."""

from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import time

from snapshot import analytics_snapshot, check_analytics, check_schema, restore_snapshot, snapshot

GENERATION = re.compile(r"portal-v1-([0-9]{8}T[0-9]{6}Z)-[a-f0-9]{12}")
FILES = {"worker": "worker-v2.sqlite", "analytics": "analytics.sqlite"}
DAY = 86_400_000
MIB = 1 << 20
ERRORS = (ValueError, TypeError, KeyError, OSError, sqlite3.Error, OverflowError, RecursionError)


def now_ms():
    return int(time.time() * 1000)


def private(directory: Path, *, create=False):
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or not directory.is_dir() or directory.resolve() != directory.absolute():
        raise ValueError("expected a private directory")
    st = directory.stat()
    if os.name == "posix" and (st.st_uid != os.geteuid() or st.st_mode & 0o077):
        raise ValueError("unexpected directory permissions")
    return directory


def unique(path: Path):
    if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError("not a standalone regular file")
    return path


def small_json(path: Path):
    if unique(path).stat().st_size > 8192:
        raise ValueError("oversize metadata")
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError("invalid metadata")
    return data


def sync_dir(directory):
    if os.name == "posix":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def write_state(path, data):
    # Callers must first validate a private parent and a fixed output name.
    if path.exists() or path.is_symlink():
        unique(path)
    tmp = path.with_name("." + path.name + "." + secrets.token_hex(6))
    with tmp.open("xb") as stream:
        stream.write(json.dumps(data, ensure_ascii=True, separators=(",", ":")).encode())
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, path)
    sync_dir(path.parent)


def generation_stamp(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def generation_name(ms):
    return f"portal-v1-{generation_stamp(ms)}-{secrets.token_hex(6)}"


def check_generation(directory: Path, *, deep=True):
    private(directory)
    match = GENERATION.fullmatch(directory.name)
    if not match:
        raise ValueError("not a managed backup")
    manifest = small_json(directory / "manifest.json")
    dbs = manifest["databases"]
    stamp = manifest["createdAt"]
    if (
        type(manifest.get("version")) is not int
        or manifest["version"] != 1
        or type(stamp) is not int
        or stamp < 1
        or stamp > now_ms() + 60000
        or generation_stamp(stamp) != match[1]
        or not isinstance(dbs, dict)
        or "worker" not in dbs
        or not set(dbs).issubset(FILES)
        or {p.name for p in directory.iterdir()} != set(dbs) | {"manifest.json"}
    ):
        raise ValueError("unexpected generation contents")
    for kind, item in dbs.items():
        sub = private(directory / kind)
        name = FILES[kind]
        if {p.name for p in sub.iterdir()} != {name}:
            raise ValueError("unexpected snapshot files")
        file = unique(sub / name)
        if (
            not isinstance(item, dict)
            or type(item.get("userVersion")) is not int
            or type(item.get("bytes")) is not int
            or item["bytes"] <= 0
            or item["bytes"] != file.stat().st_size
            or not isinstance(item.get("sha256"), str)
            or not re.fullmatch("[a-f0-9]{64}", item["sha256"])
        ):
            raise ValueError("invalid file identity")
        if deep:
            with file.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != item["sha256"]:
                    raise ValueError("backup hash mismatch")
            uri = file.resolve().as_uri() + "?mode=ro&immutable=1"
            with closing(sqlite3.connect(uri, uri=True)) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                version = (check_analytics if kind == "analytics" else check_schema)(db)
                if (
                    version != item["userVersion"]
                    or db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
                    or db.execute("PRAGMA foreign_key_check").fetchone()
                ):
                    raise ValueError("invalid backup")
    return manifest


def verify_result(metadata: Path):
    """Check one private R2 rollback candidate. No writes or credentials."""
    private(metadata.parent)
    name = re.fullmatch(r"r2-v1-([0-9]{1,20})-([0-9a-f]{64})\.meta\.json", metadata.name)
    if not name:
        raise ValueError("unexpected result metadata name")
    meta = small_json(metadata)
    body = unique(metadata.with_name(metadata.name.removesuffix(".meta.json") + ".json"))
    tag = meta.get("etag")
    if (
        set(meta) != {"version", "source", "key", "etag", "savedAt", "bytes", "sha256"}
        or type(meta["version"]) is not int
        or meta["version"] != 1
        or not re.fullmatch("[0-9a-f]{64}", meta["source"])
        or meta["key"] != f"highlights/{name[1]}/result.json"
        or not re.fullmatch(r'"[A-Za-z0-9._:-]{1,160}"|[A-Za-z0-9._:-]{1,160}', tag)
        or hashlib.sha256((meta["source"] + "\n" + tag).encode()).hexdigest() != name[2]
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", meta["savedAt"])
        or type(meta["bytes"]) is not int
        or not 0 < meta["bytes"] <= 8388608
        or body.stat().st_size != meta["bytes"]
    ):
        raise ValueError("unexpected result metadata")
    datetime.fromisoformat(meta["savedAt"])
    with body.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != meta["sha256"]:
            raise ValueError("result hash mismatch")
    return meta


def inventory(root: Path, need_analytics=False):
    """Cheap inventory for the frequent check. Full verification runs daily."""
    private(root)
    kept, unknown = [], 0
    for directory in root.iterdir():
        if not GENERATION.fullmatch(directory.name):
            continue
        try:
            meta = check_generation(directory, deep=False)
            if not need_analytics or "analytics" in meta["databases"]:
                kept.append((meta["createdAt"], directory, meta))
        except ERRORS:
            # A run is allowed to be in progress for up to 30 minutes.
            if directory.is_symlink() or now_ms() - directory.stat().st_mtime * 1000 > 1800000:
                unknown += 1
    return sorted(kept, reverse=True), unknown


def prune(root: Path, keep_days: int):
    if not 2 <= keep_days <= 30:
        raise ValueError("retention out of range")
    items, skipped = inventory(root)
    removed = 0
    # Mere file size does not prove that a newer generation is usable.
    # Verify the fallback copies before pruning. Keep two per database even
    # if a subsequent backup invocation accidentally omitted analytics.
    preserved = dict.fromkeys(FILES, 0)
    cutoff = now_ms() - keep_days * DAY
    for stamp, directory, meta in items:
        protect = any(preserved[kind] < 2 for kind in meta["databases"])
        if stamp >= cutoff and not protect:
            continue
        try:
            manifest = check_generation(directory)
            if manifest != meta:
                raise ValueError("backup changed during prune")
            if protect:
                for kind in manifest["databases"]:
                    preserved[kind] += 1
                continue
            for kind in manifest["databases"]:
                sub = private(directory / kind)
                unique(sub / FILES[kind]).unlink()
                sub.rmdir()
            unique(directory / "manifest.json").unlink()
            directory.rmdir()
            removed += 1
        except ERRORS:
            skipped += 1
    sync_dir(root)
    return {"pruned": removed, "skipped": skipped}


def available(root, files, floor):
    size = 0
    for file in files:
        if not file:
            continue
        size += unique(file).stat().st_size
        wal = file.with_name(file.name + "-wal")
        if wal.exists():
            size += unique(wal).stat().st_size
    if shutil.disk_usage(root).free < max(128, floor) * MIB + 3 * size:
        raise OSError("insufficient free space")


def create_backup(worker: Path, analytics: Path | None, root: Path, keep_days=7, floor=1024):
    if not 2 <= keep_days <= 30:
        raise ValueError("invalid retention")
    private(root, create=True)
    if any(p and p.resolve().is_relative_to(root.resolve()) for p in (worker, analytics)):
        raise ValueError("source under backup root")
    available(root, (worker, analytics), floor)
    stamp = now_ms()
    folder = root / generation_name(stamp)
    folder.mkdir(mode=0o700)
    dbs = {"worker": snapshot(worker, folder / "worker")}
    if analytics:
        dbs["analytics"] = analytics_snapshot(analytics, folder / "analytics")
    for kind in dbs:
        sync_dir(folder / kind)
    write_state(folder / "manifest.json", {"version": 1, "createdAt": stamp, "databases": dbs})
    sync_dir(root)
    check_generation(folder)
    result = prune(root, keep_days)
    # Record only a count. The frequent health check should not hash entire
    # databases every ten minutes, and must still surface failed deep checks.
    write_state(
        root / "verification.json",
        {
            "version": 1,
            "checkedAt": now_ms(),
            "skipped": result["skipped"],
        },
    )
    return {"generation": folder.name, "bytes": sum(item["bytes"] for item in dbs.values()), **result}


def restore(folder: Path, destination: Path):
    """Offline rehearsal. Never copy over a running service or existing path."""
    meta = check_generation(folder)
    if destination.resolve().is_relative_to(folder.resolve()):
        raise ValueError("restore target inside backup")
    sources = {kind: folder / kind / FILES[kind] for kind in meta["databases"]}
    available(destination.parent, sources.values(), 128)
    destination.mkdir(mode=0o700, exist_ok=False)
    private(destination)
    result = {"worker": restore_snapshot(sources["worker"], destination / "worker", False)}
    if "analytics" in sources:
        result["analytics"] = restore_snapshot(sources["analytics"], destination / "analytics", True)
    # The copy is the only place where expired analytics can be removed.
    # Verify the source is still intact and leave no automatic live switch.
    check_generation(folder)
    write_state(destination / "restore.json", {"restoredAt": now_ms(), "databases": result})
    return {key: obj["bytes"] for key, obj in result.items()}
