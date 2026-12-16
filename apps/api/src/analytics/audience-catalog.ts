import { DatabaseSync } from 'node:sqlite';
import { lexicon } from '../highlights/archive-story-language';
import { sceneVersion } from '../highlights/scene-version';
import type { ArchiveMetrics, SceneMetrics } from './audience-model';

type Doc = {
  at: number;
  play: number;
  stop: number | null;
  title: string;
  detail: string;
  importance: number;
  game: string;
  categories: string;
  wording: string | null;
};

const allowed = new Set<string>(Object.values(lexicon).map(([title]) => title));
function readTopics(raw: unknown) {
  const topics = new Map<string, string>();
  if (typeof raw !== 'string' || raw.length > 65536) return topics;
  try {
    const data: unknown = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [rev, label] of Object.entries(
        data as Record<string, unknown>,
      )) {
        if (
          /^[0-9a-f]{16}$/.test(rev) &&
          typeof label === 'string' &&
          allowed.has(label)
        )
          topics.set(rev, label);
      }
    }
  } catch {
    /* Old or damaged optional map. Do not infer topics from titles. */
  }
  return topics;
}

function presentation(
  docs: Doc[],
  s: SceneMetrics,
  topics: Map<string, string>,
): Partial<SceneMetrics> {
  const d = docs.find((d) => d.at === s.at);
  if (!d || s.rev === 'legacy') return {};
  const revision = sceneVersion(
    d.at,
    d.play,
    d.stop,
    d.title,
    d.detail,
    d.importance,
    d.categories,
  );
  if (s.rev !== revision) return { status: 'changed' };
  const below = docs.filter((r) => r.importance < d.importance).length;
  const equal = docs.filter((r) => r.importance === d.importance).length;
  return {
    status: 'match',
    score: d.importance,
    lower: docs.length < 5 ? null : (below + equal / 2) / docs.length,
    title: d.title || null,
    category: d.categories.split('|').find(Boolean) ?? null,
    game: d.game || null,
    topic: !!d.wording?.startsWith('topic/'),
    subject: d.wording?.startsWith('topic/')
      ? (topics.get(revision) ?? null)
      : null,
    play: d.play,
    stop: d.stop,
  };
}

// Open a separate read-only connection. A missing / busy / older V2 database
// must not hide access counts or implicitly initialize an analyzer database.
export function attachCatalog(
  path: string,
  archives: ArchiveMetrics[],
  scenes: SceneMetrics[],
) {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(
      'PRAGMA busy_timeout=80; PRAGMA query_only=ON; PRAGMA cache_size=-2048; BEGIN',
    );
    const info = db.prepare(
      'SELECT a.createdAt,a.available,c.title FROM archives a LEFT JOIN catalog c USING(vodId) WHERE a.vodId=?',
    );
    const docs = db.prepare(
      "SELECT at,play,stop,categories,importance,game,title,detail,wording FROM search_docs WHERE vodId=? AND kind='moment' LIMIT 1001",
    );
    const subjectIndex = db.prepare(
      'SELECT value FROM controls WHERE name=? AND length(value)<=65536',
    );
    const byVod = new Map<string, SceneMetrics[]>();
    for (const s of scenes) {
      const records = byVod.get(s.vod) ?? [];
      records.push(s);
      byVod.set(s.vod, records);
    }
    const changes: (() => void)[] = [];
    for (const a of archives) {
      const row = info.get(a.vod);
      if (!row) continue;
      const stamp =
        typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN;
      const title =
        typeof row.title === 'string' ? row.title.slice(0, 200) : null;
      changes.push(() => {
        a.title = title;
        a.createdAt = Number.isFinite(stamp)
          ? new Date(stamp).toISOString()
          : null;
        a.available = Boolean(row.available);
      });
      if (!byVod.has(a.vod)) continue;
      const candidates = docs.all(a.vod) as Doc[];
      const topics = readTopics(
        subjectIndex.get('sceneTopics1:' + a.vod)?.value,
      );
      for (const s of byVod.get(a.vod)!) {
        const fields = presentation(candidates, s, topics);
        changes.push(() => Object.assign(s, fields));
      }
    }
    db.exec('COMMIT');
    changes.forEach((apply) => apply());
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
