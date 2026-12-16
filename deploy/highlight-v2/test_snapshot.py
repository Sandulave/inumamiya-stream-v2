import hashlib
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from snapshot import snapshot


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        self.source = self.root / "作業 #1.sqlite"
        self.output = self.root / "backup"
        self.db = sqlite3.connect(self.source)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA wal_autocheckpoint=0;
            CREATE TABLE jobs (vodId TEXT PRIMARY KEY, duration TEXT NOT NULL, stage TEXT NOT NULL,
                etag TEXT, attempts INTEGER NOT NULL, retryAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            INSERT INTO jobs VALUES ('42','12s','retry',NULL,2,50,1);
        """)

    def test_wal_and_new_directory_restore(self):
        self.assertGreater(Path(str(self.source) + "-wal").stat().st_size, 0)
        self.db.execute("UPDATE jobs SET attempts=3")  # Not committed.
        result = snapshot(self.source, self.output)
        self.assertEqual((result["userVersion"], result["jobs"]), (0, 1))
        source = self.output / "worker-v2.sqlite"
        self.assertEqual(result["sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
        self.assertEqual(list(self.output.iterdir()), [source])
        restored = self.root / "restore"
        snapshot(source, restored)
        with closing(sqlite3.connect(restored / source.name)) as db:
            self.assertEqual(db.execute("SELECT attempts FROM jobs").fetchall(), [(2,)])
        self.assertEqual(self.db.execute("SELECT attempts FROM jobs").fetchone(), (3,))

    def test_never_overwrites_destination(self):
        snapshot(self.source, self.output)
        source = self.output / "worker-v2.sqlite"
        before = source.read_bytes()
        self.db.executescript("UPDATE jobs SET stage='complete';")
        with self.assertRaises(FileExistsError):
            snapshot(self.source, self.output)
        self.assertEqual(source.read_bytes(), before)

    def test_future_schema_and_missing_input(self):
        for version in (3, 999):
            self.db.execute(f"PRAGMA user_version={version}")
            with self.assertRaises(ValueError):
                snapshot(self.source, self.output)
        missing = self.root / "missing"
        with self.assertRaises(ValueError):
            snapshot(missing, self.output)
        self.assertFalse(missing.exists())
        self.assertFalse(self.output.exists())

    def test_broken_references_do_not_create_final_copy(self):
        self.db.executescript("""
            CREATE TABLE refs (vodId TEXT REFERENCES jobs(vodId));
            INSERT INTO refs VALUES('99');
        """)
        with self.assertRaisesRegex(ValueError, "foreign key"):
            snapshot(self.source, self.output)
        self.assertFalse((self.output / "worker-v2.sqlite").exists())


if __name__ == "__main__":
    unittest.main()
