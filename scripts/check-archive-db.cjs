// Offline check for deployment and recovery. No app configuration, migrations or repairs.
'use strict';
const { DatabaseSync } = require('node:sqlite');
const { lstatSync } = require('node:fs');

function hasWalFix(version) {
  // https://sqlite.org/wal.html#the_wal_reset_bug
  const [major, minor, patch] = version.split('.').map(Number);
  return (
    major > 3 ||
    (major === 3 &&
      (minor > 51 ||
        (minor === 51 && patch >= 3) ||
        (minor === 50 && patch >= 7) ||
        (minor === 44 && patch >= 6)))
  );
}

function runtime() {
  const db = new DatabaseSync(':memory:');
  try {
    const sqlite = db.prepare('SELECT sqlite_version() AS version').get().version;
    let trigram = true;
    try {
      db.exec("CREATE VIRTUAL TABLE test USING fts5(body,tokenize='trigram')");
    } catch {
      trigram = false;
    }
    return { node: process.version, sqlite, walFixByVersion: hasWalFix(sqlite), trigram };
  } finally {
    db.close();
  }
}

// Always open a new connection, independent of any long-running writer or FTS cursor.
function inspect(file) {
  if (!lstatSync(file).isFile()) throw new Error('file');
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250; BEGIN');
    const schema = db.prepare('PRAGMA user_version').get().user_version;
    const check = db.prepare('PRAGMA integrity_check').all();
    const integrity = check.length === 1 && check[0].integrity_check === 'ok';
    const references = !db.prepare('PRAGMA foreign_key_check').get();
    if (schema !== 3 || !integrity || !references) return { ok: false, schema, integrity, references };
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    const complete = [
      'jobs',
      'archives',
      'controls',
      'runs',
      'enhancements',
      'catalog',
      'snapshots',
      'search_docs',
      'feedback',
      'revisions',
    ].every((name) => tables.has(name));
    if (!complete) return { ok: false, schema, integrity, references, complete };
    const catalog = !db
      .prepare(
        `SELECT 1 FROM catalog c
      WHERE NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.vodId=c.vodId AND s.snapshot=c.snapshot)
      OR c.documentCount<>(SELECT count(*) FROM search_docs d WHERE d.vodId=c.vodId)
      UNION ALL SELECT 1 FROM search_docs d WHERE NOT EXISTS (
        SELECT 1 FROM catalog c WHERE c.vodId=d.vodId
      ) LIMIT 1`,
      )
      .get();
    const mode = db.prepare("SELECT value FROM controls WHERE name='fts'").get()?.value;
    const docs = db.prepare('SELECT count(*) AS n FROM search_docs').get().n;
    const ready = mode === 'ready';
    const fts = ready ? 'ready' : mode === 'fallback' ? 'fallback' : 'unknown';
    let matches = null;
    if (ready) {
      matches =
        tables.has('archive_fts') &&
        db.prepare('SELECT count(*) AS n FROM archive_fts').get().n === docs &&
        !db
          .prepare(
            'SELECT 1 FROM search_docs d LEFT JOIN archive_fts f ON f.rowid=d.id WHERE d.body IS NOT f.body LIMIT 1',
          )
          .get();
    }
    return {
      ok: catalog && (ready ? matches : fts === 'fallback'),
      schema,
      integrity,
      references,
      catalog,
      fts,
      docs,
      matches,
    };
  } finally {
    db.close();
  }
}

module.exports = { hasWalFix, runtime, inspect };
if (require.main === module) {
  try {
    if (process.argv.length > 3) throw new Error('arguments');
    const info = runtime();
    const database = process.argv.length === 3 ? inspect(process.argv[2]) : null;
    console.log(JSON.stringify({ ...info, database }));
    if (database && !database.ok) process.exitCode = 1;
  } catch {
    console.error('検査できません。Node、DB の場所・権限、退避先、DB と索引の状態を確認してください。');
    process.exitCode = 1;
  }
}
