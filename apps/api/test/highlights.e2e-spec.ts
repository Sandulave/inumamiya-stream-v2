import { randomBytes } from 'node:crypto';
import { ArchiveLibrary } from '../src/highlights/archive-library.service';
import { observeArchives } from '../src/highlights/archive-database';
import { indexPublished } from '../src/highlights/archive-catalog';
import type { AppTwitchVideo } from '../src/twitch/twitch.service';
import { INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { HighlightAnalysis } from '../src/highlights/highlight-analysis.types';
import { HighlightStorageService } from '../src/highlights/highlight-storage.service';
import { HighlightsModule } from '../src/highlights/highlights.module';
import { HighlightMomentsResponse } from '../src/highlights/highlights.service';
import { TwitchService } from '../src/twitch/twitch.service';

describe('Archive highlights (e2e)', () => {
  let app: INestApplication<App>;
  let root: string;
  const token = randomBytes(32).toString('hex');
  const auth = 'Bearer ' + token;
  const webp = Buffer.from(
    'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==',
    'base64',
  );
  const points = [
    {
      timestampSeconds: 0,
      audio: { level: 80, rawDelta: 14, peakTimestampSeconds: 10 },
      chat: {
        level: 65,
        messageCount10s: 3,
        rawScore: 12,
        peakTimestampSeconds: 21,
      },
    },
  ];
  const chapters = [
    {
      startSeconds: 0,
      endSeconds: 30,
      durationSeconds: 30,
      categoryName: '雑談',
    },
  ];
  const current: HighlightAnalysis = {
    vodId: '123',
    durationSeconds: 30,
    momentCandidates: [
      {
        timestampSeconds: 10.5,
        timestamp: '00:00:10',
        playbackStartSeconds: 5.5,
        audioScore: 82,
        chatScore: 0,
      },
      {
        timestampSeconds: 21,
        timestamp: '00:00:21',
        audioScore: 0,
        chatScore: 65,
      },
    ],
    visualizationTimeline: {
      durationSeconds: 30,
      maxPoints: 1,
      source: 'samples',
      points,
    },
    chapters,
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'highlight-e2e-'));
    const storage = HighlightStorageService.forPreview(root);
    const moduleFixture = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        HighlightsModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService({
          HIGHLIGHT_WORKER_TEMP_DIR: root,
          ANALYTICS_API_TOKEN: token,
        }),
      )
      .overrideProvider(HighlightStorageService)
      .useValue(storage)
      .overrideProvider(TwitchService)
      .useValue({
        getAllClipsByLogin: () => Promise.resolve([]),
        getArchiveClips: () => Promise.resolve([]),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    await storage.putAnalysisJson('123', JSON.stringify(current));
    await storage.putThumbnail('123', 10, webp);
    await storage.putAnalysisJson(
      '456',
      JSON.stringify({
        vodId: '456',
        momentCandidates: current.momentCandidates,
        visualizationTimeline: {
          durationSeconds: 30,
          maxPoints: 1,
          source: 'timeline.csv',
          points,
        },
      }),
    );
  });

  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('sorts by chat and links to the matching whole-second image', async () => {
    const response = await request(app.getHttpServer())
      .get('/highlights/vods/123/moments?sort=chat')
      .expect(200);
    const { moments, momentCount } = response.body as HighlightMomentsResponse;
    expect(momentCount).toBe(2);
    expect(moments).toMatchObject([
      { timestampSeconds: 21, audioStars: 0, chatStars: 4, thumbnailUrl: null },
      {
        timestampSeconds: 10.5,
        playbackStartSeconds: 5.5,
        audioStars: 5,
        chatStars: 0,
        thumbnailUrl: '/highlights/vods/123/thumbnails/10',
      },
    ]);
    const image = await request(app.getHttpServer())
      .get(moments[1].thumbnailUrl!)
      .expect(200)
      .expect('Content-Type', 'image/webp')
      .expect('Cache-Control', 'private, max-age=60, must-revalidate');
    expect(image.body).toEqual(webp);
  });

  it('serves peak timestamps and categories without rewriting stored values', async () => {
    await request(app.getHttpServer())
      .get('/highlights/vods/123/timeline')
      .expect(200, { vodId: '123', durationSeconds: 30, points });
    await request(app.getHttpServer())
      .get('/highlights/vods/123/chapters')
      .expect(200, { vodId: '123', durationSeconds: 30, chapters });
  });

  it('filters legacy moments and derives duration for archives without chapters', async () => {
    const response = await request(app.getHttpServer())
      .get('/highlights/vods/456/moments?minAudioStars=5')
      .expect(200);
    expect(response.body).toMatchObject({
      vodId: '456',
      momentCount: 1,
      moments: [{ timestampSeconds: 10.5, audioStars: 5, thumbnailUrl: null }],
    });
    await request(app.getHttpServer())
      .get('/highlights/vods/456/timeline')
      .expect(200, { vodId: '456', durationSeconds: 30, points });
    await request(app.getHttpServer())
      .get('/highlights/vods/456/chapters')
      .expect(200, { vodId: '456', durationSeconds: 30, chapters: [] });
  });

  it.each(['overview', 'detail?vodId=123', 'labels?vodId=123'])(
    'protects private GET %s and disables caching',
    async (path) => {
      const route = '/analytics/highlights/' + path;
      await request(app.getHttpServer()).get(route).expect(401);
      await request(app.getHttpServer())
        .get(route)
        .set('Authorization', 'Bearer not-the-test-token')
        .expect(401);
    },
  );

  it('isolates human feedback, verifies edits and stops serving an expired VOD', async () => {
    const api = request(app.getHttpServer());
    const root = '/analytics/highlights/';
    const db = app.get(ArchiveLibrary).db;
    const video = {
      id: '123',
      createdAt: '2026-02-03T01:00:00Z',
      duration: '30s',
      title: '昼の配信',
      type: 'archive',
    } as AppTwitchVideo;
    observeArchives(db, [video], undefined, 0);
    indexPublished(db, current);
    const command = (input: Record<string, unknown>) =>
      api
        .post(root + 'command')
        .set('Authorization', auth)
        .send(input);
    const get = (path: string) =>
      api.get(root + path).set('Authorization', auth);
    await api
      .post(root + 'command')
      .send({ action: 'pause' })
      .expect(401);
    await command({ action: 'prune', path: '../bad' }).expect(400);
    await get('detail?vodId=123&vodId=124').expect(400);
    await get('overview')
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    const detail = await get('detail?vodId=123')
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    const { key } = detail.body as { key: string };
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const target = { key, vodId: '123', at: 10.5 };
    await command({
      ...target,
      action: 'review',
      verdict: 'false_positive',
      reason: '表示検査',
    }).expect(200);
    await get('labels?vodId=123')
      .expect(200)
      .expect('Cache-Control', 'private, no-store')
      .expect((response) => {
        expect(response.body).toMatchObject({
          source: 'human',
          complete: false,
          events: [{ verdict: 'false_positive', reason: '表示検査' }],
        });
      });
    const publicPage = await api
      .get('/highlights/vods/123/moments')
      .expect(200);
    expect(publicPage.text).not.toContain('表示検査');
    await command({
      ...target,
      action: 'edit',
      changes: { title: 'お昼の散歩' },
      confirmPublish: true,
    }).expect(200);
    await api
      .get('/highlights/vods/123/moments')
      .expect(200)
      .expect((response) => {
        expect(response.body).toMatchObject({
          moments: [
            { title: 'お昼の散歩', wording: 'editor' },
            expect.any(Object),
          ],
        });
      });
    await api.get('/highlights/search').query({ q: 'ｵﾋﾙ' }).expect(200);
    await api
      .get('/highlights/search')
      .query({ q: '散歩' })
      .expect(200)
      .expect((response) => {
        expect(response.body).toMatchObject({
          total: 1,
          items: [{ vodId: '123', timestampSeconds: 10.5 }],
        });
      });
    await command({
      ...target,
      action: 'edit',
      changes: { title: '古い操作' },
      confirmPublish: true,
    }).expect(409);
    observeArchives(db, [], undefined, 0);
    await api
      .get('/highlights/vods/123/status')
      .expect(200)
      .expect((response) =>
        expect(response.body).toMatchObject({ state: 'expired' }),
      );
    for (const path of ['moments', 'timeline', 'chapters', 'thumbnails/10'])
      await api.get('/highlights/vods/123/' + path).expect(410);
    await api
      .get('/highlights/search')
      .query({ q: '散歩' })
      .expect(200)
      .expect((response) => expect(response.body).toMatchObject({ total: 0 }));
    await get('labels?vodId=123').expect(200);
    observeArchives(db, [video], undefined, 0);
  });

  it.each([
    ['123/thumbnails/21', 404],
    ['123/thumbnails/-1', 400],
    ['123/moments?sort=invalid', 400],
    ['123/moments?minChatStars=6', 400],
    ['789/timeline', 404],
  ] as const)('returns the expected error for %s', async (path, status) => {
    await request(app.getHttpServer())
      .get('/highlights/vods/' + path)
      .expect(status);
  });
});
