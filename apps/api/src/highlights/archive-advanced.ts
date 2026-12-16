import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import type { ConfigService } from '@nestjs/config';
import type { TwitchService } from '../twitch/twitch.service';
import {
  atomic,
  control,
  failureCode,
  parseTwitchDuration,
  setControl,
} from './archive-database';
import type { ArchiveMonitor } from './archive-monitor';
import type { HighlightWorkerSummary } from './highlight-worker.service';
import type { HighlightStorageService } from './highlight-storage.service';
import {
  readRunReport,
  runPipeline,
  type PipelinePaths,
} from './highlight-pipeline';
import { baseId } from './archive-projection';
import { attemptIndex, readCatalog, snapshotKey } from './archive-catalog';
import {
  getSupplement,
  supplementStatus,
  validateSupplement,
} from './archive-supplement';
export { getSupplement, validateSupplement } from './archive-supplement';
import { validatePreparedAnalysis } from './highlight-worker.validation';

export function advancedEnabled(db: DatabaseSync, config: ConfigService) {
  return (
    config.get<string>('HIGHLIGHT_ADVANCED_ALLOWED') === 'true' &&
    (control(db, 'advanced') ?? '0') === '1'
  );
}

// The next inventory will verify the replacement and refresh its ETag.
// Never index the old base again, even if an ASR process finished cleanly.
function changedPublication(db: DatabaseSync, id: string, attempts: number) {
  atomic(db, () => {
    setControl(db, 'indexError:' + id, '1');
    db.prepare(
      "UPDATE archives SET advanced='pending',advancedAttempts=?,advancedRetryAt=0,advancedError=NULL WHERE vodId=?",
    ).run(attempts, id);
  });
}

// Before basic and optional metrics were separated, a same-input refresh
// could clear 'complete' without removing its already validated result.
// Recover only that unassigned state, never an explicit pending retry.
function recoverCompleted(db: DatabaseSync, id: string, model: string) {
  if (!db.prepare('SELECT 1 FROM enhancements WHERE vodId=? LIMIT 1').get(id))
    return false;
  let base: ReturnType<typeof readCatalog>;
  try {
    base = readCatalog(db, id);
  } catch {
    // Wait for a regular, verified inventory pass to repair the catalog.
    setControl(db, 'indexError:' + id, '1');
    return true;
  }
  const saved = base && getSupplement(db, base);
  if (!saved || saved.recognition.modelSha256 !== model) return false;
  db.prepare(
    `UPDATE archives SET advanced=?,advancedMetrics=?,advancedAttempts=0,
    advancedRetryAt=0,advancedError=NULL WHERE vodId=? AND advanced IS NULL`,
  ).run(supplementStatus(saved), JSON.stringify(saved.recognition), id);
  return true;
}

