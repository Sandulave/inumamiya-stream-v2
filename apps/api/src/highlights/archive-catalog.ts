import { createHash } from 'node:crypto';
import { sceneVersion } from './scene-version';
import { dateInJapan, ftsHealthy, normalizeText } from './archive-search-query';
export {
  dateInJapan,
  FRESH_MS,
  ftsHealthy,
  normalizeText,
} from './archive-search-query';
import type { DatabaseSync } from 'node:sqlite';
import { atomic, control, setControl } from './archive-database';
import {
  record,
  baseId,
  textSafe,
  publishedThumbnails,
  scenePresentation,
} from './archive-projection';
import {
  getChatContext,
  storeChatContext,
  type ChatContext,
} from './archive-chat-cues';
import { STORY_VERSION, storyWriter, supportsStories } from './archive-story';
import { getSupplement, supplementStatus } from './archive-supplement';
import { searchableSegments, SPEECH_INDEX_VERSION } from './archive-speech';
import {
  momentCategories,
  STORY,
  type MomentCategory,
  type HighlightAnalysis,
  type MomentCandidate,
} from './highlight-analysis.types';
import { validateHighlightAnalysis } from './highlight-analysis.validation';
import { validatePreparedAnalysis } from './highlight-worker.validation';

export const CATEGORY_WORDS: Record<MomentCategory, string> = {
  laugh: '笑い 爆笑 草',
  surprise: '驚き ハプニング 困惑',
  excitement: '応援 称賛 熱戦 緊張',
  interaction: 'チャット やり取り コメント',
  voice: '声 音声',
  talk: '会話 雑談 話題',
  other: 'その他',
};

export function compactBase(data: HighlightAnalysis): HighlightAnalysis {
  const meta = record(data.analysis) ? data.analysis : {};
  return {
    vodId: data.vodId,
    durationSeconds:
      data.durationSeconds ?? data.visualizationTimeline?.durationSeconds,
    analysis: {
      algorithmVersion: meta.algorithmVersion ?? 'legacy',
      baseId: baseId(data),
      settingsSha256: meta.settingsSha256,
      featureVersions: meta.featureVersions,
      scoringVersion: meta.scoringVersion,
      wordingVersion: meta.wordingVersion,
      schemaVersion: meta.schemaVersion,
      sources: meta.sources,
    },
    chapters: (data.chapters ?? []).map((c) => ({
      startSeconds: c.startSeconds,
      endSeconds: c.endSeconds,
      durationSeconds: c.durationSeconds,
      categoryName: c.categoryName,
      gameName: c.gameName,
      title: c.title,
    })),
    momentCandidates: data.momentCandidates,
  };
}

export function snapshotKey(data: HighlightAnalysis) {
  const base = compactBase(data);
  const meta = record(base.analysis) ? base.analysis : {};
  // Timings, cache hits and delivery metadata are not an algorithm revision.
  return createHash('sha256')
    .update(
      JSON.stringify([
        data.vodId,
        base.durationSeconds,
        baseId(data),
        meta.algorithmVersion,
        meta.settingsSha256,
        base.momentCandidates,
        base.chapters,
      ]),
    )
    .digest('hex');
}

export function readCatalog(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      'SELECT payload FROM catalog JOIN snapshots USING(vodId,snapshot) WHERE vodId=?',
    )
    .get(id);
  if (!row || typeof row.payload !== 'string') return null;
  const data = validateHighlightAnalysis(
    JSON.parse(row.payload),
    'catalog',
    id,
  );
  if (
    snapshotKey(data) !==
    db.prepare('SELECT snapshot FROM catalog WHERE vodId=?').get(id)?.snapshot
  )
    throw new Error('Invalid snapshot checksum');
  return data;
}

export function originalVersion(data: HighlightAnalysis) {
  return record(data.analysis) && textSafe(data.analysis.algorithmVersion, 64)
    ? data.analysis.algorithmVersion
    : 'legacy';
}

export type Correction = Partial<
  Pick<
    MomentCandidate,
    'title' | 'description' | 'category' | 'playbackStartSeconds' | 'endSeconds'
  >
>;

export function corrections(db: DatabaseSync, id: string) {
  const rows = db
    .prepare(
      `SELECT r.* FROM revisions r INNER JOIN (SELECT at,MAX(id) id FROM revisions
      WHERE vodId=? GROUP BY at) latest ON latest.id=r.id WHERE r.changes IS NOT NULL`,
    )
    .all(id);
  return new Map(
    rows.map((r) => [
      Number(r.at),
      JSON.parse(String(r.changes)) as Correction,
    ]),
  );
}

