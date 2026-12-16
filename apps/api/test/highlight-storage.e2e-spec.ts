import { ConfigService } from '@nestjs/config';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { HighlightAnalysisLoader } from '../src/highlights/highlight-analysis.loader';
import { HighlightsService } from '../src/highlights/highlights.service';
import type { TwitchService } from '../src/twitch/twitch.service';
import {
  HighlightStorageService,
  PublicationConflict,
} from '../src/highlights/highlight-storage.service';

describe('Highlight object storage over HTTP', () => {
  it('round-trips the public keys with the real S3 SDK and a local-only endpoint', async () => {
    const objects = new Map<
      string,
      { type: string | undefined; body: Buffer }
    >();
    const requests: string[] = [];
    let revision = '"v1"';
    let conflictStatus = 412;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const key = url.pathname.slice('/test-bucket/'.length);
      requests.push([req.method, url.pathname].join(' '));
      if (
        !url.pathname.startsWith('/test-bucket/') ||
        !req.headers.authorization
      ) {
        res.writeHead(400).end();
        return;
      }
      if (req.method === 'PUT') {
        const body: Buffer[] = [];
        req.on('data', (chunk: Buffer) => body.push(chunk));
        req.on('end', () => {
          const match = req.headers['if-match'];
          if (
            (match && (!objects.has(key) || match !== revision)) ||
            (req.headers['if-none-match'] === '*' && objects.has(key))
          ) {
            res
              .writeHead(conflictStatus, { 'Content-Type': 'application/xml' })
              .end(
                conflictStatus === 412
                  ? '<Error><Code>PreconditionFailed</Code></Error>'
                  : '<Error><Code>ConditionalRequestConflict</Code></Error>',
              );
            return;
          }
          objects.set(key, {
            type: req.headers['content-type'],
            body: Buffer.concat(body),
          });
          res.writeHead(200).end();
        });
        return;
      }
      if (req.method !== 'GET') {
        res.writeHead(405).end();
        return;
      }
      if (url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const contents = [...objects.keys()]
          .filter((name) => name.startsWith(prefix))
          .map(
            (name) =>
              '<Contents><Key>' + name + '</Key><ETag>"v1"</ETag></Contents>',
          );
        res.setHeader('Content-Type', 'application/xml');
        res.end(
          '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            contents.join('') +
            '</ListBucketResult>',
        );
        return;
      }
      const object = objects.get(key);
      if (!object) {
        const denied = key.startsWith('highlights/403/');
        res.writeHead(denied ? 403 : 404, {
          'Content-Type': 'application/xml',
        });
        res.end(
          '<Error><Code>' +
            (denied ? 'AccessDenied' : 'NoSuchKey') +
            '</Code></Error>',
        );
        return;
      }
      res.setHeader('ETag', revision);
      res.setHeader('Content-Type', object.type!);
      res.end(object.body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      // No env file or inherited production settings. Only loopback is used.
      const values: Record<string, string> = {
        R2_ENDPOINT:
          'http://127.0.0.1:' + (server.address() as AddressInfo).port,
        R2_BUCKET: 'test-bucket',
        R2_ACCESS_KEY_ID: 'test-only',
        R2_SECRET_ACCESS_KEY: 'test-only',
      };
      const storage = new HighlightStorageService({
        get: (key: string) => values[key],
      } as unknown as ConfigService);
      const analysis = {
        vodId: '123',
        momentCandidates: [],
        chapters: [],
        source: 'audio.aac',
      };
      const json = JSON.stringify(analysis);
      const image = Buffer.from(
        'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==',
        'base64',
      );
      await storage.putThumbnail('123', 10, image);
      await storage.putAnalysisJson('123', json);
      expect([...objects.keys()]).toEqual([
        'highlights/123/thumbnails/10.webp',
        'highlights/123/result.json',
      ]);
      expect(objects.get('highlights/123/result.json')).toEqual({
        type: 'application/json; charset=utf-8',
        body: Buffer.from(json),
      });
      expect(objects.get('highlights/123/thumbnails/10.webp')).toEqual({
        type: 'image/webp',
        body: image,
      });
      await expect(storage.getAnalysis('123')).resolves.toEqual(analysis);
      await expect(storage.getThumbnail('123', 10)).resolves.toEqual(image);
      await expect(storage.listAnalysisRefs()).resolves.toEqual([
        { vodId: '123', ref: 'highlights/123/result.json', etag: '"v1"' },
      ]);
      await expect(storage.listThumbnailTimestamps('123')).resolves.toEqual(
        new Set([10]),
      );
      await expect(storage.getAnalysis('404')).resolves.toBeNull();
      await expect(storage.getAnalysis('403')).rejects.toThrow(
        'R2 analysis read failed',
      );
      expect(requests).toHaveLength(8);

      // Simulate the three simultaneous reads issued by the viewer. Count
      // actual signed requests hitting this server, including legacy fallback.
      const service = new HighlightsService(
        new HighlightAnalysisLoader(storage),
        {
          getAllClipsByLogin: () => Promise.resolve([]),
        } as unknown as TwitchService,
        storage,
      );
      const timestamps = [10, 50];
      const payload = {
        ...analysis,
        durationSeconds: 60,
        visualizationTimeline: {
          durationSeconds: 60,
          points: [],
          maxPoints: 1800,
          source: 'samples',
        },
        momentCandidates: timestamps.map((t) => ({
          timestampSeconds: t,
          audioScore: 1,
          chatScore: 1,
          timestamp: '00:00:10',
        })),
      };
      for (const published of [false, true]) {
        await storage.putAnalysisJson(
          '123',
          JSON.stringify({
            ...payload,
            ...(published ? { thumbnailSeconds: [10] } : {}),
          }),
        );
        const first = requests.length;
        const [moments] = await Promise.all([
          service.getVodMoments('123', { sort: 'timestamp' }),
          service.getVodTimeline('123'),
          service.getVodChapters('123'),
        ]);
        expect(moments.moments.map((m) => Boolean(m.thumbnailUrl))).toEqual([
          true,
          false,
        ]);
        expect(requests.slice(first)).toEqual([
          'GET /test-bucket/highlights/123/result.json',
          ...(published ? [] : ['GET /test-bucket/']),
        ]);
      }
      // Competing writers must not overwrite an existing or newer result.
      const candidate = JSON.stringify({ ...analysis, source: 'candidate' });
      const read = await storage.getR2Revision('123');
      expect(read?.etag).toBe('"v1"');
      revision = '"v2"';
      const current = objects.get('highlights/123/result.json');
      for (const code of [409, 412]) {
        conflictStatus = code;
        for (const expectedEtag of [null, read!.etag!]) {
          await expect(
            storage.putAnalysisJson('123', candidate, undefined, {
              expectedEtag,
            }),
          ).rejects.toThrow(PublicationConflict);
          expect(objects.get('highlights/123/result.json')).toBe(current);
        }
      }
      await expect(
        storage.putThumbnail('123', 10, Buffer.from('other')),
      ).rejects.toThrow('R2 thumbnail upload failed');
      expect(objects.get('highlights/123/thumbnails/10.webp')?.body).toEqual(
        image,
      );
      await storage.putAnalysisJson('123', candidate, undefined, {
        expectedEtag: revision,
      });
      expect(objects.get('highlights/123/result.json')?.body).toEqual(
        Buffer.from(candidate),
      );
      await storage.putAnalysisJson(
        '456',
        JSON.stringify({ ...analysis, vodId: '456' }),
        undefined,
        { expectedEtag: null },
      );
      expect(objects.has('highlights/456/result.json')).toBe(true);
      objects.delete('highlights/123/thumbnails/10.webp');
      await expect(service.getVodThumbnail('123', '10')).rejects.toThrow(
        'was not found',
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
