import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import type { AppTwitchVideo, TwitchService } from '../twitch/twitch.service';
import { HighlightWorkerService } from './highlight-worker.service';
import { HighlightStorageService } from './highlight-storage.service';
import type { HighlightChaptersService } from './highlight-chapters.service';
import { HighlightWorkerState } from './highlight-worker-state';
import {
  observeArchives,
  openArchiveDatabase,
  setControl,
  control,
  MAX_ATTEMPTS,
  atomic,
} from './archive-database';
import { waitReason, ArchiveMonitor } from './archive-monitor';
import * as monitor from './archive-monitor';
import { parseWorkerOptions } from './highlight-worker-options';

const video = {
  id: '97',
  title: 'test',
  streamId: '1',
  createdAt: '2025-05-15T00:00:00Z',
  duration: '10m',
  type: 'archive',
  userLogin: 'inumamiya',
  userId: '2',
} as AppTwitchVideo;
const root = () => mkdtempSync(join(tmpdir(), 'archive-v2-test-'));
const bytes = 1024 * 1024;
const good = {
  loadPerCpu: 0.3,
  availableBytes: 2048 * bytes,
  diskBytes: 20480 * bytes,
};
const config = { get: () => undefined } as unknown as ConfigService;

afterEach(() => jest.restoreAllMocks());

