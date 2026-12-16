import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DatabaseSync } from 'node:sqlite';
import { ArchiveLibrary, publicId } from './archive-library.service';
import {
  atomic,
  reservePublication,
  control,
  setControl,
  workerRoot,
} from './archive-database';
import {
  advancedConfigured,
  overview,
  previewResult,
} from './archive-diagnostics';
import {
  allowed,
  archiveRow,
  comparison,
  conflict,
  currentResult,
  editScene,
  feedback,
  invalid,
  labels,
  review,
  withdraw,
} from './archive-reviews';
import { record } from './archive-projection';
import { snapshotKey } from './archive-catalog';
import { validateHighlightAnalysis } from './highlight-analysis.validation';

function historic(db: DatabaseSync, id: string, current?: string) {
  const rows = db
    .prepare(
      'SELECT snapshot,savedAt,payload FROM snapshots WHERE vodId=? AND snapshot<>? ORDER BY savedAt DESC,rowid DESC LIMIT 2',
    )
    .all(id, current ?? '');
  return rows.flatMap((row) => {
    try {
      const base = validateHighlightAnalysis(
        JSON.parse(String(row.payload)),
        'comparison',
        id,
      );
      return snapshotKey(base) === row.snapshot
        ? [
            {
              at: Number(row.savedAt),
              key: String(row.snapshot),
              result: comparison(base),
            },
          ]
        : [];
    } catch {
      return [];
    }
  });
}
function order(
  db: DatabaseSync,
  id: string,
  body: Record<string, unknown>,
  config: ConfigService,
) {
  const archive = archiveRow(db, id);
  if (!archive.available || archive.live) conflict();
  const action = body.action;
  if (action === 'priority') {
    allowed(body, ['vodId', 'action', 'priority']);
    if (
      typeof body.priority !== 'number' ||
      ![-1, 0, 1].includes(body.priority)
    )
      invalid();
    db.prepare('UPDATE archives SET priority=? WHERE vodId=?').run(
      body.priority,
      id,
    );
    return;
  }
  if (action === 'refreshIndex') {
    allowed(body, ['vodId', 'action']);
    setControl(db, 'indexError:' + id, 'requested');
    return;
  }
  allowed(
    body,
    action === 'retry' || action === 'reanalyze'
      ? ['vodId', 'action', 'confirmPublish', 'snapshot']
      : ['vodId', 'action'],
  );
  if (
    !['analyze', 'preview', 'retry', 'reanalyze', 'retryAdvanced'].includes(
      String(action),
    ) ||
    typeof action !== 'string'
  )
    invalid();
  if (
    archive.request ||
    db
      .prepare('SELECT 1 FROM runs WHERE finishedAt IS NULL AND vodId=?')
      .get(id)
  )
    conflict();
  if (
    (action === 'reanalyze' || action === 'retry') &&
    body.confirmPublish !== true
  )
    invalid();
  const job = db.prepare('SELECT stage,etag FROM jobs WHERE vodId=?').get(id);
  const failed = job?.stage === 'blocked' || job?.stage === 'failed';
  if (action === 'retryAdvanced') {
    if (
      !advancedConfigured(config) ||
      !archive.completedAt ||
      !String(archive.version).startsWith('2.1.') ||
      archive.advanced === 'running'
    )
      conflict();
    db.prepare(
      "UPDATE archives SET advanced='pending',advancedAttempts=0,advancedRetryAt=0,advancedError=NULL WHERE vodId=?",
    ).run(id);
    return;
  }
  if (action === 'retry') {
    if (!failed) conflict();
    db.prepare(
      "UPDATE jobs SET stage='failed',attempts=0,retryAt=0 WHERE vodId=?",
    ).run(id);
  } else if (
    action !== 'preview' &&
    (failed || Boolean(archive.completedAt) !== (action === 'reanalyze'))
  )
    conflict();
  const now = Date.now();
  if (action === 'retry' || action === 'reanalyze') {
    const snapshot = archive.completedAt
      ? db.prepare('SELECT snapshot FROM catalog WHERE vodId=?').get(id)
          ?.snapshot
      : null;
    if (
      archive.completedAt &&
      (typeof snapshot !== 'string' || control(db, 'indexError:' + id))
    )
      conflict();
    if (body.snapshot !== snapshot) conflict();
    const etag =
      typeof job?.etag === 'string' && !job.etag.startsWith('local:')
        ? job.etag
        : null;
    reservePublication(
      db,
      id,
      now,
      Number(archive.durationSeconds),
      etag,
      typeof snapshot === 'string' ? snapshot : null,
    );
  }
  db.prepare('UPDATE archives SET request=?,requestedAt=? WHERE vodId=?').run(
    action,
    now,
    id,
  );
}

