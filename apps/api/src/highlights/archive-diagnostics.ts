import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ConfigService } from '@nestjs/config';
import { control, verificationSchedule, workerRoot } from './archive-database';
import { advancedEnabled } from './archive-advanced';
import { record } from './archive-projection';
import { validateHighlightAnalysis } from './highlight-analysis.validation';
import { validatePreparedAnalysis } from './highlight-worker.validation';
import { comparison } from './archive-reviews';

// Never send worker logs, arbitrary JSON fields, local paths or signed URLs.
function numeric(source: unknown, keys: string[]) {
  const out: Record<string, number> = {};
  if (record(source))
    for (const k of keys) {
      const value = source[k];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        out[k] = value;
    }
  return out;
}
function data(source: unknown) {
  try {
    return typeof source === 'string' ? (JSON.parse(source) as unknown) : null;
  } catch {
    return null;
  }
}
async function read(
  root: string,
  dirs: string[],
  name: string,
  minTime: number,
  maxSize = 131072,
) {
  try {
    let current = root;
    for (const dir of dirs) {
      current = join(current, dir);
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    }
    const file = join(current, name);
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maxSize ||
      stat.mtimeMs < minTime - 20
    )
      return null;
    const value = data(await readFile(file, 'utf8'));
    return record(value) ? value : null;
  } catch {
    return null;
  }
}
export async function previewResult(
  root: string,
  id: string,
  when: number,
  expected: number,
  fingerprint: string | undefined,
) {
  if (!fingerprint || !when || !/^\d{1,20}$/.test(id)) return null;
  const value = await read(
    root,
    ['preview-v2'],
    id + '.json',
    when,
    5 * 1024 * 1024,
  );
  if (
    !value ||
    createHash('sha256').update(JSON.stringify(value)).digest('hex') !==
      fingerprint
  )
    return null;
  try {
    const sample = validateHighlightAnalysis(value, 'preview', id);
    validatePreparedAnalysis(sample, expected);
    return comparison(sample);
  } catch {
    return null;
  }
}

async function progress(
  root: string,
  id: string,
  stage: string,
  started: number,
) {
  if (!/^\d{1,20}$/.test(id)) return null;
  const dirs = ['cache-v2', id];
  if (stage === 'advanced') {
    const status = await read(root, dirs, 'asr-progress.json', started);
    return numeric(status, [
      'completed',
      'failed',
      'selected',
      'selectedSeconds',
      'cacheHits',
      'recognizedSeconds',
    ]);
  }
  if (!['preparing', 'finalizing', 'preview'].includes(stage)) return null;
  const basic = await read(
    root,
    dirs,
    stage === 'preview' ? 'preview-progress.json' : 'progress.json',
    started,
  );
  if (
    !basic ||
    basic.vodId !== id ||
    !['acquiring', 'analyzing', 'analyzed', 'failed'].includes(
      String(basic.stage),
    )
  )
    return null;
  const checkpoint =
    basic.stage === 'acquiring'
      ? await read(root, dirs, 'audio.partial.progress.json', started)
      : null;
  const identity = checkpoint?.identity;
  return {
    stage: basic.stage,
    ...(record(identity) &&
    identity.vodId === id &&
    identity.durationSeconds === basic.durationSeconds
      ? numeric(checkpoint, ['seconds', 'segments', 'tsBytes'])
      : {}),
    durationSeconds: basic.durationSeconds,
  };
}

type SqlRow = ReturnType<ReturnType<DatabaseSync['prepare']>['all']>[number];
function formatArchive(row: SqlRow) {
  const { metrics, advancedMetrics, pendingIndex, ...archive } = row;
  return {
    ...archive,
    indexError: Number(pendingIndex != null),
    verificationAt: verificationSchedule(pendingIndex)?.after ?? null,
    metrics: numeric(data(metrics), [
      'prepareMs',
      'thumbnailsMs',
      'finalizeMs',
      'totalMs',
      'audioBytes',
      'chatFileBytes',
      'thumbnailBytes',
    ]),
    advancedMetrics: numeric(data(advancedMetrics), [
      'accepted',
      'completed',
      'selected',
      'cacheHits',
      'selectedSeconds',
      'recognizedSeconds',
      'seconds',
    ]),
  };
}

