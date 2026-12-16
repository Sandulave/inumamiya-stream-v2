import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  momentCategories,
  type MomentCategory,
} from './highlight-analysis.types';
import { control } from './archive-database';
import { SPEECH_INDEX_VERSION } from './archive-speech';
import type { SearchParams } from './archive-search';

export const FRESH_MS = 60 * 60_000;
export function normalizeText(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 96))
    .replace(/[〜~]/gu, 'ー')
    .replace(/[\p{Z}\p{P}\p{Cc}\p{Cf}]/gu, '');
}
export function dateInJapan(value: string) {
  return new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0, 10);
}

// Validate every committed version once per connection. A count check
// alone misses a replaced row, while rechecking all text on every search
// would largely defeat the purpose of the trigram index.
const checked = new WeakMap<
  DatabaseSync,
  { revision: string; healthy: boolean }
>();
export function ftsHealthy(db: DatabaseSync) {
  if (control(db, 'fts') !== 'ready') return false;
  try {
    const revision =
      String(db.prepare('PRAGMA data_version').get()?.data_version) +
      '/' +
      String(db.prepare('SELECT total_changes() n').get()?.n);
    const cached = checked.get(db);
    if (cached?.revision === revision) return cached.healthy;
    const row = db
      .prepare(
        `SELECT
      (SELECT count(*) FROM archive_fts)=(SELECT count(*) FROM search_docs)
      AND NOT EXISTS(SELECT 1 FROM search_docs d LEFT JOIN archive_fts f ON f.rowid=d.id WHERE f.body IS NOT d.body)
      AS ok`,
      )
      .get();
    const healthy = row?.ok === 1;
    checked.set(db, { revision, healthy });
    return healthy;
  } catch {
    return false;
  }
}

export type SearchHit = {
  vodId: string;
  archiveTitle: string;
  createdAt: string;
  date: string;
  durationSeconds: number;
  availability: 'available' | 'expired' | 'unknown';
  link: string | null;
  source: string;
  thumbnailAvailable: boolean;
  hasTopic: boolean;
  timestampSeconds: number;
  playbackStartSeconds: number;
  endSeconds: number | null;
  title: string;
  excerpt: string;
  game: string;
  categories: MomentCategory[];
  importance: number;
  wording: string | null;
};

type ResultRow = {
  vodId: string;
  archiveTitle: string;
  createdAt: string;
  durationSeconds: number;
  available: number;
  seenAt: number;
  kind: string;
  hasFrame: number | null;
  at: number;
  play: number;
  stop: number | null;
  game: string;
  categories: string;
  title: string;
  detail: string;
  wording: string | null;
  importance: number;
  total: number;
};

const topicModes = ['topic/signals', 'topic/transcript', 'topic/editor'];
const subject =
  "(d.kind='moment' AND d.wording IN (" +
  topicModes.map((mode) => "'" + mode + "'").join(',') +
  '))';
function toHit(row: ResultRow, cutoff: number): SearchHit {
  const hasTopic =
    row.kind === 'moment' && topicModes.includes(row.wording ?? '');
  const availability = !row.available
    ? 'expired'
    : row.seenAt >= cutoff
      ? 'available'
      : 'unknown';
  const play = Math.max(
    0,
    Math.min(Math.floor(row.play), row.durationSeconds - 1),
  );
  return {
    vodId: row.vodId,
    archiveTitle: row.archiveTitle,
    createdAt: row.createdAt,
    date: dateInJapan(row.createdAt),
    durationSeconds: row.durationSeconds,
    availability,
    link:
      availability === 'available'
        ? '/archives/' + row.vodId + '?t=' + play
        : null,
    source: row.kind,
    thumbnailAvailable:
      availability === 'available' &&
      row.kind === 'moment' &&
      row.hasFrame === 1,
    timestampSeconds: row.at,
    playbackStartSeconds: play,
    endSeconds: row.stop,
    title: row.title,
    excerpt: row.detail,
    game: row.game,
    hasTopic,
    wording:
      row.kind === 'speech'
        ? 'transcript'
        : hasTopic
          ? row.wording!.slice(6)
          : row.wording,
    importance: row.importance,
    categories: row.categories
      .split('|')
      .filter((category): category is MomentCategory =>
        momentCategories.some((c) => c === category),
      ),
  };
}

