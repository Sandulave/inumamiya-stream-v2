import type { DatabaseSync } from 'node:sqlite';
import {
  effectiveResult,
  readCatalog,
  rewriteDocs,
  snapshotKey,
} from './archive-catalog';
import {
  cachedChatContext,
  getChatContext,
  previousAnalysis,
  storeChatContext,
  type ChatContext,
} from './archive-chat-cues';
import { atomic, control, setControl } from './archive-database';
import { supportsStories, STORY_VERSION } from './archive-story';
import { STORY, type HighlightAnalysis } from './highlight-analysis.types';
import { validateHighlightAnalysis } from './highlight-analysis.validation';
import { validatePreparedAnalysis } from './highlight-worker.validation';

const eligible = ` FROM catalog c JOIN archives a USING(vodId)
 WHERE a.available=1 AND a.ready=1 AND a.live=0 AND a.completedAt IS NOT NULL
 AND a.request IS NULL AND a.failure IS NULL AND a.advanced IS NOT 'running'
 AND a.durationSeconds=c.duration AND c.title=a.title
 AND NOT EXISTS (SELECT 1 FROM controls WHERE name='indexError:'||a.vodId)
 AND NOT EXISTS (SELECT 1 FROM jobs WHERE vodId=a.vodId AND stage NOT IN ('published','verified'))`;

function published(db: DatabaseSync, id: string) {
  if (
    !/^\d{1,20}$/.test(id) ||
    !db.prepare('SELECT c.snapshot' + eligible + ' AND c.vodId=?').get(id)
  )
    return;
  return readCatalog(db, id) ?? undefined;
}

// Older compact snapshots intentionally omit download receipts. A cached
// local analysis may supply them only when every cut still matches. Do not
// read the remote store, or run the analyser, to fill an optional gap.
async function localCues(root: string, base: HighlightAnalysis) {
  try {
    const source = await previousAnalysis(root, base);
    if (!source) return;
    const current = validateHighlightAnalysis(
      source,
      'local result',
      base.vodId,
    );
    validatePreparedAnalysis(current, base.durationSeconds);
    if (
      snapshotKey({ ...current, chapters: base.chapters }) !== snapshotKey(base)
    )
      return;
    return await cachedChatContext(root, current);
  } catch {
    return;
  }
}

export function storyReport(db: DatabaseSync, id: string) {
  const base = published(db, id);
  if (!base || !supportsStories(base)) return;
  const { moments, edits } = effectiveResult(db, base);
  const counts = { exchange: 0, speech: 0, chat: 0, reaction: 0, sound: 0 };
  for (const m of moments) {
    const story = m[STORY];
    if (!story) throw new Error('Optional presentation unavailable');
    counts[story.kind]++;
  }
  return {
    vodId: id,
    snapshot: snapshotKey(base),
    version: STORY_VERSION,
    current: control(db, 'storyVersion:' + id) === STORY_VERSION,
    cues: !!getChatContext(db, base),
    edits: edits.size,
    counts,
  };
}

// Called under the existing worker lease, never from a viewer request.
// Reading files outside the write transaction keeps editor latency bounded.
// Recheck the publication and read the LATEST revisions inside the lock.
export async function refreshStoryIndex(
  db: DatabaseSync,
  root: string,
  id: string,
  expected: string,
) {
  if (control(db, 'paused') === '1') throw new Error('Worker paused');
  const before = published(db, id);
  if (!before || snapshotKey(before) !== expected)
    throw new Error('Archive changed');
  let context: ChatContext | undefined;
  if (supportsStories(before) && !getChatContext(db, before))
    context = await localCues(root, before);
  return atomic(db, () => {
    if (control(db, 'paused') === '1') throw new Error('Worker paused');
    const base = published(db, id);
    if (!base || snapshotKey(base) !== expected)
      throw new Error('Archive changed');
    if (!supportsStories(base)) {
      setControl(db, 'storyVersion:' + id, STORY_VERSION);
      return;
    }
    if (context) storeChatContext(db, base, context);
    rewriteDocs(db, base);
    db.prepare('DELETE FROM controls WHERE name=?').run('storyRetry:' + id);
    return storyReport(db, id);
  });
}

export async function maintainStoryIndex(db: DatabaseSync, root: string) {
  try {
    const todo = db
      .prepare(
        'SELECT c.vodId,c.snapshot' +
          eligible +
          ` AND NOT EXISTS (SELECT 1 FROM controls WHERE name='storyVersion:'||a.vodId AND value=?)
       AND NOT EXISTS (SELECT 1 FROM controls WHERE name='storyRetry:'||a.vodId
          AND CAST(value AS INTEGER) BETWEEN ? AND ?)
       ORDER BY a.createdAt DESC, a.vodId LIMIT 3`,
      )
      .all(STORY_VERSION, Date.now() + 1, Date.now() + 3_600_000);
    for (const row of todo) {
      if (control(db, 'paused') === '1') return;
      try {
        await refreshStoryIndex(
          db,
          root,
          String(row.vodId),
          String(row.snapshot),
        );
      } catch {
        // A few damaged or temporarily busy archives must not prevent the
        // remainder of the catalog from getting its update. Never change a
        // publication failure, manual request, or advanced retry counter.
        try {
          if (control(db, 'paused') === '1') return;
          setControl(
            db,
            'storyRetry:' + String(row.vodId),
            String(Date.now() + 30 * 60_000),
          );
        } catch {
          /* A busy DB will be retried on the next pass. */
        }
      }
    }
  } catch {
    /* A wording migration cannot hold up publication. */
  }
}
