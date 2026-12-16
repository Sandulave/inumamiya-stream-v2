import type { DatabaseSync } from 'node:sqlite';
import { DAY, jstDay, KEEP_DAYS, type Period } from './audience-contract';
import type {
  AudienceReport,
  ArchiveMetrics,
  Count,
  Exposure,
  Position,
  SceneMetrics,
  SceneTotals,
  Totals,
} from './audience-model';
import { attachCatalog } from './audience-catalog';
import { evaluate, guaranteedAudience } from './audience-evaluation';

const scope = 'v.day BETWEEN ? AND ?';
const maxVods = 500;
const maxScenes = 2500;

function totals(
  db: DatabaseSync,
  start: string,
  end: string,
  cutoff: string,
): Totals {
  const count = db
    .prepare(
      `WITH users AS (
    SELECT visitor,sum(opened) views,count(DISTINCT visit) visits,
      sum(opened*(page='live')) liveViews,sum(opened*(page='archive')) archiveViews,
      EXISTS(SELECT 1 FROM audience_views old WHERE old.visitor=v.visitor AND old.day>=? AND old.day<?) prior
    FROM audience_views v WHERE ${scope} GROUP BY visitor
   ) SELECT coalesce(sum(views),0) views,coalesce(sum(visits),0) visits,count(*) visitors,
      coalesce(sum(prior),0) priorVisitors,coalesce(sum(prior OR visits>1),0) repeat,
      coalesce(sum(liveViews),0) liveViews,coalesce(sum(archiveViews),0) archiveViews FROM users`,
    )
    .get(cutoff, start, start, end);
  const media = db
    .prepare(
      `SELECT coalesce(sum(ms*(media='live')),0) liveMs,
   coalesce(sum(ms*(media<>'live')),0) archiveMs,
   coalesce(sum(picks*(media='live')),0) livePicks, coalesce(sum(picks*(media<>'live')),0) archivePicks,
   coalesce(sum(starts*(media='live')),0) liveStarts, coalesce(sum(starts*(media<>'live')),0) archiveStarts
   FROM audience_views v JOIN audience_media m ON m.view=v.id WHERE ${scope}`,
    )
    .get(start, end);
  return { start, end, ...count, ...media } as Totals;
}

function breakdown(db: DatabaseSync, start: string, end: string) {
  // Ordering once keeps distinct counts exact with constant space per bucket.
  // Time, device, referrer and navigation all share this single scan. No
  // user-level record or pseudonym is copied into the returned snapshot.
  type Tally = { count: Count; visitor: string; visit: string };
  const group = () => new Map<string, Tally>();
  const daily = group(),
    weekly = group(),
    monthly = group(),
    weekday = group(),
    hour = group();
  const page = group(),
    source = group(),
    device = group(),
    transition = group();
  const labels = new Map<string, [string, string, string]>();
  function add(
    map: Map<string, Tally>,
    key: string,
    opened: number,
    user: string,
    session: string,
  ) {
    let row = map.get(key);
    if (!row) {
      row = {
        count: { label: key, views: 0, visits: 0, visitors: 0 },
        visitor: '',
        visit: '',
      };
      map.set(key, row);
    }
    row.count.views += opened;
    if (row.visitor !== user) {
      row.count.visitors++;
      row.visitor = user;
    }
    if (row.visit !== session) {
      row.count.visits++;
      row.visit = session;
    }
  }
  const stmt =
    db.prepare(`SELECT hex(visitor),hex(visit),opened,day,hour,page,device,source,previous
      FROM audience_views v WHERE ${scope} ORDER BY +visitor,+visit`);
  stmt.setReturnArrays(true);
  for (const raw of stmt.iterate(start, end)) {
    const [user, session, n, d, h, p, dev, ref, prev] = raw as unknown as [
      string,
      string,
      number,
      string,
      number,
      string,
      string,
      string,
      string,
    ];
    let parts = labels.get(d);
    if (!parts) {
      const date = new Date(d);
      const dow = date.getUTCDay();
      date.setUTCDate(date.getUTCDate() - ((dow + 6) % 7));
      parts = [date.toISOString().slice(0, 10), d.slice(0, 7), String(dow)];
      labels.set(d, parts);
    }
    add(daily, d, n, user, session);
    add(weekly, parts[0], n, user, session);
    add(monthly, parts[1], n, user, session);
    add(weekday, parts[2], n, user, session);
    add(hour, String(h), n, user, session);
    add(page, p, n, user, session);
    add(device, dev, n, user, session);
    add(source, ref, n, user, session);
    if (prev !== 'none' && n) add(transition, prev + '>' + p, n, user, session);
  }
  const rows = (map: Map<string, Tally>, byViews = false) =>
    Array.from(map.values(), (item) => item.count).sort(
      (a, b) =>
        (byViews ? b.views - a.views : 0) || a.label.localeCompare(b.label),
    );
  const trend = {
    day: rows(daily),
    week: rows(weekly),
    month: rows(monthly),
    weekday: rows(weekday),
    hour: rows(hour),
  };
  const pages = rows(page, true),
    devices = rows(device, true),
    sources = rows(source, true),
    transitions = rows(transition, true);
  const features = db
    .prepare(
      `SELECT feature name,sum(uses) uses,count(DISTINCT visit) visits
    FROM audience_views v JOIN audience_features f ON f.view=v.id WHERE ${scope}
    GROUP BY feature ORDER BY uses DESC,feature`,
    )
    .all(start, end) as AudienceReport['features'];
  return { trend, pages, sources, devices, transitions, features };
}

