import Link from 'next/link';
import UsageSettings from '../../components/UsageSettings';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import Image from 'next/image';
import { ArrowLeft, Search } from 'lucide-react';
import { archiveTurns, clockTime } from '../../highlights/presentation';
import styles from './archive.module.css';
import ArchiveDetailExperience, {
  ArchiveViewMode,
  TwitchVideoMetadata,
} from './ArchiveDetailExperience';
import {
  AnalysisStatus,
  HighlightChaptersResponse,
  HighlightFilters,
  HighlightMomentsResponse,
  HighlightSort,
  HighlightTimelineResponse,
} from '../../highlights/types';

type Props = {
  params: Promise<{ vodId: string }>;
  searchParams: Promise<{
    view?: string;
    moment?: string;
    t?: string;
    sort?: string;
    minAudioStars?: string;
    minChatStars?: string;
    hasClips?: string;
  }>;
};

const API_BASE_URL =
  process.env.ARCHIVE_API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
const TWITCH_CHANNEL = 'inumamiya';

function normalizeHostname(host: string | null) {
  const firstHost = (host ?? 'localhost').split(',')[0].trim();

  if (firstHost.startsWith('[')) {
    const closingBracketIndex = firstHost.indexOf(']');
    return closingBracketIndex > 0 ? firstHost.slice(1, closingBracketIndex) : 'localhost';
  }

  return firstHost.split(':')[0] || 'localhost';
}

async function getRequestHostname() {
  const requestHeaders = await headers();
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host') ?? 'localhost';

  return normalizeHostname(host);
}

function parseView(
  value: string | undefined,
  time: string | undefined,
  hasReactions: boolean,
): ArchiveViewMode {
  if (value === 'archive' || value === 'chat') return value;
  if (value === 'highlights' || time !== undefined) return 'highlights';
  return !value && hasReactions ? 'chat' : 'archive';
}

function parseMoment(value?: string) {
  const parsed = Number(value);

  if (typeof value !== 'string' || !/^\d{1,7}$/.test(value) || !Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }

  return Math.floor(parsed);
}

function parseSort(value?: string): HighlightSort {
  if (
    value === 'recommended' ||
    value === 'audio' ||
    value === 'chat' ||
    value === 'clips' ||
    value === 'timestamp'
  ) {
    return value;
  }

  return 'timestamp';
}

function parseStars(value?: string) {
  const parsed = Number(value ?? '0');

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
    return 0;
  }

  return parsed;
}

function parseHasClips(value?: string) {
  if (value === 'true') {
    return true;
  }

  return undefined;
}

function buildMomentsUrl(vodId: string, filters: HighlightFilters) {
  const params = new URLSearchParams({
    sort: filters.sort,
    deferClips: '1',
    minAudioStars: String(filters.minAudioStars),
    minChatStars: String(filters.minChatStars),
  });

  if (filters.hasClips !== undefined) {
    params.set('hasClips', String(filters.hasClips));
  }

  return `${API_BASE_URL}/highlights/vods/${encodeURIComponent(vodId)}/moments?${params.toString()}`;
}

async function fetchMoments(vodId: string, filters: HighlightFilters) {
  try {
    const response = await fetch(buildMomentsUrl(vodId, filters), {
      cache: 'no-store',
      signal: AbortSignal.timeout(7000),
    });

    if (response.status === 410) return { status: 'expired' as const, data: null };
    if (response.status === 404) {
      return { status: 'not-found' as const, data: null };
    }

    if (!response.ok) {
      return { status: 'error' as const, data: null };
    }

    return {
      status: 'ok' as const,
      data: (await response.json()) as HighlightMomentsResponse,
    };
  } catch {
    return { status: 'error' as const, data: null };
  }
}

async function fetchTimeline(vodId: string): Promise<HighlightTimelineResponse | null> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/highlights/vods/${encodeURIComponent(vodId)}/timeline`,
      {
        cache: 'no-store',
        signal: AbortSignal.timeout(7000),
      },
    );

    if (!response.ok) {
      return null;
    }

    return (await response.json()) as HighlightTimelineResponse;
  } catch {
    return null;
  }
}

async function fetchChapters(vodId: string): Promise<HighlightChaptersResponse | null> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/highlights/vods/${encodeURIComponent(vodId)}/chapters`,
      {
        cache: 'no-store',
        signal: AbortSignal.timeout(7000),
      },
    );

    if (!response.ok) {
      return null;
    }

    return (await response.json()) as HighlightChaptersResponse;
  } catch {
    return null;
  }
}

