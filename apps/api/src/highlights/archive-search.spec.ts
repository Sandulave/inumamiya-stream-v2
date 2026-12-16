import type { DatabaseSync } from 'node:sqlite';
import { BadRequestException } from '@nestjs/common';
import {
  control,
  observeArchives,
  openArchiveDatabase,
  setControl,
} from './archive-database';
import {
  FRESH_MS,
  indexPublished,
  maintainFts,
  needsCatalog,
  ftsHealthy,
  readCatalog,
  snapshotKey,
} from './archive-catalog';
import { searchArchives, parseSearch } from './archive-search';
import { searchableSegments, SPEECH_INDEX_VERSION } from './archive-speech';
import type { HighlightAnalysis } from './highlight-analysis.types';
import type { AppTwitchVideo } from '../twitch/twitch.service';

const now = Date.parse('2026-05-20T03:00:00Z');
const videos = [
  {
    id: '90',
    createdAt: '2026-04-30T15:00:00Z',
    title: '深夜の雑談　＃２',
    duration: '15m',
    type: 'archive',
  },
  {
    id: '91',
    createdAt: '2026-04-30T14:59:59Z',
    title: '特別ゲーム',
    duration: '15m',
    type: 'archive',
  },
] as AppTwitchVideo[];

function source(id: string): HighlightAnalysis {
  return {
    vodId: id,
    durationSeconds: 900,
    chapters: [
      {
        startSeconds: 100,
        endSeconds: 900,
        durationSeconds: 800,
        categoryName: 'ゲーム',
        gameName: 'すごいゲーム',
        title: 'ボス戦',
      },
    ],
    momentCandidates: [
      {
        timestampSeconds: 122,
        timestamp: '00:02:02',
        playbackStartSeconds: 107,
        endSeconds: 132,
        category: 'laugh',
        categories: ['laugh', 'talk'],
        title: 'サブスクが話題に',
        description: 'みんなで大笑い',
        importance: id === '90' ? 60 : 80,
        chatScore: 90,
        audioScore: 70,
      },
      {
        timestampSeconds: 450,
        timestamp: '00:07:30',
        chatScore: 30,
        audioScore: 52,
      },
    ],
  };
}
let db: DatabaseSync;
function find(input: Record<string, unknown>, at = now, allow = true) {
  return searchArchives(db, parseSearch(input), allow, at);
}
beforeEach(() => {
  db = openArchiveDatabase(':memory:');
  observeArchives(db, videos, undefined, 0, now);
  for (const v of videos) indexPublished(db, source(v.id));
});
afterEach(() => db.close());

it('withholds stale games as well as hits until repair, including expired results', () => {
  for (const id of ['90', '91']) setControl(db, 'indexError:' + id, '1');
  for (const expired of ['false', 'true']) {
    expect(find({ q: 'サブスク', expired })).toMatchObject({
      total: 0,
      games: [],
    });
  }
  indexPublished(db, source('90'));
  expect(find({ q: 'サブスク' })).toMatchObject({
    total: 1,
    games: ['すごいゲーム'],
  });
});

it('handles short partial terms, kana, width, keywords, JST midnight and links to the start', () => {
  expect(
    find({
      q: 'ｻﾌﾞｽｸ 笑',
      type: 'talk',
      game: 'ゲー',
      from: '2026-05-01',
      to: '2026-05-01',
    }),
  ).toMatchObject({
    total: 1,
    items: [
      {
        vodId: '90',
        date: '2026-05-01',
        source: 'moment',
        link: '/archives/90?t=107',
        excerpt: 'みんなで大笑い',
      },
    ],
  });
  expect(find({ q: 'さぶ' }).total).toBe(2);
  expect(find({ q: 'ボス戦' }).items.map((x) => x.source)).toEqual([
    'chapter',
    'chapter',
  ]);
  expect(
    find({ q: 'ゲーム', source: 'chapter', to: '2026-04-30' }).items[0].vodId,
  ).toBe('91');
  expect(find({ q: '深夜　サブスク' }).total).toBe(1);
  expect(find({ q: '2026-05-01', source: 'archive' }).total).toBe(1);
  expect(find({ q: '存在しない語' }).total).toBe(0);
  expect(find({ q: '草', min: '78' }).total).toBe(1);
  expect(find({}).total).toBe(4);
  expect(find({ sort: 'importance', limit: '1' }).items[0].vodId).toBe('91');
  expect(find({ sort: 'recent', limit: '1' }).items[0].vodId).toBe('90');
  expect(
    find({ sort: 'recent', page: '2', limit: '1' }).items[0]
      .playbackStartSeconds,
  ).toBe(445);
  expect(find({}).games).toEqual(['すごいゲーム']);
});

