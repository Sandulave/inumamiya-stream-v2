import { GoneException, ServiceUnavailableException } from '@nestjs/common';
import { HighlightsService } from './highlights.service';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  type TwitchService,
  type AppTwitchVideo,
} from '../twitch/twitch.service';
import { HighlightWorkerService } from './highlight-worker.service';
import { ArchiveAdminService } from './archive-admin.service';
import {
  HighlightStorageService,
  PublicationConflict,
} from './highlight-storage.service';
import { HighlightAnalysisLoader } from './highlight-analysis.loader';
import type { HighlightChaptersService } from './highlight-chapters.service';
import { ArchiveLibrary } from './archive-library.service';
import { ArchiveMonitor } from './archive-monitor';
import { control, observeArchives, setControl } from './archive-database';
import { indexPublished, readCatalog } from './archive-catalog';
import * as pipeline from './highlight-pipeline';

const video = {
  id: '132',
  type: 'archive',
  createdAt: '2025-01-10T00:00:00Z',
  title: '配信テスト',
  duration: '10m',
} as AppTwitchVideo;
const prior = { vodId: '132', durationSeconds: 600, momentCandidates: [] };
const ref = { vodId: '132', etag: 'prior', ref: 'local' };
let folder: string;
let service: HighlightWorkerService;
let library: ArchiveLibrary;
let storage: HighlightStorageService;
let list: jest.Mock;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'vod-lifecycle-'));
  const cfg = new ConfigService({
    HIGHLIGHT_WORKER_TEMP_DIR: folder,
    HIGHLIGHT_ANALYSIS_DIR: join(folder, 'out'),
  });
  library = new ArchiveLibrary(cfg);
  storage = HighlightStorageService.forPreview(join(folder, 'out'));
  list = jest.fn().mockResolvedValue([video]);
  service = new HighlightWorkerService(
    cfg,
    {
      getAllArchiveVideosByLogin: list,
      getStreamByLogin: jest.fn().mockResolvedValue(null),
    } as unknown as TwitchService,
    storage,
    {} as HighlightChaptersService,
  );
  jest.spyOn(ArchiveMonitor.prototype, 'deferred').mockResolvedValue(null);
  observeArchives(library.db, [video], undefined, 240, Date.now() - 600000);
});