async function fetchVodMetadata(
  vodId: string,
  signal: AbortSignal,
): Promise<TwitchVideoMetadata | null> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/twitch/videos/${TWITCH_CHANNEL}?first=30&sort=latest`,
      {
        cache: 'no-store',
        signal,
      },
    );

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as { videos?: TwitchVideoMetadata[] };

    return data.videos?.find((video) => video.id === vodId) ?? null;
  } catch {
    return null;
  }
}

async function fetchStatus(vodId: string) {
  try {
    const response = await fetch(API_BASE_URL + '/highlights/vods/' + vodId + '/status', {
      cache: 'no-store',
      signal: AbortSignal.timeout(3500),
    });
    return response.ok ? ((await response.json()) as AnalysisStatus) : null;
  } catch {
    return null;
  }
}

export default async function ArchiveDetailPage({ params, searchParams }: Props) {
  const [{ vodId }, query, parentHost] = await Promise.all([params, searchParams, getRequestHostname()]);
  if (!/^\d{1,20}$/.test(vodId)) notFound();
  // Fetch the complete bounded list once. Sorting and filtering stay local
  // and cannot restart Twitch or request the same JSON for every change.
  // The inventory already has the title, date and length for recently
  // confirmed VODs. Only older or unindexed links need a channel lookup.
  // Keep the original timeout budget even if the status request stalls.
  const deadline = AbortSignal.timeout(7000);
  const statusRequest = fetchStatus(vodId);
  const [momentsResult, timeline, chapters, state, video] = await Promise.all([
    fetchMoments(vodId, { sort: 'timestamp', minAudioStars: 0, minChatStars: 0 }),
    fetchTimeline(vodId),
    fetchChapters(vodId),
    statusRequest,
    statusRequest.then((info) =>
      info?.archive || info?.state === 'expired' ? null : fetchVodMetadata(vodId, deadline),
    ),
  ]);
  const status = momentsResult.data?.status ?? state;
  const expired =
    momentsResult.status === 'expired' || state?.state === 'expired' || status?.state === 'expired';
  const firstGame = chapters?.chapters?.[0];
  const archive = status?.archive ?? state?.archive;
  const vodMetadata = expired
    ? null
    : archive
      ? {
          id: vodId,
          title: archive.title,
          published_at: archive.createdAt,
          duration: clockTime(archive.durationSeconds),
          game_name: firstGame?.gameName ?? firstGame?.categoryName,
        }
      : video;
  const modern = momentsResult.data?.moments.some((m) => typeof m.rankScore === 'number');
  // Opening a VOD directly pairs playback with the historical conversation.
  // An empty log never auto-opens the live chat or displaces the overview.
  const hasReactions = momentsResult.data?.moments.some((m) => archiveTurns(m).length > 0) ?? false;
  const filters: HighlightFilters = {
    sort: !query.sort && modern ? 'recommended' : parseSort(query.sort),
    minAudioStars: parseStars(query.minAudioStars),
    minChatStars: parseStars(query.minChatStars),
    hasClips: parseHasClips(query.hasClips),
  };
  return (
    <main className={`page highlightPage ` + styles.watch}>
      <header className={'highlightHeader ' + styles.header}>
        <nav className={styles.nav} aria-label="視聴ページの移動">
          <Link href="/" className={styles.home} aria-label="いぬまみやの視聴ページへ戻る">
            <ArrowLeft size={17} aria-hidden />
            <Image src="/icon.png" width={44} height={44} unoptimized alt="" />
            <span>いぬまみや</span>
          </Link>
        </nav>
        <div className={styles.showTitle}>
          <h1 title={vodMetadata?.title}>{vodMetadata?.title ?? 'アーカイブ視聴'}</h1>
          <div className={styles.dateLine}>
            {vodMetadata ? (
              <>
                {Number.isFinite(Date.parse(vodMetadata.published_at)) ? (
                  <time dateTime={vodMetadata.published_at}>
                    {new Date(vodMetadata.published_at).toLocaleDateString('ja-JP', {
                      timeZone: 'Asia/Tokyo',
                      year: 'numeric',
                      month: 'long',
                      day: 'numeric',
                    })}
                  </time>
                ) : null}
                <span>{vodMetadata.duration}</span>
              </>
            ) : null}
            <span className={styles.id}>配信ID {vodId}</span>
          </div>
        </div>
        <div className={styles.utilities}>
          <UsageSettings />
          <Link
            href="/archives/search"
            prefetch={false}
            className={styles.searchLink}
            aria-label="配信を検索"
          >
            <Search size={18} aria-hidden />
            <span>配信を検索</span>
          </Link>
        </div>
      </header>

      {expired ? (
        <section className="highlightEmptyState">
          <h2>このアーカイブは公開を終了しました</h2>
          <p>現在は再生できません。</p>
          <Link href="/archives/search" className={styles.searchLink}>
            ほかの配信を探す
          </Link>
        </section>
      ) : (
        <ArchiveDetailExperience
          key={vodId}
          vodId={vodId}
          parentHost={parentHost}
          initialView={parseView(query.view, query.t ?? query.moment, hasReactions)}
          initialSeek={parseMoment(query.t)}
          analysisStatus={status}
          initialMomentSeconds={parseMoment(query.moment)}
          filters={filters}
          resultStatus={momentsResult.status}
          momentsResponse={momentsResult.data}
          timelineResponse={timeline}
          chaptersResponse={chapters}
          vodMetadata={vodMetadata}
        />
      )}
    </main>
  );
}
