import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DAY,
  jstDay,
  period,
  validBatch,
  validEnvelope,
  type AudienceEvent,
  type Envelope,
} from './audience-contract';
import { openAudience, purgeAudience } from './audience-schema';
import { AudienceStore } from './audience-store';
import { report, verifyAudience } from './audience-report';
import { evaluate, interval } from './audience-evaluation';
import { sceneVersion } from '../highlights/scene-version';
import { openArchiveDatabase } from '../highlights/archive-database';
import type { SceneMetrics } from './audience-model';

const now = Date.parse('2026-12-15T15:00:00Z');
const open = { kind: 'open' } as const;
const key = {
  at: 21,
  rev: sceneVersion(21, 15, 30, '場面', '確認', 45, '|talk|'),
};
const show = {
  ...key,
  kind: 'show',
  rank: 1,
  sort: 'story',
  image: true,
} as const;
const pick = { ...key, kind: 'pick' } as const;
const run = {
  ...key,
  kind: 'progress',
  origin: 'list',
  linked: true,
  n: 1,
  ms: 14600,
  bounded: true,
  complete: true,
  after: 61100,
  adjust: false,
} as const;
const watch = {
  kind: 'watch',
  media: '123',
  ms: 10000,
  slot: 0,
  start: true,
} as const;
const played = [
  { ...watch, ms: 40000 },
  { ...watch, start: false, ms: 35700 },
];
function packet(events: AudienceEvent[] = [open]): Envelope {
  return {
    visitor: 'a'.repeat(64),
    client: 'b'.repeat(64),
    device: 'mobile',
    batch: {
      v: 1,
      view: randomUUID(),
      visit: randomUUID(),
      seq: 0,
      page: 'archive',
      vod: '123',
      source: 'twitch',
      previous: 'none',
      events,
    },
  };
}
function next(
  first: Envelope,
  seq: number,
  ...events: AudienceEvent[]
): Envelope {
  return { ...first, batch: { ...first.batch, seq, events } };
}

