"""Local Linux inventory, health notices and backup rehearsal. No network client."""

import argparse
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import time

from generations import (
    ERRORS,
    MIB,
    check_generation,
    create_backup,
    inventory,
    now_ms,
    private,
    restore,
    small_json,
    unique,
    verify_result,
    write_state,
)
from snapshot import check_analytics, check_schema

MINUTE = 60_000
HOUR = MINUTE * 60


@contextmanager
def lock(directory):
    # systemd prevents overlapping instances. A separate advisory lock
    # handles a simultaneous manual invocation, and releases after SIGKILL.
    if os.name != "posix":
        yield
        return
    import fcntl

    fd = os.open(private(directory, create=True), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def memory():
    try:
        values = {
            p[0].rstrip(":"): int(p[1]) * 1024
            for p in (s.split() for s in Path("/proc/meminfo").read_text().splitlines())
            if len(p) == 3
        }
        return {"memoryBytes": values["MemTotal"], "availableBytes": values["MemAvailable"]}
    except ERRORS:
        return {}


def usage():
    ticks = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    totals = [0, 0]
    for line in Path("/proc/net/dev").read_text().splitlines()[2:]:
        name, raw = line.split(":", 1)
        if name.strip() == "lo":
            continue
        totals[0] += int(raw.split()[0])
        totals[1] += int(raw.split()[8])
    return sum(ticks), ticks[3], totals


def measured_unit(unit):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_@.\-]{0,100}\.(?:service|timer)", unit):
        raise ValueError("unexpected service name")
    fields = (
        "ActiveState",
        "UnitFileState",
        "MemoryCurrent",
        "MemoryPeak",
        "CPUUsageNSec",
        "IPIngressBytes",
        "IPEgressBytes",
        "NRestarts",
    )
    try:
        process = subprocess.run(
            ["systemctl", "show", "--no-pager", "--property=" + ",".join(fields), unit],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=6,
            check=True,
            text=True,
        )
        result = {}
        for line in process.stdout.splitlines():
            key, _, value = line.partition("=")
            if key in fields:
                if value.isdecimal() and int(value) < 2**64 - 1:
                    result[key] = int(value)
                elif re.fullmatch("[a-z-]{1,30}", value):
                    result[key] = value
        return result
    except (OSError, subprocess.SubprocessError):
        return {}


def storage_bytes(file: Path):
    total = unique(file).stat().st_size
    for suffix in ("-wal", "-shm"):
        sidecar = file.with_name(file.name + suffix)
        if sidecar.exists():
            total += unique(sidecar).stat().st_size
    return total


def inspect_host(worker, analytics, backup, units, seconds):
    if not 1 <= seconds <= 60:
        raise ValueError("invalid duration")
    first = {u: measured_unit(u) for u in units}
    before = usage()
    start = time.monotonic()
    time.sleep(seconds)
    end = usage()
    elapsed = time.monotonic() - start
    result = {
        "seconds": round(elapsed, 3),
        "cores": os.cpu_count(),
        **memory(),
        "load": list(os.getloadavg()),
        "pythonSQLite": sqlite3.sqlite_version,
        "busyPercent": round(100 * (1 - (end[1] - before[1]) / max(1, end[0] - before[0])), 2),
        "receivedBytes": max(0, end[2][0] - before[2][0]),
        "sentBytes": max(0, end[2][1] - before[2][1]),
        "units": {},
    }
    for unit in units:
        last = measured_unit(unit)
        a, b = first[unit].get("CPUUsageNSec"), last.get("CPUUsageNSec")
        if isinstance(a, int) and isinstance(b, int) and b >= a:
            last["cpuCorePercent"] = round((b - a) / 10000000 / elapsed, 2)
        result["units"][unit] = last
    for label, source in (("worker", worker), ("analytics", analytics), ("backups", backup)):
        if not source:
            continue
        try:
            volume = source if label == "backups" and source.is_dir() else source.parent
            info = shutil.disk_usage(volume)
            result[label] = {"totalBytes": info.total, "freeBytes": info.free}
            if label != "backups":
                result[label]["dbBytes"] = storage_bytes(source)
        except ERRORS:
            result[label] = None
    return result


