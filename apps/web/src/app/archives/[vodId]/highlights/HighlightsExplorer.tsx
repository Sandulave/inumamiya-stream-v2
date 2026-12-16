'use client';

import { feature, sceneAction, sceneAttributes } from '@/lib/audience';
import type { Origin } from '@audience/audience-contract';

import Image from 'next/image';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Bookmark,
  Check,
  ChevronDown,
  Link2,
  X,
  Info,
  ListVideo,
  ListFilter,
  Play,
  Radio,
  Search,
  ChartNoAxesCombined,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import {
  highlightKinds,
  type AnalysisStatus,
  type HighlightChapter,
  type HighlightChaptersResponse,
  type HighlightFilters,
  type HighlightMoment,
  type HighlightMomentsResponse,
  type HighlightSort,
  type HighlightTimelineResponse,
  type HighlightClip,
} from '../../../highlights/types';
import {
  clockTime,
  playbackStart,
  hasTopic,
  statusLabel,
  byStory,
} from '../../../highlights/presentation';
import { type PlaybackClock, useMarks, usePlayingMoment, usePlayhead } from '../playback';
import SceneDeck from './SceneDeck';
import SignalTimeline, { CurrentTime } from './SignalTimeline';
import styles from '../archive.module.css';

type Props = {
  vodId: string;
  filters: HighlightFilters;
  resultStatus: 'ok' | 'not-found' | 'error';
  momentsResponse: HighlightMomentsResponse | null;
  timelineResponse: HighlightTimelineResponse | null;
  chaptersResponse: HighlightChaptersResponse | null;
  selectedMomentSeconds?: number;
  shareFeedbackMomentSeconds?: number | null;
  clock: PlaybackClock;
  analysisStatus?: AnalysisStatus | null;
  manualLink: string;
  openList?: (after: () => void) => void;
  onSelectMoment: (moment: HighlightMoment, origin?: Origin) => void;
  onSeek: (timestampSeconds: number) => void;
  onShareMoment: (moment: HighlightMoment) => void;
};

type ReadingOrder = HighlightSort | 'story';
const sortOptions: { value: ReadingOrder; label: string }[] = [
  { value: 'story', label: '話題優先' },
  { value: 'recommended', label: 'おすすめ順' },
  { value: 'timestamp', label: '時間順' },
  { value: 'audio', label: '音が強い順' },
  { value: 'chat', label: 'チャット順' },
  { value: 'clips', label: 'クリップ順' },
];

function readingOrder(requested: string | null, topics: boolean, fallback: HighlightSort): ReadingOrder {
  const order = sortOptions.find((o) => o.value === requested && (topics || o.value !== 'story'));
  return order?.value ?? (topics ? 'story' : fallback);
}
const starFilterOptions = [0, 1, 2, 3, 4, 5];
function Stars({ value, label }: { value: number; label: string }) {
  const safeValue = Math.min(Math.max(Math.floor(value), 0), 5);

  return (
    <span
      role="img"
      className={`starRating ${safeValue === 0 ? 'isQuiet' : ''}`}
      aria-label={`${label}: ${safeValue} / 5`}
    >
      <span aria-hidden="true">
        {'★'.repeat(safeValue)}
        {'☆'.repeat(5 - safeValue)}
      </span>
    </span>
  );
}

function formatViews(value: number) {
  return new Intl.NumberFormat('ja-JP').format(value);
}

function formatDuration(seconds: number) {
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainingSeconds = rounded % 60;

  if (minutes > 0) {
    return `${minutes}分${remainingSeconds}秒`;
  }

  return `${remainingSeconds}秒`;
}

function formatTimestamp(seconds: number) {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainingSeconds = safeSeconds % 60;
  const paddedMinutes = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const paddedSeconds = String(remainingSeconds).padStart(2, '0');

  return hours > 0 ? `${hours}:${paddedMinutes}:${paddedSeconds}` : `${minutes}:${paddedSeconds}`;
}

function formatChapterDuration(seconds: number) {
  const safeSeconds = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);

  if (!hours && !minutes) return formatDuration(safeSeconds);
  if (hours > 0) {
    return `${hours}時間${minutes}分`;
  }

  return `${minutes}分`;
}

function resolveThumbnailUrl(thumbnailUrl: string) {
  // Stored analysis may contain an absolute URL for an older frontend host.
  // Serve our generated thumbnails through this deployment's API proxy.
  const generatedThumbnail = thumbnailUrl.match(
    /^(?:https?:\/\/[^/]+)?(\/highlights\/vods\/\d+\/thumbnails\/\d+)(?:\?.*)?$/,
  );
  return generatedThumbnail?.[1] ?? null;
}

