import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

type TwitchTokenResponse = {
  access_token: string;
  expires_in: number;
  token_type: string;
};

type TwitchUser = {
  id: string;
  login: string;
  display_name: string;
  broadcaster_type: string;
  description: string;
  profile_image_url: string;
  offline_image_url: string;
  created_at: string;
};

type TwitchUsersResponse = {
  data: TwitchUser[];
};

type TwitchStream = {
  id: string;
  user_id: string;
  user_login: string;
  user_name: string;
  game_id: string;
  game_name: string;
  type: string;
  title: string;
  tags: string[];
  viewer_count: number;
  started_at: string;
  language: string;
  thumbnail_url: string;
  is_mature: boolean;
};

type TwitchStreamsResponse = {
  data: TwitchStream[];
};

type TwitchClip = {
  id: string;
  url: string;
  embed_url: string;
  broadcaster_id: string;
  broadcaster_name: string;
  creator_id: string;
  creator_name: string;
  video_id: string;
  game_id: string;
  language: string;
  title: string;
  view_count: number;
  created_at: string;
  thumbnail_url: string;
  duration: number;
  vod_offset: number | null;
  is_featured: boolean;
};

type TwitchClipsResponse = {
  data: TwitchClip[];
  pagination?: {
    cursor?: string;
  };
};

type SortMode = 'latest' | 'views';

type ClipCursor =
  | {
      version: 1;
      sort: 'views';
      twitchCursor: string;
    }
  | {
      version: 1;
      sort: 'latest';
      before: string;
    };

type TwitchVideo = {
  id: string;
  stream_id?: string;
  user_id: string;
  user_login?: string;
  user_name: string;
  title: string;
  description: string;
  created_at: string;
  published_at: string;
  url: string;
  thumbnail_url: string;
  view_count: number;
  language: string;
  type: string;
  duration: string;
};

type TwitchVideosResponse = {
  data: TwitchVideo[];
  pagination?: {
    cursor?: string;
  };
};

type TwitchPaginatedResult<T> = {
  data: T[];
  pagination: {
    cursor?: string;
  };
  hasMore?: boolean;
  sort?: SortMode;
};

export type AppTwitchClip = {
  id: string;
  url: string;
  embedUrl: string;
  broadcasterId: string;
  broadcasterName: string;
  creatorId: string;
  creatorName: string;
  videoId: string;
  title: string;
  viewCount: number;
  createdAt: string;
  thumbnailUrl: string;
  duration: number;
  vodOffset: number | null;
  isFeatured: boolean;
};

export type AppTwitchVideo = {
  id: string;
  streamId?: string;
  userId: string;
  userLogin?: string;
  userName: string;
  title: string;
  description: string;
  createdAt: string;
  publishedAt: string;
  url: string;
  thumbnailUrl: string;
  viewCount: number;
  language: string;
  type: string;
  duration: string;
};

export type ArchiveClipBatch = {
  clips: AppTwitchClip[];
  partial: boolean;
};

@Injectable()
export class TwitchService {
  private readonly latestClipWindowMs = 30 * 24 * 60 * 60 * 1000;
  private readonly maxLatestClipWindows = 24;
  private readonly maxClipPages = 10;
  private readonly clipsCacheTtlMs = 10 * 60 * 1000;
  private appAccessTokenCache: { token: string; expiresAtMs: number } | null =
    null;
  private tokenRequest?: Promise<string>;
  private readonly archiveClipRequests = new Map<
    string,
    Promise<ArchiveClipBatch>
  >();
  private readonly allClipsByLoginCache = new Map<
    string,
    { expiresAtMs: number; clips: AppTwitchClip[]; partial?: boolean }
  >();

  constructor(private readonly configService: ConfigService) {}

