import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { control } from './archive-database';
import { STORY_VERSION, supportsStories } from './archive-story';
import type { AcousticMetrics } from './archive-acoustics';
import type { RecognitionRuntime } from './archive-supplement';
import type { DatabaseSync } from 'node:sqlite';
import {
  record,
  inputAvailability,
  textSafe,
  finite,
} from './archive-projection';
import {
  effectiveResult,
  originalVersion,
  playbackStart,
  presentedScene,
  readCatalog,
  rewriteDocs,
  snapshotKey,
  type Correction,
} from './archive-catalog';
import {
  momentCategories,
  type MomentCandidate,
  type MomentCategory,
  type HighlightAnalysis,
} from './highlight-analysis.types';

export function invalid(): never {
  throw new BadRequestException('入力内容を確認してください。');
}
export function conflict(): never {
  throw new ConflictException(
    'データが変わりました。再読み込みして確認してください。',
  );
}
export function allowed(body: Record<string, unknown>, keys: string[]) {
  if (Object.keys(body).some((k) => !keys.includes(k))) invalid();
}
function seconds(value: unknown, duration: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > duration
  )
    return invalid();
  return value;
}
function category(value: unknown): MomentCategory {
  if (
    typeof value !== 'string' ||
    !momentCategories.includes(value as MomentCategory)
  )
    return invalid();
  return value as MomentCategory;
}
export function archiveRow(db: DatabaseSync, id: string) {
  const archive = db
    .prepare(
      'SELECT vodId,title,createdAt,durationSeconds,available,completedAt,live,ready,request,previewAt,previewError,version,advanced,failure FROM archives WHERE vodId=?',
    )
    .get(id);
  if (!archive) throw new NotFoundException('対象の配信がありません。');
  return archive;
}

type RecognitionInfo = {
  engine: string;
  modelSha256: string;
  selectionVersion?: string;
  runtime?: RecognitionRuntime;
  events?: AcousticMetrics;
  selectorVersion: string;
  selectedSeconds: number;
};

// Only return the fields that can be compared and scored. In particular,
// older files can contain filesystem paths or transfer metadata.
export function candidate(m: MomentCandidate) {
  return {
    timestampSeconds: m.timestampSeconds,
    playbackStartSeconds: playbackStart(m),
    ...presentedScene(m),
    audioScore: m.audioScore,
    chatScore: m.chatScore,
    importance: finite(m.importance),
    audioPeakTimestampSeconds: finite(m.audioPeakTimestampSeconds),
    chatPeakTimestampSeconds: finite(m.chatPeakTimestampSeconds),
    reactorCount: finite(m.reactorCount),
    reactionScore: finite(m.reactionScore),
    contentScore: m.contentScore === null ? null : finite(m.contentScore),
  };
}
export function comparison(
  base: HighlightAnalysis,
  moments = base.momentCandidates,
  version = originalVersion(base),
  recognition?: RecognitionInfo,
) {
  const meta = record(base.analysis) ? base.analysis : {};
  return {
    vodId: base.vodId,
    durationSeconds: base.durationSeconds,
    analysis: {
      algorithmVersion: version,
      inputs: inputAvailability(meta),
      ...(recognition ? { recognition } : {}),
      settingsSha256:
        typeof meta.settingsSha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(meta.settingsSha256)
          ? meta.settingsSha256
          : undefined,
      scoringVersion: textSafe(meta.scoringVersion, 64)
        ? meta.scoringVersion
        : undefined,
      wordingVersion: textSafe(meta.wordingVersion, 64)
        ? meta.wordingVersion
        : undefined,
    },
    momentCandidates: moments.map(candidate),
  };
}

export function currentResult(db: DatabaseSync, id: string) {
  const base = readCatalog(db, id);
  if (!base) return null;
  const { original, moments, supplement, edits } = effectiveResult(db, base);
  const snapshot = snapshotKey(base);
  const version =
    originalVersion(base) +
    (supplement ? ' + ' + supplement.version : '') +
    (supportsStories(base) ? ' + ' + STORY_VERSION : '');
  const recognition: RecognitionInfo | undefined = supplement
    ? {
        engine: supplement.recognition.engine,
        modelSha256: supplement.recognition.modelSha256,
        selectionVersion: supplement.recognition.selectionVersion,
        runtime: supplement.recognition.runtime,
        events: supplement.recognition.events,
        selectorVersion: supplement.selectorVersion,
        selectedSeconds: supplement.recognition.selectedSeconds,
      }
    : undefined;
  const revision = db
    .prepare('SELECT max(id) latest FROM revisions WHERE vodId=?')
    .get(id)?.latest;
  const key = createHash('sha256')
    .update(
      JSON.stringify([snapshot, revision, version, recognition, original]),
    )
    .digest('hex');
  return {
    base,
    original,
    moments,
    edits,
    snapshot,
    version,
    key,
    model: recognition?.modelSha256,
    recognition,
  };
}