it('upgrades an existing jobs db without losing its rows, rejects future versions and rolls back failed writes', () => {
  const file = join(root(), 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE jobs(vodId TEXT PRIMARY KEY, duration TEXT, stage TEXT, etag TEXT, attempts INTEGER, retryAt INTEGER, updatedAt INTEGER); INSERT INTO jobs VALUES('97','10m','verified','x',0,0,1)",
  );
  legacy.close();
  const worker = HighlightWorkerState.tryOpen(file)!;
  try {
    expect(worker.get('97', '10m')?.etag).toBe('x');
    expect(HighlightWorkerState.tryOpen(file)).toBeNull();
    const api = openArchiveDatabase(file);
    try {
      expect(() =>
        atomic(api, () => {
          setControl(api, 'paused', '1');
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(control(worker.db, 'paused')).toBeUndefined();
      setControl(api, 'paused', '1');
      expect(control(worker.db, 'paused')).toBe('1');
      api.exec('PRAGMA user_version=999');
    } finally {
      api.close();
    }
  } finally {
    worker.close();
  }
  expect(() => openArchiveDatabase(file)).toThrow('Unsupported');
});

it('requires stable duration, non-live status and a past end, and hides removed videos while preserving metadata', () => {
  const state = HighlightWorkerState.tryOpen(join(root(), 'test.db'))!;
  const now = Date.parse(video.createdAt) + 3600_000;
  const isReady = () => state.orders().get('97')?.ready;
  try {
    observeArchives(state.db, [video], '1', 240, now);
    expect(isReady()).toBe(0);
    observeArchives(state.db, [video], undefined, 240, now + 600_000);
    expect(isReady()).toBe(0);
    const changed = { ...video, duration: '15m' };
    observeArchives(state.db, [changed], undefined, 240, now + 1200_000);
    expect(isReady()).toBe(0);
    observeArchives(state.db, [changed], undefined, 240, now + 1800_000);
    expect(isReady()).toBe(1);
    expect(() =>
      observeArchives(state.db, [{ ...video, duration: '' }], undefined, 240),
    ).toThrow();
    expect(isReady()).toBe(1);
    observeArchives(state.db, [], undefined, 240);
    expect(isReady()).toBeUndefined();
    expect(
      state.db.prepare('SELECT title,available FROM archives').get(),
    ).toMatchObject({ title: 'test', available: 0 });
  } finally {
    state.close();
  }
});

it('accounts for interruptions, caps retries and preserves later requests', () => {
  const state = HighlightWorkerState.tryOpen(join(root(), 'test.db'))!;
  try {
    observeArchives(state.db, [video], undefined, 0);
    state.record('97', '10m', 'preparing');
    state.recover();
    state.recover();
    expect(state.get('97', '10m')).toMatchObject({
      attempts: 1,
      stage: 'failed',
    });
    for (let i = 1; i < MAX_ATTEMPTS; i++)
      state.record('97', '10m', 'failed', null, 'timeout');
    expect(state.get('97', '10m')).toMatchObject({
      attempts: 5,
      stage: 'blocked',
      retryAt: 0,
    });
    expect(state.get('97', '11m')).toBeUndefined();
    state.db.exec("UPDATE archives SET request='retry',requestedAt=5");
    const order = state.orders().get('97');
    state.db.exec("UPDATE archives SET request='preview',requestedAt=6");
    state.acknowledge('97', order);
    expect(state.orders().get('97')?.request).toBe('preview');
    state.acknowledge('97', state.orders().get('97'));
    expect(state.orders().get('97')?.request).toBeNull();
  } finally {
    state.close();
  }
});

it('distinguishes memory, CPU and disk pressure before starting transfers', () => {
  expect(waitReason(good, config)).toBeNull();
  expect(waitReason({ ...good, diskBytes: 0, availableBytes: 0 }, config)).toBe(
    'memory',
  );
  expect(waitReason({ ...good, diskBytes: 0, loadPerCpu: 2 }, config)).toBe(
    'load',
  );
  for (const value of ['0', '102401', '32.5']) {
    expect(() =>
      waitReason(good, new ConfigService({ HIGHLIGHT_MIN_FREE_MIB: value })),
    ).toThrow('MIN_FREE_MIB');
  }
  expect(waitReason({ ...good, loadPerCpu: 2 }, config)).toBe('load');
  expect(waitReason({ ...good, availableBytes: 512 * bytes }, config)).toBe(
    'memory',
  );
  expect(
    waitReason({ ...good, availableBytes: 800 * bytes }, config, true),
  ).toBe('memory');
  expect(waitReason({ ...good, diskBytes: 100 * bytes }, config)).toBe(
    'capacity',
  );
  expect(() =>
    parseWorkerOptions(['--scheduled', '--mode=missing-all']),
  ).toThrow();
  expect(() => parseWorkerOptions(['--scheduled', '--preview=12'])).toThrow();
});

it('persists rate-limit time without storing the token or error body', async () => {
  const path = root();
  const db = openArchiveDatabase(join(path, 'file.db'));
  try {
    const run = new ArchiveMonitor(db, path, 'scheduled');
    const retryAt = Date.now() + 3600_000;
    await run.finish(
      undefined,
      Object.assign(new Error('429 private text'), { retryAt }),
    );
    expect(control(db, 'twitchRetryAt')).toBe(String(retryAt));
    expect(await run.deferred(config)).toBe('rate_limited');
    expect(
      JSON.stringify(db.prepare('SELECT * FROM runs').all()),
    ).not.toContain('private');
  } finally {
    db.close();
  }
});

it('runs only one prioritized ready VOD, ignores a blocked job and pauses before any network access', async () => {
  jest
    .spyOn(monitor.ArchiveMonitor.prototype, 'deferred')
    .mockImplementation(function (this: ArchiveMonitor) {
      return Promise.resolve(this.paused() ? 'paused' : null);
    });
  const path = root();
  const db = openArchiveDatabase(join(path, 'worker-v2.sqlite'));
  const list = jest
    .fn()
    .mockResolvedValue([video, { ...video, id: '98' }, { ...video, id: '99' }]);
  const twitch = {
    getAllArchiveVideosByLogin: list,
    getStreamByLogin: jest.fn().mockResolvedValue(null),
  } as unknown as TwitchService;
  const cfg = new ConfigService({
    HIGHLIGHT_WORKER_TEMP_DIR: path,
    HIGHLIGHT_ANALYSIS_DIR: join(path, 'out'),
  });
  const service = new HighlightWorkerService(
    cfg,
    twitch,
    HighlightStorageService.forPreview(join(path, 'out')),
    {} as HighlightChaptersService,
  );
  const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
  try {
    expect((await service.run({ scheduled: true })).deferred).toBe(3);
    db.exec(
      "UPDATE archives SET stableSince=0; UPDATE archives SET priority=9 WHERE vodId='98'; INSERT INTO jobs VALUES ('97','10m','blocked',NULL,5,0,0)",
    );
    const summary = await service.run({ scheduled: true });
    expect(summary.succeeded).toBe(1);
    expect(summary.deferred).toBe(1);
    expect(processVod.mock.calls[0][0].id).toBe('98');
    setControl(db, 'paused', '1');
    expect((await service.run({ scheduled: true })).waiting).toBe('paused');
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});
