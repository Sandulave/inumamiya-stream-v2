import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, stat, utimes, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { ConfigService } from '@nestjs/config';
import { HighlightWorkerService } from './highlight-worker.service';
import { HighlightStorageService } from './highlight-storage.service';
import { HighlightChaptersService } from './highlight-chapters.service';
import { AppTwitchVideo, TwitchService } from '../twitch/twitch.service';

import * as pipeline from './highlight-pipeline';
import { readLegacyTimeline } from './highlight-legacy-timeline';

afterEach(() => {
  jest.restoreAllMocks();
});

type MockS3Command = {
  input: Record<string, unknown>;
};

function createVideo(overrides: Partial<AppTwitchVideo> = {}): AppTwitchVideo {
  return {
    id: '2845096588',
    streamId: 'stream-1',
    userId: 'user-id',
    userLogin: 'inumamiya',
    userName: 'いぬまみや',
    title: 'test vod',
    description: '',
    createdAt: '2026-08-13T00:00:00Z',
    publishedAt: '2026-08-13T00:00:00Z',
    url: 'https://www.twitch.tv/videos/2845096588',
    thumbnailUrl: '',
    viewCount: 1,
    language: 'ja',
    type: 'archive',
    duration: '5h13m',
    ...overrides,
  };
}

function createService(env: Record<string, string | undefined> = {}) {
  const configService = {
    get: jest.fn((key: string) => env[key]),
  } as unknown as ConfigService;
  const twitchService = {
    getArchiveVideosByLogin: jest.fn(),
    getAllArchiveVideosByLogin: jest.fn(),
    getStreamByLogin: jest.fn(),
    confirmArchive: jest.fn().mockResolvedValue(true),
  } as unknown as jest.Mocked<TwitchService>;
  const storageService = new HighlightStorageService(configService);
  const chaptersService = {
    getChapters: jest.fn().mockResolvedValue([]),
  } as unknown as jest.Mocked<HighlightChaptersService>;
  const service = new HighlightWorkerService(
    configService,
    twitchService,
    storageService,
    chaptersService,
  );

  return { service, storageService, twitchService, chaptersService };
}

function getCommandInput(
  send: jest.Mock,
  index: number,
): Record<string, unknown> {
  const calls = send.mock.calls as unknown as Array<[MockS3Command]>;
  const command = calls[index]?.[0];

  if (!command) {
    throw new Error(`S3 command was not called at index ${index}`);
  }

  return command.input;
}

