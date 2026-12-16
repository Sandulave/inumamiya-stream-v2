import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { searchArchives } from './archive-search-query';
import type { ReadRequest } from './archive-search-reader';

if (!parentPort || typeof workerData !== 'string')
  throw new Error('Missing search reader settings');
const port = parentPort;
const db = new DatabaseSync(workerData, {
  readOnly: true,
  allowExtension: false,
});
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
port.on('message', ({ params, allowSpeech, now }: ReadRequest) => {
  // The FTS check, hits and games must describe the same committed catalog.
  db.exec('BEGIN');
  try {
    const result = searchArchives(db, params, allowSpeech, now);
    db.exec('COMMIT');
    port.postMessage(result);
  } catch {
    db.exec('ROLLBACK');
    port.postMessage(null);
  }
});
port.once('close', () => db.close());
