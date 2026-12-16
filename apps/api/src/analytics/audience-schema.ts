import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DAY, jstDay, KEEP_DAYS } from './audience-contract';

export const AUDIENCE_SCHEMA = 3;

// Run checkpoints are cumulative, the media clock arrives as deltas.
// Out-of-order and lost packets must not be interpreted as extra viewing.
// Allow only the rounding error introduced by millisecond sampling.
export const disputedViews = (single: boolean) => `
 SELECT p.view FROM audience_plays p
 CROSS JOIN audience_views v ON v.id=p.view
 LEFT JOIN audience_media m ON m.view=p.view AND m.media=v.vod
 ${single ? 'WHERE p.view=?' : ''}
 GROUP BY p.view HAVING count(*)>coalesce(m.starts,0)
 OR count(DISTINCT p.n)<>count(*)
 OR sum(p.ms+p.tail)>m.ms + min(2000,1 + m.ms/200)`;

const exposureUpdate = `
 INSERT INTO audience_exposures(day,vod,at,rev,sort,image,band,shown)
 SELECT day,vod,NEW.at,NEW.rev,NEW.sort,NEW.image,
 CASE WHEN NEW.rank<=3 THEN '1–3' WHEN NEW.rank<=10 THEN '4–10' ELSE '11+' END,1
 FROM audience_views WHERE id=NEW.view
 ON CONFLICT(day,vod,at,rev,sort,image,band) DO UPDATE SET shown=shown+1;`;

// A misplaced env path must not put tables, WAL, or expiry deletes into
// another application's file. Validate the entire known shape before writes,
// including a partial restore that still carries a current version number.
const scope: Array<[number, string, string]> = [
  [0, 'metadata', 'key,value'],
  [0, 'rate_limits', 'key,count,until'],
  [0, 'page_views', 'id,occurred_at,day,path,title,session,referrer,device'],
  [
    1,
    'audience_views',
    'id,token,top,mask,day,hour,opened,visitor,visit,page,vod,device,source,previous',
  ],
  [1, 'audience_media', 'view,media,picks,starts,ms'],
  [1, 'audience_positions', 'day,media,slot,ms,starts'],
  [1, 'audience_features', 'view,feature,uses'],
  [1, 'audience_scenes', 'view,at,rev,rank,sort,image,picks,saves,shares'],
  [
    1,
    'audience_plays',
    'view,at,rev,n,origin,linked,bounded,ms,complete,tail,adjust',
  ],
  [2, 'audience_exposures', 'day,vod,at,rev,sort,image,band,shown'],
  [3, 'audience_disputes', 'view'],
];
export function audienceVersion(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema=OFF; BEGIN');
  try {
    const schema = Number(
      db.prepare('PRAGMA user_version').get()?.user_version,
    );
    if (schema < 0 || schema > AUDIENCE_SCHEMA) throw new Error();
    const tables = new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'",
        )
        .all()
        .map((row) => String(row.name)),
    );
    if (tables.size || schema !== 0) {
      for (const [since, name, columns] of scope) {
        if (
          schema < since ||
          (schema > 0 && name === 'page_views' && !tables.has(name))
        )
          continue;
        if (!tables.delete(name)) throw new Error();
        // Both identifiers and columns come exclusively from the static list.
        db.prepare(`SELECT ${columns} FROM ${name} LIMIT 0`);
      }
      if (tables.size) throw new Error();
    }
    db.exec('COMMIT');
    return schema;
  } catch {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw new Error('Unsupported audience database');
  }
}