function archiveRows(
  db: DatabaseSync,
  start: string,
  end: string,
  cutoff: string,
) {
  // Count an inline player on the channel as a start, not as an additional
  // archive page view. A repeat needs playback in at least two visits.
  const rows = db
    .prepare(
      `WITH activity AS (
   SELECT vod,day,visit,visitor,opened views,0 picks,0 starts,0 ms FROM audience_views v
     WHERE page='archive' AND ${scope}
   UNION ALL
   SELECT media,day,visit,visitor,0,picks,starts,ms FROM audience_views v
     JOIN audience_media m ON m.view=v.id WHERE m.media<>'live' AND ${scope}
   ) SELECT vod,sum(views) views,count(DISTINCT visit) visits,
     count(DISTINCT CASE WHEN starts>0 THEN visitor END) viewers,
     sum(picks) picks,sum(starts) starts,sum(ms) ms
     FROM activity GROUP BY vod ORDER BY views DESC,starts DESC,vod LIMIT ${maxVods + 1}`,
    )
    .all(start, end, start, end) as Pick<
    ArchiveMetrics,
    'vod' | 'views' | 'visits' | 'viewers' | 'picks' | 'starts' | 'ms'
  >[];
  const archives: ArchiveMetrics[] = rows.slice(0, maxVods).map((row) => ({
    ...row,
    title: null,
    available: null,
    createdAt: null,
    positions: [],
    oldViews: null,
    oldStarts: null,
    repeat: 0,
  }));
  const byId = new Map(archives.map((a) => [a.vod, a]));
  const revisits = db
    .prepare(
      `SELECT media,count(*) repeats FROM (
   SELECT media,visitor FROM audience_media m JOIN audience_views v ON v.id=m.view
   WHERE media<>'live' AND starts>0 AND day BETWEEN ? AND ?
   GROUP BY media,visitor HAVING count(DISTINCT visit)>1 AND max(day)>=?
 ) GROUP BY media`,
    )
    .all(cutoff, end, start);
  for (const r of revisits) {
    const a = byId.get(String(r.media));
    if (a) a.repeat = Number(r.repeats);
  }
  const live: Position[] = [];
  for (const r of db
    .prepare(
      `SELECT media,slot,sum(ms) ms,sum(starts) starts
     FROM audience_positions WHERE day BETWEEN ? AND ? GROUP BY media,slot ORDER BY media,slot`,
    )
    .iterate(start, end)) {
    const pos = {
      slot: Number(r.slot),
      starts: Number(r.starts),
      ms: Number(r.ms),
    };
    if (r.media === 'live') live.push(pos);
    else byId.get(String(r.media))?.positions.push(pos);
  }
  return { archives, live, truncated: rows.length > maxVods };
}

