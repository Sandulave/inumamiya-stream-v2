'use client';

import { chooseMoment, sceneAction, sceneAttributes, requestTime, feature } from '@/lib/audience';
import type { Origin } from '@audience/audience-contract';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import TwitchVodPlayer from '../../components/TwitchVodPlayer';
import {
  AnalysisStatus,
  HighlightChaptersResponse,
  HighlightFilters,
  HighlightMoment,
  HighlightMomentsResponse,
  HighlightTimelineResponse,
} from '../../highlights/types';
import { ExternalLink, Film, ListVideo, Play, ArrowRight, MessagesSquare } from 'lucide-react';
import { clockTime, playbackStart, statusLabel, byStory } from '../../highlights/presentation';
import { formatTwitchTime } from '../../components/TwitchPlayerFrame';
import { createPlaybackClock, trackPlayback } from './playback';
import styles from './archive.module.css';
import ArchiveChat from './highlights/ArchiveChat';
import HighlightsExplorer from './highlights/HighlightsExplorer';

export type ArchiveViewMode = 'archive' | 'highlights' | 'chat';

export type TwitchVideoMetadata = {
  id: string;
  title: string;
  published_at: string;
  duration: string;
  game_name?: string;
};

type Props = {
  vodId: string;
  parentHost: string;
  initialView: ArchiveViewMode;
  initialMomentSeconds?: number;
  initialSeek?: number;
  analysisStatus?: AnalysisStatus | null;
  filters: HighlightFilters;
  resultStatus: 'ok' | 'not-found' | 'error';
  momentsResponse: HighlightMomentsResponse | null;
  timelineResponse: HighlightTimelineResponse | null;
  chaptersResponse: HighlightChaptersResponse | null;
  vodMetadata: TwitchVideoMetadata | null;
};

function initialTime(
  momentSeconds: number | undefined,
  seek: number | undefined,
  rows: HighlightMoment[],
  length: number,
) {
  const match =
    momentSeconds !== undefined
      ? rows.find((m) => Math.floor(m.timestampSeconds) === momentSeconds)
      : undefined;
  const start = seek ?? (match ? playbackStart(match) : Math.max(0, (momentSeconds ?? 5) - 5));
  return Math.min(Math.max(0, Math.floor(start)), Math.max(0, Math.ceil(length) - 1));
}

function formatPublishedDate(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) {
    return '不明';
  }

  return new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Tokyo',
  }).format(new Date(value));
}