export function timecode(seconds: number) {
  return [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    Math.floor(seconds) % 60,
  ]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}
// This is the lead used by the viewer and legacy shared links. Only a
// bounded scene or an explicit editor change opts into a different start.
export function playbackStart(m: MomentCandidate): number {
  const at = m.timestampSeconds;
  const play =
    m.endSeconds != null || m.wording === 'editor'
      ? m.playbackStartSeconds
      : undefined;
  return Math.max(
    0,
    Math.floor(
      play != null && Number.isFinite(play) && play >= 0 && play <= at
        ? play
        : at - 5,
    ),
  );
}
export function withCorrections(
  moments: MomentCandidate[],
  edits: Map<number, Correction>,
  duration: number,
) {
  if (!edits.size) return moments;
  const adjusted = moments.map((m) => {
    const edit = edits.get(m.timestampSeconds);
    if (!edit) return m;
    const row = { ...m };
    if (m.endSeconds == null && edit.playbackStartSeconds == null) {
      row.playbackStartSeconds = playbackStart(m);
      row.playbackStartTimestamp = timecode(row.playbackStartSeconds);
    }
    if (textSafe(edit.title, 80)) row.title = edit.title;
    if (textSafe(edit.description, 200)) row.description = edit.description;
    if (edit.category && momentCategories.includes(edit.category)) {
      row.categories = [edit.category];
      row.category = edit.category;
    }
    if (
      typeof edit.playbackStartSeconds === 'number' &&
      edit.playbackStartSeconds >= 0 &&
      edit.playbackStartSeconds <= m.timestampSeconds
    ) {
      row.playbackStartSeconds = edit.playbackStartSeconds;
      row.playbackStartTimestamp = timecode(row.playbackStartSeconds);
    }
    if (
      typeof edit.endSeconds === 'number' &&
      edit.endSeconds > m.timestampSeconds &&
      edit.endSeconds <= duration
    )
      row.endSeconds = edit.endSeconds;
    row.wording = 'editor';
    return row;
  });
  // A new publication or undo can move the neighboring cut inside a stored
  // edit. Withhold only the colliding extensions, preserving the correction
  // and any text/category changes. Never mutate the automatic snapshot.
  const order = moments
    .map((_, i) => i)
    .sort((a, b) => moments[a].timestampSeconds - moments[b].timestampSeconds);
  for (let i = 1; i < order.length; i++) {
    const prev = order[i - 1],
      next = order[i];
    const left = adjusted[prev],
      right = adjusted[next];
    const play = playbackStart(right);
    if (
      left.endSeconds != null
        ? left.endSeconds <= play
        : left.timestampSeconds < play
    )
      continue;
    if (
      left.endSeconds != null &&
      left.endSeconds > (moments[prev].endSeconds ?? left.timestampSeconds)
    ) {
      left.endSeconds = moments[prev].endSeconds;
    }
    if (play < playbackStart(moments[next])) {
      right.playbackStartSeconds = playbackStart(moments[next]);
      right.playbackStartTimestamp = timecode(right.playbackStartSeconds);
    }
  }
  return adjusted;
}

export function effectiveResult(db: DatabaseSync, data: HighlightAnalysis) {
  const supplement = getSupplement(db, data);
  const initial = supplement?.moments ?? data.momentCandidates;
  const edits = corrections(db, data.vodId);
  const adjusted = withCorrections(
    initial,
    edits,
    data.durationSeconds ?? Infinity,
  );
  try {
    const write = storyWriter(data, supplement, getChatContext(db, data));
    if (write) {
      const original = initial.map((m) => write(m));
      const moments = !edits.size
        ? original
        : adjusted.map((m, i) =>
            initial[i] === m
              ? original[i]
              : write(initial[i], m, edits.get(m.timestampSeconds)),
          );
      return { supplement, original, edits, moments };
    }
  } catch {
    // Only the optional wording may fail. Loading edits and verifying the
    // snapshot happen outside this catch so a DB failure remains fail-closed.
  }
  return { supplement, original: initial, edits, moments: adjusted };
}