function archiveAge(
  db: DatabaseSync,
  archives: ArchiveMetrics[],
  start: string,
  end: string,
) {
  const byId = new Map(archives.map((a) => [a.vod, a]));
  for (const a of archives)
    if (a.createdAt) {
      a.oldViews = 0;
      a.oldStarts = 0;
    }
  for (const r of db
    .prepare(
      `SELECT vod,day,sum(opened) views,0 starts FROM audience_views v
    WHERE page='archive' AND ${scope} GROUP BY vod,day UNION ALL
    SELECT media,day,0,sum(starts) FROM audience_views v JOIN audience_media m ON m.view=v.id
    WHERE media<>'live' AND ${scope} GROUP BY media,day`,
    )
    .iterate(start, end, start, end)) {
    const a = byId.get(String(r.vod));
    if (
      a?.createdAt &&
      String(r.day) >= jstDay(Date.parse(a.createdAt) + 7 * DAY)
    ) {
      a.oldViews = Number(a.oldViews) + Number(r.views);
      a.oldStarts = Number(a.oldStarts) + Number(r.starts);
    }
  }
}
function sceneRows(db: DatabaseSync, start: string, end: string) {
  // Sum impressions independently from plays. A long list can yield a large
  // number of exposures but very few starts, and one view can have many starts.
  const rows = db
    .prepare(
      `SELECT v.vod,s.at,s.rev,sum(s.rank>0) shown,
    count(DISTINCT CASE WHEN s.rank>0 THEN v.visitor END) exposed,
    count(DISTINCT CASE WHEN s.rank>0 AND s.saves>0 THEN v.visitor END) savers,
    sum(s.picks) picks,sum(s.saves) saves,sum(s.rank>0 AND s.saves>0) savedViews,sum(s.shares) shares
    FROM audience_views v JOIN audience_scenes s ON s.view=v.id WHERE ${scope}
    GROUP BY v.vod,s.at,s.rev ORDER BY shown DESC,v.vod,s.at,s.rev LIMIT ${maxScenes + 1}`,
    )
    .all(start, end) as Pick<
    SceneTotals,
    | 'vod'
    | 'at'
    | 'rev'
    | 'shown'
    | 'exposed'
    | 'picks'
    | 'saves'
    | 'shares'
    | 'savedViews'
    | 'savers'
  >[];
  const scenes: SceneMetrics[] = rows.slice(0, maxScenes).map((r) => ({
    ...r,
    converted: 0,
    starts: 0,
    viewers: 0,
    links: 0,
    ms: 0,
    bounded: 0,
    boundedViewers: 0,
    linkedViewers: 0,
    completers: 0,
    continuers: 0,
    adjusters: 0,
    completed: 0,
    ten: 0,
    minute: 0,
    five: 0,
    tail: 0,
    adjusted: 0,
    title: null,
    category: null,
    game: null,
    topic: null,
    subject: null,
    score: null,
    lower: null,
    play: null,
    stop: null,
    status: 'absent',
    strata: [],
    peers: 0,
    expected: null,
    range: null,
    signals: [],
  }));
  const key = (r: Pick<SceneMetrics, 'vod' | 'at' | 'rev'>) =>
    r.vod + ':' + r.at + ':' + r.rev;
  const byId = new Map(scenes.map((s) => [key(s), s]));
  for (const row of db
    .prepare(
      `SELECT vod,p.at,p.rev,count(*) starts,count(DISTINCT visitor) viewers,
      sum(p.origin='link') links,sum(p.ms) ms,sum(p.bounded) bounded,
      count(DISTINCT CASE WHEN p.bounded THEN visitor END) boundedViewers,
      count(DISTINCT CASE WHEN p.linked AND EXISTS (
        SELECT 1 FROM audience_scenes AS exposure
        WHERE exposure.view=p.view AND exposure.at=p.at AND exposure.rev=p.rev
          AND exposure.rank>0 AND exposure.picks>0
      ) THEN visitor END) linkedViewers,
      count(DISTINCT CASE WHEN p.complete THEN visitor END) completers,
      count(DISTINCT CASE WHEN p.tail>=60000 THEN visitor END) continuers,
      count(DISTINCT CASE WHEN p.adjust THEN visitor END) adjusters,
      sum(p.complete) completed,sum(p.tail>=10000) ten,sum(p.tail>=60000) minute,sum(p.tail>=300000) five,
      sum(p.tail) tail,sum(p.adjust) adjusted
    FROM audience_views v JOIN audience_plays p ON p.view=v.id WHERE ${scope} AND p.view NOT IN audience_disputes
    GROUP BY v.vod,p.at,p.rev`,
    )
    .iterate(start, end)) {
    const s = byId.get(key(row as Pick<SceneMetrics, 'vod' | 'at' | 'rev'>));
    if (s) Object.assign(s, row);
  }
  for (const row of db
    .prepare(
      `WITH exposed AS (
       SELECT vod,at,rev,sort,image,band,sum(shown) shown FROM audience_exposures
       WHERE day BETWEEN ? AND ? GROUP BY vod,at,rev,sort,image,band
     ), conversions AS (
       SELECT v.vod,p.at,p.rev,s.sort,s.image,
       CASE WHEN s.rank<=3 THEN '1–3' WHEN s.rank<=10 THEN '4–10' ELSE '11+' END band,
       count(DISTINCT s.view) converted
       FROM audience_views v JOIN audience_plays p ON p.view=v.id
       CROSS JOIN audience_scenes s ON s.view=p.view AND s.at=p.at AND s.rev=p.rev
       WHERE ${scope} AND p.view NOT IN audience_disputes AND p.linked=1 AND s.rank>0 AND s.picks>0
       GROUP BY v.vod,p.at,p.rev,s.sort,s.image,band
     )
     SELECT e.*,coalesce(c.converted,0) converted FROM exposed e
     LEFT JOIN conversions c USING(vod,at,rev,sort,image,band)`,
    )
    .iterate(start, end, start, end)) {
    const r = row as Omit<Exposure, 'compared'> &
      Pick<SceneMetrics, 'vod' | 'at' | 'rev'>;
    const { sort, image, band, shown, converted } = r;
    const s = byId.get(key(r));
    if (!s) continue;
    s.strata.push({ sort, image, band, shown, converted });
    s.converted += converted;
  }
  scenes.sort(
    (a, b) =>
      b.starts - a.starts ||
      b.shown - a.shown ||
      a.vod.localeCompare(b.vod) ||
      a.at - b.at ||
      a.rev.localeCompare(b.rev),
  );
  return { scenes, truncated: rows.length > maxScenes };
}