export function searchArchives(
  db: DatabaseSync,
  params: SearchParams,
  allowSpeech: boolean,
  now = Date.now(),
) {
  const {
    terms,
    game,
    from,
    to,
    type,
    sort,
    expired,
    page,
    limit,
    min,
    source,
  } = params;
  const cutoff = now - FRESH_MS;
  const fts = terms.filter((term) => [...term].length >= 3);
  const speech = allowSpeech && terms.length > 0;
  const visible = 'a.available=1 AND a.seenAt>=?';
  // A failed refresh leaves the prior documents on disk for recovery.
  // They (including their excerpts and game names) must stay out of results.
  const usable = `a.live=0 AND a.completedAt IS NOT NULL AND c.duration=a.durationSeconds
    AND c.title=a.title AND NOT EXISTS (SELECT 1 FROM controls WHERE name='indexError:'||a.vodId)`;
  const order =
    sort === 'recent'
      ? 'createdAt DESC,score DESC,importance DESC'
      : sort === 'importance'
        ? 'importance DESC,score DESC,createdAt DESC'
        : 'score DESC,importance DESC,createdAt DESC';
  const fetch = (fast: boolean) => {
    const where = [usable];
    const args: SQLInputValue[] = [];
    function requireClause(sql: string, value: SQLInputValue) {
      where.push(sql);
      args.push(value);
    }
    if (!expired) requireClause(visible, cutoff);
    if (!speech) where.push("d.kind<>'speech'");
    else {
      // Even with explicit opt-in, never reveal text for an unlisted VOD
      // or a row indexed before the current privacy checks.
      requireClause("(d.kind<>'speech' OR d.wording=?)", SPEECH_INDEX_VERSION);
      requireClause(`(d.kind<>'speech' OR (` + visible + '))', cutoff);
      where.push(
        `(d.kind<>'speech' OR (` +
          terms.map(() => 'instr(d.contentKey,?)>0').join(' OR ') +
          '))',
      );
      args.push(...terms);
    }
    if (from) requireClause('a.createdAt>=?', from);
    if (to) requireClause('a.createdAt<?', to);
    if (type) requireClause('instr(d.categories,?)>0', '|' + type + '|');
    if (game) requireClause('instr(d.gameKey,?)>0', game);
    if (min) requireClause('d.importance>=?', min);
    if (source === 'topic') where.push(subject);
    else if (source) requireClause('d.kind=?', source);
    if (fast) {
      // Use only quoted strings. Operators typed by a visitor are never FTS syntax.
      requireClause(
        'd.id IN (SELECT rowid FROM archive_fts WHERE archive_fts MATCH ?)',
        fts.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' AND '),
      );
    }
    for (const term of terms) requireClause('instr(d.body,?)>0', term);
    const expression = terms.length
      ? terms
          .map(() => '(CASE WHEN instr(d.contentKey,?) THEN 4 ELSE 0 END)')
          .join('+')
      : '0';
    // Prefer a playable scene to a raw speech match on equal terms.
    // Keep a full additional term worth more than this entire tie-break.
    const ranked =
      terms.length && !source
        ? '(' +
          expression +
          ") + CASE d.kind WHEN 'moment' THEN 2 WHEN 'chapter' THEN 1 ELSE 0 END"
        : !terms.length && !source && !game
          ? 'CASE WHEN ' + subject + ' THEN 1 ELSE 0 END'
          : expression;
    // A VOD title matching on its own should produce one playable row,
    // without pushing scene-level hits from other VODs off the page.
    const collapse = terms.length && !type && !min && !game && !source;
    if (collapse) {
      where.push(
        "(d.kind='archive' OR " +
          terms.map(() => 'instr(d.contentKey,?)>0').join(' OR ') +
          ')',
      );
      args.push(...terms);
    } else if (!source && !terms.length && !game)
      where.push(
        "(d.kind='moment' OR (d.kind='archive' AND NOT EXISTS (SELECT 1 FROM search_docs s WHERE s.vodId=d.vodId AND s.kind='moment')))",
      );
    // Sort compact identifiers before reading the full display text. Materialize
    // once to count even when the requested page is past the final result.
    const sql =
      `WITH hits AS MATERIALIZED (
        SELECT d.id rowId,d.vodId,d.at,d.kind,d.importance,a.createdAt,` +
      ranked +
      ` AS score
        FROM search_docs d JOIN archives a ON a.vodId=d.vodId
        JOIN catalog c ON c.vodId=d.vodId WHERE ` +
      where.join(' AND ') +
      `),
      chosen AS (SELECT rowId,score FROM hits ORDER BY ` +
      order +
      `,vodId,at,kind,rowId LIMIT ? OFFSET ?)
      SELECT t.total,d.vodId,a.title archiveTitle,a.createdAt,a.available,a.seenAt,a.durationSeconds,
        d.at,d.play,d.stop,d.kind,d.categories,d.importance,d.game,d.title,d.detail,d.wording,chosen.score,
        CASE WHEN d.kind='moment' THEN (SELECT instr(value,','||CAST(d.at AS INTEGER)||',')>0 FROM controls WHERE name='sceneImages:'||d.vodId) END hasFrame
      FROM (SELECT count(*) total FROM hits) t LEFT JOIN chosen ON 1
      LEFT JOIN search_docs d ON d.id=chosen.rowId LEFT JOIN archives a ON a.vodId=d.vodId
      ORDER BY ` +
      order +
      ',d.vodId,d.at,d.kind,d.id';
    return db
      .prepare(sql)
      .all(...terms, ...args, limit, (page - 1) * limit) as ResultRow[];
  };
  let rows: ResultRow[];
  if (fts.length && ftsHealthy(db)) {
    try {
      rows = fetch(true);
    } catch {
      rows = fetch(false);
    }
  } else rows = fetch(false);
  const games = db
    .prepare(
      `SELECT DISTINCT d.game FROM search_docs d JOIN archives a ON a.vodId=d.vodId
    JOIN catalog c ON c.vodId=d.vodId
    WHERE d.kind='chapter' AND d.game<>'' AND ${usable} AND ((a.available=1 AND a.seenAt>=?) OR ?=1) ORDER BY d.game LIMIT 250`,
    )
    .all(cutoff, Number(expired));
  const synced = Number(control(db, 'lastSync')) || null;
  return {
    page,
    limit,
    total: rows[0]?.total ?? 0,
    items: rows.filter((r) => r.vodId != null).map((r) => toHit(r, cutoff)),
    lastSync: synced,
    speechSearch: allowSpeech,
    games: games.map((g) => String(g.game)),
  };
}