type Entry = {
  kind: 'archive' | 'chapter' | 'moment' | 'speech';
  at: number;
  play: number;
  end?: number | null;
  title: string;
  detail: string;
  game: string;
  categories: MomentCategory[];
  importance: number;
  wording?: string;
  subject?: string;
};
function printable(value: unknown, max: number) {
  return typeof value === 'string'
    ? value
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .trim()
        .slice(0, max)
    : '';
}
export function scoreOf(row: MomentCandidate) {
  const score =
    row.importance ??
    row.eventHighlightScore ??
    Math.max(row.audioScore, row.chatScore);
  return typeof score === 'number' && Number.isFinite(score)
    ? Math.min(100, Math.max(0, score))
    : 0;
}

// Both the public player and the private review form must identify the
// same projection, even if an edit lands between opening the two tabs.
export function presentedScene(m: MomentCandidate) {
  const shown = scenePresentation(m);
  const categories = Array.isArray(m.categories)
    ? m.categories
    : [m.category ?? 'other'];
  return {
    ...shown,
    sceneVersion: sceneVersion(
      m.timestampSeconds,
      playbackStart(m),
      shown.endSeconds ?? null,
      shown.title ?? '',
      shown.description ?? '',
      scoreOf(m),
      '|' +
        categories.filter((c) => momentCategories.includes(c)).join('|') +
        '|',
    ),
  };
}

function entries(db: DatabaseSync, base: HighlightAnalysis, duration: number) {
  const { moments, supplement } = effectiveResult(db, base);
  const chapters = base.chapters ?? [];
  const gameAt = (at: number) => {
    const chapter = chapters.find(
      (c) => c.startSeconds <= at && at < c.endSeconds,
    );
    return printable(chapter?.gameName || chapter?.categoryName, 120);
  };
  const docs: Entry[] = [
    {
      kind: 'archive',
      at: 0,
      play: 0,
      end: duration,
      categories: [],
      importance: 0,
      game: gameAt(0),
      title: '',
      detail: '',
    },
  ];
  for (const c of chapters) {
    if (c.startSeconds >= duration) continue;
    docs.push({
      kind: 'chapter',
      at: c.startSeconds,
      play: c.startSeconds,
      end: Math.min(c.endSeconds, duration),
      game: gameAt(c.startSeconds),
      title: printable(c.title || c.categoryName, 160),
      detail: '',
      categories: [],
      importance: 0,
    });
  }
  for (const m of moments) {
    const at = m.timestampSeconds;
    if (at < 0 || at >= duration) continue;
    const cats = Array.isArray(m.categories)
      ? m.categories
      : [m.category ?? 'other'];
    docs.push({
      kind: 'moment',
      at,
      play: playbackStart(m),
      end:
        m.endSeconds && m.endSeconds > at && m.endSeconds <= duration
          ? m.endSeconds
          : null,
      title: textSafe(m.title, 80) ? m.title : '',
      detail: textSafe(m.description, 200) ? m.description : '',
      categories: cats.filter((c) => momentCategories.includes(c)),
      importance: scoreOf(m),
      game: gameAt(at),
      // Only the closed-vocabulary subject supplied by the story writer.
      // Free-form overrides must not retain the prior automatic subject.
      subject:
        m[STORY] && !m[STORY].titleEdited && !m[STORY].descriptionEdited
          ? m.topic
          : undefined,
      // The search index has its own stable vocabulary. Never infer subject
      // coverage from a display string or a confidence score.
      wording: (
        m[STORY]
          ? ['exchange', 'chat', 'speech'].includes(m[STORY].kind) ||
            m[STORY].titleEdited ||
            m[STORY].descriptionEdited
          : m.topic || (m.wording === 'editor' && m.description)
      )
        ? 'topic/' + (m.wording ?? 'signals')
        : m.wording,
    });
  }
  // Keep old supplements usable for scene metadata. A new text index
  // requires a comparison with the matching, verified comment export.
  const speech =
    supplement?.recognition.readoutCheck === 'bigrams-2'
      ? supplement.segments
      : [];
  for (const s of searchableSegments(speech)) {
    const parent = moments.find(
      (m) => s.center === m.timestampSeconds || s.center === m.probeCenter,
    );
    const cats = parent?.categories ?? [];
    docs.push({
      kind: 'speech',
      at: s.start,
      play: Math.max(0, Math.floor(s.start) - 3),
      end: s.end,
      title: '',
      detail: s.text,
      categories: [...new Set<MomentCategory>(['talk', ...cats])],
      importance: parent ? scoreOf(parent) : 0,
      game: gameAt(s.start),
      wording: SPEECH_INDEX_VERSION,
    });
  }
  // Keep the ordinary index on a wording failure, but never mark the failed
  // pass as current. The worker can retry without republishing the archive.
  const written =
    !supportsStories(base) ||
    moments.every((m) => m[STORY]?.version === STORY_VERSION);
  return { docs, written };
}