it('suppresses transcripts by default, on stale or unavailable VODs, and when only a title matches', () => {
  db.exec(`INSERT INTO search_docs (vodId,kind,at,play,stop,categories,importance,game,gameKey,title,detail,wording,body,contentKey)
    VALUES('90','speech',222,219,224,'|talk|',60,'ゲーム','げーむ','','鮭のおにぎり','transcript','深夜 鮭のおにぎり','鮭のおにぎり')`);
  db.exec("UPDATE catalog SET documentCount=documentCount+1 WHERE vodId='90'");
  expect(needsCatalog(db, '90')).toBe(true);
  expect(find({ q: 'おにぎり' }).total).toBe(0);
  db.prepare("UPDATE search_docs SET wording=? WHERE kind='speech'").run(
    SPEECH_INDEX_VERSION,
  );
  expect(needsCatalog(db, '90')).toBe(false);
  maintainFts(db);
  const q = { q: 'おにぎり', expired: 'true' };
  expect(find(q, now, false).total).toBe(0);
  expect(find({ q: '深夜', source: 'speech' }).total).toBe(0);
  expect(find({ source: 'speech' }).total).toBe(0);
  expect(find(q).items[0]).toMatchObject({
    source: 'speech',
    wording: 'transcript',
    excerpt: '鮭のおにぎり',
    link: '/archives/90?t=219',
  });
  expect(find(q, now + FRESH_MS + 1).total).toBe(0);
  expect(
    find({ q: '深夜', expired: 'true' }, now + FRESH_MS + 1).items[0],
  ).toMatchObject({ availability: 'unknown', link: null });
  observeArchives(db, [videos[1]], undefined, 0, now + 1);
  expect(find(q).total).toBe(0);
  expect(find({ q: '深夜' }).total).toBe(0);
  expect(find({ q: '深夜', expired: 'true' }).items[0]).toMatchObject({
    availability: 'expired',
    link: null,
  });
  expect(readCatalog(db, '90')?.momentCandidates).toHaveLength(2);
});

it('keeps entire sensitive speech windows and overlapping excerpts out of the index', () => {
  const row = (center: number, start: number, text: string) => ({
    center,
    start,
    end: start + 2,
    text,
    origin: 'candidate' as const,
  });
  const safe = row(40, 42, '新しいゲームの話');
  const copy = { ...row(10, 13, '投稿を読む区間'), likelyRead: true as const };
  const other = row(22, 14, '他の窓と重なる');
  expect(searchableSegments([copy, other, safe])).toEqual([safe]);
  expect(
    searchableSegments([
      { ...row(10, 9, '除外された名前の続き'), privateWindow: true },
      row(10, 13, '一緒に伏せる行'),
      other,
      safe,
    ]),
  ).toEqual([safe]);
  expect(
    searchableSegments([
      { ...copy, text: '電話番' },
      row(10, 15, '号です'),
      safe,
    ]),
  ).toEqual([safe]);
  for (const [a, b] of [
    ['山田', '君の話'],
    ['電話番', '号'],
    ['１２３４', '５６７８'],
    ['自己', '破産'],
    ['パス', 'ﾜｰﾄﾞ'],
  ]) {
    const clips = [
      row(10, 9, a),
      row(10, 11, b),
      row(10, 14, '隣の発言'),
      row(22, 15, '重なる別の窓'),
      safe,
    ];
    expect(searchableSegments(clips)).toEqual([safe]);
    expect(clips[0].text).toBe(a);
  }
});