const verdicts = [
  'good',
  'false_positive',
  'low',
  'early',
  'late',
  'end',
  'title',
  'category',
  'missed',
  'reviewed',
] as const;
type Verdict = (typeof verdicts)[number];
type Label = {
  verdict: Verdict;
  start: number;
  end: number;
  startConfirmed: boolean;
  endConfirmed: boolean;
  importance?: number;
  category?: MomentCategory;
  reason?: string;
};
type FeedbackRecord = {
  id: number;
  at: number;
  createdAt: number;
  snapshot: string;
  verdict: string;
  label: string;
};
function group(verdict: Verdict) {
  if (['good', 'false_positive', 'low', 'missed'].includes(verdict))
    return 'value';
  if (verdict === 'early' || verdict === 'late') return 'start';
  return verdict;
}
// Keep an append-only history. Repeated taps and changed judgments never
// count a scene twice. Timing and wording issues remain independent.
export function feedback(db: DatabaseSync, id: string) {
  const rows = db
    .prepare(
      'SELECT id,at,createdAt,snapshot,verdict,label FROM feedback WHERE vodId=? ORDER BY id DESC',
    )
    .all(id) as FeedbackRecord[];
  const seen = new Set<string>();
  const items: Array<
    Label & Pick<FeedbackRecord, 'id' | 'at' | 'createdAt' | 'snapshot'>
  > = [];
  for (const row of rows) {
    const label = JSON.parse(row.label) as Label;
    const k = String(row.at) + '/' + group(label.verdict);
    if (seen.has(k)) continue;
    seen.add(k);
    if (row.verdict !== 'withdrawn')
      items.push({
        id: row.id,
        at: row.at,
        createdAt: row.createdAt,
        snapshot: row.snapshot,
        ...label,
      });
  }
  return items;
}
export function labels(db: DatabaseSync, id: string) {
  const durationSeconds = Number(archiveRow(db, id).durationSeconds);
  const values = feedback(db, id);
  const active = values.filter((item) => item.end <= durationSeconds);
  const relatedKey = (item: (typeof active)[number]) =>
    item.snapshot + '/' + String(item.at);
  const byScene = new Map<string, typeof active>();
  for (const row of active) {
    if (
      !['early', 'late', 'end', 'category', 'good', 'missed'].includes(
        row.verdict,
      )
    )
      continue;
    const key = relatedKey(row);
    const group = byScene.get(key);
    if (group) group.push(row);
    else byScene.set(key, [row]);
  }
  const reviewedRanges = active
    .filter((row) => row.verdict === 'reviewed')
    .map(({ start, end }) => ({ start, end }))
    .sort((a, b) => a.start - b.start);
  let through = 0;
  for (const range of reviewedRanges) {
    if (range.start > through) break;
    through = Math.max(through, range.end);
  }
  return {
    vodId: id,
    durationSeconds,
    source: 'human' as const,
    complete: through >= durationSeconds,
    reviewedRanges,
    events: active
      .filter((row) => row.verdict !== 'reviewed')
      .map((row) => {
        if (row.verdict !== 'good' && row.verdict !== 'missed') return row;
        // Corrections are independent taps. Attach only explicit values from
        // this same analysis and timestamp, retaining the issue rows as well.
        const related = byScene.get(relatedKey(row)) ?? [];
        const start = related.find((other) => other.startConfirmed);
        const end = related.find((other) => other.endConfirmed);
        const corrected = related.find((other) => other.category);
        const merged = { ...row };
        if (start && start.start <= (end ?? row).end) {
          merged.start = start.start;
          merged.startConfirmed = true;
        }
        if (end && end.end > merged.start) {
          merged.end = end.end;
          merged.endConfirmed = true;
        }
        if (corrected) merged.category = corrected.category;
        return merged;
      }),
    outsideCurrentDuration: values.length - active.length,
  };
}