function chapterLabel(c: HighlightChapter) {
  return c.categoryName === 'Just Chatting' ? '雑談' : c.categoryName || c.gameName || 'カテゴリなし';
}
function inChapter(m: HighlightMoment, c: HighlightChapter) {
  return c.startSeconds <= m.timestampSeconds && m.timestampSeconds < c.endSeconds;
}
function ChapterStrip({
  chapters,
  durationSeconds,
  clock,
  onSeek,
}: {
  chapters: HighlightChapter[];
  durationSeconds: number;
  clock: PlaybackClock;
  onSeek: (t: number) => void;
}) {
  const at = usePlayhead(clock) ?? 0;
  if (!chapters.length || durationSeconds <= 0) return null;
  const current = chapters.find((c) => at >= c.startSeconds && at < c.endSeconds);
  const row = (c: HighlightChapter) => (
    <button
      key={c.startSeconds + '-' + c.endSeconds}
      type="button"
      className={styles.chapterRow}
      data-usage="chapter"
      onClick={() => onSeek(c.startSeconds)}
      aria-current={current === c ? 'time' : undefined}
      aria-label={chapterLabel(c) + ' ' + formatTimestamp(c.startSeconds) + 'から再生'}
    >
      <Play size={13} fill="currentColor" aria-hidden />
      <span>{formatTimestamp(c.startSeconds)}</span>
      <strong>{chapterLabel(c)}</strong>
      <small>{formatChapterDuration(c.durationSeconds)}</small>
    </button>
  );
  if (chapters.length === 1)
    return (
      <div className={styles.chapterSolo} role="group" aria-label="チャプター">
        {row(chapters[0])}
      </div>
    );
  return (
    <details className={styles.chapters} suppressHydrationWarning>
      <summary>
        <ListVideo aria-hidden size={18} />
        チャプター {chapters.length}件<span>{current ? chapterLabel(current) : '一覧を開く'}</span>
        <ChevronDown aria-hidden size={16} />
      </summary>
      <div role="group" aria-label="チャプター">
        {chapters.map(row)}
      </div>
    </details>
  );
}

const sourceNames = {
  audio: '音',
  chat: 'チャット',
  transcript: '音声認識',
  chapter: 'カテゴリ',
  chatTopic: '話題が一致したコメント',
};

function clipTarget(url: string) {
  return /^https:\/\/(?:clips\.twitch\.tv\/[\w-]+|(?:www\.)?twitch\.tv\/[\w-]+\/clip\/[\w-]+)(?:\?.*)?$/.test(
    url,
  )
    ? url
    : undefined;
}
function Community({ clips, onSeek }: { clips: HighlightClip[]; onSeek: (seconds: number) => void }) {
  if (!clips.length) return null;
  return (
    // The browser owns the native open state, including taps before hydration.
    <details className={styles.community} suppressHydrationWarning>
      <summary aria-label={'みんなのクリップ（' + clips.length + '）'}>
        <Play size={12} aria-hidden fill="currentColor" /> <span>クリップ</span> {clips.length}
      </summary>
      <p>視聴者が切り抜いたところから再生します。</p>
      {clips.map((clip) => (
        <div key={clip.id}>
          <a
            href={'?view=highlights&t=' + Math.max(0, Math.floor(clip.vodOffset))}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              onSeek(clip.vodOffset);
            }}
          >
            <Play size={14} fill="currentColor" aria-hidden />
            <span>
              {clockTime(clip.vodOffset)}　{clip.title}
            </span>
          </a>
          {clipTarget(clip.url) ? (
            <a href={clip.url} target="_blank" rel="noopener noreferrer">
              クリップを開く
            </a>
          ) : null}
        </div>
      ))}
    </details>
  );
}

function compareMoments(sort: ReadingOrder) {
  if (sort === 'story') return byStory;
  const value = (m: HighlightMoment) => {
    switch (sort) {
      case 'audio':
        return m.audioScore;
      case 'chat':
        return m.chatScore;
      case 'clips':
        return m.clipCount;
      case 'recommended':
        return m.rankScore ?? Math.max(m.audioScore, m.chatScore);
      default:
        return 0;
    }
  };
  return (a: HighlightMoment, b: HighlightMoment) =>
    value(b) - value(a) || a.timestampSeconds - b.timestampSeconds;
}

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('ja')
    .replace(/[ァ-ヶ]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 96))
    .replace(/\s+/g, '');
}

function SceneTitle({ title }: { title: string }) {
  // Prefer a Japanese clause boundary when the thumbnail leaves just
  // enough room for the first phrase. Each phrase can still wrap at zoom.
  const parts = title.split(/(?<=、)|(?<=[！？])(?=\s)/u);
  return (
    <h3>
      {parts.length > 1
        ? parts.map((part, i) => (
            <span key={i} className={styles.phrase}>
              {part}
            </span>
          ))
        : title}
    </h3>
  );
}

function summaryText(m: HighlightMoment) {
  if (m.story || m.wording === 'editor') return m.description;
  if (
    !m.description ||
    /推定|認識|読み上げ|\d+人|音声分類|秒間|秒後|スコア|声の特徴/.test(m.description)
  )
    return null;
  return m.description;
}