  private async helix(
    url: string,
    clientId: string,
    accessToken: string,
  ): Promise<Response> {
    const send = (token: string) =>
      fetch(url, {
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token, 'Client-Id': clientId },
      });
    const current = this.appAccessTokenCache;
    const used =
      current && current.expiresAtMs > Date.now() ? current.token : accessToken;
    let response = await send(used);
    if (response.status === 401) {
      await response.body?.cancel();
      if (this.appAccessTokenCache?.token === used)
        this.appAccessTokenCache = null;
      response = await send(await this.getAppAccessToken());
    }
    if (response.status === 429) {
      const reset = Number(response.headers?.get('ratelimit-reset')) * 1000;
      const after = Number(response.headers?.get('retry-after')) * 1000;
      await response.body?.cancel();
      throw Object.assign(new Error('Twitch rate limit 429'), {
        retryAt: Math.max(reset || 0, after > 0 ? Date.now() + after : 0),
      });
    }
    return response;
  }

  async confirmArchive(video: AppTwitchVideo): Promise<boolean> {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    if (
      !clientId ||
      !video.userLogin ||
      !video.userId ||
      !/^\d{1,20}$/.test(video.id)
    )
      throw new Error('Invalid archive metadata');
    const [response, stream] = await Promise.all([
      this.helix(
        'https://api.twitch.tv/helix/videos?id=' + video.id,
        clientId,
        await this.getAppAccessToken(),
      ),
      this.getStreamByLogin(video.userLogin),
    ]);
    if (!response.ok)
      throw new Error('Twitch confirmation failed ' + response.status);
    const rows = ((await response.json()) as TwitchVideosResponse)?.data;
    if (!Array.isArray(rows) || rows.length !== 1) return false;
    const row = rows[0];
    return Boolean(
      row &&
      row.id === video.id &&
      row.type === 'archive' &&
      row.user_id === video.userId &&
      row.user_login?.toLowerCase() === video.userLogin.toLowerCase() &&
      row.created_at === video.createdAt &&
      (!video.streamId || row.stream_id === video.streamId) &&
      row.duration === video.duration &&
      (!stream || (row.stream_id && stream.id !== row.stream_id)),
    );
  }

  async getAppAccessToken(): Promise<string> {
    if (
      this.appAccessTokenCache &&
      this.appAccessTokenCache.expiresAtMs > Date.now()
    ) {
      return this.appAccessTokenCache.token;
    }

    // The worker fetches the archive list and live stream status concurrently.
    if (this.tokenRequest) return this.tokenRequest;
    this.tokenRequest = this.requestAppAccessToken();
    try {
      return await this.tokenRequest;
    } finally {
      this.tokenRequest = undefined;
    }
  }

  private async requestAppAccessToken(): Promise<string> {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    const clientSecret = this.configService.get<string>('TWITCH_CLIENT_SECRET');

    if (!clientId || !clientSecret) {
      throw new Error('Twitch Client ID または Client Secret が未設定です');
    }

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    });

    const response = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    if (!response.ok) {
      throw new Error(`Twitch token request failed: ${response.status}`);
    }

    const data = (await response.json()) as TwitchTokenResponse;
    this.appAccessTokenCache = {
      token: data.access_token,
      expiresAtMs: Date.now() + Math.max(data.expires_in - 60, 0) * 1000,
    };

    return data.access_token;
  }

  async getUserByLogin(login: string): Promise<TwitchUser | null> {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();

    const params = new URLSearchParams({
      login,
    });

    const response = await this.helix(
      `https://api.twitch.tv/helix/users?${params.toString()}`,
      clientId,
      accessToken,
    );

    if (!response.ok) {
      throw new Error(`Twitch user request failed: ${response.status}`);
    }

    const data = (await response.json()) as TwitchUsersResponse;

    return data.data[0] ?? null;
  }

  async getStreamByLogin(login: string): Promise<TwitchStream | null> {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();

    const params = new URLSearchParams({
      user_login: login,
    });

    const response = await this.helix(
      `https://api.twitch.tv/helix/streams?${params.toString()}`,
      clientId,
      accessToken,
    );

    if (!response.ok) {
      throw new Error(`Twitch stream request failed: ${response.status}`);
    }

    const data = (await response.json()) as TwitchStreamsResponse;
    if (
      !Array.isArray(data?.data) ||
      data.data.length > 1 ||
      data.data.some(
        (s) =>
          !s ||
          typeof s.id !== 'string' ||
          !s.id ||
          (s.user_login && s.user_login.toLowerCase() !== login.toLowerCase()),
      )
    )
      throw new Error('Invalid Twitch stream response');
    return data.data[0] ?? null;
  }

  async getClipsByLogin(
    login: string,
    limit = 6,
    after?: string,
    sort: SortMode = 'latest',
  ): Promise<TwitchPaginatedResult<TwitchClip>> {
    const user = await this.getUserByLogin(login);

    if (!user) {
      throw new Error('Twitchユーザーが見つかりません');
    }

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();

    if (sort === 'latest') {
      return this.getLatestClips(user.id, accessToken, clientId, limit, after);
    }

    const cursor = after ? this.decodeClipCursor(after, sort) : null;

    const params = new URLSearchParams({
      broadcaster_id: user.id,
      first: String(limit),
    });

    if (cursor?.sort === 'views') {
      params.set('after', cursor.twitchCursor);
    }

    const response = await this.helix(
      `https://api.twitch.tv/helix/clips?${params.toString()}`,
      clientId,
      accessToken,
    );

    if (!response.ok) {
      throw new Error(`Twitch clips request failed: ${response.status}`);
    }

    const data = (await response.json()) as TwitchClipsResponse;

    return {
      data: data.data,
      pagination: {
        cursor: data.pagination?.cursor
          ? this.encodeClipCursor({
              version: 1,
              sort: 'views',
              twitchCursor: data.pagination.cursor,
            })
          : undefined,
      },
      hasMore: Boolean(data.pagination?.cursor),
      sort: 'views',
    };
  }

  // Clip creation need not coincide with the live broadcast. Share nine
  // weeks of results across the channel's VODs instead of one query per VOD.
  async getArchiveClips(
    login: string,
    createdAt: string,
    duration: number,
  ): Promise<ArchiveClipBatch> {
    const start = Date.parse(createdAt);
    const now = Date.now();
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      start >= now
    )
      return { clips: [], partial: false };
    const day = 86400000;
    const since = (Math.floor(now / day) - 63) * day;
    const recent = await this.archiveClipWindow(login, since, now, 3);
    if (!recent.partial && start >= since) return recent;
    // Keep the previous total cap of ten pages even if an unusually busy
    // channel fills the shared window. Recover the original week first.
    try {
      const near = await this.archiveClipWindow(
        login,
        start,
        Math.min(now, start + 7 * day),
        this.maxClipPages - 3,
      );
      const distinct = new Map(
        [...recent.clips, ...near.clips].map((c) => [c.id, c]),
      );
      return {
        clips: [...distinct.values()],
        partial:
          near.partial ||
          (start + 7 * day < now &&
            (recent.partial || start + 7 * day < since)),
      };
    } catch {
      return { ...recent, partial: true };
    }
  }

  private async archiveClipWindow(
    login: string,
    start: number,
    end: number,
    pages: number,
  ): Promise<ArchiveClipBatch> {
    const key = login.toLowerCase() + ':vod:' + start + ':' + pages;
    const cached = this.allClipsByLoginCache.get(key);
    if (cached && cached.expiresAtMs > Date.now())
      return { clips: cached.clips, partial: !!cached.partial };
    const pending = this.archiveClipRequests.get(key);
    if (pending) return pending;
    const load = async () => {
      const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
      if (!clientId) throw new Error('Missing Twitch configuration');
      const user = await this.getUserByLogin(login);
      if (!user) throw new Error('Twitch broadcaster unavailable');
      const raw = await this.getAllClipsInWindow(
        user.id,
        await this.getAppAccessToken(),
        clientId,
        new Date(start),
        new Date(end),
        pages,
      );
      const clips = this.dedupeClips(raw.clips).map((clip) =>
        this.mapTwitchClip(clip),
      );
      for (const [key, item] of this.allClipsByLoginCache)
        if (item.expiresAtMs <= Date.now())
          this.allClipsByLoginCache.delete(key);
      const result = { clips, partial: raw.partial };
      this.allClipsByLoginCache.set(key, {
        ...result,
        expiresAtMs: Date.now() + this.clipsCacheTtlMs,
      });
      return result;
    };
    const task = load().finally(() => this.archiveClipRequests.delete(key));
    this.archiveClipRequests.set(key, task);
    return task;
  }

  async getAllClipsByLogin(
    login: string,
    maxPages = this.maxClipPages,
  ): Promise<AppTwitchClip[]> {
    const cacheKey = `${login.toLowerCase()}:${maxPages}`;
    const cached = this.allClipsByLoginCache.get(cacheKey);

    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.clips;
    }

    const user = await this.getUserByLogin(login);

    if (!user) {
      throw new Error('Twitchユーザーが見つかりません');
    }

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();
    const clips: AppTwitchClip[] = [];
    let after: string | undefined;
    let pageCount = 0;

    do {
      const params = new URLSearchParams({
        broadcaster_id: user.id,
        first: '100',
      });

      if (after) {
        params.set('after', after);
      }

      const response = await this.helix(
        `https://api.twitch.tv/helix/clips?${params.toString()}`,
        clientId,
        accessToken,
      );

      if (!response.ok) {
        throw new BadGatewayException(
          `Twitch clips request failed: ${response.status}`,
        );
      }

      const data = (await response.json()) as TwitchClipsResponse;
      clips.push(...data.data.map((clip) => this.mapTwitchClip(clip)));
      after = data.pagination?.cursor;
      pageCount += 1;
    } while (after && pageCount < maxPages);

    this.allClipsByLoginCache.set(cacheKey, {
      expiresAtMs: Date.now() + this.clipsCacheTtlMs,
      clips,
    });

    return clips;
  }

  private async getLatestClips(
    broadcasterId: string,
    accessToken: string,
    clientId: string,
    limit: number,
    after?: string,
  ): Promise<TwitchPaginatedResult<TwitchClip>> {
    const cursor = after ? this.decodeClipCursor(after, 'latest') : null;
    let before =
      cursor?.sort === 'latest' ? new Date(cursor.before) : new Date();

    if (Number.isNaN(before.getTime())) {
      throw new BadRequestException('Invalid clip cursor');
    }

    const collected: TwitchClip[] = [];
    let exploredWindows = 0;

    while (
      collected.length < limit &&
      exploredWindows < this.maxLatestClipWindows
    ) {
      const endedAt = before;
      const startedAt = new Date(endedAt.getTime() - this.latestClipWindowMs);
      const { clips: windowClips } = await this.getAllClipsInWindow(
        broadcasterId,
        accessToken,
        clientId,
        startedAt,
        endedAt,
      );

      collected.push(
        ...windowClips.filter(
          (clip) => new Date(clip.created_at).getTime() < before.getTime(),
        ),
      );
      before = startedAt;
      exploredWindows += 1;
    }

    const sorted = this.dedupeClips(collected).sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );
    const page = sorted.slice(0, limit);
    const oldestReturned = page.at(-1);
    const nextCursor =
      oldestReturned &&
      (sorted.length > limit || exploredWindows < this.maxLatestClipWindows)
        ? this.encodeClipCursor({
            version: 1,
            sort: 'latest',
            before: oldestReturned.created_at,
          })
        : undefined;

    return {
      data: page,
      pagination: {
        cursor: nextCursor,
      },
      hasMore: Boolean(nextCursor),
      sort: 'latest',
    };
  }

  private async getAllClipsInWindow(
    broadcasterId: string,
    accessToken: string,
    clientId: string,
    startedAt: Date,
    endedAt: Date,
    maxPages = this.maxClipPages,
  ) {
    const clips: TwitchClip[] = [];
    let after: string | undefined;

    let pageCount = 0;
    do {
      const params = new URLSearchParams({
        broadcaster_id: broadcasterId,
        first: '100',
        started_at: startedAt.toISOString(),
        ended_at: endedAt.toISOString(),
      });

      if (after) {
        params.set('after', after);
      }

      const response = await this.helix(
        `https://api.twitch.tv/helix/clips?${params.toString()}`,
        clientId,
        accessToken,
      );

      if (!response.ok) {
        throw new Error(`Twitch clips request failed: ${response.status}`);
      }

      const data = (await response.json()) as TwitchClipsResponse;
      clips.push(...data.data);
      after = data.pagination?.cursor;
      if (after && ++pageCount >= maxPages) break;
    } while (after);

    return { clips, partial: Boolean(after) };
  }

  private dedupeClips(clips: TwitchClip[]) {
    const seen = new Set<string>();

    return clips.filter((clip) => {
      if (seen.has(clip.id)) {
        return false;
      }

      seen.add(clip.id);
      return true;
    });
  }

  private mapTwitchClip(clip: TwitchClip): AppTwitchClip {
    return {
      id: clip.id,
      url: clip.url,
      embedUrl: clip.embed_url,
      broadcasterId: clip.broadcaster_id,
      broadcasterName: clip.broadcaster_name,
      creatorId: clip.creator_id,
      creatorName: clip.creator_name,
      videoId: clip.video_id,
      title: clip.title,
      viewCount: clip.view_count,
      createdAt: clip.created_at,
      thumbnailUrl: clip.thumbnail_url,
      duration: clip.duration,
      vodOffset: clip.vod_offset,
      isFeatured: clip.is_featured,
    };
  }

  private encodeClipCursor(cursor: ClipCursor) {
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  }

  private decodeClipCursor(cursorValue: string, sort: SortMode): ClipCursor {
    try {
      const decoded = JSON.parse(
        Buffer.from(cursorValue, 'base64url').toString('utf8'),
      ) as ClipCursor;

      if (decoded.version !== 1 || decoded.sort !== sort) {
        throw new Error('Cursor mismatch');
      }

      if (decoded.sort === 'views' && !decoded.twitchCursor) {
        throw new Error('Invalid views cursor');
      }

      if (
        decoded.sort === 'latest' &&
        Number.isNaN(Date.parse(decoded.before))
      ) {
        throw new Error('Invalid latest cursor');
      }

      return decoded;
    } catch {
      throw new BadRequestException('Invalid clip cursor');
    }
  }

  async getVideosByLogin(
    login: string,
    limit = 6,
    after?: string,
    sort: SortMode = 'latest',
  ): Promise<TwitchPaginatedResult<TwitchVideo>> {
    const user = await this.getUserByLogin(login);

    if (!user) {
      throw new Error('Twitchユーザーが見つかりません');
    }

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();

    const params = new URLSearchParams({
      user_id: user.id,
      first: String(limit),
      type: 'archive',
      sort: sort === 'views' ? 'views' : 'time',
    });

    if (after) {
      params.set('after', after);
    }

    const response = await this.helix(
      `https://api.twitch.tv/helix/videos?${params.toString()}`,
      clientId,
      accessToken,
    );

    if (!response.ok) {
      throw new Error(`Twitch videos request failed: ${response.status}`);
    }

    const data = (await response.json()) as TwitchVideosResponse;

    return {
      data: data.data,
      pagination: {
        cursor: data.pagination?.cursor,
      },
      hasMore: Boolean(data.pagination?.cursor),
      sort,
    };
  }

  async getArchiveVideosByLogin(
    login: string,
    limit = 1,
  ): Promise<AppTwitchVideo[]> {
    const result = await this.getVideosByLogin(
      login,
      limit,
      undefined,
      'latest',
    );

    return result.data.map((video) => this.mapTwitchVideo(video));
  }

  async getAllArchiveVideosByLogin(login: string): Promise<AppTwitchVideo[]> {
    const user = await this.getUserByLogin(login);

    if (!user) {
      throw new Error('Twitchユーザーが見つかりません');
    }

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');

    if (!clientId) {
      throw new Error('Twitch Client ID が未設定です');
    }

    const accessToken = await this.getAppAccessToken();
    if (!user.id || user.login?.toLowerCase() !== login.toLowerCase())
      throw new Error('Invalid Twitch archive owner');
    const videos: TwitchVideo[] = [];
    const seenCursors = new Set<string>();
    let after: string | undefined;

    do {
      const params = new URLSearchParams({
        user_id: user.id,
        first: '100',
        type: 'archive',
        sort: 'time',
      });

      if (after) {
        params.set('after', after);
      }

      const response = await this.helix(
        `https://api.twitch.tv/helix/videos?${params.toString()}`,
        clientId,
        accessToken,
      );

      if (!response.ok) {
        throw new Error(
          `Twitch archive videos request failed: ${response.status}`,
        );
      }

      const data = (await response.json()) as TwitchVideosResponse;
      // Only a complete, owner-checked response can authorize synchronization.
      // In particular, a malformed page must never look like an empty last page.
      if (
        !Array.isArray(data?.data) ||
        data.data.length > 100 ||
        !data.pagination ||
        typeof data.pagination !== 'object' ||
        Array.isArray(data.pagination) ||
        (data.pagination.cursor !== undefined &&
          (typeof data.pagination.cursor !== 'string' ||
            !data.pagination.cursor.trim() ||
            data.pagination.cursor.length > 4096)) ||
        data.data.some(
          (v) =>
            !v ||
            typeof v.id !== 'string' ||
            !/^\d{1,20}$/.test(v.id) ||
            v.user_id !== user.id ||
            v.user_login?.toLowerCase() !== login.toLowerCase() ||
            v.type !== 'archive' ||
            typeof v.duration !== 'string' ||
            !/^(?=\d)(?:\d+h)?(?:\d+m)?(?:\d+s)?$/.test(v.duration) ||
            typeof v.created_at !== 'string' ||
            !Number.isFinite(Date.parse(v.created_at)) ||
            typeof v.title !== 'string',
        )
      )
        throw new Error('Invalid Twitch archive response');
      videos.push(...data.data);

      const nextCursor = data.pagination.cursor;

      if (nextCursor && seenCursors.has(nextCursor)) {
        throw new Error(`Twitch archive pagination cursor repeated`);
      }

      if (nextCursor) {
        if (seenCursors.size >= 100)
          throw new Error('Twitch archive pagination over limit');
        seenCursors.add(nextCursor);
      }

      after = nextCursor;
    } while (after);

    return videos
      .map((video) => this.mapTwitchVideo(video))
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
  }

  private mapTwitchVideo(video: TwitchVideo): AppTwitchVideo {
    return {
      id: video.id,
      streamId: video.stream_id,
      userId: video.user_id,
      userLogin: video.user_login,
      userName: video.user_name,
      title: video.title,
      description: video.description,
      createdAt: video.created_at,
      publishedAt: video.published_at,
      url: video.url,
      thumbnailUrl: video.thumbnail_url,
      viewCount: video.view_count,
      language: video.language,
      type: video.type,
      duration: video.duration,
    };
  }
}