def read_only(file):
    unique(file)
    db = sqlite3.connect(file.resolve().as_uri() + "?mode=ro", timeout=0.25, uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    return db


def check_worker(worker, timestamp):
    issues = []
    with closing(read_only(worker)) as db:
        if check_schema(db) < 1:
            raise ValueError("worker not initialized")
        settings = dict(
            db.execute("SELECT name,value FROM controls WHERE name IN ('paused','advanced','twitchRetryAt')")
        )
        if db.execute(
            "SELECT 1 FROM jobs j JOIN archives a USING(vodId) WHERE a.available=1 AND j.stage='blocked' LIMIT 1"
        ).fetchone():
            issues.append("archive_blocked")
        if db.execute("SELECT 1 FROM archives WHERE available=1 AND advanced='blocked' LIMIT 1").fetchone():
            issues.append("advanced_blocked")
        if db.execute(
            "SELECT 1 FROM archives a JOIN controls c ON c.name='indexError:'||a.vodId WHERE a.available=1 LIMIT 1"
        ).fetchone():
            issues.append("index_pending")
        if settings.get("paused") == "1":
            return issues
        active = db.execute("SELECT max(startedAt) FROM runs WHERE finishedAt IS NULL").fetchone()[0]
        if active:
            try:
                updated = unique(worker.parent / ".worker.lock").stat().st_mtime * 1000
                if -MINUTE <= timestamp - updated <= 150000 and timestamp - active <= 140 * MINUTE:
                    return issues
            except ERRORS:
                pass
            issues.append("heartbeat_lost")
        recent = db.execute("""
          SELECT finishedAt,stage,error FROM runs WHERE kind='scheduled'
          AND finishedAt IS NOT NULL ORDER BY id DESC LIMIT 3
        """).fetchall()
        if not recent or timestamp - recent[0][0] > 35 * MINUTE:
            issues.append("scheduler_overdue")
        elif len(recent) == 3 and all(stage != "done" for _, stage, _ in recent):
            if not (recent[0][2] == "rate_limited" and int(settings.get("twitchRetryAt", "0")) > timestamp):
                issues.append("repeated_failures")
        if settings.get("advanced") == "1":
            last = db.execute("SELECT max(finishedAt) FROM runs WHERE kind='advanced'").fetchone()[0]
            if not last or timestamp - last > 90 * MINUTE:
                issues.append("advanced_overdue")
    return issues


def check_services(worker, analytics, backups, floor, timestamp):
    snap = {"version": 1, "checkedAt": timestamp}
    issues = []
    try:
        issues.extend(check_worker(worker, timestamp))
    except ERRORS:
        issues.append("archives_unreadable")
    if analytics:
        try:
            with closing(read_only(analytics)) as db:
                version = check_analytics(db)
                value = db.execute("SELECT value FROM metadata WHERE key='audience_purged'").fetchone()
                if version and (not value or timestamp - int(value[0]) > 45 * MINUTE):
                    issues.append("retention_overdue")
            snap["analyticsBytes"] = storage_bytes(analytics)
        except ERRORS:
            issues.append("analytics_unreadable")
    try:
        generations, skipped = inventory(backups, analytics is not None)
        audit = backups / "verification.json"
        if skipped or audit.is_symlink():
            issues.append("manual_review")
        elif audit.exists():
            try:
                result = small_json(audit)
                if result.get("version") != 1 or result.get("skipped") != 0:
                    issues.append("manual_review")
            except ERRORS:
                issues.append("manual_review")
        if not generations:
            issues.append("backup_unavailable")
        else:
            snap["backupAt"], _, meta = generations[0]
            snap["backupBytes"] = sum(v["bytes"] for v in meta["databases"].values())
            if timestamp - snap["backupAt"] > 30 * HOUR:
                issues.append("backup_overdue")
    except ERRORS:
        issues.append("backup_unavailable")
    volumes = [p.parent for p in (worker, analytics) if p] + [backups if backups.is_dir() else backups.parent]
    try:
        snap["freeBytes"] = min(shutil.disk_usage(p).free for p in volumes)
        if snap["freeBytes"] < max(128, floor) * MIB:
            issues.append("capacity")
    except OSError:
        issues.append("capacity")
    available = memory().get("availableBytes")
    if available is not None and available < 384 * MIB:
        issues.append("memory_pressure")
    snap["issues"] = sorted(set(issues))
    return snap


def record_health(state, snap):
    private(state, create=True)
    file = state / "health.json"
    try:
        prior = small_json(file)
        if prior.get("version") != 1:
            prior = {}
    except ERRORS:
        prior = {}
    timestamp = snap["checkedAt"]
    previous = prior.get("lastNotices", {})
    if not isinstance(previous, dict):
        previous = {}
    sent = {
        code: t
        for code, t in previous.items()
        if isinstance(code, str)
        and re.fullmatch("[a-z_]{1,45}", code)
        and type(t) is int
        and 0 <= timestamp - t < 6 * HOUR
    }
    # One notice per condition per six hours, including a flapping condition.
    alert = sorted(set(snap["issues"]) - set(sent))
    sent.update({code: timestamp for code in alert})
    snap["lastNotices"] = sent
    # Only a notice that we actually sent needs a corresponding recovery.
    # Older health files do not carry this flag.
    pending = prior.get("awaitingRecovery", bool(prior.get("issues"))) is True
    cleared = not snap["issues"] and pending
    snap["awaitingRecovery"] = bool(alert) or (pending and not cleared)
    write_state(file, snap)
    if alert:
        print("<4>streamer-portal attention " + ",".join(alert), file=sys.stderr)
    elif cleared:
        print("<6>streamer-portal checks recovered", file=sys.stderr)
    return alert


def command():
    default = Path(os.environ.get("HIGHLIGHT_WORKER_TEMP_DIR", "/var/lib/streamer-highlights/work"))
    dest = Path(os.environ.get("PORTAL_BACKUPS", "/var/lib/streamer-highlights/backups-v1"))
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    for name in ("inspect", "watch", "backup"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--worker", type=Path, default=default / "worker-v2.sqlite")
        cmd.add_argument("--analytics", type=Path, default=os.environ.get("ANALYTICS_DB_PATH") or None)
        cmd.add_argument("--backups", type=Path, default=dest)
        if name == "inspect":
            cmd.add_argument("--unit", action="append", default=[])
            cmd.add_argument("--seconds", type=int, default=3)
        else:
            cmd.add_argument("--min-mib", type=int, default=os.environ.get("HIGHLIGHT_MIN_FREE_MIB", "1024"))
        if name == "backup":
            cmd.add_argument("--days", type=int, default=os.environ.get("PORTAL_BACKUP_DAYS", "7"))
    verify = commands.add_parser("verify")
    verify.add_argument("generation", type=Path)
    result_cli = commands.add_parser("verify-result")
    result_cli.add_argument("metadata", type=Path)
    restore_cli = commands.add_parser("restore")
    restore_cli.add_argument("generation", type=Path)
    restore_cli.add_argument("new_directory", type=Path)
    args = cli.parse_args()
    if args.command == "inspect":
        return inspect_host(args.worker, args.analytics, args.backups, args.unit, args.seconds)
    if args.command == "watch":
        state = args.worker.parent / "ops-v1"
        with lock(state):
            snap = check_services(args.worker, args.analytics, args.backups, args.min_mib, now_ms())
            record_health(state, snap)
        return None
    if args.command == "backup":
        with lock(args.backups):
            return create_backup(args.worker, args.analytics, args.backups, args.days, args.min_mib)
    if args.command == "verify":
        return check_generation(args.generation)
    if args.command == "verify-result":
        return verify_result(args.metadata)
    return restore(args.generation, args.new_directory)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        output = command()
        if output is not None:
            print(json.dumps(output, sort_keys=True))
    except ERRORS as error:
        print(
            f"<3>streamer-portal operation failed ({type(error).__name__}). Check permissions, backup integrity and free space.",
            file=sys.stderr,
        )
        sys.exit(1)
