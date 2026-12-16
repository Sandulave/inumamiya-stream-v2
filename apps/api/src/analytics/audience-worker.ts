import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import type { Period, Envelope } from './audience-contract';
import { openAudience, purgeAudience } from './audience-schema';
import { AudienceStore, type Accepted } from './audience-store';
import { report } from './audience-report';
import type { AudienceReport } from './audience-model';

export type WorkerOptions = {
  file: string;
  catalog: string;
  secret: string;
  readOnly: boolean;
};
export type Task =
  | { op: 'accept'; item: Envelope }
  | { op: 'report'; days: Period }
  | { op: 'cleanup' | 'ready' };
export type Reply = {
  id: number;
  value?: AudienceReport | Accepted | boolean;
  failed?: true;
};

if (parentPort) {
  const port = parentPort;
  const opts = workerData as WorkerOptions;
  let db: DatabaseSync | undefined;
  let writer: AudienceStore | undefined;
  function run(task: Task) {
    if (!db) {
      if (opts.readOnly) {
        db = new DatabaseSync(opts.file, { readOnly: true });
        db.exec(
          'PRAGMA query_only=ON; PRAGMA busy_timeout=300; PRAGMA cache_size=-4096;',
        );
      } else {
        db = openAudience(opts.file);
        writer = new AudienceStore(db, opts.secret);
      }
    }
    switch (task.op) {
      case 'accept':
        return writer!.accept(task.item, Date.now());
      case 'report':
        return report(db, opts.catalog, task.days, Date.now());
      case 'ready':
        return true;
      case 'cleanup':
        return purgeAudience(db, Date.now());
    }
  }
  port.on('message', ({ task, id }: { task: Task; id: number }) => {
    try {
      port.postMessage({ id, value: run(task) } satisfies Reply);
    } catch {
      // A restored/replaced database must be reopened on the next request.
      // No event payload, file path or SQL exception leaves this boundary.
      try {
        db?.close();
      } catch {
        /* Already invalid. */
      }
      db = undefined;
      writer = undefined;
      port.postMessage({ id, failed: true } satisfies Reply);
    }
  });
}