@Injectable()
export class ArchiveAdminService {
  constructor(
    private readonly library: ArchiveLibrary,
    private readonly config: ConfigService,
  ) {}
  overview() {
    return overview(this.library.db, this.config);
  }
  labels(id: string) {
    return labels(this.library.db, publicId(id));
  }
  async detail(id: string) {
    publicId(id);
    const db = this.library.db;
    const archive = archiveRow(db, id);
    const preview = await previewResult(
      workerRoot(this.config),
      id,
      Number(archive.previewAt),
      Number(archive.durationSeconds),
      control(db, 'previewHash:' + id),
    );
    const current = currentResult(db, id);
    const edits = current
      ? [...current.edits].map(([at, changes]) => {
          const row = current.moments.find((m) => m.timestampSeconds === at);
          const timingHeld = Boolean(
            row &&
            ((changes.playbackStartSeconds !== undefined &&
              changes.playbackStartSeconds !== row.playbackStartSeconds) ||
              (changes.endSeconds !== undefined &&
                changes.endSeconds !== row.endSeconds)),
          );
          return {
            at,
            changes,
            matched: !!row,
            ...(timingHeld ? { timingHeld } : {}),
          };
        })
      : [];
    return {
      archive,
      preview,
      key: current?.key ?? null,
      snapshot: current?.snapshot ?? null,
      model: current?.model ?? null,
      basis: current ? comparison(current.base) : null,
      original: current
        ? comparison(
            current.base,
            current.original,
            current.version,
            current.recognition,
          )
        : null,
      published: current
        ? comparison(
            current.base,
            current.moments,
            current.version,
            current.recognition,
          )
        : null,
      history: historic(db, id, current?.snapshot),
      edits,
      feedback: feedback(db, id),
    };
  }
  command(input: unknown) {
    if (
      !record(input) ||
      typeof input.action !== 'string' ||
      JSON.stringify(input).length > 4096
    )
      invalid();
    const db = this.library.db;
    return atomic(db, () => {
      const action = input.action;
      if (!('vodId' in input)) {
        allowed(input, ['action']);
        switch (action) {
          case 'pause':
          case 'resume':
            setControl(db, 'paused', action === 'pause' ? '1' : '0');
            break;
          case 'enableAdvanced':
          case 'disableAdvanced':
            if (action === 'enableAdvanced' && !advancedConfigured(this.config))
              conflict();
            setControl(db, 'advanced', action === 'enableAdvanced' ? '1' : '0');
            break;
          case 'prune':
            setControl(db, 'prune', '1');
            break;
          case 'repairFts':
            setControl(db, 'fts', 'repair');
            break;
          case 'missing': {
            const result = db
              .prepare(
                `UPDATE archives SET request='analyze',requestedAt=?
       WHERE available=1 AND live=0 AND completedAt IS NULL AND request IS NULL
       AND vodId NOT IN (SELECT vodId FROM jobs WHERE stage IN ('blocked','failed','preparing','finalizing'))`,
              )
              .run(Date.now());
            return { accepted: true, queued: Number(result.changes) };
          }
          default:
            invalid();
        }
      } else {
        if (typeof input.vodId !== 'string') invalid();
        const id = publicId(input.vodId);
        switch (action) {
          case 'review':
            review(db, id, input);
            break;
          case 'withdraw':
            withdraw(db, id, input);
            break;
          case 'edit':
          case 'undo':
            editScene(db, id, input);
            break;
          default:
            order(db, id, input, this.config);
        }
      }
      return { accepted: true };
    });
  }
}
