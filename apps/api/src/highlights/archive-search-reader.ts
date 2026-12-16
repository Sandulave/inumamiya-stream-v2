import { Worker } from 'node:worker_threads';
import type { SearchParams, searchArchives } from './archive-search';

export type ReadRequest = {
  params: SearchParams;
  allowSpeech: boolean;
  now: number;
};
type Reply = ReturnType<typeof searchArchives>;
type Pending = {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  deadline: NodeJS.Timeout;
};

// One read-only SQLite connection for public searches, opened on first use.
// Each synchronous query finishes before the next message is processed.
// Bound total work including queue time, even if the disk stops responding.
export class ArchiveSearchReader {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private readonly pending: Pending[] = [];
  private stopping?: Promise<void>;

  constructor(private readonly file: string) {}

  async read(request: ReadRequest): Promise<Reply> {
    if (this.stopping || this.pending.length >= 12)
      throw new Error('Search busy');
    clearTimeout(this.idle);
    const worker = this.worker ?? this.start();
    return new Promise<Reply>((resolve, reject) => {
      const deadline = setTimeout(() => {
        void this.stop(worker);
      }, 4500);
      this.pending.push({ resolve, reject, deadline });
      try {
        worker.postMessage(request);
      } catch {
        void this.stop(worker);
      }
    });
  }

  private start() {
    const entry = require.resolve('./archive-search.worker');
    const worker = new Worker(entry, {
      workerData: this.file,
      // Neither API credentials nor preload options are needed to read SQLite.
      // In TS development mode the compiler would otherwise write a cache
      // under a relative 'undefined/temp' on Windows with an empty environment.
      env: entry.endsWith('.ts') ? { DISABLE_V8_COMPILE_CACHE: '1' } : {},
      execArgv: entry.endsWith('.ts')
        ? ['-r', require.resolve('ts-node/register/transpile-only')]
        : [],
    });
    this.worker = worker;
    const failed = () => {
      void this.stop(worker);
    };
    worker.once('error', failed);
    worker.once('exit', failed);
    worker.once('messageerror', failed);
    worker.on('message', (reply: Reply | null) => {
      if (worker !== this.worker) return;
      const job = this.pending.shift();
      if (!job) return failed();
      clearTimeout(job.deadline);
      if (reply === null) job.reject(new Error('Search unavailable'));
      else job.resolve(reply);
      if (!this.pending.length) this.idle = setTimeout(failed, 60_000).unref();
    });
    return worker;
  }

  close() {
    return this.worker ? this.stop(this.worker) : this.stopping;
  }

  private stop(worker: Worker) {
    if (worker !== this.worker) return;
    this.worker = undefined;
    clearTimeout(this.idle);
    for (const job of this.pending.splice(0)) {
      clearTimeout(job.deadline);
      job.reject(new Error('Reader stopped'));
    }
    this.stopping = worker.terminate().then(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }
}