describe('HighlightWorkerService', () => {
  async function createTempPaths() {
    const root = await mkdtemp(join(tmpdir(), 'highlight-worker-'));
    const analyzerDir = join(root, 'tools', 'highlight-analyzer');
    const analyzerOutputDir = join(analyzerDir, 'output');
    const tempRoot = join(root, 'tools', 'highlight-worker-temp');

    return {
      workspaceRoot: root,
      analyzerDir,
      analyzerOutputDir,
      tempRoot,
    };
  }

  function useTempPaths(
    service: HighlightWorkerService,
    paths: Awaited<ReturnType<typeof createTempPaths>>,
  ) {
    jest.spyOn(service, 'resolvePaths').mockReturnValue(paths);
  }

  it('skips a VOD when a valid finalized analysis JSON already exists', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '2845096588.json'),
      JSON.stringify({ vodId: '2845096588', momentCandidates: [] }),
    );

    await expect(
      service.isAnalysisComplete('2845096588', paths.analyzerOutputDir),
    ).resolves.toBe(true);
  });

  it('treats vodId mismatch and broken JSON as not analyzed', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '2845096588.json'),
      JSON.stringify({ vodId: '999', momentCandidates: [] }),
    );

    await expect(
      service.isAnalysisComplete('2845096588', paths.analyzerOutputDir),
    ).resolves.toBe(false);

    await writeFile(
      join(paths.analyzerOutputDir, '2845096588.json'),
      '{broken',
    );

    await expect(
      service.isAnalysisComplete('2845096588', paths.analyzerOutputDir),
    ).resolves.toBe(false);
  });

  it.each([
    { durationSeconds: 2149, complete: false },
    { durationSeconds: 44457, complete: true },
    { durationSeconds: 44397, complete: true },
    { durationSeconds: 44396, complete: false },
    { durationSeconds: 44518, complete: false },
    { durationSeconds: undefined, complete: false },
    { durationSeconds: 0, complete: false },
    { durationSeconds: '44457', complete: false },
    { durationSeconds: 44457, timelineDuration: 2149, complete: false },
    { durationSeconds: 2149, timelineDuration: 44457, complete: false },
    { durationSeconds: undefined, timelineDuration: 44457, complete: true },
  ])(
    'checks archive coverage for $durationSeconds seconds and timeline $timelineDuration',
    async ({ durationSeconds, timelineDuration, complete }) => {
      const paths = await createTempPaths();
      const { service } = createService();
      await mkdir(paths.analyzerOutputDir, { recursive: true });
      await writeFile(
        join(paths.analyzerOutputDir, '2845096588.json'),
        JSON.stringify({
          vodId: '2845096588',
          durationSeconds,
          momentCandidates: [],
          ...(timelineDuration === undefined
            ? {}
            : {
                visualizationTimeline: {
                  durationSeconds: timelineDuration,
                  points: [],
                },
              }),
        }),
      );

      await expect(
        service.isAnalysisComplete(
          '2845096588',
          paths.analyzerOutputDir,
          44457,
        ),
      ).resolves.toBe(complete);
    },
  );

  it.each(['local', 'R2'])(
    'retries a 35:49 analysis from %s for a 12:20:57 archive',
    async (storage) => {
      const paths = await createTempPaths();
      const { service, storageService, twitchService } = createService(
        storage === 'R2'
          ? {
              R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
              R2_ACCESS_KEY_ID: 'test-access-key',
              R2_SECRET_ACCESS_KEY: 'test-secret-key',
              R2_BUCKET: 'test-bucket',
            }
          : {},
      );
      useTempPaths(service, paths);
      const raw = JSON.stringify({
        vodId: '2878482828',
        durationSeconds: 2149,
        momentCandidates: [],
        visualizationTimeline: { durationSeconds: 2149, points: [] },
      });
      if (storage === 'R2') {
        const send = jest.fn().mockResolvedValue({
          Body: Readable.from([Buffer.from(raw)]),
        });
        (
          storageService as unknown as { s3Client: { send: jest.Mock } }
        ).s3Client = { send };
        jest.spyOn(storageService, 'listAnalysisRefs').mockResolvedValue([
          {
            vodId: '2878482828',
            ref: 'highlights/2878482828/result.json',
            etag: 'v1',
          },
        ]);
      } else {
        await mkdir(paths.analyzerOutputDir, { recursive: true });
        await writeFile(join(paths.analyzerOutputDir, '2878482828.json'), raw);
      }
      const video = createVideo({ id: '2878482828', duration: '12h20m57s' });
      twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
      twitchService.getStreamByLogin.mockResolvedValue(null);
      const processVod = jest
        .spyOn(service, 'processVod')
        .mockResolvedValue({});

      const summary = await service.run();

      expect(processVod).toHaveBeenCalledWith(
        video,
        storage === 'R2' ? { ...paths, guard: { expectedEtag: 'v1' } } : paths,
      );
      expect(summary).toMatchObject({
        alreadyAnalyzed: 0,
        target: 1,
        succeeded: 1,
      });
    },
  );

  function preparedTimeline() {
    return {
      source: 'samples',
      durationSeconds: 18780,
      maxPoints: 1800,
      points: Array.from({ length: 313 }, (_, i) => ({
        timestampSeconds: i * 60,
        audio: { level: 0, rawDelta: 0, peakTimestampSeconds: i * 60 },
        chat: {
          level: 0,
          rawScore: 0,
          messageCount10s: 0,
          peakTimestampSeconds: i * 60,
        },
      })),
    };
  }

  const preparedMetadata = {
    algorithmVersion: '2.0.0',
    settingsSha256: 'a'.repeat(64),
    featureVersions: { audio: 1, chat: 1 },
    sources: {
      audio: { status: 'available' },
      chat: { status: 'available', messageCount: 0 },
    },
  };

  async function writePrepared(
    paths: Awaited<ReturnType<typeof createTempPaths>>,
    override: Record<string, unknown> = {},
    name = 'result',
  ) {
    const vodId = createVideo().id;
    const directory = join(paths.tempRoot, 'cache-v2', vodId, name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'highlights.json'),
      JSON.stringify({
        vodId,
        durationSeconds: 18780,
        sampleIntervalSeconds: 60,
        visualizationTimeline: preparedTimeline(),
        analysis: preparedMetadata,
        momentCandidates: [120.1, 120.9, 360].map((timestampSeconds) => ({
          timestampSeconds,
          timestamp: timestampSeconds === 360 ? '00:06:00' : '00:02:00',
          audioScore: 50,
          chatScore: 20,
        })),
        ...override,
      }),
    );
    await writeFile(
      join(directory, 'chapters.json'),
      JSON.stringify({
        nodes: [{ positionMilliseconds: 0, description: 'cached chapter' }],
      }),
    );
    return directory;
  }

  async function preparedReceipt(
    ...[, paths, action, args]: Parameters<typeof pipeline.runPipeline>
  ) {
    if (action !== 'prepare') return;
    const folder = join(
      paths.tempRoot,
      'cache-v2',
      createVideo().id,
      args?.includes('--preview') ? 'result-preview' : 'result',
    );
    const digest = async (name: string) =>
      createHash('sha256')
        .update(await readFile(join(folder, name)))
        .digest('hex');
    return {
      highlightsSha256: await digest('highlights.json'),
      chaptersSha256: await digest('chapters.json'),
      progress: { analysis: preparedMetadata },
    };
  }

  it.each(['highlights', 'chapters'])(
    'rejects replaced %s bytes for the same VOD and length before the first upload',
    async (name) => {
      const paths = await createTempPaths();
      const { service, storageService, twitchService } = createService();
      const folder = await writePrepared(paths);
      jest.spyOn(storageService, 'isR2Enabled').mockReturnValue(true);
      const image = jest.spyOn(storageService, 'putThumbnail');
      const put = jest.spyOn(storageService, 'putAnalysisJson');
      const list = jest.spyOn(storageService, 'listThumbnailTimestamps');
      jest
        .spyOn(pipeline, 'runPipeline')
        .mockImplementation(async (...args) => {
          const receipt = await preparedReceipt(...args);
          if (name === 'highlights')
            await writePrepared(paths, { momentCandidates: [] });
          else
            await writeFile(
              join(folder, 'chapters.json'),
              JSON.stringify({
                nodes: [{ positionMilliseconds: 0, description: 'different' }],
              }),
            );
          return receipt;
        });
      await expect(
        service.processVod(createVideo(), {
          ...paths,
          guard: { expectedEtag: null },
        }),
      ).rejects.toThrow('integrity');
      expect(image).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(twitchService.confirmArchive.mock.calls).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'checks before the first image and rechecks before JSON, accepted first check=%s',
    async (accepted) => {
      const paths = await createTempPaths();
      const { service, storageService, twitchService } = createService();
      const video = createVideo();
      await writePrepared(paths);
      const dir = join(paths.tempRoot, 'cache-v2', video.id, 'thumbnails');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, '120.webp'),
        Buffer.from('RIFF\x0c\x00\x00\x00WEBP12345678', 'binary'),
      );
      jest.spyOn(pipeline, 'runPipeline').mockImplementation(preparedReceipt);
      const upload = jest
        .spyOn(storageService, 'putThumbnail')
        .mockResolvedValue('stored');
      const json = jest.spyOn(storageService, 'putAnalysisJson');
      twitchService.confirmArchive
        .mockResolvedValueOnce(accepted)
        .mockResolvedValue(false);
      await expect(service.processVod(video, paths)).rejects.toThrow(
        'metadata changed',
      );
      expect(upload).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(json).not.toHaveBeenCalled();
      expect(twitchService.confirmArchive.mock.calls).toHaveLength(
        accepted ? 2 : 1,
      );
      await expect(
        stat(join(paths.analyzerOutputDir, video.id + '.json')),
      ).rejects.toThrow();
    },
  );

  it('never accepts or overwrites a malformed current object with missing V2 schema', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, paths);
    const video = createVideo();
    const dir = await writePrepared(paths, {
      analysis: { ...preparedMetadata, algorithmVersion: '2.1.1' },
    });
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, video.id + '.json'),
      await readFile(join(dir, 'highlights.json')),
    );
    await expect(
      service.isAnalysisComplete(video.id, paths.analyzerOutputDir, 18780),
    ).rejects.toThrow();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const process = jest.spyOn(service, 'processVod');
    await expect(
      service.run({ mode: 'local-reanalyze-all', vodId: video.id }),
    ).rejects.toThrow();
    expect(process).not.toHaveBeenCalled();
  });

  it('refuses a preview directory shared with the publication path', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, {
      ...paths,
      analyzerOutputDir: join(paths.tempRoot, 'preview-v2'),
    });
    await expect(
      service.run({ previewVodId: createVideo().id }),
    ).rejects.toThrow('must differ');
    expect(twitchService.getAllArchiveVideosByLogin.mock.calls).toHaveLength(0);
  });

  it('keeps existing chapters when both new chapter sources fail', async () => {
    const paths = await createTempPaths();
    const { service, storageService, chaptersService } = createService({
      HIGHLIGHT_THUMBNAILS: 'false',
    });
    const video = createVideo();
    const chapters = [
      {
        startSeconds: 0,
        endSeconds: 18780,
        durationSeconds: 18780,
        categoryName: 'existing',
      },
    ];
    const original = JSON.stringify({
      vodId: video.id,
      durationSeconds: 18780,
      chapters,
      momentCandidates: [],
    });
    await storageService.putAnalysisJson(
      video.id,
      original,
      paths.analyzerOutputDir,
    );
    const directory = await writePrepared(paths);
    await writeFile(join(directory, 'chapters.json'), '{"nodes":[]}');
    chaptersService.getChapters.mockRejectedValueOnce(
      new Error('metadata error'),
    );
    jest.spyOn(pipeline, 'runPipeline').mockImplementation(preparedReceipt);
    await service.processVod(video, paths);
    const saved = await storageService.getAnalysis(
      video.id,
      paths.analyzerOutputDir,
    );
    expect(saved?.chapters).toEqual(chapters);
    expect(saved?.momentCandidates).toHaveLength(3);
  });

  it('uses the VOD graph and chapters, deduplicates webps and leaves legacy temp data alone', async () => {
    const paths = await createTempPaths();
    const { service, storageService, chaptersService } = createService();
    const video = createVideo();
    const legacy = join(paths.tempRoot, video.id);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, 'video.mp4'), 'do not delete');
    const webp = Buffer.from('RIFF\x0c\x00\x00\x00WEBP12345678', 'binary');
    await storageService.putThumbnail(
      video.id,
      360,
      webp,
      paths.analyzerOutputDir,
    );
    const run = jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(async (_config, _paths, action) => {
        if (action === 'prepare') {
          await writePrepared(paths);
          return preparedReceipt(_config, paths, action);
        } else {
          const directory = join(
            paths.tempRoot,
            'cache-v2',
            video.id,
            'thumbnails',
          );
          await mkdir(directory, { recursive: true });
          await writeFile(join(directory, '120.webp'), webp);
        }
      });
    await service.processVod(video, paths);
    expect(run.mock.calls.map((call) => call[2])).toEqual([
      'prepare',
      'thumbnails',
    ]);
    expect(run.mock.calls[1][3]).toEqual([
      '--vod-id',
      video.id,
      '--duration-seconds',
      '18780',
      '--run-id',
      expect.stringMatching(/^[0-9a-f]{32}$/),
      '--timestamps',
      '120',
    ]);
    expect(run.mock.calls[1][3]?.[5]).toBe(run.mock.calls[0][3]?.[5]);
    const final = await storageService.getAnalysis(
      video.id,
      paths.analyzerOutputDir,
    );
    expect(final?.visualizationTimeline?.source).toBe('samples');
    expect(final?.chapters?.[0].categoryName).toBe('cached chapter');
    expect(final?.thumbnailSeconds).toEqual([120, 360]);
    expect(chaptersService.getChapters.mock.calls).toHaveLength(0);
    expect(
      await storageService.getThumbnail(video.id, 120, paths.analyzerOutputDir),
    ).toEqual(webp);
    expect(await readFile(join(legacy, 'video.mp4'), 'utf8')).toBe(
      'do not delete',
    );
    await service.processVod(video, paths);
    expect(
      (await storageService.getAnalysis(video.id, paths.analyzerOutputDir))
        ?.thumbnailSeconds,
    ).toEqual([120, 360]);
    expect(run.mock.calls.map((call) => call[2])).toEqual([
      'prepare',
      'thumbnails',
      'prepare',
    ]);
  });

  it('previews one archive without reading, updating or deleting published data', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService({
      R2_BUCKET: 'incomplete configuration must not be accessed',
      HIGHLIGHT_DELETE_OBSOLETE: 'true',
    });
    useTempPaths(service, paths);
    const video = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '123' }),
      video,
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    jest
      .spyOn(storageService, 'listAnalysisRefs')
      .mockRejectedValue(new Error('published storage read'));
    jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(async (_config, _paths, action, args) => {
        if (action === 'prepare') {
          expect(args).toContain('--preview');
          await writePrepared(paths, {}, 'result-preview');
          return preparedReceipt(_config, paths, action, args);
        } else throw new Error('thumbnail timeout');
      });
    const dir = await writePrepared(paths, { momentCandidates: [] });
    const before = await readFile(join(dir, 'highlights.json'));
    const summary = await service.run({ previewVodId: video.id });
    expect(await readFile(join(dir, 'highlights.json'))).toEqual(before);
    expect(summary).toMatchObject({
      target: 1,
      succeeded: 1,
      obsoleteDeleted: 0,
    });
    await expect(
      stat(join(paths.tempRoot, 'preview-v2', video.id + '.json')),
    ).resolves.toBeDefined();
    await expect(stat(paths.analyzerOutputDir)).rejects.toThrow();
    await expect(service.run({ previewVodId: '999' })).rejects.toThrow(
      'current archive',
    );
  });

  it('stops during optional images without publishing or moving to the next VOD', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, paths);
    const controller = new AbortController();
    const vod = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      vod,
      createVideo({ id: '123' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const pipelineCall = jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(async (_config, _paths, action) => {
        if (action === 'prepare') {
          await writePrepared(paths);
          return preparedReceipt(_config, paths, action);
        }
        if (action === 'thumbnails') {
          controller.abort(new Error('worker stopped'));
          throw new Error('child cancelled');
        }
      });
    await expect(
      service.run({ mode: 'local-reanalyze-all', signal: controller.signal }),
    ).rejects.toThrow('worker stopped');
    expect(pipelineCall.mock.calls.map((call) => call[2])).toEqual([
      'prepare',
      'thumbnails',
    ]);
    await expect(
      stat(join(paths.analyzerOutputDir, vod.id + '.json')),
    ).rejects.toThrow();
    await expect(stat(join(paths.tempRoot, '.worker.lock'))).rejects.toThrow();
  });

  it('does not automatically delete obsolete analyses', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService();
    useTempPaths(service, paths);
    await storageService.putAnalysisJson(
      '333',
      JSON.stringify({ vodId: '333', momentCandidates: [] }),
      paths.analyzerOutputDir,
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ streamId: 'live' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue({ id: 'live' } as Awaited<
      ReturnType<TwitchService['getStreamByLogin']>
    >);
    const summary = await service.run();
    expect(summary).toMatchObject({
      obsoleteAnalysisJson: 1,
      obsoleteDeleted: 0,
    });
    await expect(
      stat(join(paths.analyzerOutputDir, '333.json')),
    ).resolves.toBeDefined();
  });

  it('protects an existing archive when the new result lacks audio', async () => {
    const paths = await createTempPaths();
    const { service, storageService } = createService();
    const video = createVideo();
    const original = JSON.stringify({
      vodId: video.id,
      durationSeconds: 18780,
      momentCandidates: [],
    });
    await storageService.putAnalysisJson(
      video.id,
      original,
      paths.analyzerOutputDir,
    );
    await writePrepared(paths, {
      analysis: {
        ...preparedMetadata,
        sources: {
          audio: { status: 'missing' },
          chat: preparedMetadata.sources.chat,
        },
      },
    });
    const run = jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(preparedReceipt);
    await expect(service.processVod(video, paths)).rejects.toThrow(
      'partial result',
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(
      await readFile(join(paths.analyzerOutputDir, video.id + '.json'), 'utf8'),
    ).toBe(original);
  });

  it.each([
    { durationSeconds: 18779 },
    { visualizationTimeline: undefined },
    { sampleIntervalSeconds: -1 },
    { analysis: undefined },
    { analysis: { ...preparedMetadata, settingsSha256: 'not-a-checksum' } },
    { analysis: { ...preparedMetadata, featureVersions: { audio: 1 } } },
    {
      analysis: {
        ...preparedMetadata,
        sources: { audio: { status: 'missing' }, chat: { status: 'missing' } },
      },
    },
    {
      analysis: {
        ...preparedMetadata,
        sources: {
          audio: { status: 'unknown' },
          chat: preparedMetadata.sources.chat,
        },
      },
    },
    {
      analysis: {
        ...preparedMetadata,
        sources: {
          audio: preparedMetadata.sources.audio,
          chat: { status: 'available', messageCount: -1 },
        },
      },
    },
    {
      momentCandidates: [
        {
          timestampSeconds: -1,
          timestamp: '00:00:01',
          audioScore: 0,
          chatScore: 0,
        },
      ],
    },
    {
      momentCandidates: [
        {
          timestampSeconds: 1,
          playbackStartSeconds: 2,
          timestamp: '00:00:01',
          audioScore: 0,
          chatScore: 0,
        },
      ],
    },
    {
      visualizationTimeline: {
        ...preparedTimeline(),
        points: preparedTimeline().points.slice(0, -1),
      },
    },
    ...[
      { audio: null },
      { timestampSeconds: 0 },
      {
        chat: {
          level: 120,
          rawScore: 0,
          messageCount10s: 0,
          peakTimestampSeconds: 60,
        },
      },
      { audio: { level: 0, rawDelta: 0, peakTimestampSeconds: 180 } },
    ].map((overrides) => {
      const timeline = preparedTimeline();
      Object.assign(timeline.points[1], overrides);
      return { visualizationTimeline: timeline };
    }),
  ])(
    'rejects incomplete V2 data before optional images or publication %#',
    async (override) => {
      const paths = await createTempPaths();
      const { service } = createService();
      const video = createVideo();
      await writePrepared(paths, override);
      const run = jest
        .spyOn(pipeline, 'runPipeline')
        .mockImplementation(preparedReceipt);
      await expect(service.processVod(video, paths)).rejects.toThrow();
      expect(run).toHaveBeenCalledTimes(1);
      await expect(
        stat(join(paths.analyzerOutputDir, video.id + '.json')),
      ).rejects.toThrow();
    },
  );

  it('filters secrets from the external media process', () => {
    const env = pipeline.toolEnvironment(
      new ConfigService({
        TWITCH_DOWNLOADER_CLI: 'td',
        HIGHLIGHT_DECODE_SINGLE_CPU: 'true',
        R2_SECRET_ACCESS_KEY: 'secret',
        TWITCH_CLIENT_SECRET: 'secret',
      }),
    );
    expect(env.TWITCH_DOWNLOADER_CLI).toBe('td');
    expect(env.HIGHLIGHT_DECODE_SINGLE_CPU).toBe('true');
    expect(env.R2_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.TWITCH_CLIENT_SECRET).toBeUndefined();
  });

  it('finalizes analyzer output only when vodId matches', async () => {
    const paths = await createTempPaths();
    const { service } = createService();

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({ vodId: '2845096588', momentCandidates: [] }),
    );

    const finalPath = await service.finalizeAnalysisResult(
      '2845096588',
      paths.analyzerOutputDir,
    );

    expect(finalPath.endsWith('2845096588.json')).toBe(true);
    await expect(readFile(finalPath, 'utf8')).resolves.toContain('2845096588');

    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({ vodId: '999', momentCandidates: [] }),
    );

    await expect(
      service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir),
    ).rejects.toThrow('vodIdが一致しません');
  });

  it.each([2149, undefined])(
    'rejects incomplete output (%s seconds) before thumbnails or publication',
    async (durationSeconds) => {
      const paths = await createTempPaths();
      const { service, storageService, chaptersService } = createService({
        R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
        R2_ACCESS_KEY_ID: 'test-access-key',
        R2_SECRET_ACCESS_KEY: 'test-secret-key',
        R2_BUCKET: 'test-bucket',
      });
      const send = jest.fn().mockResolvedValue({});
      (
        storageService as unknown as { s3Client: { send: jest.Mock } }
      ).s3Client = { send };
      const finalPath = join(paths.analyzerOutputDir, '2845096588.json');
      const previous = JSON.stringify({
        vodId: '2845096588',
        durationSeconds: 44457,
        momentCandidates: [],
      });
      await mkdir(paths.analyzerOutputDir, { recursive: true });
      await writeFile(finalPath, previous);
      await writeFile(
        join(paths.analyzerOutputDir, 'highlights.json'),
        JSON.stringify({
          vodId: '2845096588',
          durationSeconds,
          momentCandidates: [],
        }),
      );
      const thumbnails = jest.fn().mockResolvedValue(undefined);

      await expect(
        service.finalizeAnalysisResult(
          '2845096588',
          paths.analyzerOutputDir,
          thumbnails,
          44457,
        ),
      ).rejects.toThrow();

      expect(thumbnails).not.toHaveBeenCalled();
      expect(chaptersService.getChapters.mock.calls).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      await expect(readFile(finalPath, 'utf8')).resolves.toBe(previous);
    },
  );

  it('refuses invalid inputs before starting a downloader', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const run = jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(preparedReceipt);
    for (const invalid of [
      { id: '../1' },
      { duration: '' },
      { type: 'upload' },
    ]) {
      await expect(
        service.processVod(createVideo(invalid), paths),
      ).rejects.toThrow('Invalid archive');
    }
    expect(run).not.toHaveBeenCalled();
    expect(
      service.isCurrentLiveVod(createVideo({ streamId: undefined }), 'live'),
    ).toBe(true);
  });

  it('does not run twice when a fresh worker lock already exists', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    const lockPath = join(paths.tempRoot, '.worker.lock');

    await mkdir(paths.tempRoot, { recursive: true });
    await writeFile(lockPath, 'locked');

    await service.run();

    expect(twitchService.getAllArchiveVideosByLogin.mock.calls).toHaveLength(0);
  });

  it('serializes stale lock recovery and resumes immediately after a dead worker', async () => {
    const paths = await createTempPaths();
    const lock = join(paths.tempRoot, '.worker.lock');
    await mkdir(paths.tempRoot, { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    expect(dead.status).toBe(0);
    await writeFile(lock, JSON.stringify({ pid: dead.pid }));
    const workers = [createService().service, createService().service];
    const results = await Promise.all(workers.map((w) => w.acquireLock(lock)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const owner = workers[results.indexOf(true)];
    const other = workers[results.indexOf(false)];
    await other.releaseLock(lock);
    expect(await other.acquireLock(lock)).toBe(false);
    await owner.releaseLock(lock);
    expect(await other.acquireLock(lock)).toBe(true);
    await other.releaseLock(lock);
  });

  it('defers failures on the server, processes the next pending archive and lets a local run retry', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, paths);
    const first = createVideo({ id: '111', createdAt: '2026-11-18T12:00:00Z' });
    const second = createVideo({
      id: '222',
      createdAt: '2026-11-17T12:00:00Z',
    });
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      first,
      second,
      first,
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest
      .spyOn(service, 'processVod')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({});
    expect((await service.run()).failed).toHaveLength(1);
    expect(await service.run()).toMatchObject({ deferred: 1, succeeded: 1 });
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([first]);
    expect(await service.run({ dryRun: true })).toMatchObject({
      deferred: 1,
      target: 0,
    });
    expect(
      await service.run({ mode: 'local-analyze-missing-all' }),
    ).toMatchObject({ deferred: 0, succeeded: 1 });
    expect(processVod.mock.calls.map(([video]) => video.id)).toEqual([
      '111',
      '222',
      '111',
    ]);
  });

  it('retries after cooldown or a change of archive duration', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, paths);
    const video = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest
      .spyOn(service, 'processVod')
      .mockRejectedValue(new Error('timeout'));
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    await service.run();
    clock.mockReturnValue(start + 29 * 60000);
    expect((await service.run()).target).toBe(0);
    clock.mockReturnValue(start + 30 * 60000);
    expect((await service.run()).target).toBe(1);
    clock.mockReturnValue(start + 89 * 60000);
    expect((await service.run()).target).toBe(0);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      { ...video, duration: '7h' },
    ]);
    expect((await service.run()).target).toBe(1);
    expect(processVod).toHaveBeenCalledTimes(3);
  });

  it('reuses validated R2 coverage only for the same ETag and archive duration', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService({
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
      R2_BUCKET: 'test-bucket',
    });
    useTempPaths(service, paths);
    const video = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    let etag: string | undefined = 'a';
    let reads = 0;
    const raw = JSON.stringify({
      vodId: video.id,
      durationSeconds: 18780,
      momentCandidates: [],
    });
    const send = jest.fn().mockImplementation((command: MockS3Command) => {
      if (command.input.Prefix)
        return Promise.resolve({
          IsTruncated: false,
          Contents: [
            { Key: 'highlights/' + video.id + '/result.json', ETag: etag },
          ],
        });
      reads++;
      return Promise.resolve({
        Body: Readable.from([Buffer.from(raw)]),
      });
    });
    (storageService as unknown as { s3Client: { send: jest.Mock } }).s3Client =
      { send };
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
    expect((await service.run()).alreadyAnalyzed).toBe(1);
    expect((await service.run()).alreadyAnalyzed).toBe(1);
    expect(reads).toBe(1);
    etag = 'b';
    expect((await service.run({ dryRun: true })).alreadyAnalyzed).toBe(1);
    await service.run();
    expect(reads).toBe(3);
    await service.run();
    expect(reads).toBe(3);
    etag = undefined;
    await service.run();
    expect(reads).toBe(4);
    etag = 'b';
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      { ...video, duration: '7h' },
    ]);
    expect((await service.run()).target).toBe(1);
    expect(reads).toBe(5);
    expect(processVod).toHaveBeenCalledTimes(1);
  });

  it('avoids per-VOD reads for absent keys and preserves an unreadable R2 object', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService({
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
      R2_BUCKET: 'test-bucket',
    });
    useTempPaths(service, paths);
    const videos = Array.from({ length: 40 }, (_, i) =>
      createVideo({ id: String(1000 + i) }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue(videos);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        IsTruncated: false,
        Contents: [{ Key: 'highlights/1000/result.json', ETag: 'old' }],
      })
      .mockRejectedValueOnce(new Error('read failed'));
    (storageService as unknown as { s3Client: { send: jest.Mock } }).s3Client =
      { send };
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
    const result = await service.run();
    expect(result.failed.map((f) => f.vodId)).toEqual(['1000']);
    expect(result.succeeded).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(getCommandInput(send, 1).Key).toBe('highlights/1000/result.json');
    expect(processVod).toHaveBeenCalledWith(videos[1], {
      ...paths,
      guard: { expectedEtag: null },
    });
  });

  it('does not overwrite an unreadable local result and continues with a different VOD', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService();
    useTempPaths(service, paths);
    const video = createVideo();
    const other = createVideo({ id: '789' });
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    const path = join(paths.analyzerOutputDir, video.id + '.json');
    await writeFile(path, '{broken');
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video, other]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
    const result = await service.run();
    expect(result.failed.map((item) => item.vodId)).toEqual([video.id]);
    expect(processVod).toHaveBeenCalledTimes(1);
    expect(processVod).toHaveBeenCalledWith(other, paths);
    expect(await readFile(path, 'utf8')).toBe('{broken');
  });

  it('does not start a targeted reanalysis when the prior result cannot be read', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService();
    useTempPaths(service, paths);
    const video = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    jest
      .spyOn(storageService, 'getAnalysis')
      .mockRejectedValue(new Error('read failed'));
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
    await expect(
      service.run({ mode: 'local-reanalyze-all', vodId: video.id }),
    ).rejects.toThrow('read failed');
    expect(processVod).not.toHaveBeenCalled();
  });

  it('protects existing chapters when the fallback lookup itself fails', async () => {
    const paths = await createTempPaths();
    const { service, storageService } = createService();
    const directory = await writePrepared(paths);
    await writeFile(join(directory, 'chapters.json'), '{"nodes":[]}');
    jest
      .spyOn(storageService, 'getAnalysis')
      .mockRejectedValue(new Error('read failed'));
    const run = jest
      .spyOn(pipeline, 'runPipeline')
      .mockImplementation(preparedReceipt);
    await expect(service.processVod(createVideo(), paths)).rejects.toThrow(
      'read failed',
    );
    expect(run).toHaveBeenCalledTimes(1);
    await expect(stat(paths.analyzerOutputDir)).rejects.toThrow();
  });

  it('limits targeted reanalysis to one ID, even if repeated in the listing', async () => {
    const paths = await createTempPaths();
    const { service, twitchService, storageService } = createService({
      HIGHLIGHT_DELETE_OBSOLETE: 'true',
    });
    useTempPaths(service, paths);
    const selected = createVideo();
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '999' }),
      selected,
      selected,
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const list = jest.spyOn(storageService, 'listAnalysisRefs');
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});
    await expect(service.run({ vodId: selected.id })).rejects.toThrow(
      'reanalyze-all',
    );
    expect(
      await service.run({ mode: 'local-reanalyze-all', vodId: selected.id }),
    ).toMatchObject({ target: 1, succeeded: 1 });
    expect(list).not.toHaveBeenCalled();
    expect(processVod).toHaveBeenCalledWith(selected, paths);
    expect(processVod).toHaveBeenCalledTimes(1);
  });

  it('recovers a stale worker lock', async () => {
    const paths = await createTempPaths();
    const { service } = createService({
      HIGHLIGHT_WORKER_LOCK_MAX_AGE_HOURS: '0.001',
    });
    const lockPath = join(paths.tempRoot, '.worker.lock');

    await mkdir(paths.tempRoot, { recursive: true });
    await writeFile(lockPath, 'locked');
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lockPath, oldTime, oldTime);

    await expect(service.acquireLock(lockPath)).resolves.toBe(true);
    await service.releaseLock(lockPath);
  });

  it('skips the current live stream VOD', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ streamId: 'live-stream' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue({
      id: 'live-stream',
    } as Awaited<ReturnType<TwitchService['getStreamByLogin']>>);
    const processVod = jest.spyOn(service, 'processVod');

    await service.run();

    expect(processVod).not.toHaveBeenCalled();
  });

  it('server targets only the newest unanalyzed archive and skips already analyzed archives', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '302.json'),
      JSON.stringify({
        vodId: '302',
        durationSeconds: 18780,
        momentCandidates: [],
      }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    const summary = await service.run();

    expect(processed).toEqual(['301']);
    expect(summary).toMatchObject({
      mode: 'server-incremental',
      twitchArchives: 3,
      alreadyAnalyzed: 1,
      target: 1,
      succeeded: 1,
    });
  });

  it('server next run targets the next unanalyzed archive', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation(async (video) => {
      processed.push(video.id);
      await writeFile(
        join(paths.analyzerOutputDir, `${video.id}.json`),
        JSON.stringify({
          vodId: video.id,
          durationSeconds: 18780,
          momentCandidates: [],
        }),
      );
      return {};
    });

    await service.run();
    const summary = await service.run();

    expect(processed).toEqual(['301', '302']);
    expect(summary).toMatchObject({
      alreadyAnalyzed: 1,
      target: 1,
      succeeded: 1,
    });
  });

  it('processes unanalyzed archives newest first', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '401', createdAt: '2026-08-08T00:00:00Z' }),
      createVideo({ id: '403', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '402', createdAt: '2026-08-12T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    await service.run();

    expect(processed).toEqual(['403']);
  });

  it('server records a failure summary for the selected VOD', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.reject(new Error('analyze.py failed'));
    });

    const summary = await service.run();

    expect(processed).toEqual(['301']);
    expect(summary.succeeded).toBe(0);
    expect(summary.failed).toEqual([
      { vodId: '301', reason: 'analyze.py failed' },
    ]);
  });

  it('server targets nothing when all archives are already analyzed', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    for (const vodId of ['301', '302', '303']) {
      await writeFile(
        join(paths.analyzerOutputDir, `${vodId}.json`),
        JSON.stringify({ vodId, durationSeconds: 18780, momentCandidates: [] }),
      );
    }
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest.spyOn(service, 'processVod');

    const summary = await service.run();

    expect(processVod).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      mode: 'server-incremental',
      alreadyAnalyzed: 3,
      target: 0,
      succeeded: 0,
    });
  });

  it('local reanalyze-all targets every archive', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    const videos = Array.from({ length: 37 }, (_, index) =>
      createVideo({
        id: String(index + 301),
        createdAt: new Date(Date.UTC(2026, 7, 15 - index)).toISOString(),
      }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue(videos);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    const summary = await service.run({ mode: 'local-reanalyze-all' });

    expect(processed).toHaveLength(37);
    expect(processed[0]).toBe('301');
    expect(summary.target).toBe(37);
    expect(summary.succeeded).toBe(37);
  });

  it('local analyze-missing-all targets every unanalyzed archive and skips analyzed archives', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '302.json'),
      JSON.stringify({
        vodId: '302',
        durationSeconds: 18780,
        momentCandidates: [],
      }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    const summary = await service.run({ mode: 'local-analyze-missing-all' });

    expect(processed).toEqual(['301', '303']);
    expect(summary).toMatchObject({
      mode: 'local-analyze-missing-all',
      twitchArchives: 3,
      alreadyAnalyzed: 1,
      target: 2,
      succeeded: 2,
    });
  });

  it('server dry-run computes the next target without processing VODs', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301' }),
      createVideo({ id: '302' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest.spyOn(service, 'processVod');

    const summary = await service.run({ dryRun: true });

    expect(processVod).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      twitchArchives: 2,
      target: 1,
      succeeded: 0,
      dryRun: true,
    });
  });

  it('reanalyze-all targets already analyzed archives', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '301.json'),
      JSON.stringify({
        vodId: '301',
        durationSeconds: 18780,
        momentCandidates: [],
      }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301' }),
      createVideo({ id: '302' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    const summary = await service.run({ mode: 'local-reanalyze-all' });

    expect(processed).toEqual(['301', '302']);
    expect(summary).toMatchObject({
      mode: 'local-reanalyze-all',
      alreadyAnalyzed: 1,
      target: 2,
      succeeded: 2,
    });
  });

  it('reanalyze-all with maxVods only targets the requested prefix', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      return Promise.resolve({});
    });

    const summary = await service.run({
      mode: 'local-reanalyze-all',
      maxVods: 2,
    });

    expect(processed).toEqual(['301', '302']);
    expect(summary.target).toBe(2);
  });

  it('reanalyze-all dry-run does not process archives', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processVod = jest.spyOn(service, 'processVod');

    const summary = await service.run({
      mode: 'local-reanalyze-all',
      dryRun: true,
    });

    expect(processVod).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      mode: 'local-reanalyze-all',
      target: 1,
      dryRun: true,
    });
  });

  it('reanalysis success atomically replaces an existing final JSON', async () => {
    const paths = await createTempPaths();
    const { service } = createService();

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');
    await writeFile(
      finalPath,
      JSON.stringify({ vodId: '2845096588', momentCandidates: ['old'] }),
    );
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({
        vodId: '2845096588',
        momentCandidates: [
          {
            timestampSeconds: 3,
            audioScore: 8,
            chatScore: 10,
            timestamp: 'new',
          },
        ],
      }),
    );

    await service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir);

    await expect(readFile(finalPath, 'utf8')).resolves.toContain('new');
  });

  it('adds visualizationTimeline from timeline.csv when finalizing', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({
        vodId: '2845096588',
        durationSeconds: 2,
        momentCandidates: [],
      }),
    );
    await writeFile(
      join(paths.analyzerOutputDir, 'timeline.csv'),
      [
        'timestamp_seconds,audio_delta,event_chat_score,chat_message_count_10s',
        '0,0,0,0',
        '1,10,3,2',
        '2,5,9,4',
      ].join('\n'),
    );

    await service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir);

    const result = JSON.parse(await readFile(finalPath, 'utf8')) as {
      visualizationTimeline?: { points: unknown[] };
    };
    expect(result.visualizationTimeline).toMatchObject({
      durationSeconds: 2,
      maxPoints: 1800,
      source: 'timeline.csv',
    });
    expect(result.visualizationTimeline?.points).toHaveLength(3);
    expect(result.visualizationTimeline?.points[1]).toMatchObject({
      timestampSeconds: 1,
      audio: { level: 100, rawDelta: 10, peakTimestampSeconds: 1 },
      chat: { level: 50, messageCount10s: 2, peakTimestampSeconds: 1 },
    });
  });

  it('adds visualizationTimeline from UTF-8 BOM timeline.csv when finalizing', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({
        vodId: '2845096588',
        durationSeconds: 2,
        momentCandidates: [],
      }),
    );
    await writeFile(
      join(paths.analyzerOutputDir, 'timeline.csv'),
      [
        '\uFEFFtimestamp_seconds,audio_delta,event_chat_score,chat_message_count_10s',
        '0,0,0,0',
        '1,10,3,2',
        '2,5,9,4',
      ].join('\n'),
    );

    await service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir);

    const result = JSON.parse(await readFile(finalPath, 'utf8')) as {
      visualizationTimeline?: { points: unknown[] };
    };
    expect(result.visualizationTimeline).toMatchObject({
      durationSeconds: 2,
      maxPoints: 1800,
      source: 'timeline.csv',
    });
    expect(result.visualizationTimeline?.points).toHaveLength(3);
    expect(result.visualizationTimeline?.points[1]).toMatchObject({
      timestampSeconds: 1,
      audio: { level: 100, rawDelta: 10, peakTimestampSeconds: 1 },
      chat: { level: 50, messageCount10s: 2, peakTimestampSeconds: 1 },
    });
  });

  it('adds chapters before saving finalized analysis', async () => {
    const paths = await createTempPaths();
    const { service, chaptersService } = createService();
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');
    chaptersService.getChapters.mockResolvedValue([
      {
        startSeconds: 0,
        endSeconds: 120,
        durationSeconds: 120,
        categoryName: 'Star Fox',
        gameName: 'Star Fox',
      },
    ]);

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({
        vodId: '2845096588',
        durationSeconds: 120,
        momentCandidates: [],
      }),
    );

    await service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir);

    await expect(readFile(finalPath, 'utf8')).resolves.toContain('Star Fox');
    expect(chaptersService.getChapters.mock.calls).toEqual([
      ['2845096588', 120],
    ]);
  });

  it('keeps finalized analysis when chapter fetch fails', async () => {
    const paths = await createTempPaths();
    const { service, chaptersService } = createService();
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');
    chaptersService.getChapters.mockRejectedValue(new Error('unavailable'));

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({
        vodId: '2845096588',
        durationSeconds: 120,
        momentCandidates: [],
      }),
    );

    await service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir);

    const result = JSON.parse(await readFile(finalPath, 'utf8')) as {
      chapters?: unknown[];
    };
    expect(result.chapters).toEqual([]);
  });

  it('downsamples visualizationTimeline and keeps bucket peaks', async () => {
    const paths = await createTempPaths();
    const lines = [
      'timestamp_seconds,audio_delta,event_chat_score,chat_message_count_10s',
    ];

    for (let second = 0; second < 2000; second += 1) {
      const audioDelta = second === 1999 ? 100 : second % 7;
      const chatCount = second === 1000 ? 50 : second % 5;
      lines.push(`${second},${audioDelta},${chatCount},${chatCount}`);
    }

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'timeline.csv'),
      lines.join('\n'),
    );

    const timeline = await readLegacyTimeline(paths.analyzerOutputDir, 2000);

    if (!timeline) throw new Error('Legacy CSV graph missing');
    expect(timeline.points.length).toBeLessThanOrEqual(1800);
    expect(
      timeline.points.some(
        (point) =>
          point.audio.rawDelta === 100 &&
          point.audio.peakTimestampSeconds === 1999,
      ),
    ).toBe(true);
    expect(
      timeline.points.some(
        (point) =>
          point.chat.messageCount10s === 50 &&
          point.chat.peakTimestampSeconds === 1000,
      ),
    ).toBe(true);
  });

  it('returns an empty visualizationTimeline for an empty timeline csv', async () => {
    const paths = await createTempPaths();

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'timeline.csv'),
      'timestamp_seconds\n',
    );

    const timeline = await readLegacyTimeline(paths.analyzerOutputDir, 0);

    expect(timeline).toMatchObject({
      durationSeconds: 0,
      points: [],
    });
  });

  it.each(['create', 'update', 'targeted'] as const)(
    'keeps the existing publication and local result on a conflicting R2 %s',
    async (mode) => {
      const paths = await createTempPaths();
      const { service, storageService, twitchService } = createService({
        R2_ENDPOINT: 'https://example.invalid',
        R2_ACCESS_KEY_ID: 'test',
        R2_SECRET_ACCESS_KEY: 'test',
        R2_BUCKET: 'test-bucket',
        HIGHLIGHT_THUMBNAILS: 'false',
      });
      useTempPaths(service, paths);
      const video = createVideo();
      await writePrepared(paths);
      await mkdir(paths.analyzerOutputDir, { recursive: true });
      const saved = join(paths.analyzerOutputDir, video.id + '.json');
      await writeFile(saved, 'unchanged');
      twitchService.getAllArchiveVideosByLogin.mockResolvedValue([video]);
      twitchService.getStreamByLogin.mockResolvedValue(null);
      jest.spyOn(pipeline, 'runPipeline').mockImplementation(preparedReceipt);
      const key = storageService.getAnalysisObjectKey(video.id);
      const prior = JSON.stringify({
        vodId: video.id,
        durationSeconds: 18780,
        momentCandidates: [],
      });
      const send = jest.fn().mockImplementation((command: MockS3Command) => {
        if (command.input.Prefix)
          return Promise.resolve({
            IsTruncated: false,
            Contents: mode === 'create' ? [] : [{ Key: key, ETag: '"listed"' }],
          });
        if (command.input.Body)
          return Promise.reject(new Error('PreconditionFailed'));
        return Promise.resolve({
          ETag: '"read"',
          Body: Readable.from([Buffer.from(prior)]),
        });
      });
      (
        storageService as unknown as { s3Client: { send: jest.Mock } }
      ).s3Client = { send };
      const report = await service.run({
        mode: 'local-reanalyze-all',
        ...(mode === 'targeted' ? { vodId: video.id } : {}),
      });
      expect(report.succeeded).toBe(0);
      expect(report.failed[0]?.vodId).toBe(video.id);
      const count = send.mock.calls.length;
      // LIST+PUT for creation, GET+PUT for a targeted write, all three for replacement.
      expect(count).toBe(mode === 'update' ? 3 : 2);
      expect(getCommandInput(send, count - 1)).toMatchObject({
        Key: key,
        ...(mode === 'create'
          ? { IfNoneMatch: '*' }
          : { IfMatch: mode === 'targeted' ? '"read"' : '"listed"' }),
      });
      expect(await readFile(saved, 'utf8')).toBe('unchanged');
      await expect(stat(saved + '.tmp')).rejects.toThrow();
    },
  );

  it('uploads finalized analysis to R2 when R2 is configured', async () => {
    const paths = await createTempPaths();
    const { service, storageService } = createService({
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
      R2_BUCKET: 'test-bucket',
    });
    const send = jest.fn().mockResolvedValue({});
    (storageService as unknown as { s3Client: { send: jest.Mock } }).s3Client =
      {
        send,
      };

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({ vodId: '2845096588', momentCandidates: [] }),
    );

    await expect(
      service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir),
    ).resolves.toBe('highlights/2845096588/result.json');
    expect(getCommandInput(send, 0)).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'highlights/2845096588/result.json',
    });
  });

  it('keeps the basic result when thumbnail upload fails on R2', async () => {
    const paths = await createTempPaths();
    const { service, storageService } = createService({
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
      R2_BUCKET: 'test-bucket',
    });
    const send = jest
      .fn()
      .mockRejectedValueOnce(new Error('thumbnail failure'))
      .mockResolvedValue({});
    (storageService as unknown as { s3Client: { send: jest.Mock } }).s3Client =
      { send };
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({ vodId: '2845096588', momentCandidates: [] }),
    );
    await service.finalizeAnalysisResult(
      '2845096588',
      paths.analyzerOutputDir,
      async () => {
        await storageService.putThumbnail(
          '2845096588',
          120,
          Buffer.from('webp'),
          paths.analyzerOutputDir,
        );
      },
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(getCommandInput(send, 1).Key).toBe(
      'highlights/2845096588/result.json',
    );
  });

  it('leaves the old local result intact when result publication fails', async () => {
    const paths = await createTempPaths();
    const { service, storageService } = createService();
    jest.spyOn(storageService, 'isR2Enabled').mockReturnValue(true);
    jest
      .spyOn(storageService, 'putAnalysisJson')
      .mockRejectedValue(new Error('upload failed'));
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    const final = join(paths.analyzerOutputDir, '2845096588.json');
    await writeFile(final, 'previous');
    await writeFile(
      join(paths.analyzerOutputDir, 'highlights.json'),
      JSON.stringify({ vodId: '2845096588', momentCandidates: [] }),
    );
    await expect(
      service.finalizeAnalysisResult('2845096588', paths.analyzerOutputDir),
    ).rejects.toThrow('upload failed');
    expect(await readFile(final, 'utf8')).toBe('previous');
    await expect(stat(final + '.tmp')).rejects.toThrow();
  });

  it('reanalysis failure keeps the existing final JSON', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const finalPath = join(paths.analyzerOutputDir, '2845096588.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      finalPath,
      JSON.stringify({ vodId: '2845096588', momentCandidates: ['old'] }),
    );
    jest
      .spyOn(pipeline, 'runPipeline')
      .mockRejectedValue(new Error('reanalyze failed'));
    await expect(service.processVod(createVideo(), paths)).rejects.toThrow(
      'reanalyze failed',
    );
    await expect(readFile(finalPath, 'utf8')).resolves.toContain('old');
  });

  it('continues reanalysis after one analyzed VOD fails', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301', createdAt: '2026-08-15T00:00:00Z' }),
      createVideo({ id: '302', createdAt: '2026-08-14T00:00:00Z' }),
      createVideo({ id: '303', createdAt: '2026-08-13T00:00:00Z' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const processed: string[] = [];
    jest.spyOn(service, 'processVod').mockImplementation((video) => {
      processed.push(video.id);
      if (video.id === '302') {
        return Promise.reject(new Error('failed'));
      }
      return Promise.resolve({});
    });

    const summary = await service.run({ reanalyzeAll: true });

    expect(processed).toEqual(['301', '302', '303']);
    expect(summary.failed).toEqual([{ vodId: '302', reason: 'failed' }]);
  });

  it('deletes only obsolete numeric VOD JSON files', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const fileA = join(paths.analyzerOutputDir, '111.json');
    const fileB = join(paths.analyzerOutputDir, '222.json');
    const fileC = join(paths.analyzerOutputDir, '333.json');
    const highlights = join(paths.analyzerOutputDir, 'highlights.json');
    const other = join(paths.analyzerOutputDir, 'notes.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      fileA,
      JSON.stringify({ vodId: '111', momentCandidates: [] }),
    );
    await writeFile(
      fileB,
      JSON.stringify({ vodId: '222', momentCandidates: [] }),
    );
    await writeFile(
      fileC,
      JSON.stringify({ vodId: '333', momentCandidates: [] }),
    );
    await writeFile(highlights, JSON.stringify({ vodId: '999' }));
    await writeFile(
      other,
      JSON.stringify({ vodId: '222', momentCandidates: [] }),
    );

    const result = await service.syncObsoleteAnalysisJson(
      new Set(['111', '222']),
      paths.analyzerOutputDir,
      false,
    );

    expect(result.deleted).toEqual([fileC]);
    await expect(stat(fileA)).resolves.toBeDefined();
    await expect(stat(fileB)).resolves.toBeDefined();
    await expect(stat(fileC)).rejects.toThrow();
    await expect(stat(highlights)).resolves.toBeDefined();
    await expect(stat(other)).resolves.toBeDefined();
  });

  it('does not delete obsolete JSON during dry-run', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const filePath = join(paths.analyzerOutputDir, '333.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      filePath,
      JSON.stringify({ vodId: '333', momentCandidates: [] }),
    );

    const result = await service.syncObsoleteAnalysisJson(
      new Set(['111']),
      paths.analyzerOutputDir,
      true,
    );

    expect(result.obsolete).toEqual([filePath]);
    expect(result.deleted).toEqual([]);
    await expect(stat(filePath)).resolves.toBeDefined();
  });

  it('does not run obsolete sync when Twitch archive fetch fails', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockRejectedValue(
      new Error('Twitch API failed'),
    );
    twitchService.getStreamByLogin.mockResolvedValue(null);
    const sync = jest.spyOn(service, 'syncObsoleteAnalysisJson');

    await expect(service.run()).rejects.toThrow('Twitch API failed');
    expect(sync).not.toHaveBeenCalled();
  });

  it('continues processing when obsolete delete reports a warning', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);
    jest.spyOn(service, 'syncObsoleteAnalysisJson').mockResolvedValue({
      references: [],
      local: ['old.json'],
      obsolete: ['old.json'],
      deleted: [],
      warnings: [{ filePath: 'old.json', reason: 'delete failed' }],
    });
    const processVod = jest.spyOn(service, 'processVod').mockResolvedValue({});

    const summary = await service.run();

    expect(processVod).toHaveBeenCalled();
    expect(summary.obsoleteDeleteWarnings).toEqual([
      { filePath: 'old.json', reason: 'delete failed' },
    ]);
  });

  it('keeps local VOD JSON when archive list is normally empty but local analyses exist', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const filePath = join(paths.analyzerOutputDir, '333.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      filePath,
      JSON.stringify({ vodId: '333', momentCandidates: [] }),
    );

    const result = await service.syncObsoleteAnalysisJson(
      new Set(),
      paths.analyzerOutputDir,
      false,
    );

    expect(result.obsolete).toEqual([filePath]);
    expect(result.deleted).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    await expect(stat(filePath)).resolves.toBeDefined();
  });

  it('does not delete a live-skipped archive analysis because it still exists on Twitch', async () => {
    const paths = await createTempPaths();
    const { service } = createService();
    const filePath = join(paths.analyzerOutputDir, '333.json');

    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      filePath,
      JSON.stringify({ vodId: '333', momentCandidates: [] }),
    );

    const result = await service.syncObsoleteAnalysisJson(
      new Set(['333']),
      paths.analyzerOutputDir,
      false,
    );

    expect(result.obsolete).toEqual([]);
    await expect(stat(filePath)).resolves.toBeDefined();
  });

  it('returns success when all archives are already analyzed', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    await mkdir(paths.analyzerOutputDir, { recursive: true });
    await writeFile(
      join(paths.analyzerOutputDir, '301.json'),
      JSON.stringify({
        vodId: '301',
        durationSeconds: 18780,
        momentCandidates: [],
      }),
    );
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([
      createVideo({ id: '301' }),
    ]);
    twitchService.getStreamByLogin.mockResolvedValue(null);

    const summary = await service.run();

    expect(summary.target).toBe(0);
    expect(summary.failed).toEqual([]);
  });

  it('returns success when Twitch has no archives', async () => {
    const paths = await createTempPaths();
    const { service, twitchService } = createService({
      HIGHLIGHT_WORKER_TEMP_DIR: paths.tempRoot,
    });
    useTempPaths(service, paths);
    twitchService.getAllArchiveVideosByLogin.mockResolvedValue([]);
    twitchService.getStreamByLogin.mockResolvedValue(null);

    const summary = await service.run();

    expect(summary.twitchArchives).toBe(0);
    expect(summary.failed).toEqual([]);
  });

  it('does not treat an old lock as stale while its pid is alive', async () => {
    const paths = await createTempPaths();
    const { service } = createService({
      HIGHLIGHT_WORKER_LOCK_MAX_AGE_HOURS: '0.001',
    });
    const lockPath = join(paths.tempRoot, '.worker.lock');

    await mkdir(paths.tempRoot, { recursive: true });
    await writeFile(lockPath, JSON.stringify({ pid: process.pid }));
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lockPath, oldTime, oldTime);

    await expect(service.acquireLock(lockPath)).resolves.toBe(false);
  });
});
