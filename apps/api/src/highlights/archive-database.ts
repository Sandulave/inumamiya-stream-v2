import { RevisionUnavailable } from './r2-revision';
import { PipelineFailure } from './highlight-pipeline';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import type { ConfigService } from '@nestjs/config';
import type { AppTwitchVideo } from '../twitch/twitch.service';

export const MAX_ATTEMPTS = 5;
export const ARCHIVE_SCHEMA = 3;
export const TIMER_MS = 600_000;

export function workerRoot(config: ConfigService): string {
  const configured = config.get<string>('HIGHLIGHT_WORKER_TEMP_DIR');
  if (configured) return resolve(configured);
  let root = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(root, 'pnpm-workspace.yaml')))
      return join(root, 'tools', 'highlight-worker-temp');
    root = dirname(root);
  }
  return resolve('tools', 'highlight-worker-temp');
}

// The old jobs table is kept intact. Additive migration, with one writer per
// transaction. A separate file holds the worker lease while the API reads WAL.
export function openArchiveDatabase(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
    const current = Number(
      db.prepare('PRAGMA user_version').get()?.user_version,
    );
    if (current > ARCHIVE_SCHEMA) throw new Error('Unsupported archive schema');
    if (current < 1) {
      db.exec(`
      PRAGMA journal_mode=WAL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS jobs (
        vodId TEXT PRIMARY KEY, duration TEXT NOT NULL, stage TEXT NOT NULL,
        etag TEXT, attempts INTEGER NOT NULL, retryAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archives (
        vodId TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt TEXT NOT NULL,
        durationSeconds INTEGER NOT NULL, stableSince INTEGER NOT NULL, seenAt INTEGER NOT NULL,
        available INTEGER NOT NULL, live INTEGER NOT NULL, ready INTEGER NOT NULL,
        completedAt INTEGER, version TEXT, partial INTEGER NOT NULL DEFAULT 0,
        failure TEXT, metrics TEXT, priority INTEGER NOT NULL DEFAULT 0,
        request TEXT, requestedAt INTEGER, previewAt INTEGER, previewError TEXT, advanced TEXT, advancedAttempts INTEGER DEFAULT 0,
        advancedRetryAt INTEGER DEFAULT 0, advancedError TEXT, advancedMetrics TEXT
      );
      CREATE TABLE IF NOT EXISTS controls (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, startedAt INTEGER NOT NULL,
        finishedAt INTEGER, stage TEXT NOT NULL, vodId TEXT, error TEXT,
        succeeded INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, nextTick INTEGER,
        memoryPeak INTEGER, cpuMicros INTEGER, cacheBytes INTEGER, freeBytes INTEGER
      );
      CREATE INDEX IF NOT EXISTS archive_available ON archives(available, live, createdAt);
      PRAGMA user_version=1;
      COMMIT;`);
    }
    if (current < 2) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS enhancements (
          vodId TEXT PRIMARY KEY, baseId TEXT NOT NULL, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL
        );
        PRAGMA user_version=2;
        COMMIT;`);
    }
    if (current < 3) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS catalog(
          vodId TEXT PRIMARY KEY REFERENCES archives(vodId), snapshot TEXT NOT NULL,
          title TEXT NOT NULL, duration INTEGER NOT NULL, indexedAt INTEGER NOT NULL, documentCount INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snapshots(
          vodId TEXT NOT NULL REFERENCES archives(vodId), snapshot TEXT NOT NULL,
          version TEXT NOT NULL, savedAt INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(vodId,snapshot)
        );
        CREATE TABLE IF NOT EXISTS search_docs(
          id INTEGER PRIMARY KEY, vodId TEXT NOT NULL REFERENCES archives(vodId),
          kind TEXT NOT NULL, at REAL NOT NULL, play REAL NOT NULL, stop REAL,
          categories TEXT NOT NULL, importance REAL NOT NULL, game TEXT NOT NULL, gameKey TEXT NOT NULL,
          title TEXT NOT NULL, detail TEXT NOT NULL, wording TEXT, body TEXT NOT NULL, contentKey TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS docs_vod ON search_docs(vodId,kind);
        CREATE INDEX IF NOT EXISTS docs_game ON search_docs(game,vodId) WHERE game<>'';
        CREATE TABLE IF NOT EXISTS feedback(
          id INTEGER PRIMARY KEY, vodId TEXT NOT NULL REFERENCES archives(vodId),
          snapshot TEXT NOT NULL, at REAL NOT NULL, createdAt INTEGER NOT NULL,
          verdict TEXT NOT NULL, original TEXT, label TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS feedback_by_vod ON feedback(vodId,createdAt);
        CREATE TABLE IF NOT EXISTS revisions(
          id INTEGER PRIMARY KEY, vodId TEXT NOT NULL REFERENCES archives(vodId),
          snapshot TEXT NOT NULL, at REAL NOT NULL, createdAt INTEGER NOT NULL,
          original TEXT NOT NULL, changes TEXT
        );
        CREATE INDEX IF NOT EXISTS revision_by_vod ON revisions(vodId,at,id);
        PRAGMA user_version=3;
        COMMIT;`);
      // FTS5 may not be compiled into a distributor's Node.js build.
      // The normal tables are independently usable without this accelerator.
      try {
        db.exec(
          "CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(body,tokenize='trigram')",
        );
        setControl(db, 'fts', 'ready');
      } catch {
        setControl(db, 'fts', 'fallback');
      }
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function atomic<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function control(db: DatabaseSync, name: string) {
  return db.prepare('SELECT value FROM controls WHERE name=?').get(name)
    ?.value as string | undefined;
}
export function setControl(db: DatabaseSync, name: string, value: string) {
  db.prepare('INSERT OR REPLACE INTO controls VALUES(?,?)').run(name, value);
}

