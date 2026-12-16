import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { TwitchService } from './twitch.service';

describe('TwitchService', () => {
  let service: TwitchService;
  const fetchMock = jest.fn();
  function requestUrl(index: number) {
    const calls = fetchMock.mock.calls as [string, RequestInit][];
    return new URL(calls[index][0]);
  }

  const configServiceMock = {
    get: jest.fn(),
  };

  beforeEach(async () => {
    fetchMock.mockReset();
    global.fetch = fetchMock;
    configServiceMock.get.mockImplementation((key: string) => {
      if (key === 'TWITCH_CLIENT_ID') return 'client-id';
      return undefined;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TwitchService,
        {
          provide: ConfigService,
          useValue: configServiceMock,
        },
      ],
    }).compile();

    service = module.get<TwitchService>(TwitchService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('shares a single token request between live and archive lookups', async () => {
    configServiceMock.get.mockReturnValue('test');
    fetchMock.mockImplementation((url: string) => {
      const response = url.includes('/oauth2/')
        ? { access_token: 'token', expires_in: 3600 }
        : {
            data: url.includes('/users?')
              ? [{ id: '42', login: 'inumamiya' }]
              : [],
            pagination: {},
          };
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(response),
      });
    });
    await Promise.all([
      service.getStreamByLogin('inumamiya'),
      service.getAllArchiveVideosByLogin('inumamiya'),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, options] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(options.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('allows a fresh request after a shared token failure', async () => {
    configServiceMock.get.mockReturnValue('test');
    fetchMock
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({ access_token: 'retry', expires_in: 3600 }),
      });
    const calls = await Promise.allSettled([
      service.getAppAccessToken(),
      service.getAppAccessToken(),
    ]);
    expect(calls.map((call) => call.status)).toEqual(['rejected', 'rejected']);
    await expect(service.getAppAccessToken()).resolves.toBe('retry');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('renews an expired token just once on 401, and bounds consecutive failures', async () => {
    configServiceMock.get.mockReturnValue('configured');
    const token = (value: string) => ({
      ok: true,
      json: () => Promise.resolve({ access_token: value, expires_in: 3600 }),
    });
    fetchMock
      .mockResolvedValueOnce(token('expired'))
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce(token('fresh'))
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [] }),
      });
    expect(await service.getStreamByLogin('inumamiya')).toBeNull();
    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls[3][1].headers).toMatchObject({
      Authorization: 'Bearer fresh',
    });
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce(token('again'))
      .mockResolvedValueOnce({ ok: false, status: 401 });
    await expect(service.getStreamByLogin('inumamiya')).rejects.toThrow('401');
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('carries forward the server reset time after a 429', async () => {
    mockUserAndToken();
    const reset = Math.ceil(Date.now() / 1000) + 120;
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { 'ratelimit-reset': String(reset) },
      }),
    );
    await expect(service.getStreamByLogin('inumamiya')).rejects.toMatchObject({
      retryAt: reset * 1000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  function mockUserAndToken() {
    jest.spyOn(service, 'getUserByLogin').mockResolvedValue({
      id: 'user-id',
      login: 'inumamiya',
      display_name: 'いぬまみや',
      broadcaster_type: '',
      description: '',
      profile_image_url: '',
      offline_image_url: '',
      created_at: '',
    });
    jest.spyOn(service, 'getAppAccessToken').mockResolvedValue('token');
  }

  it('should request view-sorted clips with first and return an opaque next cursor', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          { id: 'clip1', view_count: 30 },
          { id: 'clip2', view_count: 20 },
        ],
        pagination: { cursor: 'next-clips' },
      }),
    });

    const result = await service.getClipsByLogin(
      'inumamiya',
      6,
      undefined,
      'views',
    );
    const requestedUrl = requestUrl(0);

    expect(requestedUrl.searchParams.get('first')).toBe('6');
    expect(requestedUrl.searchParams.get('after')).toBeNull();
    expect(result.data).toEqual([
      { id: 'clip1', view_count: 30 },
      { id: 'clip2', view_count: 20 },
    ]);
    expect(result.pagination.cursor).toBeDefined();
    expect(result.hasMore).toBe(true);
    expect(result.sort).toBe('views');
  });

  it('should pass the decoded Twitch cursor for view-sorted clips continuation', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'clip1' }],
        pagination: { cursor: 'raw-next' },
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'clip2' }],
        pagination: { cursor: 'raw-third' },
      }),
    });

    const firstPage = await service.getClipsByLogin(
      'inumamiya',
      6,
      undefined,
      'views',
    );
    await service.getClipsByLogin(
      'inumamiya',
      6,
      firstPage.pagination.cursor,
      'views',
    );
    const requestedUrl = requestUrl(1);

    expect(requestedUrl.searchParams.get('after')).toBe('raw-next');
  });

  it('should return latest clips sorted by created_at without older window requests once six are found', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          { id: 'clip3', created_at: '2026-08-10T00:00:00Z' },
          { id: 'clip1', created_at: '2026-08-12T00:00:00Z' },
          { id: 'clip6', created_at: '2026-08-07T00:00:00Z' },
          { id: 'clip2', created_at: '2026-08-11T00:00:00Z' },
          { id: 'clip5', created_at: '2026-08-08T00:00:00Z' },
          { id: 'clip4', created_at: '2026-08-09T00:00:00Z' },
          { id: 'clip7', created_at: '2026-08-06T00:00:00Z' },
        ],
        pagination: {},
      }),
    });

    const result = await service.getClipsByLogin('inumamiya', 6);
    const requestedUrl = requestUrl(0);

    expect(requestedUrl.searchParams.get('first')).toBe('100');
    expect(requestedUrl.searchParams.get('started_at')).toBeTruthy();
    expect(requestedUrl.searchParams.get('ended_at')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.data.map((clip) => clip.id)).toEqual([
      'clip1',
      'clip2',
      'clip3',
      'clip4',
      'clip5',
      'clip6',
    ]);
    expect(result.pagination.cursor).toBeDefined();
    expect(result.hasMore).toBe(true);
    expect(result.sort).toBe('latest');
  });

  it('should page through a latest window before sorting that window', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'clip1', created_at: '2026-08-10T00:00:00Z' }],
        pagination: { cursor: 'window-next' },
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'clip2', created_at: '2026-08-11T00:00:00Z' }],
        pagination: {},
      }),
    });

    const result = await service.getClipsByLogin('inumamiya', 2);
    const secondUrl = requestUrl(1);

    expect(secondUrl.searchParams.get('after')).toBe('window-next');
    expect(result.data.map((clip) => clip.id)).toEqual(['clip2', 'clip1']);
  });

  it('should continue latest clips from the oldest returned clip timestamp', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          { id: 'clip1', created_at: '2026-08-12T00:00:00Z' },
          { id: 'clip2', created_at: '2026-08-11T00:00:00Z' },
        ],
        pagination: {},
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          { id: 'clip2', created_at: '2026-08-11T00:00:00Z' },
          { id: 'clip3', created_at: '2026-08-10T00:00:00Z' },
        ],
        pagination: {},
      }),
    });

    const firstPage = await service.getClipsByLogin('inumamiya', 2);
    const secondPage = await service.getClipsByLogin(
      'inumamiya',
      1,
      firstPage.pagination.cursor,
      'latest',
    );

    expect(secondPage.data.map((clip) => clip.id)).toEqual(['clip3']);
  });

  it('should reject invalid clip continuation cursors', async () => {
    mockUserAndToken();

    await expect(
      service.getClipsByLogin('inumamiya', 6, 'not-a-cursor', 'latest'),
    ).rejects.toThrow('Invalid clip cursor');
  });

  it('should reject clip continuation cursors for another sort mode', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'clip1' }],
        pagination: { cursor: 'raw-next' },
      }),
    });

    const viewsPage = await service.getClipsByLogin(
      'inumamiya',
      6,
      undefined,
      'views',
    );

    await expect(
      service.getClipsByLogin(
        'inumamiya',
        6,
        viewsPage.pagination.cursor,
        'latest',
      ),
    ).rejects.toThrow('Invalid clip cursor');
  });

  it('should fetch all broadcaster clips across pages for highlight matching', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          {
            id: 'clip1',
            url: 'https://clips.twitch.tv/clip1',
            embed_url: 'https://clips.twitch.tv/embed?clip=clip1',
            broadcaster_id: 'user-id',
            broadcaster_name: 'いぬまみや',
            creator_id: 'creator1',
            creator_name: 'creator1',
            video_id: '2845096588',
            title: 'clip1',
            view_count: 10,
            created_at: '2026-08-13T00:00:00Z',
            thumbnail_url: 'https://example.com/clip1.jpg',
            duration: 30,
            vod_offset: 100,
            is_featured: false,
          },
        ],
        pagination: { cursor: 'next-page' },
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          {
            id: 'clip2',
            url: 'https://clips.twitch.tv/clip2',
            embed_url: 'https://clips.twitch.tv/embed?clip=clip2',
            broadcaster_id: 'user-id',
            broadcaster_name: 'いぬまみや',
            creator_id: 'creator2',
            creator_name: 'creator2',
            video_id: '2845096588',
            title: 'clip2',
            view_count: 20,
            created_at: '2026-08-13T00:01:00Z',
            thumbnail_url: 'https://example.com/clip2.jpg',
            duration: 45,
            vod_offset: 200,
            is_featured: true,
          },
        ],
        pagination: {},
      }),
    });

    const result = await service.getAllClipsByLogin('inumamiya');
    const firstUrl = requestUrl(0);
    const secondUrl = requestUrl(1);

    expect(firstUrl.searchParams.get('broadcaster_id')).toBe('user-id');
    expect(firstUrl.searchParams.get('first')).toBe('100');
    expect(firstUrl.searchParams.get('after')).toBeNull();
    expect(secondUrl.searchParams.get('after')).toBe('next-page');
    expect(result).toEqual([
      expect.objectContaining({
        id: 'clip1',
        embedUrl: 'https://clips.twitch.tv/embed?clip=clip1',
        videoId: '2845096588',
        vodOffset: 100,
        isFeatured: false,
      }),
      expect.objectContaining({
        id: 'clip2',
        videoId: '2845096588',
        vodOffset: 200,
        isFeatured: true,
      }),
    ]);
  });

  it('should stop all-clips pagination at the safety page limit', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [],
        pagination: { cursor: 'still-more' },
      }),
    });

    await service.getAllClipsByLogin('inumamiya', 10);

    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('should pass first and after to Twitch videos request and return pagination', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'video1' }],
        pagination: { cursor: 'next-videos' },
      }),
    });

    const result = await service.getVideosByLogin(
      'inumamiya',
      6,
      'after-videos',
    );
    const requestedUrl = requestUrl(0);

    expect(requestedUrl.searchParams.get('first')).toBe('6');
    expect(requestedUrl.searchParams.get('after')).toBe('after-videos');
    expect(requestedUrl.searchParams.get('type')).toBe('archive');
    expect(requestedUrl.searchParams.get('sort')).toBe('time');
    expect(result).toEqual({
      data: [{ id: 'video1' }],
      pagination: { cursor: 'next-videos' },
      hasMore: true,
      sort: 'latest',
    });
  });

  it('should request videos sorted by views when requested', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [{ id: 'video1', view_count: 100 }],
        pagination: { cursor: 'next-videos' },
      }),
    });

    const result = await service.getVideosByLogin(
      'inumamiya',
      6,
      undefined,
      'views',
    );
    const requestedUrl = requestUrl(0);

    expect(requestedUrl.searchParams.get('sort')).toBe('views');
    expect(result.sort).toBe('views');
    expect(result.pagination.cursor).toBe('next-videos');
  });

  it('should fetch all archive videos across Twitch pagination pages', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          {
            id: '111',
            stream_id: 'stream1',
            user_id: 'user-id',
            user_login: 'inumamiya',
            user_name: 'いぬまみや',
            title: 'newer',
            description: '',
            created_at: '2026-08-15T00:00:00Z',
            published_at: '2026-08-15T00:00:00Z',
            url: '',
            thumbnail_url: '',
            view_count: 10,
            language: 'ja',
            type: 'archive',
            duration: '1h',
          },
        ],
        pagination: { cursor: 'next-videos' },
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [
          {
            id: '222',
            stream_id: 'stream2',
            user_id: 'user-id',
            user_login: 'inumamiya',
            user_name: 'いぬまみや',
            title: 'older',
            description: '',
            created_at: '2026-08-14T00:00:00Z',
            published_at: '2026-08-14T00:00:00Z',
            url: '',
            thumbnail_url: '',
            view_count: 5,
            language: 'ja',
            type: 'archive',
            duration: '1h',
          },
        ],
        pagination: {},
      }),
    });

    const result = await service.getAllArchiveVideosByLogin('inumamiya');
    const firstUrl = requestUrl(0);
    const secondUrl = requestUrl(1);

    expect(firstUrl.searchParams.get('first')).toBe('100');
    expect(firstUrl.searchParams.get('type')).toBe('archive');
    expect(firstUrl.searchParams.get('sort')).toBe('time');
    expect(firstUrl.searchParams.get('after')).toBeNull();
    expect(secondUrl.searchParams.get('after')).toBe('next-videos');
    expect(result.map((video) => video.id)).toEqual(['111', '222']);
    expect(result[0]).toMatchObject({
      id: '111',
      streamId: 'stream1',
      userLogin: 'inumamiya',
      createdAt: '2026-08-15T00:00:00Z',
    });
  });

  it.each([
    { data: null, pagination: {} },
    { data: [] },
    { data: [], pagination: { cursor: 1 } },
    { data: [{ title: 'missing identity' }], pagination: {} },
    {
      data: [
        {
          id: '123',
          type: 'archive',
          title: 'foreign',
          duration: '1h',
          created_at: '2026-01-01',
          user_id: 'other',
          user_login: 'inumamiya',
        },
      ],
      pagination: {},
    },
  ])('fails closed on malformed or foreign archive pages', async (page) => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(page),
    });
    await expect(
      service.getAllArchiveVideosByLogin('inumamiya'),
    ).rejects.toThrow('Invalid Twitch archive');
  });

  it('does not treat malformed live information as offline', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: {} }),
    });
    await expect(service.getStreamByLogin('inumamiya')).rejects.toThrow(
      'Invalid Twitch stream',
    );
  });

  it('checks the owner, live status, stream and duration before publication', async () => {
    mockUserAndToken();
    const row = {
      id: '314',
      stream_id: '700',
      type: 'archive',
      title: 'test',
      duration: '2m',
      created_at: '2026-01-01',
      user_id: 'user-id',
      user_login: 'inumamiya',
    };
    const live = jest
      .spyOn(service, 'getStreamByLogin')
      .mockResolvedValue(null);
    for (const current of [
      row,
      row,
      { ...row, duration: '3m' },
      { ...row, user_id: 'other' },
      { ...row, stream_id: '701' },
      row,
    ]) {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [current], pagination: {} }),
      });
    }
    const [video] = await service.getAllArchiveVideosByLogin('inumamiya');
    await expect(service.confirmArchive(video)).resolves.toBe(true);
    for (let i = 0; i < 3; i++)
      await expect(service.confirmArchive(video)).resolves.toBe(false);
    live.mockResolvedValue({ id: '700' } as NonNullable<
      Awaited<ReturnType<TwitchService['getStreamByLogin']>>
    >);
    await expect(service.confirmArchive(video)).resolves.toBe(false);
  });

  it('shares recent clips across VODs including a clip made several days after a stream', async () => {
    mockUserAndToken();
    const now = Date.UTC(2026, 1, 10, 12);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const late = {
        video_id: '132',
        id: 'after',
        created_at: '2026-01-05T19:30:00Z',
        duration: 10,
        vod_offset: 20,
      };
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: [late, late], pagination: {} }),
      });
      const load = (when: string) =>
        service.getArchiveClips('inumamiya', when, 3600);
      const first = await Promise.all([
        load('2026-01-01T00:00:00Z'),
        load('2026-01-03T00:00:00Z'),
      ]);
      expect(first[0]).toMatchObject({
        clips: [{ id: 'after', vodOffset: 20, videoId: '132' }],
        partial: false,
      });
      expect(first[1]).toEqual(first[0]);
      await load('2026-01-04T00:00:00Z');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(Date.parse(requestUrl(0).searchParams.get('started_at')!)).toBe(
        Date.UTC(2026, 1, 10) - 63 * 86400000,
      );
      expect(Date.parse(requestUrl(0).searchParams.get('ended_at')!)).toBe(now);
      await expect(load('bad')).resolves.toEqual({ clips: [], partial: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 610000);
      await load('2026-01-03T00:00:00Z');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds a full clip window to ten pages with a fallback for the original broadcast', async () => {
    mockUserAndToken();
    let n = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [{ id: String(++n) }],
            pagination: { cursor: String(n) },
          }),
      }),
    );
    const when = new Date(Date.now() - 17 * 86400000).toISOString();
    const result = await service.getArchiveClips('inumamiya', when, 3600);
    expect(result.partial).toBe(true);
    expect(result.clips).toHaveLength(10);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(requestUrl(3).searchParams.get('started_at')).toBe(when);
    expect(requestUrl(3).searchParams.get('after')).toBeNull();
  });
  it('does not cache failures as a successful empty clip query', async () => {
    mockUserAndToken();
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: [], pagination: {} }),
      });
    const load = () =>
      service.getArchiveClips(
        'inumamiya',
        new Date(Date.now() - 12 * 86400000).toISOString(),
        3600,
      );
    await expect(load()).rejects.toThrow('503');
    await expect(load()).resolves.toEqual({ clips: [], partial: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('should stop archive pagination when Twitch repeats a cursor', async () => {
    mockUserAndToken();
    fetchMock.mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: [],
        pagination: { cursor: 'same-cursor' },
      }),
    });

    await expect(
      service.getAllArchiveVideosByLogin('inumamiya'),
    ).rejects.toThrow('Twitch archive pagination cursor repeated');
  });
});
