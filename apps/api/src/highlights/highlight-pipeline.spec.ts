import { ConfigService } from '@nestjs/config';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineFailure, runPipeline } from './highlight-pipeline';
import { pipelineMetrics } from './archive-monitor';
import { failureCode } from './archive-database';

describe('External highlight pipeline', () => {
  it('exposes only known exit reasons without raw paths or stderr', () => {
    const outcomes = [
      'interrupted',
      'memory',
      'capacity',
      'timeout',
      'access_denied',
      'rate_limited',
      'chat_download',
      'not_final',
      'media_download',
      'media_tool',
      'integrity',
      'cache_busy',
      'stale_base',
    ];
    outcomes.forEach((reason, i) =>
      expect(failureCode(new PipelineFailure('prepare', 20 + i))).toBe(reason),
    );
    expect(failureCode(new PipelineFailure('advanced', 1))).toBe('recognition');
    expect(failureCode(new PipelineFailure('prepare', null))).toBe('pipeline');
    expect(failureCode(new Error('confidential details'))).toBe('failed');
  });

  it('does not start a new process after cancellation', async () => {
    const config = new ConfigService({
      HIGHLIGHT_ANALYZER_PYTHON: 'not-a-command',
    });
    const signal = AbortSignal.abort(new Error('cancelled before launch'));
    await expect(
      runPipeline(
        config,
        { analyzerDir: '.', tempRoot: '.', signal },
        'prepare',
      ),
    ).rejects.toThrow('cancelled before launch');
  });

  it('rejects invalid timeouts before executing a tool', async () => {
    const config = new ConfigService({
      HIGHLIGHT_PIPELINE_TIMEOUT_SECONDS: 'NaN',
    });
    await expect(
      runPipeline(config, { analyzerDir: '.', tempRoot: '.' }, 'prune'),
    ).rejects.toThrow('TIMEOUT_SECONDS');
  });

  it('matches private receipts to a single invocation, VOD and preview mode', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'highlight-runs-'));
    const dir = join(tempRoot, 'cache-v2', '97');
    const path = join(dir, 'progress.json');
    const config = new ConfigService({
      HIGHLIGHT_ANALYZER_PYTHON: process.execPath,
    });
    const runId = 'a'.repeat(32);
    const execute = (...flags: string[]) =>
      runPipeline(config, { analyzerDir: tempRoot, tempRoot }, 'prepare', [
        '--vod-id',
        '97',
        '--duration-seconds',
        '123',
        '--run-id',
        runId,
        ...flags,
      ]);
    const receipt = {
      vodId: '97',
      durationSeconds: 123,
      stage: 'analyzed',
      highlightsSha256: 'a'.repeat(64),
      chaptersSha256: 'b'.repeat(64),
      runId,
      analysis: {
        algorithmVersion: '2.1.3',
        sources: { chat: { status: 'missing' } },
      },
      inputs: { audio: { bytesTransferred: 4321 } },
    };
    try {
      // Simulate a silent no-op that exits zero with only an older file left.
      await mkdir(dir, { recursive: true });
      await writeFile(join(tempRoot, 'archive_pipeline.py'), '');
      for (const override of [
        { runId: 'f'.repeat(32) },
        { vodId: '10' },
        { durationSeconds: 121 },
        { stage: 'analyzing' },
        { highlightsSha256: undefined },
        { chaptersSha256: 'z'.repeat(64) },
      ]) {
        await writeFile(path, JSON.stringify({ ...receipt, ...override }));
        await expect(execute()).rejects.toThrow('integrity');
      }
      await writeFile(path, JSON.stringify(receipt));
      await utimes(path, 1, 1);
      const verified = await execute();
      if (!verified) throw new Error('missing verified receipt');
      expect(verified).toMatchObject({
        highlightsSha256: receipt.highlightsSha256,
        chaptersSha256: receipt.chaptersSha256,
      });
      await expect(execute('--preview')).rejects.toThrow('integrity');
      await writeFile(
        join(dir, 'preview-progress.json'),
        JSON.stringify(receipt),
      );
      await expect(execute('--preview')).resolves.toEqual(verified);
      // Simulate another run writing a different report while images load.
      await writeFile(
        path,
        JSON.stringify({ ...receipt, runId: 'c'.repeat(32), inputs: {} }),
      );
      const thumbnails = join(dir, 'thumbnails.json');
      await writeFile(
        thumbnails,
        JSON.stringify({ runId: 'f'.repeat(32), bytesTransferred: 987 }),
      );
      const report = await pipelineMetrics(dir, runId, {}, verified.progress);
      expect(report).toMatchObject({ version: '2.1.3', partial: true });
      expect(JSON.parse(report.metrics)).toMatchObject({
        audioBytes: 4321,
        thumbnailBytes: null,
      });
      await writeFile(
        thumbnails,
        JSON.stringify({ runId, bytesTransferred: 987 }),
      );
      await utimes(thumbnails, 1, 1);
      expect(
        JSON.parse(
          (await pipelineMetrics(dir, runId, {}, verified.progress)).metrics,
        ),
      ).toMatchObject({ thumbnailBytes: 987 });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  it('stops a timed out process and its subprocess', async () => {
    const root = await mkdtemp(join(tmpdir(), 'highlight-timeout-'));
    try {
      // Substitute Node for Python. Both test processes exit on their own even
      // if the timeout implementation regresses.
      await writeFile(
        join(root, 'archive_pipeline.py'),
        [
          "const child = require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{}, 15000)'],{stdio:'ignore', windowsHide:true})",
          "require('node:fs').writeFileSync('pids',JSON.stringify([process.pid,child.pid]))",
        ].join('\n'),
      );
      const config = new ConfigService({
        HIGHLIGHT_ANALYZER_PYTHON: process.execPath,
        HIGHLIGHT_PIPELINE_TIMEOUT_SECONDS: '5',
      });
      await expect(
        runPipeline(config, { analyzerDir: root, tempRoot: root }, 'prepare'),
      ).rejects.toThrow('timed out');
      const pids = JSON.parse(
        await readFile(join(root, 'pids'), 'utf8'),
      ) as number[];
      expect(pids).toHaveLength(2);
      for (const pid of pids) {
        expect(Number.isSafeInteger(pid)).toBe(true);
        expect(() => process.kill(pid, 0)).toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);
});
