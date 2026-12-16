'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { runtime, inspect, hasWalFix } = require('./check-archive-db.cjs');
const {
  openArchiveDatabase,
  observeArchives,
  setControl,
} = require('../apps/api/dist/highlights/archive-database');
const { indexPublished, maintainFts } = require('../apps/api/dist/highlights/archive-catalog');
function fixture(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-db-'));
  const file = path.join(tmp.path, '作業 #1.sqlite');
  const db = openArchiveDatabase(file);
  t.after(() => {
    db.close();
    tmp.remove();
  });
  observeArchives(
    db,
    [
      {
        id: '17',
        title: '非公開の試験データ',
        createdAt: '2026-05-01T00:00:00.000Z',
        type: 'archive',
        duration: '10m',
      },
    ],
    undefined,
    0,
  );
  indexPublished(db, {
    vodId: '17',
    durationSeconds: 600,
    momentCandidates: [{ timestampSeconds: 90, timestamp: '00:01:30', audioScore: 60, chatScore: 45 }],
  });
  return { file, db };
}
test('distinguishes patched versions including backports', () => {
  assert.equal(runtime().sqlite, process.versions.sqlite);
  for (const v of ['3.44.6', '3.50.7', '3.51.3', '3.54.1']) assert.equal(hasWalFix(v), true);
  for (const v of ['3.44.5', '3.45.1', '3.50.4', '3.51.2']) assert.equal(hasWalFix(v), false);
});
test('checks committed data only and reports missing or divergent index rows without repairing them', (t) => {
  const { file, db } = fixture(t);
  const first = inspect(file);
  assert.ok(first.ok && first.catalog && first.matches);
  db.exec('BEGIN IMMEDIATE; DELETE FROM archive_fts');
  assert.deepEqual(inspect(file), first);
  db.exec('COMMIT');
  assert.equal(inspect(file).ok, false);
  assert.equal(db.prepare('SELECT count(*) n FROM archive_fts').get().n, 0);
  maintainFts(db);
  assert.deepEqual(inspect(file), first);
  db.exec("UPDATE archive_fts SET body='違う文章'");
  assert.equal(inspect(file).matches, false);
  db.exec('DROP TABLE archive_fts');
  assert.equal(inspect(file).ok, false);
  setControl(db, 'fts', 'fallback');
  assert.equal(inspect(file).ok, true);
  assert.equal(inspect(file).matches, null);
  db.exec('DELETE FROM snapshots');
  assert.equal(inspect(file).catalog, false);
  assert.equal(inspect(file).ok, false);
});
test('rejects an incomplete schema and a future version', (t) => {
  const { file, db } = fixture(t);
  db.exec('DROP TABLE feedback');
  assert.equal(inspect(file).complete, false);
  db.exec('PRAGMA user_version=99');
  assert.equal(inspect(file).ok, false);
});
test('prints no user or path data and never creates a missing input', (t) => {
  const { file } = fixture(t);
  const run = (f) =>
    spawnSync(process.execPath, [require.resolve('./check-archive-db.cjs'), f], {
      encoding: 'utf8',
      env: { NODE_NO_WARNINGS: '1' },
    });
  const valid = run(file);
  assert.equal(valid.status, 0);
  assert.ok(JSON.parse(valid.stdout).database.ok);
  const missing = file + '.private';
  const invalid = run(missing);
  assert.equal(invalid.status, 1);
  assert.equal(fs.existsSync(missing), false);
  for (const r of [valid, invalid])
    assert.doesNotMatch(r.stdout + r.stderr, /archive-db-|作業 #1|非公開の試験データ/);
});
