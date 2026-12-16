import { DatabaseSync } from 'node:sqlite';
import {
  atomic,
  control,
  verificationSchedule,
  setControl,
  openArchiveDatabase,
  MAX_ATTEMPTS,
  type WorkOrder,
} from './archive-database';

type JobStage =
  | 'preparing'
  | 'finalizing'
  | 'paused'
  | 'published'
  | 'failed'
  | 'verified'
  | 'blocked';

type Job = {
  stage: JobStage;
  etag: string | null;
  attempts: number;
  retryAt: number;
};

// Keep the lease off the status WAL so the API can read progress and enqueue
// requests while the worker owns the lease. The OS drops it after a crash.
export class HighlightWorkerState {
  private constructor(
    readonly db: DatabaseSync,
    private readonly guard: DatabaseSync,
  ) {}

  static tryOpen(path: string): HighlightWorkerState | null {
    const guard = new DatabaseSync(path + '.guard');
    try {
      guard.exec('BEGIN EXCLUSIVE');
      return new HighlightWorkerState(openArchiveDatabase(path), guard);
    } catch (error: unknown) {
      guard.close();
      if (
        typeof error === 'object' &&
        error &&
        'errcode' in error &&
        error.errcode === 5
      )
        return null;
      throw error;
    }
  }

  orders() {
    const entries = this.db
      .prepare(
        'SELECT vodId, durationSeconds, failure, priority, request, requestedAt, ready, stableSince, completedAt, version, partial FROM archives WHERE available=1',
      )
      .all();
    return new Map(entries.map((row) => [String(row.vodId), row as WorkOrder]));
  }

  acknowledge(vodId: string, order?: WorkOrder) {
    if (order?.request)
      atomic(this.db, () => {
        const result = this.db
          .prepare(
            'UPDATE archives SET request=NULL, requestedAt=NULL WHERE vodId=? AND requestedAt=?',
          )
          .run(vodId, order.requestedAt);
        if (result.changes)
          this.db
            .prepare('DELETE FROM controls WHERE name=?')
            .run('writeBase:' + vodId);
      });
  }

  // A blocked job may only *read* an external replacement. Keep its
  // bounded retry schedule separate from permission to re-run analysis.
  pendingVerification(id: string) {
    const schedule = verificationSchedule(control(this.db, 'indexError:' + id));
    return schedule && schedule.after <= Date.now() ? schedule.count : null;
  }

  failedVerification(id: string, etag: string | null, prior: number) {
    atomic(this.db, () => {
      this.db
        .prepare("UPDATE jobs SET etag=? WHERE vodId=? AND stage='blocked'")
        .run(etag, id);
      const next = Date.now() + (prior === 0 ? 30 : 60) * 60_000;
      setControl(
        this.db,
        'indexError:' + id,
        prior < 2 ? `verify:${prior + 1}:${next}` : '1',
      );
    });
  }

  publicationConflict(id: string, duration: string) {
    atomic(this.db, () => {
      this.record(id, duration, 'blocked', null, 'publication_conflict');
      setControl(this.db, 'indexError:' + id, '1');
      this.db
        .prepare('DELETE FROM controls WHERE name=?')
        .run('writeBase:' + id);
    });
  }

  recover() {
    for (const job of this.db
      .prepare(
        "SELECT vodId,duration FROM jobs WHERE stage IN ('preparing','finalizing')",
      )
      .all()) {
      this.record(
        String(job.vodId),
        String(job.duration),
        'failed',
        null,
        'interrupted',
      );
    }
    this.db
      .prepare(
        "UPDATE runs SET finishedAt=?, stage='interrupted',error='interrupted' WHERE finishedAt IS NULL",
      )
      .run(Date.now());
    this.db.exec(
      "UPDATE archives SET previewError='interrupted', request=NULL,requestedAt=NULL WHERE previewError='running' AND request='preview'",
    );
    this.db
      .prepare(
        "UPDATE archives SET advanced=CASE WHEN advancedAttempts>=3 THEN 'blocked' ELSE 'failed' END, advancedError='interrupted',advancedRetryAt=? WHERE advanced='running'",
      )
      .run(Date.now() + 1_800_000);
  }

  get(vodId: string, duration: string): Job | undefined {
    return this.db
      .prepare(
        'SELECT stage, etag, attempts, retryAt FROM jobs WHERE vodId=? AND duration=?',
      )
      .get(vodId, duration) as Job | undefined;
  }

  record(
    vodId: string,
    duration: string,
    stage: JobStage,
    etag: string | null = null,
    failure: string | null = null,
  ): void {
    const prior = this.get(vodId, duration);
    if (stage === 'verified' && prior?.stage === stage && prior.etag === etag)
      return;
    const attempts =
      stage === 'published' || stage === 'verified'
        ? 0
        : (prior?.attempts ?? 0) +
          (stage === 'failed' ||
          (stage === 'blocked' &&
            failure === 'publication_conflict' &&
            prior?.stage !== 'blocked')
            ? 1
            : 0);
    const now = Date.now();
    if (stage === 'failed' && attempts >= MAX_ATTEMPTS) stage = 'blocked';
    // A permanently unsupported newest VOD should not block other archives.
    const retryAt =
      stage === 'failed'
        ? now + Math.min(24 * 60, 30 * 2 ** Math.min(6, attempts - 1)) * 60000
        : 0;
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO jobs(vodId,duration,stage,etag,attempts,retryAt,updatedAt)
      VALUES(?,?,?,?,?,?,?)
    `,
      )
      .run(vodId, duration, stage, etag, attempts, retryAt, now);
    this.db
      .prepare('UPDATE archives SET failure=? WHERE vodId=?')
      .run(failure, vodId);
    if (stage === 'blocked')
      this.db
        .prepare(
          'UPDATE archives SET request=NULL, requestedAt=NULL WHERE vodId=? AND requestedAt<=? AND request<>?',
        )
        .run(vodId, now, 'preview');
  }

  retain(archiveIds: Set<string>): void {
    const remove = this.db.prepare('DELETE FROM jobs WHERE vodId=?');
    for (const { vodId } of this.db.prepare('SELECT vodId FROM jobs').all()) {
      if (typeof vodId === 'string' && !archiveIds.has(vodId))
        remove.run(vodId);
    }
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.guard.close();
    }
  }
}