// The daily table deliberately contains no browser IDs. Only when a
// scene has enough visits but not enough *proven* distinct browsers in a
// given placement, verify those groups against the retained view rows.
// One bounded read for all affected VODs, never one query per card.
export function verifyAudience(
  db: DatabaseSync,
  scenes: SceneMetrics[],
  start: string,
  end: string,
) {
  const pending = new Map<string, Exposure>();
  const vods = new Set<string>();
  const confirmed = new Set<Exposure>();
  for (const s of scenes) {
    if (s.status !== 'match' || s.exposed < 10) continue;
    for (const e of s.strata) {
      if (e.shown < 10 || guaranteedAudience(s, e)) continue;
      pending.set([s.vod, s.at, s.rev, e.band, e.sort, e.image].join(':'), e);
      vods.add(s.vod);
    }
  }
  if (!pending.size) return confirmed;
  const groups = db.prepare(`
    SELECT v.vod,s.at,s.rev,
      CASE WHEN s.rank<=3 THEN '1–3' WHEN s.rank<=10 THEN '4–10' ELSE '11+' END band,
      s.sort,s.image
    FROM audience_views v JOIN audience_scenes s ON s.view=v.id
    WHERE ${scope} AND s.rank>0 AND v.vod IN (SELECT value FROM json_each(?))
    GROUP BY v.vod,s.at,s.rev,band,s.sort,s.image HAVING count(DISTINCT v.visitor)>=10`);
  groups.setReturnArrays(true);
  for (const row of groups.iterate(start, end, JSON.stringify([...vods]))) {
    const e = pending.get((row as unknown as (string | number)[]).join(':'));
    if (e) confirmed.add(e);
  }
  return confirmed;
}

export function report(
  db: DatabaseSync,
  path: string,
  days: Period,
  now: number,
): AudienceReport {
  db.exec('BEGIN');
  try {
    const cutoff = jstDay(now - (KEEP_DAYS - 1) * DAY);
    const end = jstDay(now),
      start = jstDay(now - (days - 1) * DAY);
    const previousStart = jstDay(now - (days * 2 - 1) * DAY);
    const meta = (key: string) =>
      Number(
        db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value,
      ) || null;
    const startedAt = meta('audience_started');
    const windows = ([1, 7, 30] as const).map((d) => ({
      days: d,
      totals: totals(db, jstDay(now - (d - 1) * DAY), end, cutoff),
    }));
    const current =
      windows.find((w) => w.days === days)?.totals ??
      totals(db, start, end, cutoff);
    const previous =
      days * 2 <= KEEP_DAYS &&
      startedAt &&
      startedAt <= Date.parse(previousStart + 'T00:00:00+09:00')
        ? totals(db, previousStart, jstDay(now - days * DAY), cutoff)
        : null;
    const { archives, live, truncated } = archiveRows(db, start, end, cutoff);
    const result = sceneRows(db, start, end);
    const catalog = attachCatalog(path, archives, result.scenes);
    if (catalog) archiveAge(db, archives, start, end);
    const limited = truncated || result.truncated;
    const disputed = Number(
      db
        .prepare(
          `SELECT count(*) n FROM audience_disputes f CROSS JOIN audience_views v ON v.id=f.view WHERE ${scope}`,
        )
        .get(start, end)?.n,
    );
    const held = disputed > 0 && disputed * 50 > current.archiveViews;
    if (!limited && !held)
      evaluate(result.scenes, verifyAudience(db, result.scenes, start, end));
    const legacy = (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_views'",
        )
        .get()
        ? db
            .prepare(
              `SELECT count(*) views,count(DISTINCT session) visits,
        coalesce(sum(path LIKE '/archives/%'),0) archiveViews FROM page_views WHERE day BETWEEN ? AND ?`,
            )
            .get(start, end)
        : { views: 0, visits: 0, archiveViews: 0 }
    ) as AudienceReport['legacy'];
    return {
      version: 1,
      days,
      generatedAt: now,
      startedAt,
      purgedAt: meta('audience_purged'),
      current,
      previous,
      windows,
      ...breakdown(db, start, end),
      live,
      archives,
      scenes: result.scenes,
      catalog,
      limited,
      held,
      disputed,
      legacy,
    };
  } finally {
    db.exec('ROLLBACK');
  }
}