describe('Discord completion announcements', () => {
  const webhook = 'https://discord.com/api/webhooks/42/fixture';

  function configure() {
    const config = new ConfigService({
      HIGHLIGHT_WORKER_TEMP_DIR: folder,
      HIGHLIGHT_ANALYSIS_DIR: join(folder, 'out'),
      DISCORD_ARCHIVE_ANALYSIS_WEBHOOK_URL: webhook,
    });
    service = new HighlightWorkerService(
      config,
      {
        getAllArchiveVideosByLogin: list,
        getStreamByLogin: jest.fn().mockResolvedValue(null),
      } as unknown as TwitchService,
      storage,
      {} as HighlightChaptersService,
    );
    return jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
  }

  it('posts only after a scheduled new publication succeeds', async () => {
    const send = configure();
    const publish = jest.spyOn(service, 'processVod').mockImplementation(() => {
      expect(send).not.toHaveBeenCalled();
      return Promise.resolve({});
    });
    expect((await service.run({ scheduled: true })).succeeded).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(control(library.db, 'discordPublished:132')).toBe('sent');
  });

  it('does not post when analysis fails', async () => {
    const send = configure();
    jest.spyOn(service, 'processVod').mockRejectedValue(new Error('failed'));
    expect((await service.run({ scheduled: true })).succeeded).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not post for an already published archive', async () => {
    const send = configure();
    jest.spyOn(storage, 'listAnalysisRefs').mockResolvedValue([ref]);
    jest.spyOn(storage, 'getAnalysis').mockResolvedValue(prior);
    const publish = jest.spyOn(service, 'processVod').mockResolvedValue({});
    expect((await service.run({ scheduled: true })).succeeded).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not post on a scheduled dry run', async () => {
    const send = configure();
    const publish = jest.spyOn(service, 'processVod').mockResolvedValue({});
    await service.run({ scheduled: true, dryRun: true });
    expect(publish).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not post for a manual run', async () => {
    const send = configure();
    jest.spyOn(service, 'processVod').mockResolvedValue({});
    expect((await service.run()).succeeded).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('scheduled R2 inventory reuse', () => {
  let settings: Record<string, string>;
  let isLive: boolean;
  let refs: jest.SpiedFunction<HighlightStorageService['listAnalysisRefs']>;
  let analyze: jest.SpiedFunction<HighlightWorkerService['processVod']>;
  const refresh = () => service.run({ scheduled: true });
  beforeEach(() => {
    settings = {
      HIGHLIGHT_ANALYSIS_DIR: join(folder, 'out'),
      HIGHLIGHT_WORKER_TEMP_DIR: folder,
      HIGHLIGHT_R2_INVENTORY_SECONDS: '3600',
      R2_ENDPOINT: 'https://local.invalid',
      R2_BUCKET: 'test-only',
      R2_ACCESS_KEY_ID: 'synthetic',
    };
    const config = {
      get: (name: string) => settings[name],
    } as unknown as ConfigService;
    isLive = false;
    service = new HighlightWorkerService(
      config,
      {
        getAllArchiveVideosByLogin: list,
        getStreamByLogin: () => Promise.resolve(isLive ? { id: '42' } : null),
      } as unknown as TwitchService,
      storage,
      {} as HighlightChaptersService,
    );
    jest.spyOn(storage, 'isR2Enabled').mockReturnValue(true);
    refs = jest.spyOn(storage, 'listAnalysisRefs').mockResolvedValue([ref]);
    jest.spyOn(storage, 'getAnalysis').mockResolvedValue(prior);
    analyze = jest.spyOn(service, 'processVod').mockResolvedValue({});
  });
  it.each(['changed-before-run', 'put-conflict', 'timeout', 'retry'])(
    'holds the approved version through %s, accepts an external repair and waits for new approval',
    async (why) => {
      const admin = new ArchiveAdminService(
        library,
        new ConfigService(settings),
      );
      const db = library.db;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      const start = Date.now();
      const job = () =>
        db
          .prepare(
            "SELECT request,failure,stage,retryAt FROM archives JOIN jobs USING(vodId) WHERE vodId='132'",
          )
          .get();
      await refresh();
      const { snapshot } = await admin.detail('132');
      const retry = {
        action: 'retry',
        vodId: '132',
        confirmPublish: true,
        snapshot,
      };
      if (why === 'retry') {
        db.exec("UPDATE jobs SET stage='failed',attempts=1");
        admin.command(retry);
      } else {
        admin.command({
          action: 'reanalyze',
          vodId: '132',
          confirmPublish: true,
          snapshot,
        });
      }
      const replace = () => {
        refs.mockResolvedValue([{ ...ref, etag: 'new' }]);
        jest.spyOn(storage, 'getAnalysis').mockResolvedValue({
          ...prior,
          analysis: { algorithmVersion: 'replacement' },
        });
      };
      const conflict = [{ vodId: '132', reason: 'publication_conflict' }];
      if (why === 'changed-before-run') replace();
      else if (why === 'put-conflict')
        analyze.mockRejectedValueOnce(new PublicationConflict());
      else {
        analyze.mockRejectedValueOnce(new Error('R2 timeout'));
        expect((await refresh()).failed).toHaveLength(1);
        expect(Number(job()?.retryAt)).toBeGreaterThan(start);
        replace();
        clock.mockReturnValue(start + 31 * 60_000);
      }
      expect((await refresh()).failed).toEqual(conflict);
      expect(job()).toMatchObject({
        stage: 'blocked',
        request: null,
        failure: 'publication_conflict',
      });
      expect(() => admin.command(retry)).toThrow();
      replace();
      clock.mockReturnValue(start + 62 * 60_000);
      expect((await refresh()).alreadyAnalyzed).toBe(1);
      expect(readCatalog(db, '132')?.analysis).toMatchObject({
        algorithmVersion: 'replacement',
      });
      expect(job()).toMatchObject({
        stage: 'blocked',
        request: null,
        failure: 'publication_conflict',
      });
      expect((await refresh()).target).toBe(0);
      expect(analyze).toHaveBeenCalledTimes(
        why === 'changed-before-run' ? 0 : 1,
      );
      const fresh = { ...video, id: '133', createdAt: '2025-01-11T00:00:00Z' };
      list.mockResolvedValue([fresh, video]);
      await refresh();
      clock.mockReturnValue(start + 70 * 60_000);
      expect((await refresh()).succeeded).toBe(1);
      expect(analyze.mock.calls.at(-1)?.[0].id).toBe('133');
      expect(() => admin.command(retry)).toThrow();
      admin.command({
        ...retry,
        snapshot: (await admin.detail('132')).snapshot,
      });
      expect((await refresh()).succeeded).toBe(1);
      expect(analyze.mock.calls.at(-1)?.[0].id).toBe('132');
      expect(analyze.mock.calls.at(-1)?.[1]?.guard).toEqual({
        expectedEtag: 'new',
      });
      expect(control(db, 'writeBase:132')).toBeUndefined();
    },
  );

  it.each([
    'same',
    'changed',
    'failed-read',
    'gone',
    'create-only',
    'no-approval',
  ])(
    'limits an unconfirmed storage identity to the snapshot that was shown (%s)',
    async (outcome) => {
      await refresh();
      const db = library.db;
      const admin = new ArchiveAdminService(
        library,
        new ConfigService(settings),
      );
      const { snapshot } = await admin.detail('132');
      if (outcome === 'failed-read')
        db.exec("UPDATE jobs SET stage='failed',attempts=1");
      else db.exec("UPDATE jobs SET stage='published',etag=NULL");
      if (outcome === 'create-only') {
        db.exec(
          "UPDATE archives SET completedAt=NULL; UPDATE jobs SET stage='failed',attempts=1",
        );
        admin.command({
          action: 'retry',
          vodId: '132',
          confirmPublish: true,
          snapshot: null,
        });
      } else if (outcome === 'failed-read') {
        admin.command({
          action: 'retry',
          vodId: '132',
          confirmPublish: true,
          snapshot,
        });
      } else if (outcome === 'no-approval') {
        db.exec("UPDATE archives SET request='reanalyze',requestedAt=1");
      } else {
        admin.command({
          action: 'reanalyze',
          vodId: '132',
          confirmPublish: true,
          snapshot,
        });
      }
      if (outcome === 'changed' || outcome === 'failed-read')
        jest.spyOn(storage, 'getAnalysis').mockResolvedValue({
          ...prior,
          analysis: { algorithmVersion: 'other' },
        });
      if (outcome === 'gone') refs.mockResolvedValue([]);
      const run = await refresh();
      if (outcome === 'same') {
        expect(run.succeeded).toBe(1);
        expect(analyze.mock.calls[0][1]?.guard).toEqual({
          expectedEtag: 'prior',
        });
      } else {
        expect(run.failed).toEqual([
          { vodId: '132', reason: 'publication_conflict' },
        ]);
        expect(analyze).not.toHaveBeenCalled();
      }
    },
  );

  it('skips only idle listings, always checks Twitch and bounds the age even across clock changes', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const start = Date.now();
    for (const seconds of [0, 600, 1200, 1800, 2400, 3000, 3600]) {
      clock.mockReturnValue(start + seconds * 1000);
      const result = await refresh();
      expect(result.alreadyAnalyzed).toBe(1);
      expect(result.target).toBe(0);
    }
    expect(refs).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(7);
    clock.mockReturnValue(start + 3500000);
    await refresh();
    expect(refs).toHaveBeenCalledTimes(3);
    const memo = control(library.db, 'r2Inventory');
    expect(memo).toMatch(/^\d+:[0-9a-f]{64}$/);
    clock.mockRestore();
  });
  it.each([
    'new',
    'title',
    'length',
    'empty',
    'live',
    'bucket',
    'key',
    'request',
    'damaged',
    'manual',
    'dry',
    'fallback',
    'policy',
    'prior failure',
  ])('forces fresh inventory on %s', async (why) => {
    expect((await refresh()).alreadyAnalyzed).toBe(1);
    await refresh();
    expect(refs).toHaveBeenCalledTimes(1);
    switch (why) {
      case 'new':
        list.mockResolvedValue([video, { ...video, id: '999' }]);
        break;
      case 'title':
        list.mockResolvedValue([{ ...video, title: 'changed' }]);
        break;
      case 'length':
        list.mockResolvedValue([{ ...video, duration: '12m' }]);
        break;
      case 'empty':
        list.mockResolvedValue([]);
        break;
      case 'live':
        isLive = true;
        break;
      case 'bucket':
        settings.R2_BUCKET = 'other';
        break;
      case 'key':
        settings.R2_ACCESS_KEY_ID = 'other';
        break;
      case 'request': {
        const admin = new ArchiveAdminService(
          library,
          new ConfigService(settings),
        );
        admin.command({
          action: 'reanalyze',
          vodId: '132',
          confirmPublish: true,
          snapshot: (await admin.detail('132')).snapshot,
        });
        break;
      }
      case 'damaged':
        library.db.exec('DELETE FROM search_docs');
        break;
      case 'fallback':
        library.db.exec("UPDATE jobs SET stage='published'");
        break;
      case 'policy':
        delete settings.HIGHLIGHT_R2_INVENTORY_SECONDS;
        break;
      case 'prior failure':
        library.db.exec("UPDATE jobs SET stage='failed'");
        break;
    }
    await service.run({ scheduled: why !== 'manual', dryRun: why === 'dry' });
    expect(refs).toHaveBeenCalledTimes(2);
    if (why === 'request')
      expect(analyze).toHaveBeenCalledWith(
        video,
        expect.objectContaining({ guard: { expectedEtag: 'prior' } }),
      );
    if (why === 'damaged')
      expect((await library.search({ q: '配信テスト' })).total).toBe(1);
    if (why === 'empty')
      expect(library.status(video.id).availability).toBe('expired');
  });
  it.each(['storage', 'index'])(
    'limits stale publication reads after a %s failure, then recovers without writing',
    async (mode) => {
      const db = library.db;
      const admin = new ArchiveAdminService(
        library,
        new ConfigService(settings),
      );
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      await refresh();
      expect((await library.search({ q: '配信テスト' })).total).toBe(1);
      refs.mockResolvedValue([{ ...ref, etag: 'updated' }]);
      // The verified idle inventory is still valid until the configured refresh.
      clock.mockReturnValue(Date.now() + 3600_000);
      const load = jest.spyOn(storage, 'getAnalysis').mockClear();
      if (mode === 'storage')
        load.mockRejectedValue(new Error('R2 interruption'));
      else
        db.exec(
          "CREATE TRIGGER fail_index BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT,'offline'); END;",
        );
      for (let retry = 0; retry < 5; retry++) {
        const failed = await refresh();
        expect(failed.failed).toEqual([
          {
            vodId: '132',
            reason: mode === 'index' ? 'index_failed' : 'storage',
          },
        ]);
        expect((await library.search({ q: '配信テスト' })).total).toBe(0);
        expect((await refresh()).target).toBe(0);
        expect(load).toHaveBeenCalledTimes(retry + 1);
        clock.mockReturnValue(Date.now() + 5 * 3600_000);
      }
      expect(db.prepare('SELECT stage,attempts FROM jobs').get()).toMatchObject(
        { stage: 'blocked', attempts: 5 },
      );
      await refresh();
      expect(load).toHaveBeenCalledTimes(5);
      refs.mockResolvedValue([{ ...ref, etag: 'repair' }]);
      for (const [idx, wait] of [30, 60, 120].entries()) {
        expect((await refresh()).failed).toHaveLength(1);
        expect(load).toHaveBeenCalledTimes(idx + 6);
        clock.mockReturnValue(Date.now() + wait * 60_000 - 1);
        await refresh();
        expect(load).toHaveBeenCalledTimes(idx + 6);
        clock.mockReturnValue(Date.now() + 1);
      }
      if (mode === 'storage') load.mockResolvedValue(prior);
      else db.exec('DROP TRIGGER fail_index');
      await refresh();
      expect(load).toHaveBeenCalledTimes(8);
      admin.command({ action: 'refreshIndex', vodId: '132' });
      expect((await refresh()).alreadyAnalyzed).toBe(1);
      expect(load).toHaveBeenCalledTimes(9);
      expect((await library.search({ q: '配信テスト' })).total).toBe(1);
      expect(control(db, 'indexError:132')).toBeUndefined();
      expect(analyze).not.toHaveBeenCalled();
    },
  );

  it('automatically rechecks an external repair without releasing a write conflict', async () => {
    const db = library.db;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    await refresh();
    db.exec(
      "UPDATE jobs SET stage='blocked',etag=NULL; UPDATE archives SET failure='publication_conflict'",
    );
    const load = jest
      .spyOn(storage, 'getAnalysis')
      .mockClear()
      .mockRejectedValueOnce(new Error('R2 timeout'));
    expect((await refresh()).failed).toHaveLength(1);
    expect(control(db, 'indexError:132')).toMatch(/^verify:1:/);
    const admin = new ArchiveAdminService(library, new ConfigService(settings));
    const info = (await admin.overview()).archives[0];
    expect(info).toMatchObject({
      indexError: 1,
      verificationAt: Date.now() + 30 * 60_000,
    });
    expect(info).not.toHaveProperty('pendingIndex');
    await refresh();
    expect(load).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(Date.now() + 30 * 60_000);
    expect((await refresh()).alreadyAnalyzed).toBe(1);
    expect(load).toHaveBeenCalledTimes(2);
    expect(control(db, 'indexError:132')).toBeUndefined();
    expect(
      db
        .prepare('SELECT stage,failure FROM archives JOIN jobs USING(vodId)')
        .get(),
    ).toMatchObject({ stage: 'blocked', failure: 'publication_conflict' });
    expect(analyze).not.toHaveBeenCalled();
  });

  it('does not revive an earlier success after a failed refresh', async () => {
    await refresh();
    settings.R2_BUCKET = 'changed';
    refs.mockRejectedValueOnce(new Error('R2 unavailable'));
    await expect(refresh()).rejects.toThrow('R2 unavailable');
    settings.R2_BUCKET = 'test-only';
    await refresh();
    expect(refs).toHaveBeenCalledTimes(3);
  });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await library.onModuleDestroy();
  await rm(folder, { recursive: true, force: true });
});
it('leaves the last valid inventory intact on an invalid page even in manual mode', async () => {
  const deletion = jest.spyOn(storage, 'deleteAnalysis');
  list.mockResolvedValue([{ ...video, id: undefined }]);
  await expect(service.run()).rejects.toThrow('Invalid Twitch');
  await expect(
    service.syncObsoleteAnalysisJson(new Set(['not-an-id']), folder, false),
  ).rejects.toThrow();
  expect(library.status('132').availability).toBe('available');
  expect(deletion).not.toHaveBeenCalled();
});
it('keeps legacy fallback distinct from a failed availability or correction check', () => {
  expect(library.effective({ ...prior, vodId: '180' }).status.state).toBe(
    'complete',
  );
  indexPublished(library.db, prior);
  expect(
    library.effective({
      ...prior,
      durationSeconds: 599,
      analysis: { algorithmVersion: 'legacy' },
    }).status.state,
  ).toBe('complete');
  expect(() =>
    library.effective({
      ...prior,
      durationSeconds: 599,
      analysis: { algorithmVersion: '2.1.3' },
    }),
  ).toThrow(ServiceUnavailableException);
  library.db.exec(
    "INSERT INTO revisions(vodId,snapshot,at,createdAt,original,changes) VALUES('132','s',1,2,'{}','broken')",
  );
  expect(() => library.effective(prior)).toThrow(ServiceUnavailableException);
  library.db.exec('ALTER TABLE archives RENAME TO unavailable_archives');
  expect(() => library.status('132', prior)).toThrow(
    ServiceUnavailableException,
  );
  expect(() => library.assertListed('132')).toThrow(
    ServiceUnavailableException,
  );
  expect(() => library.effective(prior)).toThrow(ServiceUnavailableException);
});

it('withdraws a previously indexed time range until the new length has been checked', () => {
  indexPublished(library.db, prior);
  library.db.exec("UPDATE archives SET advanced='complete',advancedAttempts=1");
  observeArchives(library.db, [{ ...video, duration: '10m1s' }], undefined, 0);
  expect(library.status('132')).toMatchObject({
    state: 'waiting',
    advanced: 'none',
  });
  expect(() => library.assertListed('132')).toThrow(
    ServiceUnavailableException,
  );
  expect(() => library.effective(prior)).toThrow(ServiceUnavailableException);
  indexPublished(library.db, { ...prior, durationSeconds: 601 });
  expect(
    library.effective({ ...prior, durationSeconds: 601 }).status.state,
  ).toBe('complete');
});

it('returns the page before slow clips, shares requests and reports late failures once', async () => {
  indexPublished(library.db, prior);
  jest.spyOn(storage, 'getAnalysis').mockResolvedValue(prior);
  jest.spyOn(storage, 'listThumbnailTimestamps').mockResolvedValue(new Set());
  const getArchiveClips = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('temporary')), 600);
        }),
    )
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ clips: [], partial: false }), 500);
        }),
    );
  const viewer = new HighlightsService(
    new HighlightAnalysisLoader(storage),
    { getArchiveClips } as unknown as TwitchService,
    storage,
    library,
  );
  jest.useFakeTimers();
  try {
    const fast = () =>
      viewer.getVodMoments('132', { sort: 'timestamp', deferClips: true });
    const slow = () => viewer.getVodMoments('132', { sort: 'timestamp' });
    const a = fast(),
      b = fast();
    await jest.advanceTimersByTimeAsync(201);
    for (const item of [a, b])
      await expect(item).resolves.toMatchObject({
        clipStatus: 'pending',
        moments: [],
      });
    expect(getArchiveClips).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(400);
    await expect(fast()).resolves.toMatchObject({ clipStatus: 'unavailable' });
    expect(getArchiveClips).toHaveBeenCalledTimes(1);
    const c = slow();
    const filtered = viewer.getVodMoments('132', {
      sort: 'timestamp',
      deferClips: true,
      hasClips: true,
    });
    const sorted = viewer.getVodMoments('132', {
      sort: 'clips',
      deferClips: true,
    });
    await jest.advanceTimersByTimeAsync(501);
    for (const item of [c, filtered, sorted])
      await expect(item).resolves.toMatchObject({ clipStatus: 'ready' });
    expect(getArchiveClips).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it.each(['moments', 'timeline', 'chapters', 'thumbnail'])(
  'checks for expiry after loading %s',
  async (part) => {
    indexPublished(library.db, prior);
    const expire = () => observeArchives(library.db, [], undefined, 0);
    const twitch = {
      getArchiveClips: jest.fn(() => {
        expire();
        return Promise.resolve({ clips: [], partial: false });
      }),
    } as unknown as TwitchService;
    jest.spyOn(storage, 'getAnalysis').mockImplementation(() => {
      if (part !== 'moments') expire();
      return Promise.resolve(prior);
    });
    jest.spyOn(storage, 'getThumbnail').mockImplementation(() => {
      expire();
      return Promise.resolve(Buffer.from('sample'));
    });
    jest.spyOn(storage, 'listThumbnailTimestamps').mockResolvedValue(new Set());
    const viewer = new HighlightsService(
      new HighlightAnalysisLoader(storage),
      twitch,
      storage,
      library,
    );
    const request =
      part === 'moments'
        ? viewer.getVodMoments('132', { sort: 'timestamp' })
        : part === 'timeline'
          ? viewer.getVodTimeline('132')
          : part === 'chapters'
            ? viewer.getVodChapters('132')
            : viewer.getVodThumbnail('132', '10');
    await expect(request).rejects.toThrow(GoneException);
    expect(library.status('132').state).toBe('expired');
  },
);

it('hides pre-sync expired objects without inventing a status for unobserved ids', async () => {
  jest
    .spyOn(storage, 'listAnalysisRefs')
    .mockResolvedValue([ref, { ...ref, vodId: '173' }]);
  jest.spyOn(storage, 'getAnalysis').mockResolvedValue(prior);
  await service.run({ scheduled: true });
  expect(() => library.assertListed('173')).toThrow();
  expect(library.status('173', { ...prior, vodId: '173' }).state).toBe(
    'expired',
  );
  expect(library.status('174').state).toBe('unknown');
  observeArchives(library.db, [video, { ...video, id: '173' }], undefined, 240);
  expect(library.status('173').availability).toBe('available');
});
it.each([true, false])(
  'withdraws missing results, preserves history and recovers with an unchanged etag, R2=%s',
  async (r2) => {
    indexPublished(library.db, prior);
    const refs = jest
      .spyOn(storage, 'listAnalysisRefs')
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue([]);
    jest.spyOn(storage, 'isR2Enabled').mockReturnValue(r2);
    const get = jest.spyOn(storage, 'getAnalysis').mockResolvedValue(null);
    const rerun = jest
      .spyOn(service, 'processVod')
      .mockRejectedValue(new Error('pipeline'));
    await expect(service.run({ scheduled: true })).rejects.toThrow();
    expect(library.status('132').state).toBe('complete');
    expect((await library.search({ q: '配信テスト' })).total).toBe(1);
    await service.run({ scheduled: true });
    expect(rerun).toHaveBeenCalledTimes(1);
    expect(library.status('132').state).toBe('waiting');
    expect((await library.search({ q: '配信テスト' })).total).toBe(0);
    expect(readCatalog(library.db, '132')?.vodId).toBe('132');
    // A restored result can be verified even after exhausting retries.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    for (let i = 0; i < 4; i++) {
      clock.mockReturnValue(Date.now() + 25 * 60 * 60_000);
      await service.run({ scheduled: true });
    }
    expect(rerun).toHaveBeenCalledTimes(5);
    expect(library.db.prepare('SELECT stage FROM jobs').get()?.stage).toBe(
      'blocked',
    );
    refs.mockResolvedValue([ref]);
    get.mockResolvedValue(prior);
    const ok = await service.run({ scheduled: true });
    expect(ok.alreadyAnalyzed).toBe(1);
    expect(rerun).toHaveBeenCalledTimes(5);
    expect(library.db.prepare('SELECT stage FROM jobs').get()?.stage).toBe(
      'verified',
    );
    expect(control(library.db, 'indexError:132')).toBeUndefined();
    expect(library.status('132').state).toBe('complete');
    expect((await library.search({ q: '配信テスト' })).total).toBe(1);
  },
);
it('treats timer contention as waiting without closing an active run', async () => {
  const lock = join(folder, '.worker.lock');
  expect(await service.acquireLock(lock)).toBe(true);
  const monitor = new ArchiveMonitor(library.db, folder, 'scheduled');
  monitor.stage('preparing', '132');
  try {
    for (const advanced of [false, true]) {
      const busy = await service.run({ scheduled: true, advanced });
      expect(busy).toMatchObject({
        target: 0,
        waiting: 'worker_busy',
        failed: [],
      });
    }
    expect((await service.run()).failed[0].vodId).toBe('worker-lock');
    expect(
      library.db.prepare('SELECT stage,finishedAt FROM runs').get(),
    ).toMatchObject({ stage: 'preparing', finishedAt: null });
    expect(list).not.toHaveBeenCalled();
  } finally {
    await service.releaseLock(lock);
  }
});

