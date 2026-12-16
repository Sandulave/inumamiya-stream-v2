import { API_BASE_URL } from '@/lib/viewer-api';

export type StreamStatus = {
  isLive: boolean;
  title: string;
  game: string;
  poster?: string;
  startedAt?: number;
};

const CACHE_MS = process.env.NODE_ENV === 'production' ? 15_000 : 0;

// Only public channel metadata is shared. Expire it outright so a failed
// revalidation cannot keep reporting an old stream as live.
let cached: { status: StreamStatus; expires: number } | undefined;
let pending: Promise<StreamStatus | null> | undefined;

async function fetchStatus(): Promise<StreamStatus | null> {
  try {
    const response = await fetch(`${API_BASE_URL}/twitch/streams/inumamiya`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;

    const { isLive, stream } = await response.json();
    if (isLive === false) return { isLive, title: '', game: '' };
    if (isLive !== true || typeof stream?.title !== 'string') return null;
    return {
      isLive,
      title: stream.title,
      ...(typeof stream.started_at==='string' && Number.isFinite(Date.parse(stream.started_at))?{startedAt:Date.parse(stream.started_at)}:{}),
      game: typeof stream.game_name === 'string' ? stream.game_name : '',
      ...(typeof stream.thumbnail_url === 'string' &&
        stream.thumbnail_url.startsWith('https://static-cdn.jtvnw.net/previews-ttv/') ?
          { poster:stream.thumbnail_url.replace('{width}', '640').replace('{height}', '360') } : {}),
    };
  } catch {
    return null;
  }
}

export async function getStreamStatus(): Promise<StreamStatus | null> {
  if (cached && cached.expires > Date.now()) return cached.status;
  if (pending) return pending;

  pending = fetchStatus();
  try {
    const status = await pending;
    if (status) cached = { status, expires: Date.now() + CACHE_MS };
    return status;
  } finally {
    pending = undefined;
  }
}
