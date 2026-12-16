"""Make a private, standalone copy of the highlight DB, including committed WAL frames."""

import argparse
import hashlib
import json
import os
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Only recognize highlight schemas. In particular, do not back up the analytics DB.
TABLES = (
    ("jobs",),
    ("archives", "controls", "runs"),
    ("enhancements",),
    ("catalog", "snapshots", "search_docs", "feedback", "revisions"),
)


def check_schema(db: sqlite3.Connection) -> int:
    version = db.execute("PRAGMA user_version").fetchone()[0]
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not 0 <= version < len(TABLES) or any(not tables.issuperset(group) for group in TABLES[: version + 1]):
        raise ValueError("unsupported highlight database")
    db.execute("SELECT vodId, duration, stage, attempts, retryAt, updatedAt FROM jobs LIMIT 0")
    return version


def check_analytics(db: sqlite3.Connection) -> int:
    version = db.execute("PRAGMA user_version").fetchone()[0]
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    common = {"rate_limits", "metadata"}
    expected = set(common)
    if not 0 <= version <= 3:
        raise ValueError("unknown analytics schema")
    if version == 0:
        expected.add("page_views")
    else:
        expected.update(
            "audience_" + name for name in ("views", "media", "plays", "scenes", "positions", "features")
        )
        if version >= 2:
            expected.add("audience_exposures")
        if version >= 3:
            expected.add("audience_disputes")
    if not expected.issubset(tables) or tables - expected - {"page_views", "sqlite_stat1", "sqlite_stat4"}:
        raise ValueError("unsupported analytics database")
    if version:
        db.execute("SELECT id,day,token,visitor,visit,opened FROM audience_views LIMIT 0")
        db.execute("SELECT view,ms,tail FROM audience_plays LIMIT 0")
    if "page_views" in tables:
        db.execute("SELECT day,session,path FROM page_views LIMIT 0")
    return version


def trim_copy(db: sqlite3.Connection, version: int):
    # Only on a private offline copy, both at backup time and on restore.
    cutoff = (datetime.now(timezone(timedelta(hours=9))).date() - timedelta(days=89)).isoformat()
    db.execute("PRAGMA foreign_keys=ON")
    with db:
        db.execute("DELETE FROM rate_limits")
        if version:
            db.execute("DELETE FROM audience_views WHERE day<?", (cutoff,))
            db.execute("DELETE FROM audience_positions WHERE day<?", (cutoff,))
        if version >= 2:
            db.execute("DELETE FROM audience_exposures WHERE day<?", (cutoff,))
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_views'").fetchone():
            db.execute("DELETE FROM page_views WHERE day<?", (cutoff,))
    db.execute("VACUUM")


def snapshot(source: Path, destination: Path) -> dict:
    """The existing command remains limited to the worker database."""
    return _copy(source, destination, False)


def analytics_snapshot(source: Path, destination: Path) -> dict:
    return _copy(source, destination, True)


def restore_snapshot(source: Path, destination: Path, analytics: bool) -> dict:
    # Immutable is safe only for a self-contained, verified, closed generation.
    if any(Path(str(source) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("unexpected sidecars")
    return _copy(source, destination, analytics, immutable=True)


def _copy(source: Path, destination: Path, analytics: bool, *, immutable=False) -> dict:
    validate = check_analytics if analytics else check_schema
    if source.is_symlink() or not source.is_file():
        raise ValueError("expected a regular source file")
    uri = source.resolve().as_uri() + "?mode=ro"
    if immutable:
        uri += "&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as original:
        validate(original)
        # A new private directory is required, even for a restore rehearsal.
        destination.mkdir(mode=0o700, exist_ok=False)
        partial = destination / "incomplete.sqlite"
        partial.touch(mode=0o600, exist_ok=False)
        final = destination / ("analytics.sqlite" if analytics else "worker-v2.sqlite")
        deadline = time.monotonic() + 300

        def progress(_status, _remaining, _total):
            if time.monotonic() >= deadline:
                raise TimeoutError("backup timed out")

        with closing(sqlite3.connect(partial)) as copy:
            original.backup(copy, pages=512, progress=progress)
            # A restored worker must preserve the source's WAL setting.
            # The analytics service explicitly enables WAL on its next open.
            if analytics:
                copy.execute("PRAGMA journal_mode=DELETE")
            copy.execute("PRAGMA trusted_schema=OFF")
            version = validate(copy)
            if analytics:
                trim_copy(copy, version)
            if copy.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("database integrity check failed")
            if copy.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("database foreign key check failed")
            result = {"userVersion": version}
            if analytics:
                table = "audience_views" if version else "page_views"
                result["views"] = copy.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            else:
                result["jobs"] = copy.execute("SELECT count(*) FROM jobs").fetchone()[0]
            if version >= 3 and not analytics:
                result["feedback"] = copy.execute("SELECT count(*) FROM feedback").fetchone()[0]
                result["revisions"] = copy.execute("SELECT count(*) FROM revisions").fetchone()[0]
        if Path(str(partial) + "-wal").exists():
            raise ValueError("backup is not self-contained")
        with partial.open("r+b") as stream:
            os.fsync(stream.fileno())
            result["sha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
        result["bytes"] = partial.stat().st_size
        # Never replace an existing result, even if a second command starts.
        os.link(partial, final)
        partial.unlink()
        return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("new_directory", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(snapshot(args.source, args.new_directory)))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(
            1, f"Snapshot failed ({type(error).__name__}). Check source, free space and new directory.\n"
        )