it('advances the oldest-first counter only on basic backlog work, despite an intervening advanced timer', async () => {
  const newer = { ...video, id: '134', createdAt: '2025-01-14T00:00:00Z' };
  list.mockResolvedValue([video, newer]);
  observeArchives(
    library.db,
    [video, newer],
    undefined,
    0,
    Date.now() - 600_000,
  );
  const run = jest.spyOn(service, 'processVod').mockResolvedValue({});
  for (let iteration = 0; iteration < 2; iteration++) {
    for (let i = 0; i < 3; i++) await service.run({ scheduled: true });
    await service.run({ scheduled: true, advanced: true });
    await service.run({ scheduled: true });
  }
  expect(run.mock.calls.map(([v]) => v.id)).toEqual([
    '134',
    '134',
    '134',
    '132',
    '134',
    '134',
    '134',
    '132',
  ]);
});

it('runs only the bounded cache cleanup when the disk remains full', async () => {
  const deferred = jest
    .spyOn(ArchiveMonitor.prototype, 'deferred')
    .mockResolvedValue('capacity');
  await mkdir(join(folder, 'cache-v2'));
  const run = jest.spyOn(pipeline, 'runPipeline').mockResolvedValue();
  const result = await service.run({ scheduled: true });
  expect(result.waiting).toBe('capacity');
  expect(deferred).toHaveBeenCalledTimes(2);
  expect(run.mock.calls.map((c) => c[2])).toEqual(['prune']);
  expect(list).not.toHaveBeenCalled();
});
it.each(['retry', 'preview'])(
  'keeps %s queued when an orphan holds the cache lock',
  async (request) => {
    library.db.exec(
      "INSERT INTO jobs VALUES ('132','10m','failed',NULL,4,0,0)",
    );
    library.db
      .prepare('UPDATE archives SET request=?,requestedAt=1')
      .run(request);
    jest
      .spyOn(HighlightWorkerService.prototype, 'processVod')
      .mockRejectedValue(new pipeline.PipelineFailure('prepare', 31));
    const result = await service.run({ scheduled: true });
    expect(result.waiting).toBe('cache_busy');
    expect(result.failed).toEqual([]);
    expect(
      library.db.prepare('SELECT attempts FROM jobs').get()?.attempts,
    ).toBe(4);
    expect(
      library.db.prepare('SELECT request,previewError FROM archives').get(),
    ).toMatchObject({ request, previewError: null });
  },
);
it('treats an idle cleanup lock as a deferral, without losing maintenance requests', async () => {
  setControl(library.db, 'prune', '1');
  jest
    .spyOn(pipeline, 'runPipeline')
    .mockRejectedValue(new pipeline.PipelineFailure('prune', 31));
  const status = await service.run({ scheduled: true });
  expect(status.waiting).toBe('cache_busy');
  expect(control(library.db, 'prune')).toBe('1');
  expect(
    library.db
      .prepare('SELECT stage,error,failed FROM runs ORDER BY id DESC LIMIT 1')
      .get(),
  ).toMatchObject({ stage: 'waiting', error: 'cache_busy', failed: 0 });
});
it('does not spend the fifth retry on a deliberate pause', async () => {
  library.db.exec(
    "INSERT INTO jobs VALUES ('132','10m','failed',NULL,4,0,0);UPDATE archives SET request='retry',requestedAt=1",
  );
  jest.spyOn(service, 'processVod').mockImplementation(() => {
    setControl(library.db, 'paused', '1');
    return Promise.reject(new Error('Worker interrupted by pause'));
  });
  expect((await service.run({ scheduled: true })).waiting).toBe('paused');
  expect(
    library.db.prepare('SELECT stage,attempts FROM jobs').get(),
  ).toMatchObject({ stage: 'paused', attempts: 4 });
  expect(
    library.db.prepare('SELECT request FROM archives').get()?.request,
  ).toBe('retry');
});
it('coalesces simultaneous reads, clears failures and does not expose storage paths', async () => {
  const loader = new HighlightAnalysisLoader(storage);
  const get = jest.spyOn(storage, 'getAnalysis').mockResolvedValue(prior);
  await Promise.all([1, 2, 3].map(() => loader.findByVodId('132')));
  expect(get).toHaveBeenCalledTimes(1);
  get.mockRejectedValueOnce(new Error('/private/config.json'));
  await expect(loader.findByVodId('132')).rejects.toThrow(
    '解析結果を読み込めませんでした',
  );
  await expect(loader.findByVodId('132')).resolves.toEqual(prior);
  expect(get).toHaveBeenCalledTimes(3);
});