function viewerReason(m: HighlightMoment) {
  if (m.story) return m.story.reason;
  if (m.origin === 'conversation') return '同じ話題が続くところを、前の発言から聞けます。';
  if (m.origin === 'acoustic') return '周りの音とは違う響きが聞こえます。';
  if (m.reasons?.includes('delayedResponse')) return '声のあと、少し遅れてチャットが動きます。';
  if (m.reasons?.includes('manyParticipants'))
    return '短い間に、いろいろな人のコメントが集まっています。';
  if (m.reasons?.includes('pitchChange')) return '前後に比べて声の高さが変わるところです。';
  return m.evidence === 'multiple' ? '音の変化とチャットの反応が近いところです。' : null;
}

function Evidence({
  moment: m,
  status,
  onSeek,
}: {
  moment: HighlightMoment;
  status?: AnalysisStatus | null;
  onSeek: (t: number) => void;
}) {
  const story = m.story;
  const reason = viewerReason(m);
  const landmarks = [
    ...(story?.evidence ?? []).map((e) => ({
      label: e.label
        ? (e.source === 'speech' ? '声' : 'チャット') + '・' + e.label
        : e.source === 'speech'
          ? '話し声'
          : 'コメント',
      at: e.seconds,
    })),
    ...(m.evidenceTimes ?? [])
      .filter((e) => !story || e.source === 'audio' || e.source === 'chat')
      .map((e) => ({ label: sourceNames[e.source], at: e.seconds })),
  ]
    .filter(
      (e, i, list) =>
        e.at >= playbackStart(m) &&
        e.at < (m.endSeconds ?? Infinity) &&
        list.findIndex((q) => q.label === e.label && Math.floor(q.at) === Math.floor(e.at)) === i,
    )
    .sort((a, b) => a.at - b.at);
  return (
    <details
      className={styles.evidence}
      suppressHydrationWarning
      onToggle={(e) => {
        if (e.currentTarget.open) feature('details');
      }}
    >
      <summary>
        <Info size={15} aria-hidden />
        {reason && summaryText(m) ? '選んだ理由' : '解析情報'}
        <ChevronDown aria-hidden size={14} />
      </summary>
      <div className={styles.facts}>
        {reason && summaryText(m) ? (
          <p>
            <strong>選んだ理由</strong>　{reason}
          </p>
        ) : null}
        {m.origin === 'acoustic' ? (
          <p>
            声に似た音を拾っています。誰の声かは特定できません。ゲーム音や読み上げを含む場合もあります。
          </p>
        ) : story?.kind === 'exchange' || story?.kind === 'speech' || m.wording === 'transcript' ? (
          <p>発言の一部を自動で文字にしています。聞き違いやコメントの読み上げを含む場合があります。</p>
        ) : story?.kind === 'chat' ? (
          <p>チャットに出た話題です。配信者の発言や画面上の出来事までは分かりません。</p>
        ) : m.evidence === 'tentative' ? (
          <p>手がかりが少ないため、参考として載せています。</p>
        ) : null}
        {m.origin === 'conversation' ? (
          <p>周辺の複数の発言を照合した候補です。読み上げを含む場合があります。</p>
        ) : null}
        {m.voiceWindow && status?.audio !== false ? (
          <p>
            ピークを含む{m.voiceWindow.window}秒間のうち、約{m.voiceWindow.nearby}
            秒に声の特徴があります。
          </p>
        ) : null}
        {!story && m.wording !== 'editor' && m.description && !summaryText(m) ? (
          <p>{m.description}</p>
        ) : null}
        {m.origin ? null : (
          <div className={'momentSignals ' + styles.signals}>
            {status?.audio !== false ? (
              <div className="momentSignal">
                <span aria-hidden>音の変化</span>
                <Stars value={m.audioStars} label="音の変化" />
              </div>
            ) : null}
            {status?.chat !== false ? (
              <div className="momentSignal">
                <span aria-hidden>チャット</span>
                <Stars value={m.chatStars} label="チャット反応" />
              </div>
            ) : null}
            {m.participantCount != null && m.participantCount > 0 && status?.chat !== false ? (
              <p>反応の多い10秒間に{m.participantCount}人がコメント</p>
            ) : null}
          </div>
        )}
        {landmarks.length ? (
          <div className={styles.stamps} role="group" aria-label="この場面の手がかりから再生">
            {landmarks.map(({ label, at }) => (
              <button type="button" key={label + at} onClick={() => onSeek(at)}>
                <Play size={11} fill="currentColor" aria-hidden />
                {label} {formatTimestamp(at)}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

export default function HighlightsExplorer({
  vodId,
  filters,
  clock,
  resultStatus,
  momentsResponse,
  timelineResponse,
  chaptersResponse,
  selectedMomentSeconds,
  analysisStatus,
  manualLink,
  shareFeedbackMomentSeconds,
  openList,
  onSelectMoment,
  onSeek,
  onShareMoment,
}: Props) {
  const query = useSearchParams();
  const marks = useMarks(vodId);
  const router = useRouter();
  const [checkingClips, checkClips] = useTransition();
  const clipStatus = momentsResponse?.clipStatus;
  const missingClips = clipStatus === 'unavailable' || clipStatus === 'pending';
  const retried = useRef('');
  useEffect(() => {
    if (clipStatus !== 'pending' || retried.current === vodId) return;
    const timer = window.setTimeout(() => {
      retried.current = vodId;
      router.refresh();
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [clipStatus, router, vodId]);
  const selectedCardRef = useRef<HTMLElement | null>(null);
  const all = useMemo(() => momentsResponse?.moments ?? [], [momentsResponse]);
  const chapters = useMemo(() => chaptersResponse?.chapters ?? [], [chaptersResponse]);
  const chapter =
    chapters.length > 1
      ? chapters.find((c) => String(c.startSeconds) === query.get('chapter'))
      : undefined;
  const playingMoment = usePlayingMoment(clock, all);
  const [showFilters, setShowFilters] = useState(false);
  const [searching, setSearching] = useState(false);
  const [phrase, setPhrase] = useState('');
  const localSearch = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const normalized = normalize(phrase);
  function toggleSearch() {
    if (searching) {
      setPhrase('');
      setSearching(false);
      searchToggle.current?.focus({ preventScroll: true });
    } else {
      setSearching(true);
      requestAnimationFrame(() => localSearch.current?.focus({ preventScroll: true }));
    }
  }
  const topics = all.filter(hasTopic).length;
  const sounds = all.filter((m) => m.origin === 'acoustic').length;
  const type =
    topics && query.get('type') === 'topic'
      ? 'topic'
      : sounds && query.get('type') === 'acoustic'
        ? 'acoustic'
        : (Object.keys(highlightKinds).find((key) => key === query.get('type')) ?? '');
  const saved = query.get('saved') === '1';
  const unwatched = query.get('unwatched') === '1';
  const canOrderByStory = topics > 0 && all.findIndex((m) => !!m.story) >= 0;
  const orders = sortOptions.filter((o) => o.value !== 'story' || canOrderByStory);
  const requestedOrder = query.get('sort');
  const minAudio =
    starFilterOptions.find((n) => String(n) === query.get('minAudioStars')) ?? filters.minAudioStars;
  const minChat =
    starFilterOptions.find((n) => String(n) === query.get('minChatStars')) ?? filters.minChatStars;
  const clipsOnly = !missingClips && (query.get('hasClips') ?? String(filters.hasClips)) === 'true';
  const { moments, sort, selectedSort } = useMemo(() => {
    const selectedSort = readingOrder(requestedOrder, canOrderByStory, filters.sort);
    const sort = missingClips && selectedSort === 'clips' ? 'recommended' : selectedSort;
    const moments = all
      .filter(
        (m) =>
          (!type ||
            (type === 'topic'
              ? hasTopic(m)
              : type === 'acoustic'
                ? m.origin === 'acoustic'
                : (m.categories ?? [m.category ?? 'other']).some((c) => c === type))) &&
          (!chapter || inChapter(m, chapter)) &&
          (!normalized ||
            normalize(
              [
                m.title,
                summaryText(m),
                m.topic,
                ...chapters.filter((c) => inChapter(m, c)).flatMap((c) => [chapterLabel(c), c.gameName]),
                m.category && highlightKinds[m.category],
                m.timestamp,
              ].join(' '),
            ).includes(normalized)) &&
          (!saved || marks.saved.includes(m.timestampSeconds)) &&
          (!unwatched || !marks.watched.includes(m.timestampSeconds)) &&
          m.audioStars >= minAudio &&
          m.chatStars >= minChat &&
          (!clipsOnly || m.clipCount > 0),
      )
      .sort(compareMoments(sort));
    return { moments, sort, selectedSort };
  }, [
    all,
    type,
    saved,
    unwatched,
    marks.saved,
    marks.watched,
    minAudio,
    minChat,
    clipsOnly,
    requestedOrder,
    canOrderByStory,
    filters.sort,
    chapters,
    chapter,
    missingClips,
    normalized,
  ]);
  const selectedMoment = all.find((m) => Math.floor(m.timestampSeconds) === selectedMomentSeconds);
  const timeline =
    timelineResponse?.points?.length && timelineResponse.durationSeconds > 0 ? timelineResponse : null;
  const hasFilters = Boolean(
    normalized || chapter || type || saved || unwatched || minAudio || minChat || clipsOnly,
  );

  useEffect(() => {
    const card = selectedCardRef.current;
    const panel = card?.closest('.highlightListPanel');
    if (!card || !panel || getComputedStyle(panel).overflowY !== 'auto') return;
    const row = card.getBoundingClientRect(),
      box = panel.getBoundingClientRect();
    if (row.top < box.top || row.bottom > box.bottom) panel.scrollTop += row.top - box.top - 12;
  }, [selectedMomentSeconds]);

  function update(next: Record<string, string | number | boolean>) {
    feature('sort' in next ? 'order' : next.saved === 1 ? 'savedList' : 'filter');
    // The URL changes synchronously. The hook can still describe the previous
    // render when another input changes before the transition has finished.
    const params = new URLSearchParams(window.location.search);
    params.set('view', 'highlights');
    for (const [name, value] of Object.entries(next)) {
      if (value === '') params.delete(name);
      else params.set(name, String(value));
    }
    window.history.replaceState(null, '', '/archives/' + vodId + '?' + params.toString());
  }

  function jump(id: string) {
    const target =
      id === 'playing-moment'
        ? document.querySelector<HTMLElement>('.momentCard[data-playing="true"]')
        : document.getElementById(id);
    if (!target) return;
    const reveal = () => {
      target.focus({ preventScroll: true });
      target.scrollIntoView({
        block: 'start',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    };
    if (openList && id !== 'archive-timeline') openList(reveal);
    else reveal();
  }
  function seekTimeline(t: number) {
    onSeek(Math.max(0, Math.floor(t)));
  }
  function reset() {
    setPhrase('');
    update({
      type: '',
      chapter: '',
      saved: '',
      unwatched: '',
      minAudioStars: 0,
      minChatStars: 0,
      hasClips: false,
    });
  }

  const waiting = analysisStatus?.state === 'waiting' || analysisStatus?.state === 'analyzing';
  const info = (
    <details className={styles.about}>
      <summary>見どころの選び方</summary>
      {canOrderByStory ? (
        <p>
          「話題優先」はやり取りや話の内容が分かる場面から、「おすすめ順」は音とチャットの反応などをもとに並べます。
        </p>
      ) : null}
      {analysisStatus ? <p>{statusLabel(analysisStatus)}</p> : null}
      <p>
        この配信で声や音が変わったところ、チャットで反応が続いたところを選んでいます。文章には聞き違いや読み上げが含まれる場合があります。話題が分からないときは、確認できた反応だけを載せています。
      </p>
    </details>
  );

  return (
    <section className={'highlightExplorerLayout ' + styles.explorer}>
      <SceneDeck
        clock={clock}
        moments={moments}
        selected={selectedMoment}
        playing={playingMoment}
        onSelect={(m) => onSelectMoment(m, 'deck')}
        jump={jump}
      />
      <div className={'highlightPlayerColumn ' + styles.playerTools} id="archive-timeline" tabIndex={-1}>
        <div className="timelinePanel">
          <div className={styles.timelineTitle}>
            <h2>
              <ChartNoAxesCombined size={19} aria-hidden />
              盛り上がりグラフ
            </h2>
            <CurrentTime clock={clock} />
            <button type="button" className={styles.jump} onClick={() => jump('archive-moments')}>
              一覧へ
            </button>
          </div>
          {chapters.length ? (
            <ChapterStrip
              clock={clock}
              chapters={chapters}
              durationSeconds={chaptersResponse!.durationSeconds}
              onSeek={seekTimeline}
            />
          ) : null}
          {timeline ? (
            <>
              <p className="timelineGuide">
                <span>見どころ</span>
                　縦軸はこの配信内での強さの目安です。タップで再生、ドラッグで拡大。矢印キーと Enter
                でも再生できます。
              </p>
              {(['audio', 'chat'] as const).map((tone) =>
                analysisStatus?.[tone] === false ? (
                  <p key={tone} className={styles.missing}>
                    {tone === 'audio' ? '音声' : 'チャット'}のデータがありません。
                  </p>
                ) : (
                  <SignalTimeline
                    key={tone}
                    tone={tone}
                    points={timeline.points}
                    durationSeconds={timeline.durationSeconds}
                    clock={clock}
                    moments={moments}
                    selected={playingMoment ?? selectedMoment}
                    onSelectMoment={(m) => {
                      feature(tone === 'chat' ? 'graphChat' : 'graphAudio');
                      onSelectMoment(m, 'graph');
                    }}
                    onSeek={(t) => {
                      feature(tone === 'chat' ? 'graphChat' : 'graphAudio');
                      seekTimeline(t);
                    }}
                  />
                ),
              )}
            </>
          ) : (
            <p className={styles.missing}>
              {waiting ? '解析後にグラフが表示されます。' : 'グラフを表示できません。'}
            </p>
          )}
        </div>
      </div>

      <aside className={'highlightListPanel ' + styles.panel} id="archive-moments" tabIndex={-1}>
        <div className={styles.heading}>
          <h2>
            見どころ<span aria-live="polite">{moments.length}件</span>
          </h2>
          {all.length ? (
            <>
              <div className={styles.sort}>
                <label>
                  <span>並び順</span>
                  <select
                    value={sort}
                    aria-label="見どころの並び順"
                    onChange={(e) => update({ sort: e.target.value })}
                  >
                    {orders.map((o) => (
                      <option
                        key={o.value}
                        value={o.value}
                        disabled={o.value === 'clips' && missingClips}
                      >
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <button
                type="button"
                className={styles.filterTrigger}
                aria-label="絞り込み"
                onClick={() => setShowFilters(!showFilters)}
                aria-expanded={showFilters}
                aria-controls="scene-filters"
                data-active={hasFilters}
              >
                <ListFilter aria-hidden size={17} />
                <span>絞り込み</span>
              </button>
              <Community clips={momentsResponse?.communityClips ?? []} onSeek={seekTimeline} />
            </>
          ) : null}
          {all.length ? (
            <button
              type="button"
              className={styles.find}
              title="配信内を検索"
              ref={searchToggle}
              onClick={toggleSearch}
              aria-expanded={searching}
              aria-label={searching ? 'この配信内の検索を閉じる' : 'この配信内を検索'}
            >
              <Search size={16} aria-hidden />
              <span>配信内を検索</span>
            </button>
          ) : null}
          <button
            type="button"
            aria-label="グラフへ"
            className={styles.jump}
            onClick={() => jump('archive-timeline')}
          >
            <ChartNoAxesCombined size={16} />
            <span>グラフへ</span>
          </button>
          {searching ? (
            <div className={styles.quickFind}>
              <Search size={17} aria-hidden />
              <input
                ref={localSearch}
                type="search"
                aria-label="見どころの話題・内容"
                placeholder="話題・内容・時刻で探す"
                value={phrase}
                maxLength={80}
                onChange={(e) => {
                  if (!phrase.trim() && e.target.value.trim()) feature('search');
                  setPhrase(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    toggleSearch();
                  }
                  if (e.key === 'Enter' && moments.length) {
                    e.preventDefault();
                    e.currentTarget.blur();
                    onSelectMoment(moments[0]);
                  }
                }}
              />
              <button type="button" aria-label="検索を閉じる" onClick={toggleSearch}>
                <X size={18} aria-hidden />
              </button>
            </div>
          ) : null}
        </div>
        {analysisStatus &&
        (analysisStatus.state !== 'complete' || analysisStatus.advanced === 'unavailable') ? (
          <p className={styles.status} role="status">
            {statusLabel(analysisStatus)}
          </p>
        ) : null}
        {resultStatus === 'not-found' ? (
          <section className="highlightEmptyState">
            <h3>
              {analysisStatus?.state === 'unavailable'
                ? 'この配信は解析できませんでした'
                : analysisStatus?.state === 'analyzing'
                  ? '見どころを解析中です'
                  : 'この配信の見どころは準備中です'}
            </h3>
            <p>
              {analysisStatus?.availability === 'available'
                ? 'アーカイブはそのまま視聴できます。'
                : '公開状況はTwitchでご確認ください。'}
            </p>
          </section>
        ) : resultStatus === 'error' ? (
          <section className="highlightEmptyState highlightErrorState">
            <h3>見どころ情報を読み込めませんでした</h3>
            <p>時間をおいてから再度お試しください。</p>
            <button
              type="button"
              className={styles.smallButton}
              onClick={() => window.location.reload()}
            >
              再読み込み
            </button>
          </section>
        ) : (
          <>
            <div id="scene-filters" className={styles.drawer} hidden={!showFilters}>
              <div className={styles.filters}>
                {chapters.length > 1 ? (
                  <label className={styles.byChapter}>
                    <span>チャプター</span>
                    <select
                      aria-label="見どころのチャプター"
                      value={chapter?.startSeconds ?? ''}
                      onChange={(e) => update({ chapter: e.target.value })}
                    >
                      <option value="">すべてのチャプター</option>
                      {chapters.map((c) => (
                        <option key={c.startSeconds} value={c.startSeconds}>
                          {formatTimestamp(c.startSeconds)}　{chapterLabel(c)}（
                          {all.filter((m) => inChapter(m, c)).length}件）
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label>
                  <span>種類</span>
                  <select
                    value={type}
                    aria-label="見どころの種類"
                    onChange={(e) => update({ type: e.target.value })}
                  >
                    <option value="">すべての種類</option>
                    {topics ? <option value="topic">話題あり（{topics}）</option> : null}
                    {sounds ? <option value="acoustic">声に似た音（{sounds}）</option> : null}
                    {Object.entries(highlightKinds).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  type="button"
                  aria-pressed={type === 'topic'}
                  onClick={() => update({ type: type === 'topic' ? '' : 'topic' })}
                  disabled={!topics}
                >
                  話題あり（{topics}）
                </button>
              </div>
              <div className={styles.toggles}>
                <button
                  type="button"
                  aria-pressed={saved}
                  onClick={() => update({ saved: saved ? '' : 1 })}
                >
                  <Bookmark size={16} aria-hidden />
                  保存済み
                </button>
                <button
                  type="button"
                  aria-pressed={unwatched}
                  onClick={() => update({ unwatched: unwatched ? '' : 1 })}
                >
                  未視聴
                </button>
                <details className={styles.more}>
                  <summary aria-label="星・クリップの絞り込み">
                    <ListFilter size={16} aria-hidden />
                    <span className={styles.fullLabel}>星・クリップ</span>
                    <span className={styles.shortLabel}>詳細</span>
                    <ChevronDown size={14} aria-hidden />
                  </summary>
                  <div>
                    <label>
                      音の変化
                      <select
                        value={minAudio}
                        onChange={(e) => update({ minAudioStars: e.target.value })}
                        aria-label="音の変化の最小星数"
                      >
                        {starFilterOptions.map((n) => (
                          <option key={n} value={n}>
                            {n ? '★' + n + '以上' : 'すべて'}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      チャット
                      <select
                        value={minChat}
                        onChange={(e) => update({ minChatStars: e.target.value })}
                        aria-label="チャット反応の最小星数"
                      >
                        {starFilterOptions.map((n) => (
                          <option key={n} value={n}>
                            {n ? '★' + n + '以上' : 'すべて'}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={clipsOnly}
                        disabled={missingClips}
                        onChange={(e) => update({ hasClips: e.target.checked })}
                      />
                      クリップありのみ
                    </label>
                  </div>
                </details>
              </div>
            </div>
            {all.some(
              (m) =>
                m.story?.kind === 'speech' || m.story?.kind === 'exchange' || m.wording === 'transcript',
            ) ? (
              <p className={styles.caution}>要約に聞き違いや読み上げが混じることがあります。</p>
            ) : null}
            {missingClips ? (
              <div className={styles.missing} role="status">
                {clipStatus === 'pending'
                  ? 'クリップを確認中です。'
                  : 'クリップを取得できませんでした。'}
                {selectedSort === 'clips' ||
                (query.get('hasClips') ?? String(filters.hasClips)) === 'true'
                  ? 'クリップの条件を外して表示しています。'
                  : null}{' '}
                <button
                  type="button"
                  className={styles.smallButton}
                  disabled={checkingClips}
                  onClick={() => checkClips(() => router.refresh())}
                >
                  {checkingClips ? '確認中…' : 'クリップを再確認'}
                </button>
              </div>
            ) : clipStatus === 'partial' ? (
              <p className={styles.missing} role="status">
                一部の期間のみクリップを確認できました。
              </p>
            ) : null}
            {hasFilters ? (
              <button type="button" className={styles.reset} onClick={reset}>
                {chapter ? <span className={styles.activeChapter}>{chapterLabel(chapter)}</span> : null}
                {moments.length}件　絞り込みを解除
              </button>
            ) : null}
            {marks.temporary ? (
              <p role="status" className={styles.missing}>
                このブラウザでは一時保存になります。
              </p>
            ) : null}
            {moments.length === 0 ? (
              <p className="highlightFilterEmpty">
                {!all.length
                  ? 'この配信で見どころは見つかりませんでした。'
                  : saved
                    ? 'この条件で保存済みの場面はありません。'
                    : 'この条件に合う見どころはありません。'}
              </p>
            ) : (
              <div className="momentList">
                {moments.map((moment, index) => {
                  const at = moment.timestampSeconds;
                  const wideTitle = !!moment.title && Array.from(moment.title).length > 22;
                  const isSelected = selectedMoment === moment;
                  const isPlaying = moment === playingMoment;
                  const image = moment.thumbnailUrl ? resolveThumbnailUrl(moment.thumbnailUrl) : null;
                  const marked = marks.saved.includes(at);
                  const watched = marks.watched.includes(at);
                  const seconds =
                    moment.endSeconds != null ? moment.endSeconds - playbackStart(moment) : null;
                  return (
                    <article
                      {...sceneAttributes(moment, index + 1, sort)}
                      key={at}
                      ref={isSelected ? selectedCardRef : undefined}
                      id={isSelected ? 'selected-moment' : undefined}
                      tabIndex={isSelected || isPlaying ? -1 : undefined}
                      data-playing={isPlaying}
                      data-origin={moment.origin}
                      data-story={moment.story?.kind}
                      aria-current={isPlaying ? 'time' : undefined}
                      className={
                        'momentCard ' +
                        styles.card +
                        (isSelected ? ' isSelected' : '') +
                        (image ? ' hasThumbnail' : '')
                      }
                    >
                      <div className={styles.itemHeader}>
                        {image ? (
                          <button
                            type="button"
                            className={'momentThumbnail ' + styles.thumb}
                            aria-label={
                              moment.timestamp +
                              'の見どころを見る' +
                              (seconds == null ? '' : '（' + formatDuration(seconds) + '）')
                            }
                            onClick={() => onSelectMoment(moment)}
                          >
                            <Image
                              src={image}
                              alt=""
                              unoptimized
                              fill
                              sizes="128px"
                              style={{ objectFit: 'cover' }}
                              onError={(e) => {
                                e.currentTarget.closest('.momentThumbnail')?.setAttribute('hidden', '');
                              }}
                            />
                            <span aria-hidden className={styles.thumbPlay}>
                              <Play fill="currentColor" size={18} />
                            </span>
                            {seconds != null ? (
                              <span className={styles.length}>{formatDuration(seconds)}</span>
                            ) : null}
                          </button>
                        ) : null}
                        <div className={styles.words}>
                          <div className={styles.itemMeta}>
                            <button
                              type="button"
                              className="momentTimestamp momentTimestampButton"
                              aria-label={moment.timestamp + 'から再生'}
                              onClick={() => onSeek(at)}
                            >
                              {moment.timestamp}
                            </button>
                            {moment.origin === 'conversation' ? (
                              <span className={styles.origin}>
                                {moment.story?.kind === 'chat' ? 'チャットの話題' : '会話'}
                              </span>
                            ) : moment.origin === 'acoustic' ? (
                              <span className={styles.origin}>音から推定</span>
                            ) : moment.story?.kind === 'chat' ? (
                              <span>チャット</span>
                            ) : moment.category ? (
                              <span>{highlightKinds[moment.category]}</span>
                            ) : null}
                            {seconds != null ? (
                              <span className={image ? styles.whenMissing : undefined}>
                                {formatDuration(seconds)}
                              </span>
                            ) : null}
                          </div>
                          {moment.title && !wideTitle ? <SceneTitle title={moment.title} /> : null}
                          {isSelected || isPlaying ? (
                            <span className="momentSelectedText">{isPlaying ? '再生中' : '選択中'}</span>
                          ) : null}
                          {watched ? (
                            <span className={styles.seen}>
                              <Check size={13} aria-hidden />
                              視聴済み
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className={styles.bookmark}
                          aria-label={moment.timestamp + (marked ? 'の保存を解除' : 'を保存')}
                          aria-pressed={marked}
                          onClick={() => {
                            if (!marked) sceneAction('save', moment);
                            marks.toggle(at);
                          }}
                        >
                          <Bookmark size={19} fill={marked ? 'currentColor' : 'none'} aria-hidden />
                        </button>
                      </div>
                      {wideTitle ? <h3 className={styles.wideTitle}>{moment.title}</h3> : null}
                      {summaryText(moment) ? (
                        <p className={styles.description}>{summaryText(moment)}</p>
                      ) : viewerReason(moment) ? (
                        <p className={styles.limited}>{viewerReason(moment)}</p>
                      ) : null}
                      {moment.wording === 'editor' &&
                      (moment.story?.titleEdited || moment.story?.descriptionEdited || !moment.story) ? (
                        <p className={styles.sourceNote}>編集済み</p>
                      ) : null}
                      <div className={'momentCardActions ' + styles.actions}>
                        <button
                          type="button"
                          className="watchMomentButton"
                          onClick={() => onSelectMoment(moment)}
                        >
                          <Play size={15} fill="currentColor" aria-hidden />
                          {isPlaying ? 'もう一度' : 'ここから見る'}
                        </button>
                        <button
                          type="button"
                          className="shareMomentButton"
                          onClick={() => onShareMoment(moment)}
                        >
                          <Link2 size={16} aria-hidden />
                          共有
                        </button>
                        <Evidence moment={moment} status={analysisStatus} onSeek={onSeek} />
                      </div>
                      {shareFeedbackMomentSeconds === at ? (
                        manualLink ? (
                          <label className={styles.manualLink}>
                            <span role="status">
                              自動でコピーできませんでした。下のリンクを選んでコピーしてください。
                            </span>
                            <input
                              readOnly
                              value={manualLink}
                              aria-label="見どころの共有リンク"
                              onFocus={(event) => event.currentTarget.select()}
                              onClick={(event) => event.currentTarget.select()}
                            />
                          </label>
                        ) : (
                          <p role="status" className="shareMomentFeedback">
                            リンクをコピーしました
                          </p>
                        )
                      ) : null}
                      {moment.clips.map((clip) =>
                        clipTarget(clip.url) ? (
                          <a
                            key={clip.id}
                            href={clip.url}
                            target="_blank"
                            rel="noreferrer noopener"
                            className={styles.clip}
                          >
                            <Radio size={15} aria-hidden />
                            {clip.title} ・{formatViews(clip.viewCount)}視聴 ・
                            {formatDuration(clip.duration)}
                          </a>
                        ) : null,
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            <Link
              href="/archives/search"
              prefetch={false}
              className={styles.searchLink}
              aria-label="ほかの配信を検索"
            >
              <Search size={16} aria-hidden />
              ほかの配信も探す
            </Link>
            {info}
            <p className={styles.localNote}>保存と視聴済みの記録はこのブラウザに残ります。</p>
          </>
        )}
      </aside>
    </section>
  );
}