export async function runAdvanced(
  config: ConfigService,
  paths: PipelinePaths & { analyzerOutputDir: string },
  db: DatabaseSync,
  monitor: ArchiveMonitor,
  storage: HighlightStorageService,
  twitch: TwitchService,
  summary: HighlightWorkerSummary,
) {
  if (!advancedEnabled(db, config)) return { ...summary, waiting: 'disabled' };
  const model = config.get<string>('HIGHLIGHT_ASR_MODEL_SHA256');
  if (
    !model ||
    !/^[a-f0-9]{64}$/.test(model) ||
    !config.get<string>('HIGHLIGHT_ASR_CLI') ||
    !config.get<string>('HIGHLIGHT_ASR_MODEL')
  )
    throw new Error('Invalid local ASR configuration');
  const now = Date.now();
  const synced = Number(control(db, 'lastSync') ?? 0);
  if (!synced || now - synced > 30 * 60_000)
    return { ...summary, waiting: 'sync' };
  // Unprocessed basic releases take precedence over ASR. Jobs waiting for
  // cooldown or operator intervention do not occupy the lease indefinitely.
  if (
    db
      .prepare(
        `SELECT a.vodId FROM archives a LEFT JOIN jobs j ON a.vodId=j.vodId
      WHERE a.available=1 AND a.ready=1 AND (a.request IS NOT NULL OR a.completedAt IS NULL)
      AND (j.stage IS NULL OR (j.stage<>'blocked' AND j.retryAt<=?)) LIMIT 1`,
      )
      .get(now)
  ) {
    return { ...summary, waiting: 'basic_pending' };
  }
  const rows = db
    .prepare(
      `SELECT vodId,durationSeconds,advancedAttempts,advanced FROM archives
       WHERE available=1 AND ready=1 AND live=0 AND completedAt IS NOT NULL AND version LIKE '2.%'
       AND version<>'2.0.0' AND COALESCE(advanced,'pending') IN ('pending','failed')
       AND NOT EXISTS(SELECT 1 FROM controls WHERE name='indexError:'||archives.vodId)
       AND advancedRetryAt<=? AND advancedAttempts<3 ORDER BY priority DESC, completedAt DESC LIMIT 50`,
    )
    .all(now);
  if (!rows.length) return summary;
  for (const row of rows) {
    const id = String(row.vodId);
    if (!/^\d{1,20}$/.test(id)) throw new Error('Invalid advanced VOD');
    if (row.advanced === null && recoverCompleted(db, id, model)) continue;
    const directory = join(paths.tempRoot, 'cache-v2', id);
    const result = join(directory, 'result', 'enhancement.json');
    if (
      !(
        await lstat(join(directory, 'audio.receipt.json')).catch(() => null)
      )?.isFile()
    ) {
      db.prepare(
        "UPDATE archives SET advanced='skipped',advancedError='no_audio_cache' WHERE vodId=?",
      ).run(id);
      continue;
    }
    summary.target = 1;
    const attempt = Number(row.advancedAttempts) + 1;
    const runId = randomBytes(16).toString('hex');
    monitor.stage('advanced', id);
    db.prepare(
      "UPDATE archives SET advanced='running',advancedAttempts=?,advancedError=NULL WHERE vodId=?",
    ).run(attempt, id);
    try {
      const videos = await twitch.getAllArchiveVideosByLogin('inumamiya');
      summary.twitchArchives = videos.length;
      const video = videos.find((v) => v.id === id);
      if (!video || parseTwitchDuration(video.duration) !== row.durationSeconds)
        throw new Error('Twitch archive metadata changed');
      const base = await storage.getAnalysis(id, paths.analyzerOutputDir);
      const expectedId = base && baseId(base);
      const catalog = db
        .prepare('SELECT snapshot FROM catalog WHERE vodId=?')
        .get(id);
      if (
        !base ||
        !expectedId ||
        base.vodId !== id ||
        (catalog && catalog.snapshot !== snapshotKey(base))
      ) {
        changedPublication(db, id, attempt - 1);
        return { ...summary, waiting: 'publication_changed' };
      }
      validatePreparedAnalysis(base, Number(row.durationSeconds));
      await runPipeline(config, paths, 'advanced', [
        '--offline',
        '--expected-base-id',
        expectedId,
        '--run-id',
        runId,
        '--vod-id',
        id,
        '--duration-seconds',
        String(row.durationSeconds),
      ]);
      paths.signal?.throwIfAborted();
      const output = await readRunReport(result, runId, 2 * 1024 * 1024);
      if (!output) throw new Error('Invalid or stale ASR output');
      const data = validateSupplement(output, base, model);
      if (
        data.recognition.events &&
        !config.get<string>('HIGHLIGHT_EVENT_MODEL')
      )
        throw new Error('Unrequested audio classification');
      if (!advancedEnabled(db, config) || monitor.paused())
        throw new Error('Worker interrupted');
      if (!(await twitch.confirmArchive(video)))
        throw new Error('Twitch archive metadata changed');
      paths.signal?.throwIfAborted();
      const current = await storage.getAnalysis(id, paths.analyzerOutputDir);
      if (
        !current ||
        baseId(current) !== expectedId ||
        snapshotKey(current) !== snapshotKey(base)
      ) {
        changedPublication(db, id, attempt - 1);
        return { ...summary, waiting: 'publication_changed' };
      }
      validatePreparedAnalysis(current, Number(row.durationSeconds));
      paths.signal?.throwIfAborted();
      if (!advancedEnabled(db, config) || monitor.paused())
        throw new Error('Worker interrupted');
      // No R2 writes. A separate keyed supplement cannot replace published
      // JSON or leak into a changed VOD, rollback, preview or user edit.
      atomic(db, () => {
        // A crash before attemptIndex is repaired by the next inventory pass.
        setControl(db, 'indexError:' + id, '1');
        db.prepare('INSERT OR REPLACE INTO enhancements VALUES (?,?,?,?)').run(
          id,
          data.baseId,
          Date.now(),
          JSON.stringify(data),
        );
        db.prepare(
          'UPDATE archives SET advanced=?,advancedMetrics=?,advancedRetryAt=0,advancedError=NULL WHERE vodId=?',
        ).run(supplementStatus(data), JSON.stringify(data.recognition), id);
      });
      attemptIndex(db, base);
      summary.succeeded++;
    } catch (error) {
      const code = failureCode(error);
      if (
        monitor.paused() ||
        !advancedEnabled(db, config) ||
        code === 'cache_busy'
      ) {
        db.prepare(
          "UPDATE archives SET advanced='pending',advancedAttempts=?,advancedRetryAt=0,advancedError=NULL WHERE vodId=?",
        ).run(attempt - 1, id);
        return {
          ...summary,
          waiting: monitor.paused()
            ? 'paused'
            : code === 'cache_busy'
              ? 'cache_busy'
              : 'disabled',
        };
      }
      if (code === 'stale_base') {
        db.prepare(
          "UPDATE archives SET advanced='skipped',advancedAttempts=?,advancedError=?,advancedRetryAt=0 WHERE vodId=?",
        ).run(attempt - 1, code, id);
        return { ...summary, waiting: code };
      }
      const stop = attempt >= 3;
      db.prepare(
        'UPDATE archives SET advanced=?,advancedError=?,advancedRetryAt=? WHERE vodId=?',
      ).run(
        stop ? 'blocked' : 'failed',
        code,
        stop ? 0 : Date.now() + 1_800_000 * 2 ** (attempt - 1),
        id,
      );
      summary.failed.push({ vodId: id, reason: code });
      paths.signal?.throwIfAborted();
      if (code === 'rate_limited') throw error;
    }
    break;
  }
  return summary;
}