describe('minimal access event contract', () => {
  it('requires an allow-listed shape inside and outside the proxy', () => {
    const b = packet([open, show, pick, run, watch]);
    expect(validEnvelope(b)).toBe(true);
    expect(validEnvelope({ ...b, ip: '1' })).toBe(false);
    expect(validEnvelope({ ...b, visitor: 'login' })).toBe(false);
    expect(validEnvelope({ ...b, client: undefined })).toBe(false);
    expect(validEnvelope({ ...b, device: 'fingerprint' })).toBe(false);
    for (const invalid of [
      { ...b.batch, url: 'secret' },
      { ...b.batch, source: 'private.example' },
      { ...b.batch, page: 'admin' },
      { ...b.batch, vod: '../1' },
      { ...b.batch, visit: 'account' },
      { ...b.batch, seq: -1 },
      { ...b.batch, seq: 2 },
      { ...b.batch, events: Array.from({ length: 25 }, () => show) },
      null,
      [],
      {},
    ])
      expect(validBatch(invalid)).toBe(false);
  });
  it.each([
    null,
    undefined,
    'value',
    [],
    { kind: 'feature', name: 'password' },
    { kind: 'feature', name: 'search', q: 'secret' },
    { kind: 'show', ...key, score: 92 },
    { ...show, rank: 0 },
    { ...show, sort: 'query' },
    { ...show, image: 'yes' },
    { ...pick, at: -1 },
    { ...pick, rev: 'email' },
    { ...watch, media: '124' },
    { ...watch, slot: NaN },
    { ...watch, ms: 60001 },
    { ...run, origin: 'link' },
    { ...run, n: 0 },
    { ...run, bounded: false },
    { ...run, complete: 1 },
  ])('does not accept malformed event %#', (e) => {
    expect(validBatch({ ...packet().batch, events: [e] })).toBe(false);
  });
  it('bounds traffic and rejects attempts to attach highlights to the wrong surface', () => {
    expect(
      validBatch(
        packet([watch, { ...watch, ms: 45000 }, { ...watch, ms: 45000 }]).batch,
      ),
    ).toBe(false);
    expect(validBatch({ ...packet([show]).batch, page: 'live', vod: '' })).toBe(
      false,
    );
    expect(validBatch(packet([show, open]).batch)).toBe(false);
    expect(period(['7'])).toBeNull();
    expect(period('07')).toBeNull();
    expect(period('30')).toBe(30);
  });
});
describe('access cohorts, consent-safe storage and recovery', () => {
  let db: DatabaseSync;
  let store: AudienceStore;
  beforeEach(() => {
    db = openAudience(':memory:');
    store = new AudienceStore(db, 'test');
  });
  afterEach(() => db.close());
  const summary = (days: 1 | 7 | 30 | 90 = 7) =>
    report(db, '', days, now + 10000);
  it('checks distinct reach inside the actual placement, including overlaps between placements', () => {
    // Both bands have twenty impressions. Only one has ten browsers.
    for (let i = 0; i < 20; i++) {
      for (const [rank, user] of [
        [1, 0],
        [5, i % 10],
      ]) {
        const p = packet([open, { ...show, rank }]);
        p.visitor = String(user).padStart(64, '0');
        expect(store.accept(p, now)).toBe('ok');
      }
    }
    const scene = summary().scenes[0];
    expect(scene.exposed).toBe(10);
    expect(scene.shown).toBe(40);
    scene.status = 'match';
    const supported = verifyAudience(db, [scene], jstDay(now), jstDay(now));
    expect([...supported].map((x) => x.band)).toEqual(['4–10']);
    expect(
      verifyAudience(db, [scene], jstDay(now + DAY), jstDay(now + DAY)).size,
    ).toBe(0);
    const peers = [
      { ...scene, at: 100 },
      { ...scene, at: 200 },
    ];
    evaluate([scene, ...peers], supported);
    expect(scene.expected).toBeNull();
    expect(scene.strata.filter((e) => e.compared).map((e) => e.band)).toEqual([
      '4–10',
    ]);
    expect(scene.signals).toEqual([]);
  });

  it('distinguishes clicks, confirmed playback, completion, continuous seconds and duplicate delivery', () => {
    const initial = packet([open, show, pick]);
    expect(store.accept(initial, now)).toBe('ok');
    expect(store.accept(initial, now)).toBe('replay');
    expect(summary().scenes[0]).toMatchObject({
      shown: 1,
      picks: 1,
      starts: 0,
      converted: 0,
    });
    expect(
      store.accept(
        next(initial, 2, ...played, run, { ...key, kind: 'share' }),
        now + 1000,
      ),
    ).toBe('ok');
    expect(
      store.accept(
        next(
          initial,
          1,
          show,
          { ...run, ms: 1000, after: 0, complete: false },
          { ...key, kind: 'save' },
        ),
        now + 1500,
      ),
    ).toBe('ok');
    for (let k = 0; k < 5; k++)
      expect(
        store.accept(
          next(initial, k + 3, { ...watch, start: false, ms: 55000 }),
          now + 61000 * (k + 1),
        ),
      ).toBe('ok');
    expect(
      store.accept(
        next(
          initial,
          8,
          { ...watch, start: false, ms: 3900 },
          { ...watch, ms: 26600 },
          { ...run, after: 340000 },
          { ...run, n: 2, complete: false, after: 12000 },
        ),
        now + 360000,
      ),
    ).toBe('ok');
    const result = summary();
    expect(result.current).toMatchObject({
      views: 1,
      visits: 1,
      visitors: 1,
      archivePicks: 1,
      archiveStarts: 2,
      archiveMs: 381200,
    });
    expect(result.scenes[0]).toMatchObject({
      shown: 1,
      picks: 1,
      saves: 1,
      shares: 1,
      savedViews: 1,
      converted: 1,
      starts: 2,
      completed: 1,
      ten: 2,
      minute: 1,
      five: 1,
      tail: 352000,
      bounded: 2,
      viewers: 1,
      signals: [],
      strata: [
        { shown: 1, converted: 1, band: '1–3', image: 1, sort: 'story' },
      ],
    });
    expect(result.archives[0].positions).toEqual([
      { slot: 0, ms: 381200, starts: 2 },
    ]);
    expect(result.features.map((f) => f.name).sort()).toEqual([
      'save',
      'share',
    ]);
    const serialized = JSON.stringify(result);
    for (const secret of [
      initial.visitor,
      initial.client,
      initial.batch.visit,
      initial.batch.view,
    ])
      expect(serialized).not.toContain(secret);
  });
  it('accounts for out-of-order first impressions without attributing a direct link to a list', () => {
    const initial = packet([open, show]);
    store.accept(
      next(initial, 2, ...played, { ...run, origin: 'link', linked: false }),
      now,
    );
    store.accept(initial, now + 100);
    store.accept(
      next(initial, 1, { ...show, rank: 18, sort: 'audio' }),
      now + 200,
    );
    expect(summary().scenes[0]).toMatchObject({
      links: 1,
      converted: 0,
      picks: 0,
      shown: 1,
      starts: 1,
      strata: [{ shown: 1, converted: 0, sort: 'story' }],
    });
    expect(store.accept(next(initial, 50, watch), now + 300)).toBe('ok');
    expect(store.accept(next(initial, 4, watch), now + 500)).toBe('replay');
    const other = next(initial, 51, watch);
    other.batch.vod = '124';
    expect(store.accept(other, now + 600)).toBe('invalid');
  });
  it('compares a complete prior window only, using midnight in Japan', () => {
    store.accept(packet(), now - 13 * DAY);
    store.accept(packet(), now - DAY);
    store.accept(packet(), now);
    expect(summary(7).previous?.views).toBe(1);
    expect(summary(1).previous?.views).toBe(1);
    expect(summary(30).previous).toBeNull();
    expect(report(db, '', 7, now - DAY).previous).toBeNull();
  });
  it('counts distinct tabs, returning browsers and repeat playback across Japan midnight', () => {
    const a = packet([open, watch]);
    const b = packet([open, watch]);
    const c = packet([open, { kind: 'feature', name: 'search' }]);
    c.visitor = 'c'.repeat(64);
    c.batch.page = 'search';
    c.batch.vod = '';
    c.batch.source = 'direct';
    const d = packet([
      open,
      { kind: 'watch', media: 'live', start: true, ms: 1000, slot: -1 },
    ]);
    d.batch.visit = b.batch.visit;
    d.batch.page = 'live';
    d.batch.vod = '';
    d.batch.source = 'internal';
    d.batch.previous = 'archive';
    store.accept(a, now - 1);
    store.accept(b, now);
    store.accept(c, now + 1);
    store.accept(d, now + 2);
    const today = summary(1);
    expect(today.current).toMatchObject({
      visits: 2,
      views: 3,
      visitors: 2,
      repeat: 1,
      priorVisitors: 1,
      liveViews: 1,
      liveStarts: 1,
      liveMs: 1000,
    });
    expect(today.live[0]).toEqual({ slot: -1, ms: 1000, starts: 1 });
    // Only a single millisecond of yesterday could have been observed.
    expect(today.previous).toBeNull();
    expect(today.archives[0].repeat).toBe(1);
    expect(today.transitions).toEqual([
      { label: 'archive>live', views: 1, visitors: 1, visits: 1 },
    ]);
    const all = summary();
    expect(all.previous).toBeNull();
    expect(all.current).toMatchObject({
      views: 4,
      visitors: 2,
      visits: 3,
      repeat: 1,
      priorVisitors: 0,
    });
    expect(all.trend.hour.find((t) => t.label === '0')).toMatchObject({
      views: 3,
      visits: 2,
      visitors: 2,
    });
    expect(all.trend.week[0]).toMatchObject({
      label: '2026-12-14',
      visits: 3,
      visitors: 2,
    });
    expect(all.trend.month[0]).toMatchObject({
      label: '2026-12',
      visits: 3,
      visitors: 2,
    });
    expect(all.pages.find((t) => t.label === 'archive')).toMatchObject({
      views: 2,
      visitors: 1,
      visits: 2,
    });
    expect(all.devices[0]).toMatchObject({ views: 4, visitors: 2, visits: 3 });
  });
  it('requires both the impression and selection to count a linked browser, even out of order', () => {
    const initial = packet([open]);
    store.accept(initial, now);
    store.accept(next(initial, 3, ...played, run), now + 100);
    expect(summary().scenes[0]).toMatchObject({
      starts: 1,
      converted: 0,
      linkedViewers: 0,
    });
    store.accept(next(initial, 1, show), now + 200);
    expect(summary().scenes[0]).toMatchObject({
      shown: 1,
      converted: 0,
      linkedViewers: 0,
    });
    store.accept(next(initial, 2, pick), now + 300);
    expect(summary().scenes[0]).toMatchObject({
      picks: 1,
      converted: 1,
      linkedViewers: 1,
    });
  });
  it('holds impossible starts and watch time without hiding a legitimate page, reconciles late packets', () => {
    const v = packet([open, show, pick]);
    store.accept(v, now);
    store.accept(next(v, 2, run), now + 10);
    expect(summary()).toMatchObject({
      current: { views: 1 },
      disputed: 1,
      held: true,
      scenes: [{ starts: 0, converted: 0, shown: 1, picks: 1 }],
    });
    store.accept(next(v, 1, ...played), now + 20);
    expect(summary()).toMatchObject({
      disputed: 0,
      held: false,
      scenes: [{ starts: 1, converted: 1 }],
    });
    store.accept(next(v, 3, { ...run, after: 3600000 }), now + 30);
    expect(summary()).toMatchObject({
      disputed: 1,
      scenes: [{ starts: 0, five: 0, tail: 0, converted: 0 }],
    });
  });
  it('cannot credit several runs for a single media start or reuse a serial on another scene', () => {
    const v = packet([
      open,
      show,
      pick,
      watch,
      { ...run, ms: 100, after: 0 },
      { ...run, n: 2, ms: 100, after: 0 },
    ]);
    store.accept(v, now);
    expect(summary().disputed).toBe(1);
    store.accept(next(v, 1, watch), now + 30);
    expect(summary().disputed).toBe(0);
    store.accept(
      next(v, 2, watch, { ...run, at: 23, ms: 100, after: 0 }),
      now + 60,
    );
    expect(summary().disputed).toBe(1);
  });
  it('ignores expired activity before the next cleanup timer', () => {
    store.accept(packet([open, watch]), now - 90 * DAY);
    store.accept(packet([open, watch]), now);
    expect(summary(90)).toMatchObject({
      current: { priorVisitors: 0, repeat: 0 },
      archives: [{ repeat: 0 }],
    });
  });
  it('automatically prunes a full cohort, including totals and rate keys, without losing the first kept day', () => {
    const old = packet([
      open,
      show,
      watch,
      pick,
      run,
      { kind: 'feature', name: 'chapter' },
    ]);
    store.accept(old, now - 90 * DAY);
    store.accept(packet([open]), now - 89 * DAY);
    purgeAudience(db, now);
    for (const table of [
      'disputes',
      'media',
      'positions',
      'features',
      'scenes',
      'plays',
      'exposures',
    ]) {
      expect(db.prepare('SELECT * FROM audience_' + table).all()).toHaveLength(
        0,
      );
    }
    expect(db.prepare('SELECT * FROM rate_limits').all()).toHaveLength(0);
    expect(summary(90).current).toMatchObject({
      views: 1,
      start: jstDay(now - 89 * DAY),
    });
    expect(summary(90).previous).toBeNull();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
  });
  it('marks a sweep as current only after every expired table drains in bounded chunks', () => {
    const old = jstDay(now - 90 * DAY);
    const keptDay = jstDay(now - 89 * DAY);
    db.exec(`
      CREATE TABLE page_views(id TEXT PRIMARY KEY,day TEXT);
      CREATE TEMP TABLE sample(n INTEGER);
      INSERT INTO sample WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<501)
        SELECT n FROM seq;
      INSERT INTO page_views SELECT n,'${old}' FROM sample;
      INSERT INTO page_views VALUES('keep','${keptDay}');
      INSERT INTO rate_limits SELECT n,1,${now} FROM sample;
      INSERT INTO rate_limits VALUES('keep',1,${now + 1000});
      INSERT INTO audience_positions SELECT '${old}','123',n,0,1 FROM sample;
      INSERT INTO audience_exposures SELECT '${old}','123',n,'rev','story',1,'1–3',1 FROM sample;
      INSERT INTO metadata VALUES('audience_purged','1');
    `);
    const previous = () =>
      db.prepare("SELECT value FROM metadata WHERE key='audience_purged'").get()
        ?.value;
    expect(purgeAudience(db, now)).toBe(true);
    expect(previous()).toBe('1');
    expect(db.prepare('SELECT * FROM page_views').all()).toHaveLength(2);
    expect(db.prepare('SELECT * FROM rate_limits').all()).toHaveLength(2);
    expect(db.prepare('SELECT * FROM audience_positions').all()).toHaveLength(
      1,
    );
    expect(db.prepare('SELECT * FROM audience_exposures').all()).toHaveLength(
      1,
    );
    expect(purgeAudience(db, now + 250)).toBe(false);
    expect(previous()).toBe(String(now + 250));
    expect(db.prepare('SELECT id FROM page_views').all()).toEqual([
      { id: 'keep' },
    ]);
    expect(db.prepare('SELECT key FROM rate_limits').all()).toEqual([
      { key: 'keep' },
    ]);
    expect(db.prepare('SELECT * FROM audience_positions').all()).toHaveLength(
      0,
    );
    expect(db.prepare('SELECT * FROM audience_exposures').all()).toHaveLength(
      0,
    );
  });
  it('rolls back expiry consistently when a later table fails and allows a retry', () => {
    store.accept(packet([open, show, pick, ...played, run]), now - 90 * DAY);
    db.exec(
      "CREATE TRIGGER refuse_expiry BEFORE DELETE ON audience_exposures BEGIN SELECT RAISE(ABORT,'disk full'); END;",
    );
    expect(() => purgeAudience(db, now)).toThrow('disk full');
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('SELECT id FROM audience_views').all()).toHaveLength(1);
    expect(db.prepare('SELECT * FROM audience_plays').all()).toHaveLength(1);
    expect(db.prepare('SELECT * FROM audience_positions').all()).toHaveLength(
      1,
    );
    expect(summary(90).current.views).toBe(0);
    db.exec('DROP TRIGGER refuse_expiry');
    expect(purgeAudience(db, now)).toBe(false);
    expect(db.prepare('SELECT id FROM audience_views').all()).toHaveLength(0);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('rate limits a stream of views and independent excess media time, and recovers after the window', () => {
    for (let i = 0; i < 30; i++)
      expect(store.accept(packet(), now + i)).toBe('ok');
    expect(store.accept(packet(), now + 100)).toBe('limited');
    const play = () => packet([open, { ...watch, ms: 60000 }]);
    expect(store.accept(play(), now + 61000)).toBe('ok');
    expect(store.accept(play(), now + 61100)).toBe('ok');
    expect(store.accept(play(), now + 61500)).toBe('limited');
  });
  it('rolls back a partially processed batch and accepts a safe retry', () => {
    const a = packet([open, show, ...played, pick, run]);
    db.exec(
      "CREATE TRIGGER reject BEFORE INSERT ON audience_plays BEGIN SELECT RAISE(ABORT,'disk full'); END;",
    );
    expect(() => store.accept(a, now)).toThrow('disk full');
    expect(summary().current.views).toBe(0);
    expect(db.prepare('SELECT * FROM audience_exposures').all()).toEqual([]);
    db.exec('DROP TRIGGER reject');
    expect(store.accept(a, now)).toBe('ok');
    expect(summary().scenes[0].minute).toBe(1);
  });
  it('keeps historical PV aggregates separate without exposing legacy title or host data', () => {
    db.exec(
      "CREATE TABLE page_views(day TEXT,session TEXT,path TEXT,title TEXT); INSERT INTO page_views VALUES('2026-12-16','old','/archives/123','PII');",
    );
    const result = summary();
    expect(result.current.views).toBe(0);
    expect(result.legacy).toEqual({ views: 1, visits: 1, archiveViews: 1 });
    expect(JSON.stringify(result)).not.toContain('PII');
  });
  it('reuses the existing catalog, isolates changed text, and gracefully loses the join', () => {
    const dir = mkdtempSync(join(tmpdir(), 'audience-spec-'));
    const path = join(dir, 'worker-v2.sqlite');
    const v2 = openArchiveDatabase(path);
    try {
      store.accept(packet([open, show, ...played, pick, run]), now);
      v2.exec(`INSERT INTO archives(vodId,title,createdAt,durationSeconds,stableSince,seenAt,available,live,ready)
      VALUES('123','配信','2026-12-09T00:00:00+09:00',600,0,0,1,0,1);
      INSERT INTO catalog VALUES('123','revision','配信',600,0,1);
      INSERT INTO search_docs(vodId,kind,at,play,stop,categories,importance,game,gameKey,title,detail,wording,body,contentKey)
      VALUES('123','moment',21,15,30,'|talk|',45,'雑談','g','場面','確認','topic/transcript','private words','x');`);
      const original = report(db, path, 7, now);
      expect(original.catalog).toBe(true);
      expect(original.archives[0]).toMatchObject({
        vod: '123',
        title: '配信',
        oldStarts: 1,
        oldViews: 1,
      });
      expect(original.scenes[0]).toMatchObject({
        title: '場面',
        topic: true,
        score: 45,
        status: 'match',
      });
      expect(original.scenes[0].subject).toBeNull();
      const map = v2.prepare(
        "INSERT OR REPLACE INTO controls VALUES('sceneTopics1:123',?)",
      );
      for (const broken of [
        '{',
        JSON.stringify({ [key.rev]: 'private words' }),
        JSON.stringify({ dead: 'サブスク' }),
      ]) {
        map.run(broken);
        expect(report(db, path, 7, now).scenes[0].subject).toBeNull();
      }
      map.run(JSON.stringify({ [key.rev]: 'サブスク' }));
      expect(report(db, path, 7, now).scenes[0].subject).toBe('サブスク');
      expect(JSON.stringify(original)).not.toContain('private words');
      v2.exec(
        'UPDATE search_docs SET play=11;UPDATE archives SET available=0;',
      );
      const revised = report(db, path, 7, now);
      expect(revised.scenes[0]).toMatchObject({
        status: 'changed',
        subject: null,
        score: null,
        title: null,
        starts: 1,
        signals: [],
      });
      expect(revised.archives[0].available).toBe(false);
      expect(summary().catalog).toBe(false);
      expect(summary().scenes[0].starts).toBe(1);
    } finally {
      v2.close();
      rmSync(dir, { recursive: true });
    }
  });
  it.each([
    'CREATE TABLE audience_private(name TEXT)',
    'CREATE TABLE metadata(key TEXT,value TEXT)',
    'PRAGMA user_version=-1',
    'PRAGMA user_version=3',
    'CREATE TABLE page_views(id INTEGER);CREATE TABLE rate_limits(key TEXT,count INTEGER,until INTEGER);CREATE TABLE metadata(key TEXT,value INTEGER)',
  ])('leaves unknown or incomplete files untouched (%s)', (ddl) => {
    const dir = mkdtempSync(join(tmpdir(), 'unrelated-'));
    const file = join(dir, 'unrelated.sqlite');
    try {
      const other = new DatabaseSync(file);
      other.exec(ddl);
      const sql = 'SELECT type,name,sql FROM sqlite_master';
      const original = other.prepare(sql).all();
      other.close();
      expect(() => openAudience(file)).toThrow('Unsupported');
      const check = new DatabaseSync(file, { readOnly: true });
      try {
        expect(check.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe(
          'delete',
        );
        expect(check.prepare(sql).all()).toEqual(original);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
  it('migrates old daily strata once, keeps replays idempotent and refuses unrelated databases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'audience-migrate-'));
    const file = join(dir, 'db');
    try {
      const old = openAudience(file);
      new AudienceStore(old, 'test').accept(
        packet([open, show, run, pick]),
        now,
      );
      old.exec(
        'DROP TABLE audience_exposures;DROP TABLE audience_disputes;PRAGMA user_version=1;',
      );
      old.close();
      openAudience(file).close();
      const fresh = openAudience(file);
      expect(
        fresh.prepare('SELECT view FROM audience_disputes').all(),
      ).toHaveLength(1);
      expect(
        fresh.prepare('SELECT sum(shown) n FROM audience_exposures').get()?.n,
      ).toBe(1);
      fresh.exec('PRAGMA user_version=100');
      fresh.close();
      expect(() => openAudience(file)).toThrow('Unsupported');
      const other = new DatabaseSync(join(dir, 'unrelated'));
      other.exec('CREATE TABLE work (id INTEGER)');
      other.close();
      expect(() => openAudience(join(dir, 'unrelated'))).toThrow('Unsupported');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
describe('editorial comparisons are descriptive and conservative', () => {
  function row(fields: Partial<SceneMetrics> = {}) {
    const base = {
      vod: '123',
      status: 'match',
      at: 20,
      shown: 100,
      converted: 30,
      exposed: 30,
      starts: 30,
      viewers: 12,
      adjusted: 0,
      bounded: 30,
      boundedViewers: 12,
      linkedViewers: 12,
      continuers: 4,
      completers: 7,
      adjusters: 3,
      savers: 4,
      minute: 4,
      completed: 12,
      savedViews: 0,
      signals: [],
      range: null,
      expected: null,
      lower: 0.5,
      ...fields,
    } as SceneMetrics;
    base.strata = fields.strata ?? [
      {
        sort: 'story',
        band: '1–3',
        image: 1,
        shown: base.shown,
        converted: base.converted,
      },
    ];
    return base;
  }
  it('does not equate repeated actions, different placement, different videos or unmatched scores with value', () => {
    const a = row({ converted: 0, lower: 0.99 });
    const b = row({ converted: 88, exposed: 2, viewers: 2, boundedViewers: 2 });
    const c = row({ vod: '567', converted: 0, lower: 0.99 });
    const d = row({ converted: 0, lower: 0.99, status: 'changed' });
    const e = row({
      converted: 0,
      lower: 0.99,
      strata: [
        { sort: 'story', band: '11+', image: 1, shown: 100, converted: 0 },
      ],
    });
    evaluate([a, b, c, d, e]);
    for (const s of [a, b, c, d, e]) expect(s.signals).toEqual([]);
    expect(interval(0, 0)).toBeNull();
    expect(interval(2, 1)).toBeNull();
  });
  it('withholds signals driven by a few returning browsers even when exposure is broad', () => {
    const scene = row({
      lower: 0,
      converted: 80,
      linkedViewers: 2,
      completed: 29,
      completers: 2,
      minute: 16,
      continuers: 2,
      adjusted: 15,
      adjusters: 1,
      savedViews: 20,
      savers: 2,
    });
    evaluate([row(), row(), scene]);
    expect(scene.expected).toBeCloseTo(0.3);
    expect(scene.signals).toEqual([]);
    const candidate = row({ converted: 0, lower: 0.99 });
    evaluate([row(), row({ exposed: 1 }), candidate]);
    expect(candidate.expected).toBeNull();
    expect(candidate.signals).toEqual([]);
  });
  it('does not make a decision based on the unmatched fifth of the exposure mix', () => {
    const scene = row({
      lower: 0,
      converted: 44,
      strata: [
        { sort: 'story', band: '1–3', image: 1, shown: 80, converted: 24 },
        { sort: 'timestamp', band: '11+', image: 0, shown: 20, converted: 20 },
      ],
    });
    evaluate([row(), row(), scene]);
    expect(scene.range![0]).toBeGreaterThan(scene.expected!);
    expect(scene.signals).toEqual([]);
  });
  it('withholds candidate and peer support contributed by unrelated placements', () => {
    const repeat = row({
      lower: 0.9,
      exposed: 11,
      converted: 0,
      strata: [
        { sort: 'story', band: '1–3', image: 1, shown: 90, converted: 0 },
        { sort: 'timestamp', band: '11+', image: 0, shown: 10, converted: 0 },
      ],
    });
    const high = row({ lower: 0.9, converted: 0 });
    evaluate([repeat, high, row()]);
    expect(repeat.expected).toBeNull();
    expect(high.expected).toBeNull();
    expect(high.signals).toEqual([]);
    const low = row({
      lower: 0,
      converted: 85,
      linkedViewers: 12,
      strata: [
        { sort: 'story', band: '1–3', image: 1, shown: 90, converted: 75 },
        { sort: 'timestamp', band: '11+', image: 0, shown: 10, converted: 10 },
      ],
    });
    evaluate([low, row(), row()]);
    expect(low.expected).toBeCloseTo(0.3);
    expect(low.signals).toEqual([]);
  });

  it('compares only supported peers and reports possible issues without changing scores', () => {
    const high = row({ converted: 0, lower: 0.91, score: 90 });
    const low = row({
      converted: 70,
      lower: 0.1,
      score: 40,
      adjusted: 22,
      completed: 25,
      minute: 15,
      savedViews: 15,
    });
    evaluate([row(), row(), low, high]);
    expect(high.signals).toEqual(['copy', 'over']);
    expect(low.signals).toEqual([
      'under',
      'save',
      'complete',
      'carry',
      'adjust',
    ]);
    expect(low.score).toBe(40);
    expect(high.score).toBe(90);
  });
});
