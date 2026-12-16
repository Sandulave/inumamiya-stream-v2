import hashlib
import io
import json
import os
from contextlib import redirect_stderr
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import generations as generations
import maintenance as maintenance
from generations import DAY, check_generation, create_backup, inventory, now_ms, restore
from maintenance import HOUR, check_services, lock, record_health
from snapshot import analytics_snapshot, snapshot

WORKER = """
PRAGMA journal_mode=WAL;
PRAGMA wal_autocheckpoint=0;
PRAGMA user_version=1;
CREATE TABLE jobs(vodId TEXT PRIMARY KEY,duration TEXT,stage TEXT,attempts INTEGER,retryAt INTEGER,updatedAt INTEGER);
CREATE TABLE archives(vodId TEXT PRIMARY KEY,advanced TEXT,available INTEGER);
CREATE TABLE controls(name TEXT PRIMARY KEY,value TEXT);
CREATE TABLE runs(id INTEGER PRIMARY KEY,kind TEXT,startedAt INTEGER,finishedAt INTEGER,stage TEXT,error TEXT);
INSERT INTO jobs VALUES('1','1h','done',0,0,1);
INSERT INTO archives VALUES('1','complete',1);
"""
ANALYTICS = """
PRAGMA journal_mode=WAL;
PRAGMA wal_autocheckpoint=0;
PRAGMA user_version=3;
CREATE TABLE rate_limits(key TEXT PRIMARY KEY,count INTEGER,until INTEGER);
INSERT INTO rate_limits VALUES('short-lived',1,2);
CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE audience_views(id INTEGER PRIMARY KEY,day TEXT,token TEXT,visitor TEXT,visit TEXT,opened INTEGER);
CREATE TABLE audience_plays(view INTEGER REFERENCES audience_views(id) ON DELETE CASCADE, ms INTEGER, tail INTEGER);
CREATE TABLE audience_media(view INTEGER);
CREATE TABLE audience_scenes(view INTEGER);
CREATE TABLE audience_features(view INTEGER);
CREATE TABLE audience_disputes(view INTEGER);
CREATE TABLE audience_positions(day TEXT);
CREATE TABLE audience_exposures(day TEXT);
INSERT INTO audience_views VALUES(1,'2000-01-01','old',NULL,NULL,1);
INSERT INTO audience_views VALUES(2,date('now'),NULL,NULL,NULL,1);
INSERT INTO audience_plays VALUES(1,10,15),(2,10,20);
INSERT INTO audience_positions VALUES('2000-01-01');
INSERT INTO audience_exposures VALUES('2000-01-01');
"""


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.backups = self.root / "backups"
        self.state = self.root / "ops-v1"
        self.worker = self.root / "worker-v2.sqlite"
        self.analytics = self.root / "stats.sqlite"
        self.timestamp = now_ms()
        self.db = self.connect(self.worker)
        self.db.executescript(WORKER)
        self.db.execute("INSERT INTO runs VALUES(1,'scheduled',1,?,'done',NULL)", (self.timestamp,))
        self.db.commit()
        self.stats = self.connect(self.analytics)
        self.stats.executescript(ANALYTICS)
        self.stats.execute("INSERT INTO metadata VALUES('audience_purged',?)", (self.timestamp,))
        self.stats.commit()

    def connect(self, path):
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        return db

    def backup(self, **options):
        return (
            self.backups
            / create_backup(self.worker, self.analytics, self.backups, floor=128, **options)["generation"]
        )

    def status(self, delta=0):
        return check_services(self.worker, self.analytics, self.backups, 128, self.timestamp + delta)

    def test_wal_and_privacy_and_offline_rehearsal(self):
        self.db.execute("UPDATE jobs SET attempts=9")
        self.stats.execute("UPDATE audience_plays SET ms=123")
        gen = self.backup()
        self.assertEqual([1, 0], [len(inventory(self.backups)[0]), inventory(self.backups)[1]])
        doc = check_generation(gen)
        self.assertEqual(doc["databases"]["analytics"]["views"], 1)
        self.assertNotIn("short-lived", json.dumps(doc))
        to = self.root / "restore"
        restore(gen, to)
        a = self.connect(to / "analytics" / "analytics.sqlite")
        w = self.connect(to / "worker" / "worker-v2.sqlite")
        self.assertEqual(w.execute("SELECT attempts FROM jobs").fetchall(), [(0,)])
        self.assertEqual(w.execute("PRAGMA journal_mode").fetchone(), ("wal",))
        self.assertEqual(a.execute("SELECT ms FROM audience_plays").fetchall(), [(10,)])
        for table in ["audience_positions", "audience_exposures", "rate_limits"]:
            self.assertEqual(a.execute("SELECT * FROM " + table).fetchall(), [])
        self.assertEqual(self.stats.execute("SELECT count(*) FROM audience_views").fetchone()[0], 2)
        with self.assertRaises(FileExistsError):
            restore(gen, to)
        with self.assertRaises(ValueError):
            restore(gen, gen / "inside")
        self.assertEqual(doc, check_generation(gen))

    def test_legacy_analytics_only_with_explicit_choice(self):
        file = self.root / "old.sqlite"
        old = self.connect(file)
        old.executescript("""
        CREATE TABLE metadata(key TEXT,value TEXT);
        CREATE TABLE rate_limits(key TEXT);
        CREATE TABLE page_views(day TEXT,session TEXT,path TEXT);
        INSERT INTO page_views VALUES('2000-01-01','past','/'),(date('now'),'now','/');
        """)
        with self.assertRaises(ValueError):
            snapshot(file, self.root / "not-worker")
        with self.assertRaises(ValueError):
            analytics_snapshot(self.worker, self.root / "not-analytics")
        self.assertEqual(analytics_snapshot(file, self.root / "old")["views"], 1)
        old.execute("PRAGMA user_version=4")
        with self.assertRaises(ValueError):
            analytics_snapshot(file, self.root / "newer")

    def test_tampering_prevents_restore(self):
        folder = self.backup()
        worker = folder / "worker" / "worker-v2.sqlite"
        with worker.open("r+b") as stream:
            stream.write(b"changed")
        with self.assertRaisesRegex(ValueError, "hash"):
            restore(folder, self.root / "target")
        self.assertFalse((self.root / "target").exists())

    def test_low_space_never_discards_a_backup(self):
        good = self.backup()
        with patch("shutil.disk_usage", return_value=shutil._ntuple_diskusage(100, 100, 0)):
            with self.assertRaises(OSError):
                self.backup()
            self.assertIn("capacity", self.status()["issues"])
        self.assertTrue(check_generation(good))

    def test_retention_preserves_unknown_files_and_two_newest(self):
        with patch("generations.now_ms", return_value=self.timestamp - 15 * DAY):
            changed = self.backup()
            (changed / "user-file").write_bytes(b"keep")
        with patch("generations.now_ms", return_value=self.timestamp - 14 * DAY):
            expired = self.backup()
        with patch("generations.now_ms", return_value=self.timestamp - 11 * DAY):
            newer = self.backup()
        self.assertTrue(expired.exists())
        fresh = self.backup()
        self.assertFalse(expired.exists())
        self.assertTrue((changed / "user-file").exists())
        self.assertTrue(check_generation(newer))
        self.assertTrue(check_generation(fresh))

    def test_same_size_corruption_does_not_count_towards_two_fallbacks(self):
        with patch("generations.now_ms", return_value=self.timestamp - 14 * DAY):
            old = self.backup()
        with patch("generations.now_ms", return_value=self.timestamp - DAY):
            bad = self.backup()
        file = bad / "worker" / "worker-v2.sqlite"
        with file.open("r+b") as stream:
            stream.write(b"damaged")
        good = self.backup()
        self.assertTrue(check_generation(good))
        self.assertTrue(check_generation(old))
        self.assertIn("manual_review", self.status()["issues"])
        self.assertTrue(file.exists())

    def test_worker_only_backups_never_displace_the_last_analytics_copy(self):
        with patch("generations.now_ms", return_value=self.timestamp - 14 * DAY):
            old = self.backup()
        for _ in range(3):
            create_backup(self.worker, None, self.backups, floor=128)
        self.assertTrue(check_generation(old))
        self.assertIn("backup_overdue", self.status()["issues"])
        self.assertEqual(len(inventory(self.backups, need_analytics=True)[0]), 1)

    def test_corrupt_verification_metadata_is_not_trusted(self):
        self.backup()
        audit = self.backups / "verification.json"
        audit.write_text("[" * 1500 + "]" * 1500)
        self.assertIn("manual_review", self.status()["issues"])

    def test_does_not_follow_replaced_directories_or_files(self):
        gen = self.backup()
        link = self.root / "other"
        os.link(gen / "worker" / "worker-v2.sqlite", link)
        with self.assertRaises(ValueError):
            check_generation(gen)
        with self.assertRaises(ValueError):
            restore(gen, self.root / "target")
        self.assertTrue(link.exists())
        if os.name == "posix":
            alias = self.root / "alias"
            alias.symlink_to(self.backups, target_is_directory=True)
            with self.assertRaises(ValueError):
                create_backup(self.worker, self.analytics, alias)

    @unittest.skipUnless(os.name == "posix", "Linux advisory locks")
    def test_lock_rejects_concurrent_backup(self):
        with lock(self.backups):
            with self.assertRaises(BlockingIOError):
                with lock(self.backups):
                    self.fail("concurrent writer")
        with lock(self.backups):
            self.assertTrue(self.backups.exists())

    def test_health_covers_pauses_stalls_and_late_purge(self):
        self.assertIn("backup_unavailable", self.status()["issues"])
        self.backup()
        kinds = self.status(31 * HOUR)["issues"]
        for key in ("backup_overdue", "scheduler_overdue", "retention_overdue"):
            self.assertIn(key, kinds)
        self.db.execute("INSERT INTO controls VALUES ('paused','1')")
        self.db.commit()
        self.assertNotIn("scheduler_overdue", self.status(2 * HOUR)["issues"])
        self.db.execute("DELETE FROM controls")
        self.db.execute("INSERT INTO runs VALUES (2,'scheduled',?,NULL,'preparing',NULL)", (self.timestamp,))
        self.db.commit()
        self.assertIn("heartbeat_lost", self.status()["issues"])
        (self.root / ".worker.lock").touch()
        self.assertNotIn("heartbeat_lost", self.status()["issues"])
        self.assertIn("heartbeat_lost", self.status(HOUR)["issues"])

    def test_detects_backlog_and_respects_rate_limit(self):
        self.db.execute("INSERT INTO controls VALUES('advanced','1'),('indexError:1','1')")
        self.db.execute("UPDATE archives SET advanced='blocked'")
        self.db.execute("UPDATE jobs SET stage='blocked'")
        for i in (2, 3, 4):
            self.db.execute(
                "INSERT INTO runs VALUES (?,'scheduled',0,?,'waiting','rate_limited')", (i, self.timestamp)
            )
        self.db.commit()
        codes = self.status()["issues"]
        for key in (
            "advanced_overdue",
            "advanced_blocked",
            "archive_blocked",
            "index_pending",
            "repeated_failures",
        ):
            self.assertIn(key, codes)
        self.db.execute("INSERT INTO controls VALUES('twitchRetryAt',?)", (self.timestamp + HOUR,))
        self.db.commit()
        self.assertNotIn("repeated_failures", self.status()["issues"])

    def test_reports_unreadable_db_without_recreating_it(self):
        path = self.root / "missing.sqlite"
        result = check_services(path, path, self.backups, 128, self.timestamp)
        self.assertIn("archives_unreadable", result["issues"])
        self.assertIn("analytics_unreadable", result["issues"])
        self.assertFalse(path.exists())

    def test_repeated_notices_and_flapping_are_suppressed(self):
        output = io.StringIO()

        def save(delta, issues):
            return record_health(
                self.state, {"version": 1, "checkedAt": self.timestamp + delta, "issues": issues}
            )

        with redirect_stderr(output):
            self.assertEqual(save(0, ["capacity"]), ["capacity"])
            self.assertFalse(save(1, ["capacity"]))
            self.assertFalse(save(2, []))
            self.assertFalse(save(3, ["capacity"]))
            # A suppressed recurrence must not produce another recovery notice.
            self.assertFalse(save(4, []))
            self.assertFalse(save(5, ["capacity"]))
            self.assertEqual(save(6, ["capacity", "heartbeat_lost"]), ["heartbeat_lost"])
            self.assertEqual(save(6 * HOUR, ["capacity"]), ["capacity"])
        self.assertEqual(output.getvalue().count("attention capacity"), 2)
        self.assertEqual(output.getvalue().count("recovered"), 1)
        self.assertNotIn(str(self.root), output.getvalue())

    def test_verify_published_revision(self):
        entry = dict(
            version=1,
            source="a" * 64,
            key="highlights/112/result.json",
            etag='"old"',
            savedAt="2026-01-01T01:02:03.456Z",
            bytes=3,
            sha256=hashlib.sha256(b"{}\n").hexdigest(),
        )
        digest = hashlib.sha256((entry["source"] + "\n" + entry["etag"]).encode()).hexdigest()
        body = self.root / f"r2-v1-112-{digest}.json"
        path = body.with_suffix(".meta.json")
        path.write_text(json.dumps(entry))
        body.write_bytes(b"{}\n")
        self.assertEqual(generations.verify_result(path), entry)
        for key, value in (("key", "../wrong"), ("etag", "invalid"), ("bytes", 0), ("extra", "field")):
            path.write_text(json.dumps({**entry, key: value}))
            with self.assertRaises(ValueError):
                generations.verify_result(path)
        path.write_text(json.dumps(entry))
        body.write_bytes(b"[]\n")
        with self.assertRaises(ValueError):
            generations.verify_result(path)

    def test_inspect_measures_the_backup_mount_separately(self):
        self.backups.mkdir()
        with (
            patch.object(maintenance, "usage", return_value=(10, 1, [0, 0])),
            patch.object(maintenance.time, "sleep"),
            patch.object(maintenance, "memory", return_value={}),
            patch.object(maintenance.os, "getloadavg", create=True, return_value=(0, 0, 0)),
            patch.object(maintenance.shutil, "disk_usage", wraps=shutil.disk_usage) as usage,
        ):
            data = maintenance.inspect_host(self.worker, self.analytics, self.backups, [], 3)
        usage.assert_any_call(self.backups)
        self.assertGreater(data["worker"]["dbBytes"], 0)
        self.assertGreater(data["analytics"]["dbBytes"], 0)

    def test_rejects_non_unit_names(self):
        for invalid in ("-all", "a.service -p", "a.service\n", "../example.timer"):
            with self.assertRaises(ValueError):
                maintenance.measured_unit(invalid)


if __name__ == "__main__":
    unittest.main()