it('returns the same matches without FTS and repairs missing index rows or a missing virtual table', () => {
  const q = { q: 'サブスク' };
  const expected = find(q);
  setControl(db, 'fts', 'fallback');
  expect(find(q)).toEqual(expected);
  setControl(db, 'fts', 'ready');
  db.exec('DROP TABLE archive_fts');
  expect(find(q)).toEqual(expected);
  maintainFts(db);
  expect(control(db, 'fts')).toBe('ready');
  db.exec('DELETE FROM archive_fts');
  expect(find(q)).toEqual(expected);
  expect(find({ ...q, page: '500' })).toMatchObject({ items: [], total: 2 });
  maintainFts(db);
  expect(find(q)).toEqual(expected);
  expect(needsCatalog(db, '90')).toBe(false);
  db.exec("DELETE FROM search_docs WHERE vodId='90'");
  expect(needsCatalog(db, '90')).toBe(true);
  indexPublished(db, source('90'));
  expect(find(q)).toEqual(expected);
});

it('falls back even when a damaged index can return a subset, then repairs on the next run', () => {
  const q = { q: 'サブスク' };
  const correct = find(q);
  expect(correct.total).toBe(2);
  expect(ftsHealthy(db)).toBe(true);
  for (const sql of [
    "DELETE FROM archive_fts WHERE rowid IN (SELECT id FROM search_docs WHERE vodId='90')",
    "UPDATE archive_fts SET body='破損' WHERE rowid IN (SELECT id FROM search_docs WHERE vodId='90')",
  ]) {
    db.exec(sql);
    expect(ftsHealthy(db)).toBe(false);
    expect(find(q)).toEqual(correct);
    maintainFts(db);
    expect(ftsHealthy(db)).toBe(true);
    expect(find(q)).toEqual(correct);
  }
  db.exec("UPDATE snapshots SET payload='{}' WHERE vodId='90'");
  expect(needsCatalog(db, '90')).toBe(true);
  indexPublished(db, source('90'));
  db.exec("DELETE FROM snapshots WHERE vodId='90'");
  expect(needsCatalog(db, '90')).toBe(true);
  indexPublished(db, source('90'));
  expect(needsCatalog(db, '90')).toBe(false);
  db.exec("UPDATE archives SET completedAt=NULL WHERE vodId='90'");
  expect(find(q).total).toBe(1);
  expect(needsCatalog(db, '90')).toBe(true);
  expect(readCatalog(db, '90')?.vodId).toBe('90');
});

it('preserves the five-second legacy lead and integer links when only a title changes', () => {
  const old = source('90');
  old.momentCandidates[1].playbackStartSeconds = 430;
  old.momentCandidates[1].timestampSeconds = 450.9;
  old.momentCandidates[1].title = '以前の場面';
  indexPublished(db, old);
  const result = find({ q: '以前の場面' }).items[0];
  expect(result.link).toBe('/archives/90?t=445');
  expect(result.playbackStartSeconds).toBe(445);
});

it('reuses unchanged results, retains recent versions and never returns mismatched metadata', () => {
  const base = source('90');
  indexPublished(db, base);
  expect(readCatalog(db, '90')?.momentCandidates).toEqual(
    base.momentCandidates,
  );
  const sameKey = snapshotKey({
    ...base,
    analysis: { timingsSeconds: { prepare: 5 } },
  });
  expect(sameKey).toBe(snapshotKey(base));
  for (const score of [50, 40, 35, 30]) {
    base.momentCandidates[0].importance = score;
    indexPublished(db, base);
  }
  expect(
    db.prepare("SELECT count(*) n FROM snapshots WHERE vodId='90'").get()?.n,
  ).toBe(3);
  observeArchives(
    db,
    [{ ...videos[0], title: '改訂版' }],
    undefined,
    0,
    now + 1,
  );
  expect(needsCatalog(db, '90')).toBe(true);
  expect(find({ q: '深夜' }).items).toHaveLength(0);
  indexPublished(db, base);
  expect(find({ q: '改訂版', source: 'archive' }).items).toHaveLength(1);
});

