import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Task, Reply, WorkerOptions } from './audience-worker';

type Waiter = {
  finish: (value: Reply['value']) => void;
  timeout: NodeJS.Timeout;
};

// The synchronous SQLite driver stays outside the HTTP event loop.
// Only one writer per API, plus one temporary read-only worker for reports.
export class AudienceQueue {
  private thread?: Worker;
  private pending = new Map<number, Waiter>();
  private idle?: NodeJS.Timeout;
  private cooldown = 0;
  private next = 0;
  private closed = false;
  constructor(private opts: WorkerOptions) {}
  private reset(worker: Worker, failed = false) {
    if (this.thread !== worker) return;
    this.thread = undefined;
    clearTimeout(this.idle);
    if (failed) this.cooldown = Date.now() + 2000;
    for (const item of this.pending.values()) {
      clearTimeout(item.timeout);
      item.finish(undefined);
    }
    this.pending.clear();
    void worker.terminate().catch(() => undefined);
  }
  private launch() {
    const worker = new Worker(join(__dirname, 'audience-worker.js'), {
      workerData: this.opts,
      env: {},
      resourceLimits: {
        maxOldGenerationSizeMb: 80,
        maxYoungGenerationSizeMb: 12,
      },
    });
    this.thread = worker;
    worker.on('message', ({ id, value, failed }: Reply) => {
      if (this.thread !== worker) return;
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timeout);
      this.pending.delete(id);
      entry.finish(failed ? undefined : value);
      if (failed) {
        this.reset(worker, true);
        return;
      }
      if (!this.pending.size) {
        worker.unref();
        if (this.opts.readOnly)
          this.idle = setTimeout(() => this.reset(worker), 30000).unref();
      }
    });
    worker.on('error', () => this.reset(worker, true));
    worker.on('exit', () => this.reset(worker, true));
    return worker;
  }
  async request(task: Task): Promise<Reply['value']> {
    if (
      this.closed ||
      this.pending.size >= (this.opts.readOnly ? 3 : 80) ||
      Date.now() < this.cooldown
    )
      return undefined;
    clearTimeout(this.idle);
    try {
      const worker = this.thread ?? this.launch();
      worker.ref();
      const id = ++this.next;
      return await new Promise<Reply['value']>((finish) => {
        const timeout = setTimeout(
          () => this.reset(worker, true),
          task.op === 'report' ? 15000 : task.op === 'cleanup' ? 30000 : 2200,
        );
        this.pending.set(id, { finish, timeout });
        worker.postMessage({ task, id });
      });
    } catch {
      if (this.thread) this.reset(this.thread, true);
      return undefined;
    }
  }
  close() {
    this.closed = true;
    if (this.thread) this.reset(this.thread);
  }
}