export function openAudience(path: string) {
  if (!path.trim()) throw new Error('Missing analytics database path');
  if (path !== ':memory:')
    mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(
      'PRAGMA busy_timeout=180; PRAGMA foreign_keys=ON; PRAGMA cache_size=-4096;',
    );
    const schema = audienceVersion(db);
    db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA journal_size_limit=8388608;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rate_limits(key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS limits_until ON rate_limits(until);
    CREATE TABLE IF NOT EXISTS audience_views(
      id INTEGER PRIMARY KEY, token BLOB NOT NULL UNIQUE, top INTEGER NOT NULL DEFAULT -1, mask INTEGER NOT NULL DEFAULT 0,
      day TEXT NOT NULL,hour INTEGER NOT NULL,opened INTEGER NOT NULL DEFAULT 0,
      visitor BLOB NOT NULL, visit BLOB NOT NULL, page TEXT NOT NULL, vod TEXT NOT NULL,
      device TEXT NOT NULL, source TEXT NOT NULL, previous TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audience_by_day ON audience_views(day,hour);
    CREATE INDEX IF NOT EXISTS audience_by_visitor ON audience_views(visitor,day);
    CREATE TABLE IF NOT EXISTS audience_media(
      view INTEGER NOT NULL REFERENCES audience_views(id) ON DELETE CASCADE,
      media TEXT NOT NULL, picks INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (view,media)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audience_positions(
      day TEXT NOT NULL,media TEXT NOT NULL,slot INTEGER NOT NULL,ms INTEGER NOT NULL,starts INTEGER NOT NULL,
      PRIMARY KEY (day,media,slot)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audience_features(
      view INTEGER NOT NULL REFERENCES audience_views(id) ON DELETE CASCADE,
      feature TEXT NOT NULL,uses INTEGER NOT NULL, PRIMARY KEY(view,feature)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audience_scenes(
      view INTEGER NOT NULL REFERENCES audience_views(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, rev TEXT NOT NULL,
      rank INTEGER NOT NULL DEFAULT 0, sort TEXT NOT NULL DEFAULT '', image INTEGER NOT NULL DEFAULT 0,
      picks INTEGER NOT NULL DEFAULT 0, saves INTEGER NOT NULL DEFAULT 0, shares INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(view,at,rev)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audience_plays(
      view INTEGER NOT NULL,at INTEGER NOT NULL,rev TEXT NOT NULL,n INTEGER NOT NULL,origin TEXT NOT NULL,
      linked INTEGER NOT NULL,bounded INTEGER NOT NULL,ms INTEGER NOT NULL,complete INTEGER NOT NULL,
      tail INTEGER NOT NULL, adjust INTEGER NOT NULL,
      PRIMARY KEY(view,at,rev,n),
      FOREIGN KEY(view,at,rev) REFERENCES audience_scenes(view,at,rev) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audience_exposures(
      day TEXT NOT NULL,vod TEXT NOT NULL,at INTEGER NOT NULL,rev TEXT NOT NULL,
      sort TEXT NOT NULL,image INTEGER NOT NULL,band TEXT NOT NULL,shown INTEGER NOT NULL,
      PRIMARY KEY(day,vod,at,rev,sort,image,band)
    ) WITHOUT ROWID;
    ${
      schema === 1
        ? `INSERT OR REPLACE INTO audience_exposures
      SELECT day,vod,at,rev,sort,image,
        CASE WHEN rank<=3 THEN '1–3' WHEN rank<=10 THEN '4–10' ELSE '11+' END band,count(*)
      FROM audience_scenes s JOIN audience_views v ON v.id=s.view WHERE rank>0
      GROUP BY day,vod,at,rev,sort,image,band;`
        : ''
    }
    CREATE TRIGGER IF NOT EXISTS audience_first_exposure AFTER INSERT ON audience_scenes
      WHEN NEW.rank>0 BEGIN ${exposureUpdate} END;
    CREATE TRIGGER IF NOT EXISTS audience_late_exposure AFTER UPDATE OF rank ON audience_scenes
      WHEN OLD.rank=0 AND NEW.rank>0 BEGIN ${exposureUpdate} END;
    CREATE TABLE IF NOT EXISTS audience_disputes(
      view INTEGER PRIMARY KEY REFERENCES audience_views(id) ON DELETE CASCADE
    );
    ${schema > 0 && schema < 3 ? `INSERT OR IGNORE INTO audience_disputes ${disputedViews(false)};` : ''}
    PRAGMA user_version=${AUDIENCE_SCHEMA};
    COMMIT;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Each call yields the writer after one bounded transaction, even if the
// API was offline for months. Children of expired views cascade on delete.
// All identifiers below are constants. The two aggregates use WITHOUT ROWID.
const chunk = 500;
export function purgeAudience(db: DatabaseSync, now: number) {
  const cutoff = jstDay(now - (KEEP_DAYS - 1) * DAY);
  let more = false;
  const expire = (
    table: string,
    keys: string,
    test = 'day<?',
    end: string | number = cutoff,
  ) => {
    const { changes } = db
      .prepare(
        `DELETE FROM ${table} WHERE (${keys}) IN
        (SELECT ${keys} FROM ${table} WHERE ${test} LIMIT ${chunk})`,
      )
      .run(end);
    if (Number(changes) === chunk) more = true;
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    expire('audience_views', 'id');
    expire('audience_positions', 'day,media,slot');
    expire('audience_exposures', 'day,vod,at,rev,sort,image,band');
    expire('rate_limits', 'rowid', 'until<=?', now);
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_views'",
        )
        .get()
    )
      expire('page_views', 'rowid');
    // A partial sweep is not evidence of a completed retention check.
    if (!more)
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key,value) VALUES('audience_purged',?)",
      ).run(String(now));
    db.exec('COMMIT');
    return more;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