export type PendingRequest = 'retry' | 'reanalyze' | 'analyze' | 'preview';
// Before the first inventory after a successful publish we know which
// snapshot an administrator saw, but not necessarily its storage ETag.
export function reservePublication(
  db: DatabaseSync,
  id: string,
  requestedAt: number,
  duration: number,
  etag: string | null,
  snapshot: string | null,
) {
  setControl(
    db,
    'writeBase:' + id,
    JSON.stringify([requestedAt, duration, etag, snapshot]),
  );
}

export function bindPublication(
  db: DatabaseSync,
  id: string,
  requestedAt: number | null,
  duration: number,
  etag: string | null,
  complete: boolean,
) {
  const key = 'writeBase:' + id;
  const saved = control(db, key);
  const snapshot = complete
    ? db.prepare('SELECT snapshot FROM catalog WHERE vodId=?').get(id)?.snapshot
    : null;
  if (!saved || (complete && (!snapshot || control(db, 'indexError:' + id))))
    return false;
  const value = JSON.stringify([requestedAt, duration, etag, snapshot]);
  if (saved === value) return true;
  // The first fresh read may resolve a pending ETag only if the actual
  // snapshot is still the one the administrator confirmed.
  if (
    !snapshot ||
    !etag ||
    saved !== JSON.stringify([requestedAt, duration, null, snapshot])
  )
    return false;
  setControl(db, key, value);
  return true;
}

export type WorkOrder = {
  failure: string | null;
  durationSeconds: number;
  priority: number;
  request: PendingRequest | null;
  requestedAt: number | null;
  ready: number;
  stableSince: number;
  completedAt: number | null;
  version: string | null;
  partial: number;
};

export function parseTwitchDuration(duration: string): number | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(duration);
  if (!match || !duration) return undefined;
  const seconds =
    Number(match[1] ?? 0) * 3600 +
    Number(match[2] ?? 0) * 60 +
    Number(match[3] ?? 0);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

export class ArchiveIndexFailure extends Error {}

export function verificationSchedule(value: unknown) {
  if (value === 'requested') return { count: 0, after: 0 };
  const retry =
    typeof value === 'string' && /^verify:([12]):(\d{1,15})$/.exec(value);
  return retry ? { count: Number(retry[1]), after: Number(retry[2]) } : null;
}

