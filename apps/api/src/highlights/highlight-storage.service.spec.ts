import { InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'os';
import { Readable } from 'node:stream';
import { join } from 'path';
import {
  HighlightStorageService,
  PublicationConflict,
} from './highlight-storage.service';
import { RevisionUnavailable } from './r2-revision';

type MockS3Command = {
  input: Record<string, unknown>;
};

function createConfig(env: Record<string, string | undefined> = {}) {
  return {
    get: jest.fn((key: string) => env[key]),
  } as unknown as ConfigService;
}

function createAnalysis(vodId = '123') {
  return JSON.stringify({
    vodId,
    momentCandidates: [
      {
        timestampSeconds: 10,
        timestamp: '00:00:10',
        audioScore: 50,
        chatScore: 20,
      },
    ],
  });
}

function createR2Env() {
  return {
    R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    R2_BUCKET: 'test-bucket',
  };
}

function attachMockS3(service: HighlightStorageService, send: jest.Mock) {
  (service as unknown as { s3Client: { send: jest.Mock } }).s3Client = { send };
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

describe('HighlightStorageService', () => {
  it.each([undefined, 'repeated'])(
    'rejects an incomplete R2 listing with token %s',
    async (token) => {
      const service = new HighlightStorageService(createConfig(createR2Env()));
      const send = jest.fn().mockResolvedValue({
        Contents: [{ Key: 'highlights/123/result.json' }],
        IsTruncated: true,
        NextContinuationToken: token,
      });
      attachMockS3(service, send);
      await expect(service.listAnalysisRefs()).rejects.toThrow('page token');
      expect(send).toHaveBeenCalledTimes(token ? 2 : 1);
    },
  );

  it('uses local storage when R2 env is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'highlight-storage-'));
    const service = new HighlightStorageService(
      createConfig({ HIGHLIGHT_ANALYSIS_DIR: root }),
    );
    await writeFile(join(root, '123.json'), createAnalysis('123'));

    expect(service.isR2Enabled()).toBe(false);
    await expect(service.getAnalysis('123')).resolves.toMatchObject({
      vodId: '123',
    });
    await expect(service.getAnalysis('999')).resolves.toBeNull();
  });

  it('throws when only part of the R2 env is configured', () => {
    const service = new HighlightStorageService(
      createConfig({ R2_ENDPOINT: 'https://example.invalid' }),
    );

    expect(() => service.isR2Enabled()).toThrow(InternalServerErrorException);
  });

  it.each([
    {},
    { IsTruncated: false, KeyCount: 12, Contents: [] },
    { IsTruncated: false, Contents: [{}] },
    { IsTruncated: false, NextContinuationToken: 'ignored' },
    {
      IsTruncated: false,
      Contents: [
        { Key: 'highlights/123/result.json' },
        { Key: 'highlights/123/result.json' },
      ],
    },
  ])(
    'rejects a malformed inventory before it can withdraw published VODs %#',
    async (page) => {
      const service = new HighlightStorageService(createConfig(createR2Env()));
      const send = jest.fn().mockResolvedValueOnce(page);
      attachMockS3(service, send);
      await expect(service.listAnalysisRefs()).rejects.toThrow(/R2/);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('does not treat bucket or gateway failures as missing objects', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest
      .fn()
      .mockRejectedValueOnce({
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      })
      .mockRejectedValueOnce({
        name: 'ProxyFailure',
        $metadata: { httpStatusCode: 404 },
      });
    attachMockS3(service, send);
    await expect(service.getAnalysis('123')).rejects.toThrow(
      'R2 analysis read failed',
    );
    await expect(service.getThumbnail('123', 5)).rejects.toThrow(
      'R2 thumbnail read failed',
    );
  });

  it('bounds both declared and streamed bytes, incomplete transfers and corrupt UTF-8', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const data = Buffer.from(createAnalysis('123'));
    const bodies = [
      { ContentLength: 128 * 1024 * 1024, Body: Readable.from([data]) },
      { ContentLength: data.length + 1, Body: Readable.from([data]) },
      {
        Body: Readable.from([
          Buffer.from('{"vodId":"123","momentCandidates":[],"x":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]),
      },
      { Body: Readable.from([Buffer.alloc(2 * 1024 * 1024), Buffer.of(0)]) },
    ];
    const send = jest.fn();
    for (const response of bodies) send.mockResolvedValueOnce(response);
    attachMockS3(service, send);
    for (let i = 0; i < 3; i++)
      await expect(service.getAnalysis('123')).rejects.toThrow(
        'R2 analysis read failed',
      );
    await expect(service.getThumbnail('123', 5)).rejects.toThrow(
      'R2 thumbnail read failed',
    );
    expect(bodies.every(({ Body }) => Body.destroyed)).toBe(true);
  });

  it('times out a stalled body after the response headers', async () => {
    jest.useFakeTimers();
    try {
      const service = new HighlightStorageService(createConfig(createR2Env()));
      const body = new Readable({ read() {} });
      attachMockS3(service, jest.fn().mockResolvedValueOnce({ Body: body }));
      const rejected = expect(service.getAnalysis('123')).rejects.toThrow(
        'R2 analysis read failed',
      );
      await jest.advanceTimersByTimeAsync(30001);
      await rejected;
      expect(body.destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['*', '"v1","v2"', 'v1\ninvalid', ''])(
    'rejects invalid write preconditions before sending requests %#',
    async (tag) => {
      const service = new HighlightStorageService(createConfig(createR2Env()));
      const send = jest.fn();
      attachMockS3(service, send);
      await expect(
        service.putAnalysisJson('123', createAnalysis('123'), undefined, {
          expectedEtag: tag,
        }),
      ).rejects.toThrow('R2 revision');
      expect(send).not.toHaveBeenCalled();
    },
  );

  describe('protecting the previously approved R2 result', () => {
    let root: string,
      history: string,
      storage: HighlightStorageService,
      send: jest.Mock;
    const tag = '"original"';
    const guard = { expectedEtag: tag };
    const original = Buffer.from('\uFEFF  ' + createAnalysis() + '\r\n');
    const object = (etag: string = tag) => ({
      Body: Readable.from([original]),
      ETag: etag,
      ContentLength: original.length,
    });
    const replace = (confirm?: () => Promise<void>) =>
      storage.putAnalysisJson(
        '123',
        createAnalysis(),
        undefined,
        guard,
        confirm,
      );
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'qa-r2-revision-'));
      history = join(root, 'history');
      storage = new HighlightStorageService(
        createConfig({
          ...createR2Env(),
          HIGHLIGHT_R2_HISTORY_DIR: history,
          HIGHLIGHT_MIN_FREE_MIB: '128',
        }),
      );
      send = jest.fn();
      attachMockS3(storage, send);
    });
    afterEach(async () => {
      await rm(root, { recursive: true });
    });

    it('preserves original bytes, checks the final stop condition, retries idempotently and still uses IfMatch', async () => {
      send
        .mockResolvedValueOnce(object())
        .mockResolvedValueOnce(object())
        .mockResolvedValueOnce({});
      const confirm = jest
        .fn()
        .mockImplementationOnce(() => {
          expect(send).toHaveBeenCalledTimes(1);
          throw new Error('paused');
        })
        .mockResolvedValue(undefined);
      await expect(replace(confirm)).rejects.toThrow('paused');
      expect(send).toHaveBeenCalledTimes(1);
      const names = (await readdir(history)).sort();
      expect(names).toHaveLength(2);
      const [body, meta] = names;
      expect(await readFile(join(history, body))).toEqual(original);
      expect(
        JSON.parse(await readFile(join(history, meta), 'utf8')),
      ).toMatchObject({
        version: 1,
        key: 'highlights/123/result.json',
        etag: tag,
        bytes: original.length,
        sha256: createHash('sha256').update(original).digest('hex'),
      });
      await expect(replace(confirm)).resolves.toBe(
        'highlights/123/result.json',
      );
      expect((await readdir(history)).sort()).toEqual(names);
      expect(confirm).toHaveBeenCalledTimes(2);
      for (let i = 0; i < 3; i++)
        expect(getCommandInput(send, i)).toMatchObject({
          Bucket: 'test-bucket',
          Key: 'highlights/123/result.json',
          IfMatch: tag,
        });
      expect(getCommandInput(send, 2).Body).toBe(createAnalysis());
      await writeFile(join(history, body), Buffer.alloc(original.length));
      send.mockResolvedValueOnce(object());
      await expect(replace()).rejects.toThrow(RevisionUnavailable);
      expect(send).toHaveBeenCalledTimes(4);
    });

    it('does not read for first publication, rejects bulk overwrite and deletion', async () => {
      send.mockResolvedValueOnce({});
      await storage.putAnalysisJson('123', createAnalysis(), undefined, {
        expectedEtag: null,
      });
      expect(getCommandInput(send, 0)).toMatchObject({ IfNoneMatch: '*' });
      await expect(
        storage.putAnalysisJsonToR2('123', createAnalysis()),
      ).rejects.toThrow(RevisionUnavailable);
      await expect(storage.deleteAnalysis('123')).rejects.toThrow(
        RevisionUnavailable,
      );
      expect(send).toHaveBeenCalledTimes(1);
      await expect(stat(history)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('distinguishes a version conflict from a failed read or local backup and never falls through to PUT', async () => {
      send
        .mockResolvedValueOnce(object('"changed"'))
        .mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } })
        .mockRejectedValueOnce({ name: 'NoSuchKey' })
        .mockRejectedValueOnce({ name: 'ServiceUnavailable' })
        .mockResolvedValueOnce({
          ...object(),
          ContentLength: original.length + 1,
        });
      for (let i = 0; i < 3; i++)
        await expect(replace()).rejects.toThrow(PublicationConflict);
      for (let i = 0; i < 2; i++)
        await expect(replace()).rejects.toThrow(RevisionUnavailable);
      await writeFile(history, 'not a directory');
      send.mockResolvedValueOnce(object());
      await expect(replace()).rejects.toThrow(RevisionUnavailable);
      expect(send).toHaveBeenCalledTimes(6);
      expect(await readFile(history, 'utf8')).toBe('not a directory');
    });

    it('refuses to overwrite a newer publication after the backup was made', async () => {
      send
        .mockResolvedValueOnce(object())
        .mockRejectedValueOnce({ name: 'PreconditionFailed' });
      await expect(replace()).rejects.toThrow(PublicationConflict);
      expect((await readdir(history)).length).toBe(2);
      expect(send).toHaveBeenCalledTimes(2);
    });
    it('respects a free-space reserve or an unsafe directory', async () => {
      if (process.platform !== 'win32') {
        await mkdir(history);
        await chmod(history, 0o755);
        send.mockResolvedValueOnce(object());
        await expect(replace()).rejects.toThrow(RevisionUnavailable);
        expect(await readdir(history)).toEqual([]);
        await chmod(history, 0o700);
      }
      storage = new HighlightStorageService(
        createConfig({
          ...createR2Env(),
          HIGHLIGHT_R2_HISTORY_DIR: history,
          HIGHLIGHT_MIN_FREE_MIB: '99999999999',
        }),
      );
      send.mockResolvedValueOnce(object());
      attachMockS3(storage, send);
      await expect(replace()).rejects.toThrow(RevisionUnavailable);
      expect(await readdir(history)).toEqual([]);
    });
  });

  it('gets analysis JSON from R2', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockResolvedValue({
      Body: Readable.from([Buffer.from(createAnalysis('123'))]),
    });
    attachMockS3(service, send);

    await expect(service.getAnalysis('123')).resolves.toMatchObject({
      vodId: '123',
    });
    expect(getCommandInput(send, 0)).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'highlights/123/result.json',
    });
  });

  it('returns null for missing R2 object', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockRejectedValue({
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
    attachMockS3(service, send);

    await expect(service.getAnalysis('123')).resolves.toBeNull();
  });

  it('does not hide R2 service errors as missing analysis', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockRejectedValue(new Error('R2 unavailable'));
    attachMockS3(service, send);

    await expect(service.getAnalysis('123')).rejects.toThrow(
      InternalServerErrorException,
    );
  });

  it('puts validated analysis JSON to R2', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockResolvedValue({});
    attachMockS3(service, send);

    await expect(
      service.putAnalysisJsonToR2('123', createAnalysis('123')),
    ).resolves.toBe('highlights/123/result.json');
    expect(getCommandInput(send, 0)).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'highlights/123/result.json',
      ContentType: 'application/json; charset=utf-8',
    });
  });

  it('fails R2 put when upload fails', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockRejectedValue(new Error('put failed'));
    attachMockS3(service, send);

    await expect(
      service.putAnalysisJsonToR2('123', createAnalysis('123')),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('lists paginated R2 analyses and only extracts numeric VOD result objects', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        IsTruncated: true,
        NextContinuationToken: 'next',
        Contents: [
          { Key: 'highlights/123/result.json' },
          { Key: 'highlights/123/thumbnails/10.webp' },
          { Key: 'highlights/abc/result.json' },
          { Key: 'highlights/456/metadata.json' },
        ],
      })
      .mockResolvedValueOnce({
        IsTruncated: false,
        Contents: [{ Key: 'highlights/456/result.json' }],
      });
    attachMockS3(service, send);

    await expect(service.listAnalysisRefs()).resolves.toEqual([
      { vodId: '123', ref: 'highlights/123/result.json' },
      { vodId: '456', ref: 'highlights/456/result.json' },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(getCommandInput(send, 1)).toMatchObject({
      ContinuationToken: 'next',
    });
  });

  it.each([
    { IsTruncated: true, NextContinuationToken: 'next' },
    { IsTruncated: true, NextContinuationToken: undefined },
    { IsTruncated: false, Contents: [{ Key: 'highlights/456/result.json' }] },
  ])(
    'leaves all pages alone if the prefix listing is unreliable %#',
    async (page) => {
      const service = new HighlightStorageService(createConfig(createR2Env()));
      const send = jest
        .fn()
        .mockResolvedValueOnce({
          IsTruncated: true,
          NextContinuationToken: 'next',
          Contents: [{ Key: 'highlights/123/result.json' }],
        })
        .mockResolvedValueOnce(page);
      attachMockS3(service, send);
      await expect(service.deleteAnalysis('123')).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(send).toHaveBeenCalledTimes(2);
      expect(getCommandInput(send, 1)).toMatchObject({
        Prefix: 'highlights/123/',
        ContinuationToken: 'next',
      });
    },
  );

  it('does not invent a result key to delete when the prefix is empty', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest.fn().mockResolvedValue({ IsTruncated: false });
    attachMockS3(service, send);
    await expect(service.deleteAnalysis('123')).resolves.toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reports individual errors in a successful batch response', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const key = 'highlights/123/result.json';
    const send = jest
      .fn()
      .mockResolvedValueOnce({ IsTruncated: false, Contents: [{ Key: key }] })
      .mockResolvedValueOnce({ Errors: [{ Key: key, Code: 'AccessDenied' }] });
    attachMockS3(service, send);
    await expect(service.deleteAnalysis('123')).rejects.toThrow(
      'deletion errors',
    );
  });

  it('deletes R2 analysis prefix contents', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        IsTruncated: false,
        Contents: [
          { Key: 'highlights/123/result.json' },
          { Key: 'highlights/123/thumbnails/10.webp' },
        ],
      })
      .mockResolvedValueOnce({});
    attachMockS3(service, send);

    await expect(service.deleteAnalysis('123')).resolves.toEqual([
      'highlights/123/result.json',
      'highlights/123/thumbnails/10.webp',
    ]);
    expect(getCommandInput(send, 1)).toMatchObject({
      Delete: {
        Objects: [
          { Key: 'highlights/123/result.json' },
          { Key: 'highlights/123/thumbnails/10.webp' },
        ],
      },
    });
  });

  it('collects local upload candidates and skips invalid files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'highlight-storage-'));
    const service = new HighlightStorageService(
      createConfig({ HIGHLIGHT_ANALYSIS_DIR: root }),
    );
    await mkdir(root, { recursive: true });
    await writeFile(join(root, '123.json'), createAnalysis('123'));
    await writeFile(join(root, '456.json'), createAnalysis('999'));
    await writeFile(join(root, 'highlights.json'), createAnalysis('789'));

    const result = await service.collectLocalUploadCandidates();

    expect(result.valid.map((candidate) => candidate.vodId)).toEqual(['123']);
    expect(result.invalid).toHaveLength(1);
  });

  it('writes local analysis atomically when R2 is disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'highlight-storage-'));
    const service = new HighlightStorageService(
      createConfig({ HIGHLIGHT_ANALYSIS_DIR: root }),
    );

    const finalPath = await service.putAnalysisJson(
      '123',
      createAnalysis('123'),
    );

    expect(finalPath).toBe(join(root, '123.json'));
    await expect(readFile(finalPath, 'utf8')).resolves.toContain(
      '"vodId":"123"',
    );
    await expect(stat(join(root, '123.json.tmp'))).rejects.toThrow();
  });

  it('puts and gets local thumbnails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'highlight-storage-'));
    const service = new HighlightStorageService(
      createConfig({ HIGHLIGHT_ANALYSIS_DIR: root }),
    );
    const data = Buffer.from('webp');

    await expect(service.putThumbnail('123', 45.9, data)).resolves.toBe(
      join(root, '123', 'thumbnails', '45.webp'),
    );
    await expect(service.getThumbnail('123', 45)).resolves.toEqual(data);
    await expect(service.getThumbnail('123', 46)).resolves.toBeNull();
    await expect(service.listThumbnailTimestamps('123')).resolves.toEqual(
      new Set([45]),
    );
  });

  it('puts and gets R2 thumbnails', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const data = Buffer.from('webp');
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Body: Readable.from([data]),
      });
    attachMockS3(service, send);

    await expect(service.putThumbnail('123', 45.9, data)).resolves.toBe(
      'highlights/123/thumbnails/45.webp',
    );
    expect(getCommandInput(send, 0)).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'highlights/123/thumbnails/45.webp',
      ContentType: 'image/webp',
    });
    await expect(service.getThumbnail('123', 45)).resolves.toEqual(data);
  });

  it('separates missing R2 thumbnails from R2 service errors', async () => {
    const missing = new HighlightStorageService(createConfig(createR2Env()));
    const missingSend = jest.fn().mockRejectedValue({
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
    attachMockS3(missing, missingSend);

    await expect(missing.getThumbnail('123', 45)).resolves.toBeNull();

    const failed = new HighlightStorageService(createConfig(createR2Env()));
    const failedSend = jest.fn().mockRejectedValue(new Error('R2 unavailable'));
    attachMockS3(failed, failedSend);

    await expect(failed.getThumbnail('123', 45)).rejects.toThrow(
      InternalServerErrorException,
    );
  });

  it('lists paginated R2 thumbnail timestamps', async () => {
    const service = new HighlightStorageService(createConfig(createR2Env()));
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        IsTruncated: true,
        NextContinuationToken: 'next',
        Contents: [
          { Key: 'highlights/123/thumbnails/45.webp' },
          { Key: 'highlights/123/thumbnails/not-a-number.webp' },
          { Key: 'highlights/123/result.json' },
        ],
      })
      .mockResolvedValueOnce({
        IsTruncated: false,
        Contents: [{ Key: 'highlights/123/thumbnails/90.webp' }],
      });
    attachMockS3(service, send);

    await expect(service.listThumbnailTimestamps('123')).resolves.toEqual(
      new Set([45, 90]),
    );
    expect(getCommandInput(send, 1)).toMatchObject({
      ContinuationToken: 'next',
    });
  });
});