// Do not let FTS damage prevent core index writes or a successful publication.
function updateFts(db: DatabaseSync, work: () => void) {
  if (control(db, 'fts') !== 'ready') return;
  try {
    work();
  } catch {
    setControl(db, 'fts', 'repair');
  }
}
export function rebuildFts(db: DatabaseSync) {
  try {
    atomic(db, () => {
      db.exec(`DROP TABLE IF EXISTS archive_fts;
        CREATE VIRTUAL TABLE archive_fts USING fts5(body,tokenize='trigram');
        INSERT INTO archive_fts(rowid,body) SELECT id,body FROM search_docs;
        INSERT INTO archive_fts(archive_fts) VALUES('integrity-check');`);
      setControl(db, 'fts', 'ready');
    });
    return true;
  } catch {
    setControl(db, 'fts', 'fallback');
    return false;
  }
}

export function maintainFts(db: DatabaseSync) {
  if (control(db, 'fts') === 'fallback' || ftsHealthy(db)) return;
  rebuildFts(db);
}

export function rewriteDocs(db: DatabaseSync, base: HighlightAnalysis) {
  const id = base.vodId;
  const meta = db
    .prepare(
      'SELECT title,createdAt,durationSeconds FROM archives WHERE vodId=?',
    )
    .get(id);
  if (!meta) throw new Error('Missing archive metadata');
  const title = String(meta.title),
    duration = Number(meta.durationSeconds);
  const day = dateInJapan(String(meta.createdAt));
  const { docs, written } = entries(db, base, duration);
  updateFts(db, () =>
    db
      .prepare(
        'DELETE FROM archive_fts WHERE rowid IN (SELECT id FROM search_docs WHERE vodId=?)',
      )
      .run(id),
  );
  db.prepare('DELETE FROM search_docs WHERE vodId=?').run(id);
  const add =
    db.prepare(`INSERT INTO search_docs(vodId,kind,at,play,stop,categories,importance,game,gameKey,title,detail,wording,body,contentKey)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const subjects: Record<string, string> = {};
  for (const d of docs) {
    if (d.kind === 'moment' && d.subject) {
      const revision = sceneVersion(
        d.at,
        d.play,
        d.end ?? null,
        d.title,
        d.detail,
        d.importance,
        '|' + d.categories.join('|') + '|',
      );
      subjects[revision] = d.subject;
    }
    const gameKey = normalizeText(d.game);
    const content = [
      d.title,
      d.detail,
      ...(d.kind === 'speech'
        ? []
        : d.categories.map((c) => CATEGORY_WORDS[c])),
      ...(d.kind === 'chapter' ? [d.game] : []),
    ]
      .map(normalizeText)
      .join('\n');
    const body = [
      normalizeText(title),
      normalizeText(day),
      gameKey,
      content,
    ].join('\n');
    add.run(
      id,
      d.kind,
      d.at,
      d.play,
      d.end ?? null,
      '|' + d.categories.join('|') + '|',
      d.importance,
      d.game,
      gameKey,
      d.title,
      d.detail,
      d.wording ?? null,
      body,
      content,
    );
  }
  updateFts(db, () =>
    db
      .prepare(
        'INSERT INTO archive_fts(rowid,body) SELECT id,body FROM search_docs WHERE vodId=?',
      )
      .run(id),
  );
  db.prepare(
    `INSERT OR REPLACE INTO catalog(vodId,snapshot,title,duration,indexedAt,documentCount) VALUES(?,?,?,?,?,?)`,
  ).run(id, snapshotKey(base), title, duration, Date.now(), docs.length);
  // Same transaction as the index and editorial updates. A pre-existing
  // index can omit the optional map until its normal summary-only refresh.
  if (Object.keys(subjects).length)
    setControl(db, 'sceneTopics1:' + id, JSON.stringify(subjects));
  else
    db.prepare('DELETE FROM controls WHERE name=?').run('sceneTopics1:' + id);
  setControl(db, 'storyVersion:' + id, written ? STORY_VERSION : 'pending');
}

export function indexPublished(
  db: DatabaseSync,
  analysis: HighlightAnalysis,
  context?: ChatContext,
) {
  const data = compactBase(analysis);
  const id = data.vodId;
  const meta = record(analysis.analysis) ? analysis.analysis : {};
  if (
    meta.schemaVersion !== undefined ||
    String(meta.algorithmVersion).startsWith('2.')
  )
    validatePreparedAnalysis(analysis, analysis.durationSeconds);
  const snapshot = snapshotKey(data);
  const now = Date.now();
  const version = originalVersion(data);
  const sources = record(meta.sources) ? meta.sources : {};
  const partial = Object.values(sources).some(
    (value) => record(value) && value.status === 'missing',
  );
  atomic(db, () => {
    const previous = db
      .prepare('SELECT snapshot FROM catalog WHERE vodId=?')
      .get(id);
    if (previous && previous.snapshot !== snapshot) {
      // A replacement may have exactly the same length. Attempts and model
      // metrics belong to the publication they describe, not to the VOD id.
      const current = getSupplement(db, data);
      db.prepare(
        `UPDATE archives SET completedAt=?,metrics=NULL,advanced=?,advancedMetrics=?,
          advancedAttempts=0,advancedRetryAt=0,advancedError=NULL WHERE vodId=?`,
      ).run(
        now,
        current ? supplementStatus(current) : null,
        current ? JSON.stringify(current.recognition) : null,
        id,
      );
    }
    db.prepare(
      'INSERT OR REPLACE INTO snapshots(vodId,snapshot,version,savedAt,payload) VALUES(?,?,?,?,?)',
    ).run(id, snapshot, version, now, JSON.stringify(data));
    // Keep verified frame times local to this publication. A new result
    // without a manifest must never inherit a thumbnail from the old one.
    const frames = publishedThumbnails(analysis);
    if (frames?.size)
      setControl(db, 'sceneImages:' + id, ',' + [...frames].join(',') + ',');
    else
      db.prepare('DELETE FROM controls WHERE name=?').run('sceneImages:' + id);
    storeChatContext(db, data, context);
    db.prepare('DELETE FROM controls WHERE name=?').run('storyRetry:' + id);
    rewriteDocs(db, data);
    db.prepare(
      'UPDATE archives SET completedAt=COALESCE(completedAt,?),version=?,partial=? WHERE vodId=?',
    ).run(now, version, Number(partial), id);
    db.prepare(
      `DELETE FROM snapshots WHERE vodId=? AND snapshot<>? AND snapshot NOT IN
      (SELECT snapshot FROM snapshots WHERE vodId=? AND snapshot<>? ORDER BY savedAt DESC,rowid DESC LIMIT 2)`,
    ).run(id, snapshot, id, snapshot);
    db.prepare('DELETE FROM controls WHERE name=?').run('indexError:' + id);
  });
}

export function attemptIndex(
  db: DatabaseSync,
  analysis: HighlightAnalysis,
  context?: ChatContext,
) {
  try {
    indexPublished(db, analysis, context);
  } catch {
    setControl(db, 'indexError:' + analysis.vodId, '1');
  }
}
export function needsCatalog(db: DatabaseSync, id: string) {
  const missing = Boolean(
    db
      .prepare(
        `SELECT a.vodId FROM archives a LEFT JOIN catalog c ON a.vodId=c.vodId
    WHERE a.vodId=? AND (a.completedAt IS NULL OR c.vodId IS NULL OR a.title<>c.title OR a.durationSeconds<>c.duration
      OR NOT EXISTS(SELECT 1 FROM snapshots s WHERE s.vodId=c.vodId AND s.snapshot=c.snapshot)
      OR c.documentCount<>(SELECT count(*) FROM search_docs d WHERE d.vodId=a.vodId)
      OR EXISTS(SELECT 1 FROM search_docs d WHERE d.vodId=a.vodId AND d.kind='speech' AND d.wording IS NOT ?)
      OR EXISTS(SELECT 1 FROM controls WHERE name='indexError:'||a.vodId))`,
      )
      .get(id, SPEECH_INDEX_VERSION),
  );
  if (missing) return true;
  try {
    return !readCatalog(db, id);
  } catch {
    return true;
  }
}