it('rejects unsafe search parameters without exposing SQL, FTS syntax, or unbounded page sizes', () => {
  for (const params of [
    { q: 'い '.repeat(80) },
    { q: ['abc', 'def'] },
    { q: 'a b c d e f g' },
    { page: '1e4' },
    { min: '-1' },
    { limit: '60' },
    { from: '2026-02-29' },
    { to: 'invalid' },
    { sort: 'random()' },
    { source: 'private' },
    { game: '\x01' },
    { q: '!!' },
    { type: 'x OR 1=1' },
  ]) {
    expect(() => parseSearch(params)).toThrow(BadRequestException);
  }
  for (const q of [
    "' OR 1=1 --",
    '"* NOT サブスク',
    'NEAR(トーク)',
    'あいう;DROP TABLE search_docs',
  ])
    expect(find({ q }).total).toBe(0);
  expect(find({ q: 'サブスク' }).total).toBe(2);
});

it('identifies topic matches from the publication, not the confidence or frame, with and without FTS', () => {
  const marked = source('90');
  Object.assign(marked.momentCandidates[0], {
    topic: 'サブスク',
    wording: 'transcript',
  });
  marked.thumbnailSeconds = [122];
  indexPublished(db, marked);
  const q = { q: 'サブスク', source: 'topic' };
  for (const fts of ['ready', 'off']) {
    if (fts === 'ready') maintainFts(db);
    else setControl(db, 'fts', 'off');
    expect(find(q)).toMatchObject({
      total: 1,
      items: [
        {
          source: 'moment',
          hasTopic: true,
          wording: 'transcript',
          thumbnailAvailable: true,
          playbackStartSeconds: 107,
        },
      ],
    });
    expect(find({}).items[0]).toMatchObject({ hasTopic: true, vodId: '90' });
    expect(find({ sort: 'importance' }).items[0]).toMatchObject({
      hasTopic: false,
      vodId: '91',
    });
    expect(
      find({ source: 'moment' }).items.filter((r) => r.thumbnailAvailable),
    ).toHaveLength(1);
    expect(find({ ...q, expired: 'true' }, now + FRESH_MS + 1)).toMatchObject({
      items: [
        { availability: 'unknown', thumbnailAvailable: false, link: null },
      ],
    });
  }
  db.exec("UPDATE archives SET available=0 WHERE vodId='90'");
  expect(find(q).total).toBe(0);
  expect(find({ ...q, expired: 'true' }).items[0]).toMatchObject({
    thumbnailAvailable: false,
    link: null,
  });
});

it('clears frames on replacement or an inconsistent manifest, including a partial match', () => {
  const marked = source('90');
  const check = () =>
    find({ source: 'moment', from: '2026-05-01' }).items.map(
      (x) => x.thumbnailAvailable,
    );
  indexPublished(db, { ...marked, thumbnailSeconds: [122] });
  expect(check()).toEqual([true, false]);
  indexPublished(db, marked);
  expect(check()).toEqual([false, false]);
  for (const invalid of [
    [122, 3],
    [-1, 122],
    [122.2],
    [...Array<number>(101).fill(122)],
  ]) {
    indexPublished(db, { ...marked, thumbnailSeconds: invalid });
    expect(check()).toEqual([false, false]);
  }
  indexPublished(db, { ...marked, thumbnailSeconds: [450] });
  expect(check()).toEqual([false, true]);
});

it('ranks playable scenes above equally relevant speech but preserves additional keyword matches', () => {
  db.prepare(
    `INSERT INTO search_docs (vodId,kind,at,play,stop,categories,importance,game,gameKey,title,detail,wording,body,contentKey)
    VALUES('90','speech',122,119,124,'|talk|',99,'ゲーム','げーむ','','サブスクと深夜',?,'さぶすくと深夜','さぶすくと深夜')`,
  ).run(SPEECH_INDEX_VERSION);
  db.exec("UPDATE catalog SET documentCount=documentCount+1 WHERE vodId='90'");
  maintainFts(db);
  expect(find({ q: 'サブスク' }).items.map((x) => x.source)).toEqual([
    'moment',
    'moment',
    'speech',
  ]);
  expect(find({ q: 'サブスク 深夜' }).items.map((x) => x.source)).toEqual([
    'speech',
    'moment',
  ]);
  expect(find({ q: 'サブスク', source: 'speech' }).items[0]).toMatchObject({
    hasTopic: false,
    thumbnailAvailable: false,
  });
  expect(find({ q: 'サブスク', source: 'topic' }).total).toBe(0);
});
