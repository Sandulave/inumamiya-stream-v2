import { ConfigService } from '@nestjs/config';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// archive_pipeline.py reports only these fixed codes. Do not propagate tool output.
const pipelineReasons: Readonly<Record<number, string>> = {
  20: 'interrupted',
  21: 'memory',
  22: 'capacity',
  23: 'timeout',
  24: 'access_denied',
  25: 'rate_limited',
  26: 'chat_download',
  27: 'not_final',
  28: 'media_download',
  29: 'media_tool',
  30: 'integrity',
  31: 'cache_busy',
  32: 'stale_base',
};

export class PipelineFailure extends Error {
  readonly reason: string;

  constructor(action: PipelineAction, exit: number | null) {
    const reason =
      (exit === null ? undefined : pipelineReasons[exit]) ??
      (action === 'advanced' ? 'recognition' : 'pipeline');
    super(`[pipeline] ${action} failed (${reason})`);
    this.reason = reason;
  }
}

export type PipelinePaths = {
  analyzerDir: string;
  tempRoot: string;
  signal?: AbortSignal;
};
type PipelineAction = 'prepare' | 'thumbnails' | 'prune' | 'advanced';

function python(config: ConfigService, directory: string): string {
  const configured = config.get<string>('HIGHLIGHT_ANALYZER_PYTHON');
  if (configured) return configured;
  const windows = process.platform === 'win32';
  const venv = join(
    directory,
    '.venv',
    windows ? 'Scripts/python.exe' : 'bin/python',
  );
  return existsSync(venv) ? venv : windows ? 'py' : 'python3';
}

// Neither the analyzer nor the download tools need access to the app's secrets.
export function toolEnvironment(config: ConfigService): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(path|pathext|systemroot|windir|comspec|home|userprofile|appdata|localappdata|temp|tmp|tmpdir|lang|lc_all|ssl_cert_file|ssl_cert_dir|ld_library_path|dotnet_root)$/i.test(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  for (const key of [
    'TWITCH_DOWNLOADER_CLI',
    'FFMPEG_PATH',
    'FFPROBE_PATH',
    ...[
      'SOURCES',
      'ALGORITHM',
      'ASR_CLI',
      'ASR_MODEL',
      'ASR_MODEL_SHA256',
      'EVENT_MODEL',
      'ASR_THREADS',
      'ASR_WINDOWS',
      'ASR_WINDOW_SECONDS',
      'ASR_TIMEOUT_SECONDS',
      'CACHE_DAYS',
      'CACHE_MIB',
      'MIN_FREE_MIB',
      'AUDIO_MIB',
      'CHAT_MIB',
      'THUMBNAIL_MIB',
      'CHAT_TIMEOUT_SECONDS',
      'CHAT_THREADS',
      'RETRIES',
      'FETCH_WORKERS',
      'MEDIA_TIMEOUT_SECONDS',
      'MAX_SAMPLES',
      'FFMPEG_TIMEOUT_SECONDS',
      'FFMPEG_THREADS',
      'DECODE_SINGLE_CPU',
    ].map((name) => 'HIGHLIGHT_' + name),
  ]) {
    const value = config.get<string>(key);
    if (value) env[key] = value;
  }
  return {
    ...env,
    PYTHONUTF8: '1',
    PYTHONUNBUFFERED: '1',
    OPENBLAS_NUM_THREADS: '1',
    OMP_NUM_THREADS: '1',
  };
}

// A fresh Windows file can predate the start of the command. Match the
// invocation explicitly, including when retries reuse the same input cache.
export async function readRunReport(
  path: string,
  runId: string,
  limit = 1024 * 1024,
): Promise<Record<string, unknown> | null> {
  if (!/^[0-9a-f]{32}$/.test(runId)) return null;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > limit) return null;
    const data: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (
      !data ||
      typeof data !== 'object' ||
      !('runId' in data) ||
      data.runId !== runId
    )
      return null;
    const payload: Record<string, unknown> = { ...data };
    delete payload.runId;
    return payload;
  } catch {
    return null;
  }
}

export type PreparedReceipt = {
  highlightsSha256: string;
  chaptersSha256: string;
  progress: Record<string, unknown>;
};

export async function runPipeline(
  config: ConfigService,
  paths: PipelinePaths,
  action: PipelineAction,
  args: string[] = [],
): Promise<PreparedReceipt | void> {
  const command = python(config, paths.analyzerDir);
  const { signal } = paths;
  signal?.throwIfAborted();
  const timeout = Number(
    config.get<string>('HIGHLIGHT_PIPELINE_TIMEOUT_SECONDS') ?? 7200,
  );
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 86400) {
    throw new Error(
      'HIGHLIGHT_PIPELINE_TIMEOUT_SECONDS must be between 5 and 86400',
    );
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      command,
      [
        'archive_pipeline.py',
        action,
        '--cache-root',
        join(paths.tempRoot, 'cache-v2'),
        ...args,
      ],
      {
        cwd: paths.analyzerDir,
        env: toolEnvironment(config),
        stdio: ['ignore', 'inherit', 'inherit'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      },
    );
    let stopping = false;
    const stop = () => {
      if (stopping || !child.pid || child.exitCode !== null) return;
      stopping = true;
      if (process.platform === 'win32') {
        const killer = spawn(
          'taskkill.exe',
          ['/PID', String(child.pid), '/T', '/F'],
          {
            windowsHide: true,
            stdio: 'ignore',
          },
        );
        killer.once('error', () => child.kill());
        killer.once('exit', (code) => {
          if (code !== 0 && child.exitCode === null) child.kill();
        });
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    };
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(
      stop,
      1000 * (action === 'thumbnails' ? Math.min(300, timeout) : timeout),
    );
    function cleanup() {
      signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
    }
    child.once('error', () => {
      cleanup();
      reject(new PipelineFailure(action, 29));
    });
    child.once('close', (code) => {
      cleanup();
      if (signal?.aborted) reject(new Error(`[pipeline] ${action} cancelled`));
      else if (stopping) reject(new Error(`[pipeline] ${action} timed out`));
      else if (code === 0) resolve();
      else reject(new PipelineFailure(action, code));
    });
  });

  if (action === 'prepare') {
    const argument = (flag: string) =>
      args.includes(flag) ? args[args.indexOf(flag) + 1] : '';
    const vodId = argument('--vod-id');
    if (!/^\d{1,20}$/.test(vodId)) throw new PipelineFailure(action, 30);
    const name = args.includes('--preview')
      ? 'preview-progress.json'
      : 'progress.json';
    const report = await readRunReport(
      join(paths.tempRoot, 'cache-v2', vodId, name),
      argument('--run-id'),
    );
    if (
      report?.stage !== 'analyzed' ||
      report.vodId !== vodId ||
      report.durationSeconds !== Number(argument('--duration-seconds')) ||
      typeof report.highlightsSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(report.highlightsSha256) ||
      typeof report.chaptersSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(report.chaptersSha256)
    )
      throw new PipelineFailure(action, 30);
    return {
      highlightsSha256: report.highlightsSha256,
      chaptersSha256: report.chaptersSha256,
      progress: report,
    };
  }
}