function parseMomentParam(value: string | null) {
  if (!value || !/^\d{1,7}$/.test(value)) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

function buildHighlightsPath(vodId: string, momentSeconds?: number) {
  const params = new URLSearchParams({ view: 'highlights' });

  if (momentSeconds !== undefined) {
    params.set('moment', String(Math.floor(momentSeconds)));
  }

  return `/archives/${encodeURIComponent(vodId)}?${params.toString()}`;
}

function buildArchivePath(vodId: string) {
  return `/archives/${encodeURIComponent(vodId)}`;
}

function getPrimaryCategory(
  vodMetadata: TwitchVideoMetadata | null,
  chaptersResponse: HighlightChaptersResponse | null,
) {
  return (
    vodMetadata?.game_name ??
    chaptersResponse?.chapters.find((chapter) => chapter.categoryName)?.categoryName ??
    null
  );
}

export default function ArchiveDetailExperience({
  vodId,
  parentHost,
  initialMomentSeconds,
  initialView,
  initialSeek,
  analysisStatus,
  filters,
  resultStatus,
  momentsResponse,
  timelineResponse,
  chaptersResponse,
  vodMetadata,
}: Props) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const state = analysisStatus?.state;
  const advanced = analysisStatus?.advanced;
  const signaled = useRef('');
  useEffect(() => {
    const pending =
      !state ||
      state === 'unknown' ||
      state === 'waiting' ||
      state === 'analyzing' ||
      advanced === 'pending' ||
      advanced === 'running' ||
      advanced === 'unavailable';
    if (state === 'expired') return;
    let stopped = false;
    const interval = pending || resultStatus === 'error' ? 60000 : 300000;
    let timer: number | undefined;
    let due = Date.now() + interval;
    // Returning from a long-lived background tab must not wait another full
    // interval, but brief app switches should not issue unnecessary requests.
    function schedule() {
      window.clearTimeout(timer);
      if (stopped || document.visibilityState !== 'visible') return;
      timer = window.setTimeout(poll, Math.max(0, Math.min(interval, due - Date.now())));
    }
    async function poll() {
      if (stopped || document.visibilityState !== 'visible') return;
      due = Date.now() + interval;
      schedule();
      try {
        const response = await fetch('/highlights/vods/' + vodId + '/status', {
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok || stopped) return;
        const update = (await response.json()) as Partial<AnalysisStatus>;
        if (stopped || !update.state || !update.advanced) return;
        const retry =
          resultStatus === 'error' ||
          (resultStatus === 'not-found' && (update.state === 'complete' || update.state === 'partial'));
        const changed =
          (update.state !== 'unknown' && update.state !== state) ||
          update.advanced !== advanced ||
          (update.availability !== undefined && update.availability !== analysisStatus?.availability) ||
          (update.revision !== undefined && update.revision !== analysisStatus?.revision);
        // A corrupt supplement or a concurrently changed base can make the
        // detailed view more conservative than the inventory. Refresh once
        // per distinct transition, while still retrying a failed page load.
        const token = JSON.stringify([
          vodId,
          update.state,
          update.advanced,
          update.availability,
          update.revision,
        ]);
        if (retry || (changed && signaled.current !== token)) {
          signaled.current = token;
          router.refresh();
        } else if (!changed) signaled.current = '';
      } catch {
        /* Keep the current view while offline. */
      }
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', schedule);
      window.clearTimeout(timer);
    };
  }, [
    state,
    advanced,
    analysisStatus?.availability,
    analysisStatus?.revision,
    resultStatus,
    router,
    vodId,
  ]);
  const requested = searchParams.get('view');
  const view: ArchiveViewMode =
    requested === 'archive' || requested === 'chat'
      ? requested
      : requested === 'highlights' || searchParams.has('t')
        ? 'highlights'
        : initialView;
  // Mount a panel on first use. Switching panels must preserve search,
  // keyboard focus destinations, the player, and unsent Twitch drafts.
  const [openedList, setOpenedList] = useState(view !== 'archive');
  const [openedChat, setOpenedChat] = useState(view === 'chat');
  if (view !== 'archive' && !openedList) setOpenedList(true);
  if (view === 'chat' && !openedChat) setOpenedChat(true);
  const afterSwitch = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const action = afterSwitch.current;
    afterSwitch.current = null;
    if (view === 'highlights') action?.();
  }, [view]);
  const selectedMomentSeconds = parseMomentParam(searchParams.get('moment'));
  const exactTime = parseMomentParam(searchParams.get('t'));
  // Missing legacy duration can be reported as zero. It is not a seek ceiling.
  const length =
    [
      analysisStatus?.archive?.durationSeconds,
      timelineResponse?.durationSeconds,
      chaptersResponse?.durationSeconds,
    ].find((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0) ?? 172800;
  const moments = useMemo(() => momentsResponse?.moments ?? [], [momentsResponse]);
  const [clock] = useState(createPlaybackClock);
  const onTime = useMemo(() => trackPlayback(vodId, clock, moments), [vodId, clock, moments]);
  const [playerStartSeconds, setPlayerStartSeconds] = useState(() =>
    initialTime(initialMomentSeconds, initialSeek, moments, length),
  );
  const urlPosition = String(selectedMomentSeconds) + '/' + String(exactTime);
  const [previousPosition, setPreviousPosition] = useState(urlPosition);
  // Keep Back/Forward and shared links in sync without seeking on filters.
  if (previousPosition !== urlPosition) {
    setPreviousPosition(urlPosition);
    if (selectedMomentSeconds !== undefined || exactTime !== undefined)
      setPlayerStartSeconds(initialTime(selectedMomentSeconds, exactTime, moments, length));
  }
  const playerColumnRef = useRef<HTMLDivElement>(null);
  const highlightsTab = useRef<HTMLButtonElement>(null);
  const [playbackRequestId, setPlaybackRequestId] = useState(0);
  const [shareFeedbackMomentSeconds, setShareFeedbackMomentSeconds] = useState<number | null>(null);
  const [manualLink, setManualLink] = useState('');
  const shareRequest = useRef(0);
  const shareTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      shareRequest.current++;
      window.clearTimeout(shareTimer.current);
    },
    [],
  );
  const [playbackIssue, setPlaybackIssue] = useState(false);
  const twitchUrl =
    'https://www.twitch.tv/videos/' + vodId + '?t=' + formatTwitchTime(playerStartSeconds);
  const primaryCategory = useMemo(
    () => getPrimaryCategory(vodMetadata, chaptersResponse),
    [vodMetadata, chaptersResponse],
  );

  useEffect(() => {
    if (playbackRequestId === 0) {
      return;
    }

    const timer = window.setTimeout(() => {
      const rect = playerColumnRef.current?.getBoundingClientRect();
      if (!rect || (rect.top >= 0 && rect.bottom <= window.innerHeight)) return;
      playerColumnRef.current?.scrollIntoView({
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
        block: 'start',
      });
    }, 0);

    return () => window.clearTimeout(timer);
  }, [playbackRequestId]);

  function switchView(next: ArchiveViewMode) {
    if (next === view) return;
    if (next === 'chat' || next === 'highlights') feature(next);
    const params = new URLSearchParams(window.location.search);
    params.set('view', next);
    window.history.pushState(null, '', buildArchivePath(vodId) + '?' + params);
  }

  function selectMoment(moment: HighlightMoment, origin: Origin = 'list') {
    chooseMoment(moment, origin);
    const startSeconds = initialTime(undefined, playbackStart(moment), moments, length);
    setPlayerStartSeconds(startSeconds);
    setPlaybackRequestId((current) => current + 1);
    const params = new URLSearchParams(window.location.search);
    params.set('view', view === 'chat' ? 'chat' : 'highlights');
    params.set('moment', String(Math.floor(moment.timestampSeconds)));
    params.delete('t');
    window.history.pushState(null, '', `${buildArchivePath(vodId)}?${params}`);
  }

  function seekTimestamp(timestampSeconds: number) {
    const startSeconds = initialTime(undefined, timestampSeconds, moments, length);
    requestTime(startSeconds);
    setPlayerStartSeconds(startSeconds);
    setPlaybackRequestId((current) => current + 1);
    const params = new URLSearchParams(window.location.search);
    params.set('view', view === 'chat' ? 'chat' : 'highlights');
    params.delete('moment');
    params.set('t', String(startSeconds));
    window.history.replaceState(null, '', `${buildArchivePath(vodId)}?${params}`);
  }

  async function shareMoment(moment: HighlightMoment) {
    sceneAction('share', moment);
    const url = `${window.location.origin}${buildHighlightsPath(
      vodId,
      moment.timestampSeconds,
    )}&t=${playbackStart(moment)}`;

    const id = ++shareRequest.current;
    window.clearTimeout(shareTimer.current);
    setShareFeedbackMomentSeconds(null);
    let manual = '';
    const origin = document.activeElement;

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = url;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        try {
          if (!document.execCommand('copy')) manual = url;
        } finally {
          textarea.remove();
          if (origin instanceof HTMLElement) origin.focus({ preventScroll: true });
        }
      }
    } catch {
      manual = url;
    }
    if (id !== shareRequest.current) return;
    setManualLink(manual);
    setShareFeedbackMomentSeconds(moment.timestampSeconds);
    if (!manual) shareTimer.current = window.setTimeout(() => setShareFeedbackMomentSeconds(null), 2200);
  }

  return (
    <section className={'archiveDetailShell ' + styles.detail} data-mode={view}>
      <div className={styles.toolbar}>
        <div className="archiveModeSwitch" role="group" aria-label="アーカイブ表示">
          <button
            type="button"
            aria-pressed={view === 'archive'}
            className={`archiveModeButton ${view === 'archive' ? 'active' : ''}`}
            onClick={() => switchView('archive')}
          >
            <Film size={18} aria-hidden />
            配信情報
          </button>
          <button
            type="button"
            ref={highlightsTab}
            aria-label="見どころ"
            aria-pressed={view === 'highlights'}
            className={`archiveModeButton ${view === 'highlights' ? 'active' : ''}`}
            onClick={() => switchView('highlights')}
          >
            <ListVideo size={19} aria-hidden />
            見どころ<span className={styles.total}>{moments.length || null}</span>
          </button>
          <button
            type="button"
            aria-label="チャット"
            aria-pressed={view === 'chat'}
            className={`archiveModeButton ${view === 'chat' ? 'active' : ''}`}
            onClick={() => switchView('chat')}
          >
            <MessagesSquare size={17} aria-hidden /> チャット
          </button>
        </div>
        <a
          data-usage="external"
          aria-label="Twitchで開く"
          title="Twitchで開く"
          className={styles.external}
          target="_blank"
          rel="noopener noreferrer"
          href={twitchUrl}
        >
          <ExternalLink size={15} aria-hidden />
          <span>Twitchで開く</span>
        </a>
      </div>

      <section className={`archiveDetailContent ${view !== 'archive' ? 'isHighlights' : 'isArchive'}`}>
        <div ref={playerColumnRef} className="archiveDetailPlayerColumn">
          <div className="highlightPlayerShell archiveDetailPlayer">
            <TwitchVodPlayer
              key={vodId}
              id={vodId}
              parentHost={parentHost}
              startSeconds={playerStartSeconds}
              playbackRequestId={playbackRequestId}
              onTime={onTime}
              onProblem={setPlaybackIssue}
            />
          </div>
          {playbackIssue ? (
            <p role="status" className={'twitchPlaybackNotice ' + styles.notice}>
              動画内の▶で再生するか、
              <a href={twitchUrl} target="_blank" rel="noopener noreferrer">
                Twitchで{clockTime(playerStartSeconds)}から見る
              </a>
            </p>
          ) : null}
        </div>

        {view === 'archive' ? (
          <section className="archiveOverviewPanel">
            <div>
              <p className={styles.overline}>いぬまみやのアーカイブ</p>
              <h2>{vodMetadata?.title ?? `アーカイブ ${vodId}`}</h2>
            </div>
            {exactTime !== undefined ? <p>{clockTime(playerStartSeconds)}から再生します</p> : null}
            <dl className="archiveOverviewMeta">
              <div>
                <dt>公開日時</dt>
                <dd>{formatPublishedDate(vodMetadata?.published_at)}</dd>
              </div>
              <div>
                <dt>長さ</dt>
                <dd>{vodMetadata?.duration ?? '不明'}</dd>
              </div>
              <div>
                <dt>ゲーム / カテゴリ</dt>
                <dd>{primaryCategory === 'Just Chatting' ? '雑談' : (primaryCategory ?? '記録なし')}</dd>
              </div>
            </dl>
            {analysisStatus && analysisStatus.state !== 'complete' ? (
              <p className={styles.status} role="status">
                {statusLabel(analysisStatus)}
              </p>
            ) : null}
            {moments.length ? (
              <section className={styles.sampler}>
                <h3>この配信の見どころ</h3>
                {moments
                  .slice()
                  .sort(byStory)
                  .slice(0, 3)
                  .map((m, index) => (
                    <button
                      {...sceneAttributes(m, index + 1, 'related')}
                      type="button"
                      key={m.timestampSeconds}
                      onClick={() => selectMoment(m, 'related')}
                    >
                      <Play size={15} fill="currentColor" aria-hidden />
                      <span>{m.timestamp}</span>
                      <strong>{m.title ?? 'この場面から再生'}</strong>
                    </button>
                  ))}
              </section>
            ) : null}
            <button
              type="button"
              className="highlightExploreLink"
              onClick={() => {
                // Check after the deck is mounted. A sticky player may be
                // covering a tab even when its bounding box is in view.
                afterSwitch.current = () => {
                  const tab = highlightsTab.current;
                  if (!tab) return;
                  tab.focus({ preventScroll: true });
                  const b = tab.getBoundingClientRect();
                  const top = document.elementFromPoint(b.x + b.width / 2, b.top + 1);
                  if (b.top < 0 || b.bottom > innerHeight || !tab.contains(top)) {
                    window.scrollTo({ top: 0, behavior: 'instant' });
                  }
                };
                switchView('highlights');
              }}
            >
              見どころを開く <ArrowRight size={16} aria-hidden />
            </button>
          </section>
        ) : null}
        {openedChat ? (
          <ArchiveChat
            clock={clock}
            visible={view === 'chat'}
            moments={moments}
            parentHost={parentHost}
            onSeek={(t) => {
              feature('chatSeek');
              seekTimestamp(t);
            }}
          />
        ) : null}
        {openedList ? (
          <HighlightsExplorer
            openList={
              view === 'chat'
                ? (after) => {
                    afterSwitch.current = after;
                    switchView('highlights');
                  }
                : undefined
            }
            vodId={vodId}
            filters={filters}
            clock={clock}
            analysisStatus={analysisStatus}
            manualLink={manualLink}
            resultStatus={resultStatus}
            momentsResponse={momentsResponse}
            timelineResponse={timelineResponse}
            chaptersResponse={chaptersResponse}
            selectedMomentSeconds={selectedMomentSeconds}
            shareFeedbackMomentSeconds={shareFeedbackMomentSeconds}
            onSelectMoment={selectMoment}
            onSeek={seekTimestamp}
            onShareMoment={shareMoment}
          />
        ) : null}
      </section>
    </section>
  );
}
