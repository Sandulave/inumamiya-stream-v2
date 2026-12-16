import type { DatabaseSync } from 'node:sqlite';
import { statfs, readFile, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadavg, availableParallelism, freemem } from 'node:os';
import type { ConfigService } from '@nestjs/config';
import { TIMER_MS, control, setControl, failureCode } from './archive-database';
import type { HighlightWorkerSummary } from './highlight-worker.service';

import { readRunReport } from './highlight-pipeline';

const MiB = 1024 * 1024;

export function numericSetting(
  config: ConfigService,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const value = Number(config.get<string>('HIGHLIGHT_' + key) ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max)
    throw new Error('Invalid HIGHLIGHT_' + key);
  return value;
}

export type Pressure = {
  availableBytes: number;
  diskBytes: number;
  loadPerCpu: number;
};

export async function pressure(root: string): Promise<Pressure> {
  let memory = freemem();
  if (process.platform === 'linux') {
    const text = await readFile('/proc/meminfo', 'utf8');
    const value = /^MemAvailable:\s*(\d+)\s*kB/m.exec(text);
    if (value) memory = Number(value[1]) * 1024;
  }
  const stat = await statfs(root);
  return {
    availableBytes: memory,
    diskBytes: stat.bavail * stat.bsize,
    loadPerCpu: loadavg()[0] / availableParallelism(),
  };
}

export function waitReason(
  p: Pressure,
  config: ConfigService,
  advanced = false,
) {
  if (
    p.availableBytes <
    MiB *
      (advanced
        ? numericSetting(config, 'ADVANCED_FREE_MIB', 1024, 128, 1_048_576)
        : numericSetting(config, 'FREE_MIB', 640, 128, 1_048_576))
  )
    return 'memory';
  if (p.loadPerCpu > numericSetting(config, 'MAX_LOAD_PER_CPU', 0.8, 0.05, 100))
    return 'load';
  const minimum = numericSetting(config, 'MIN_FREE_MIB', 1024, 32, 102400);
  if (!Number.isInteger(minimum))
    throw new Error('Invalid HIGHLIGHT_MIN_FREE_MIB');
  if (p.diskBytes < MiB * minimum) return 'capacity';
  return null;
}

async function cacheBytes(path: string, depth = 0): Promise<number> {
  if (depth > 8) return 0;
  const dir = await lstat(path).catch(() => null);
  if (!dir || !dir.isDirectory()) return 0;
  let size = 0;
  for (const child of await readdir(path, { withFileTypes: true })) {
    const name = join(path, child.name);
    if (child.isDirectory()) size += await cacheBytes(name, depth + 1);
    if (child.isFile()) size += (await lstat(name)).size;
  }
  return size;
}

// Only report a cgroup peak for our own dedicated service or benchmark scope.
// The main Node process's RSS is not the pipeline's total working set.
export async function resourceSample() {
  if (process.platform !== 'linux') return {};
  try {
    const cgroup = (await readFile('/proc/self/cgroup', 'utf8')).trim();
    if (
      !/^0::\/[a-zA-Z0-9_./@\\-]*highlight[\w.@\\-]*\.(service|scope)$/.test(
        cgroup,
      ) ||
      cgroup.includes('..')
    )
      return {};
    const dir = join('/sys/fs/cgroup', cgroup.slice(3));
    const [memory, cpu] = await Promise.all([
      readFile(join(dir, 'memory.peak'), 'utf8'),
      readFile(join(dir, 'cpu.stat'), 'utf8'),
    ]);
    return {
      memoryPeak: Number(memory),
      cpuMicros: Number(/^usage_usec (\d+)/m.exec(cpu)?.[1]),
    };
  } catch {
    return {};
  }
}

export class ArchiveMonitor {
  readonly id: number;
  constructor(
    private readonly db: DatabaseSync,
    private readonly root: string,
    kind: 'scheduled' | 'manual' | 'advanced',
  ) {
    const now = Date.now();
    this.id = Number(
      db
        .prepare(
          "INSERT INTO runs (kind,startedAt,stage,nextTick) VALUES(?,?,'checking',?)",
        )
        .run(
          kind,
          now,
          kind === 'scheduled'
            ? (Math.floor(now / TIMER_MS) + 1) * TIMER_MS
            : null,
        ).lastInsertRowid,
    );
    db.exec('DELETE FROM runs WHERE id<=(SELECT max(id)-4320 FROM runs)');
  }
  stage(name: string, id: string | null = null) {
    this.db
      .prepare('UPDATE runs SET stage=?,vodId=? WHERE id=?')
      .run(name, id, this.id);
  }
  paused() {
    return control(this.db, 'paused') === '1';
  }

  async deferred(config: ConfigService, advanced = false) {
    if (this.paused()) return 'paused';
    if (Number(control(this.db, 'twitchRetryAt')) > Date.now())
      return 'rate_limited';
    return waitReason(await pressure(this.root), config, advanced);
  }

  async finish(summary?: HighlightWorkerSummary, error?: unknown) {
    const reason = error
      ? failureCode(error)
      : (summary?.waiting ?? (summary?.failed.length ? 'failed' : null));
    if (reason === 'rate_limited' && error) {
      const hint =
        error instanceof Error && 'retryAt' in error
          ? Number(error.retryAt)
          : 0;
      const now = Date.now();
      setControl(
        this.db,
        'twitchRetryAt',
        String(
          Math.min(
            now + 86_400_000,
            Math.max(now + 60_000, hint || now + TIMER_MS),
          ),
        ),
      );
    }
    const [resources, bytes, space] = await Promise.all([
      resourceSample(),
      cacheBytes(join(this.root, 'cache-v2')).catch(() => null),
      pressure(this.root).catch(() => null),
    ]);
    this.db
      .prepare(
        'UPDATE runs SET finishedAt=?,stage=?,succeeded=?,failed=?,error=?,memoryPeak=?,cpuMicros=?,cacheBytes=?,freeBytes=? WHERE id=?',
      )
      .run(
        Date.now(),
        summary?.waiting ? 'waiting' : reason ? 'failed' : 'done',
        summary?.succeeded ?? 0,
        summary?.failed.length ?? 1,
        reason,
        resources.memoryPeak ?? null,
        resources.cpuMicros ?? null,
        bytes,
        space?.diskBytes ?? null,
        this.id,
      );
  }
}

type Report = {
  analysis?: {
    algorithmVersion?: string;
    sources?: Record<string, { status: string }>;
  };
  inputs?: Record<
    string,
    { bytes?: number; bytesTransferred?: number; cacheHit?: boolean }
  >;
  bytesTransferred?: number;
};
export async function pipelineMetrics(
  directory: string,
  runId: string,
  measured: Record<string, number>,
  progress: Report,
) {
  // The private progress file can now belong to a newer invocation.
  const images: Report =
    (await readRunReport(join(directory, 'thumbnails.json'), runId)) ?? {};
  const inputs = progress?.inputs ?? {};
  const partial = Object.values(progress?.analysis?.sources ?? {}).some(
    (item) => item.status === 'missing',
  );
  return {
    version: progress?.analysis?.algorithmVersion ?? null,
    partial,
    metrics: JSON.stringify({
      ...measured,
      audioBytes: inputs.audio?.cacheHit
        ? 0
        : (inputs.audio?.bytesTransferred ?? null),
      chatFileBytes: inputs.chat?.cacheHit ? 0 : (inputs.chat?.bytes ?? null),
      thumbnailBytes: images?.bytesTransferred ?? null,
    }),
  };
}