export function failureCode(error: unknown): string {
  if (error instanceof RevisionUnavailable) return 'revision_unavailable';
  if (error instanceof ArchiveIndexFailure) return 'index_failed';
  if (error instanceof PipelineFailure) return error.reason;
  const message = error instanceof Error ? error.message : '';
  for (const [re, code] of [
    [/429|rate limit/i, 'rate_limited'],
    [/401|403|access denied|unauthori[sz]ed/i, 'access_denied'],
    [/R2|S3|storage/i, 'storage'],
    [/ENOSPC|disk|insufficient|budget/i, 'capacity'],
    [/abort|interrupt|cancel/i, 'interrupted'],
    [
      /incomplete|invalid|timeline|metadata|partial result|mismatch/i,
      'integrity',
    ],
    [/timeout|timed out/i, 'timeout'],
    [/Twitch|Helix/i, 'twitch'],
    [/pipeline/i, 'pipeline'],
    [/memory|ENOMEM/i, 'memory'],
  ] as const)
    if (re.test(message)) return code;
  return 'failed';
}

// Keep the feedback and comparison history while withdrawing an absent
// publication. A transport or permission error must never call this path.
export function missingPublication(db: DatabaseSync, id: string) {
  atomic(db, () => {
    const result = db
      .prepare(
        'UPDATE archives SET completedAt=NULL,advanced=NULL WHERE vodId=? AND completedAt IS NOT NULL',
      )
      .run(id);
    if (result.changes) {
      setControl(db, 'indexError:' + id, '1');
      // Even an identical object restored later must be read again.
      db.prepare('UPDATE jobs SET etag=NULL WHERE vodId=?').run(id);
    }
  });
}

// A stream can appear before its VOD has stopped growing. Scheduled runs
// require a stable duration across observations and an end-time grace period.
export function observeArchives(
  db: DatabaseSync,
  videos: AppTwitchVideo[],
  liveId: string | undefined,
  settleSeconds: number,
  now = Date.now(),
): void {
  const insert = db.prepare(`INSERT INTO archives
    (vodId,title,createdAt,durationSeconds,stableSince,seenAt,available,live,ready)
    VALUES(?,?,?,?,?,?,1,?,?)
    ON CONFLICT(vodId) DO UPDATE SET title=excluded.title,createdAt=excluded.createdAt,
    stableSince=CASE WHEN archives.durationSeconds<>excluded.durationSeconds OR archives.live=1
      OR archives.available=0 THEN excluded.stableSince ELSE archives.stableSince END,
    completedAt=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.completedAt END,
    advanced=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.advanced END,
    advancedAttempts=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.advancedAttempts ELSE 0 END,
    advancedRetryAt=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.advancedRetryAt ELSE 0 END,
    advancedMetrics=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.advancedMetrics END,
    advancedError=CASE WHEN archives.durationSeconds=excluded.durationSeconds THEN archives.advancedError END,
    durationSeconds=excluded.durationSeconds,seenAt=excluded.seenAt,live=excluded.live,
    available=1, ready=excluded.ready`);
  atomic(db, () => {
    const seen = new Set<string>();
    for (const v of videos) {
      const length = parseTwitchDuration(v.duration);
      const created = Date.parse(v.createdAt);
      if (
        typeof v.id !== 'string' ||
        !/^\d{1,20}$/.test(v.id) ||
        !length ||
        v.type !== 'archive' ||
        !Number.isFinite(created)
      ) {
        throw new Error('Invalid Twitch archive metadata');
      }
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      const live = Boolean(liveId && (!v.streamId || v.streamId === liveId));
      const ended = created + length * 1000;
      insert.run(
        v.id,
        String(v.title).slice(0, 500),
        new Date(created).toISOString(),
        length,
        now,
        now,
        Number(live),
        Number(
          !live && (!settleSeconds || ended + settleSeconds * 1000 <= now),
        ),
      );
    }
    // An empty authoritative response hides playback links immediately.
    // It never authorizes deletion of the material or existing reviews.
    db.exec(
      'CREATE TEMP TABLE IF NOT EXISTS observed (id TEXT PRIMARY KEY); DELETE FROM observed;',
    );
    const add = db.prepare('INSERT INTO observed VALUES(?)');
    for (const id of seen) add.run(id);
    db.exec(
      "DELETE FROM controls WHERE name IN (SELECT 'expired:'||id FROM observed)",
    );
    db.exec(
      'UPDATE archives SET available=0,ready=0,live=0 WHERE vodId NOT IN (SELECT id FROM observed)',
    );
    if (settleSeconds)
      db.prepare('UPDATE archives SET ready=0 WHERE stableSince>?').run(
        now - settleSeconds * 1000,
      );
    setControl(db, 'lastSync', String(now));
  });
}