export function advancedConfigured(config: ConfigService) {
  return (
    config.get<string>('HIGHLIGHT_ADVANCED_ALLOWED') === 'true' &&
    Boolean(
      config.get<string>('HIGHLIGHT_ASR_CLI') &&
      config.get<string>('HIGHLIGHT_ASR_MODEL') &&
      /^[a-f0-9]{64}$/.test(
        config.get<string>('HIGHLIGHT_ASR_MODEL_SHA256') ?? '',
      ),
    )
  );
}
const maintenanceCodes = [
  'capacity',
  'archives_unreadable',
  'heartbeat_lost',
  'scheduler_overdue',
  'repeated_failures',
  'advanced_overdue',
  'advanced_blocked',
  'index_pending',
  'manual_review',
  'backup_unavailable',
  'backup_overdue',
  'analytics_unreadable',
  'retention_overdue',
  'memory_pressure',
  'audio_overdue',
  'archive_blocked',
];
async function maintenance(root: string, now: number, config: ConfigService) {
  const source = await read(root, ['ops-v1'], 'health.json', 0, 8192);
  if (!source && config.get<string>('HIGHLIGHT_MONITORING') !== 'true')
    return null;
  const times = numeric(source, [
    'checkedAt',
    'backupAt',
    'backupBytes',
    'freeBytes',
    'analyticsBytes',
  ]);
  function time(t: number | undefined) {
    return t && Number.isSafeInteger(t) && t <= now + 60000 ? t : null;
  }
  const checkedAt = time(times.checkedAt);
  const valid =
    source?.version === 1 && Array.isArray(source.issues) && !!checkedAt;
  return {
    stale: !valid || !checkedAt || now - checkedAt > 20 * 60000,
    checkedAt: valid ? checkedAt : null,
    backupAt: valid ? time(times.backupAt) : null,
    backupBytes: valid ? (times.backupBytes ?? null) : null,
    analyticsBytes: valid ? (times.analyticsBytes ?? null) : null,
    freeBytes: valid ? (times.freeBytes ?? null) : null,
    issues:
      valid && Array.isArray(source?.issues)
        ? maintenanceCodes.filter((key) =>
            (source.issues as unknown[]).includes(key),
          )
        : [],
  };
}
export async function overview(db: DatabaseSync, config: ConfigService) {
  const root = workerRoot(config);
  const now = Date.now();
  const last =
    db
      .prepare(
        "SELECT * FROM runs WHERE kind='scheduled' ORDER BY id DESC LIMIT 1",
      )
      .get() ?? null;
  const success = db.prepare(
    `SELECT max(finishedAt) at FROM runs WHERE kind=? AND stage='done' AND failed=0 AND error IS NULL`,
  );
  const runs = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 20').all();
  const current = runs.find((run) => run.finishedAt === null) ?? null;
  const beat = current
    ? await lstat(join(root, '.worker.lock')).catch(() => null)
    : null;
  const heartbeat = beat?.isFile() ? Math.floor(beat.mtimeMs) : null;
  const recent = heartbeat !== null && now - heartbeat < 150000;
  const active =
    current && recent
      ? await progress(
          root,
          String(current.vodId),
          String(current.stage),
          Number(current.startedAt),
        )
      : null;
  const counts = db
    .prepare(
      `SELECT
 COUNT(*) FILTER(WHERE available=1 AND live=0 AND completedAt IS NOT NULL) done,
 COUNT(*) FILTER(WHERE available=1 AND live=0 AND (completedAt IS NULL OR request IS NOT NULL)
   AND COALESCE(j.stage,'') NOT IN ('blocked','preparing','finalizing') AND COALESCE(previewError,'')<>'running') waiting,
 COUNT(*) FILTER(WHERE available=1 AND (j.stage IN ('failed','blocked') OR advanced IN ('failed','blocked') OR (previewError IS NOT NULL AND previewError<>'running'))) failed,
 COUNT(*) FILTER(WHERE available=1 AND live=1) live,
 COUNT(*) FILTER(WHERE available=0) expired
 FROM archives a LEFT JOIN jobs j USING(vodId)`,
    )
    .get();
  const rows = db
    .prepare(
      `SELECT a.*,j.stage,j.attempts,j.updatedAt,j.retryAt,c.indexedAt,
 (SELECT value FROM controls WHERE name='indexError:'||a.vodId) pendingIndex
 FROM archives a LEFT JOIN jobs j ON j.vodId=a.vodId LEFT JOIN catalog c ON c.vodId=a.vodId
 WHERE a.available=1 ORDER BY a.live,a.priority DESC,a.createdAt DESC`,
    )
    .all();
  return {
    now,
    last,
    lastSuccess: Number(success.get('scheduled')?.at) || null,
    lastAdvancedSuccess: Number(success.get('advanced')?.at) || null,
    maintenance: await maintenance(root, now, config),
    runs,
    current,
    heartbeat,
    recent,
    progress: active,
    counts: { ...counts, running: current && recent && current.vodId ? 1 : 0 },
    paused: control(db, 'paused') === '1',
    pruneRequested: control(db, 'prune') === '1',
    fts: control(db, 'fts') ?? 'fallback',
    speechSearch: config.get<string>('HIGHLIGHT_SPEECH_SEARCH') === 'true',
    advancedAllowed: advancedConfigured(config),
    advanced: advancedEnabled(db, config),
    twitchRetryAt: Number(control(db, 'twitchRetryAt')) || null,
    lastSync: Number(control(db, 'lastSync')) || null,
    archives: rows.map(formatArchive),
  };
}