type Body = Record<string, unknown>;
export function review(db: DatabaseSync, id: string, input: Body) {
  allowed(input, [
    'action',
    'vodId',
    'key',
    'at',
    'verdict',
    'start',
    'end',
    'reason',
    'category',
    'importance',
    'confirmRange',
  ]);
  const duration = Number(archiveRow(db, id).durationSeconds);
  const result = currentResult(db, id);
  if (!result || result.key !== input.key) conflict();
  const verdict = input.verdict as Verdict;
  if (!verdicts.includes(verdict)) invalid();
  const added = verdict === 'missed' || verdict === 'reviewed';
  if (verdict === 'reviewed' && input.confirmRange !== true) invalid();
  if (added && (input.start == null || input.end == null)) invalid();
  const at = seconds(added ? input.start : input.at, duration);
  if (at >= duration) invalid();
  const moment = added
    ? undefined
    : result.moments.find((m) => m.timestampSeconds === at);
  if (!added && !moment) invalid();
  const start = seconds(
    input.start ?? (moment ? playbackStart(moment) : Math.max(0, at - 5)),
    duration,
  );
  const end = seconds(
    input.end ?? Math.min(duration, finite(moment?.endSeconds) ?? at + 5),
    duration,
  );
  if (start >= end || (!added && (start > at || end <= at))) invalid();
  const label: Label = {
    verdict,
    start,
    end,
    startConfirmed: input.start != null,
    endConfirmed: input.end != null,
  };
  if (input.importance !== undefined) {
    if (
      typeof input.importance !== 'number' ||
      !Number.isInteger(input.importance) ||
      input.importance < 1 ||
      input.importance > 5
    )
      invalid();
    label.importance = input.importance;
  }
  if (input.category !== undefined) label.category = category(input.category);
  if (input.reason !== undefined) {
    if (!textSafe(input.reason, 120)) invalid();
    label.reason = input.reason.trim();
  }
  const raw = result.original.find((m) => m.timestampSeconds === at);
  const original = moment
    ? JSON.stringify({
        raw,
        shown: moment,
        key: result.key,
        version: result.version,
        model: result.model,
        recognition: result.recognition,
      })
    : null;
  db.prepare(
    'INSERT INTO feedback(vodId,snapshot,at,createdAt,verdict,original,label) VALUES(?,?,?,?,?,?,?)',
  ).run(
    id,
    result.snapshot,
    at,
    Date.now(),
    verdict,
    original,
    JSON.stringify(label),
  );
}
export function withdraw(db: DatabaseSync, id: string, input: Body) {
  allowed(input, ['action', 'vodId', 'feedbackId']);
  if (
    typeof input.feedbackId !== 'number' ||
    !Number.isSafeInteger(input.feedbackId)
  )
    invalid();
  if (!feedback(db, id).some((f) => f.id === input.feedbackId)) conflict();
  db.prepare(
    `INSERT INTO feedback(vodId,snapshot,at,createdAt,verdict,original,label)
 SELECT vodId,snapshot,at,?,'withdrawn',original,label FROM feedback WHERE vodId=? AND id=?`,
  ).run(Date.now(), id, input.feedbackId);
}

function correction(value: unknown, at: number, duration: number) {
  if (!record(value) || !Object.keys(value).length) invalid();
  allowed(value, [
    'title',
    'description',
    'category',
    'playbackStartSeconds',
    'endSeconds',
  ]);
  const edit: Correction = {};
  for (const field of ['title', 'description'] as const) {
    const text = value[field];
    if (text === undefined) continue;
    if (!textSafe(text, field === 'title' ? 80 : 200)) invalid();
    edit[field] = text.trim();
  }
  if (value.category !== undefined) edit.category = category(value.category);
  if (value.playbackStartSeconds !== undefined)
    edit.playbackStartSeconds = seconds(value.playbackStartSeconds, at);
  if (value.endSeconds !== undefined) {
    edit.endSeconds = seconds(value.endSeconds, duration);
    if (edit.endSeconds <= at) invalid();
  }
  return edit;
}
export function editScene(db: DatabaseSync, id: string, input: Body) {
  allowed(input, ['action', 'vodId', 'at', 'key', 'changes', 'confirmPublish']);
  if (input.confirmPublish !== true) invalid();
  if (control(db, 'indexError:' + id)) conflict();
  const archive = archiveRow(db, id);
  const result = currentResult(db, id);
  if (
    !result ||
    result.key !== input.key ||
    !archive.available ||
    archive.live ||
    !archive.completedAt ||
    !finite(result.base.durationSeconds) ||
    Math.abs(
      Number(archive.durationSeconds) - Number(result.base.durationSeconds),
    ) > 1.1
  )
    conflict();
  const duration = Math.min(
    Number(archive.durationSeconds),
    Number(result.base.durationSeconds),
  );
  const at = seconds(input.at, duration);
  if (at >= duration) invalid();
  const undo = input.action === 'undo';
  const raw = result.original.find((m) => m.timestampSeconds === at);
  const shown = result.moments.find((m) => m.timestampSeconds === at);
  if (undo ? !result.edits.has(at) : !raw) conflict();
  if (undo && input.changes !== undefined) invalid();
  const changes = undo ? null : correction(input.changes, at, duration);
  if (changes) {
    const play = changes.playbackStartSeconds;
    const end = changes.endSeconds;
    for (const neighbor of result.moments) {
      if (
        neighbor.timestampSeconds < at &&
        play !== undefined &&
        (neighbor.endSeconds != null
          ? Math.floor(play) < neighbor.endSeconds
          : Math.floor(play) <= neighbor.timestampSeconds)
      )
        invalid();
      if (
        neighbor.timestampSeconds > at &&
        end !== undefined &&
        end > playbackStart(neighbor)
      )
        invalid();
    }
  }
  db.prepare(
    'INSERT INTO revisions(vodId,snapshot,at,createdAt,original,changes) VALUES(?,?,?,?,?,?)',
  ).run(
    id,
    result.snapshot,
    at,
    Date.now(),
    JSON.stringify({
      raw,
      shown,
      prior: result.edits.get(at),
      key: result.key,
      version: result.version,
    }),
    changes ? JSON.stringify(changes) : null,
  );
  rewriteDocs(db, result.base);
}
