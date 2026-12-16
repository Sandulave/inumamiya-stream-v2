'use client';

import Image from 'next/image';
import { feature, recordEvent } from '@/lib/audience';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  ChevronDown, ExternalLink, ListVideo, Maximize2, MessageCircle,
  GripVertical, PanelRight, Minimize2, RefreshCw, WifiOff,
} from 'lucide-react';
import type { StreamStatus } from '@/lib/stream-status';
import { desktopQuery, useDesktopViewer } from './useDesktopViewer';
import ChatPanel from './ChatPanel';
import TabPanel, { type TwitchVideo } from './TabPanel';
import WatchPlayer, { type Selection, twitchUrl } from './WatchPlayer';
import { useStreamStatus } from './useStreamStatus';
import { useWatchViewport } from './useWatchViewport';

type Props = {
  channel: string;
  parentHost: string;
  initialStream: StreamStatus | null;
  videos: TwitchVideo[] | null;
  initialVideoCursor?: string;
  children: ReactNode;
};

type Pane = 'chat' | 'menu' | 'info';

export default function ViewerExperience({
  channel,
  parentHost,
  initialStream,
  videos,
  initialVideoCursor,
  children,
}: Props) {
  const pc = useDesktopViewer();
  const chatVisible = pc.chat && !pc.panel;
  const viewport = useWatchViewport();
  const { status, offline, stale, refresh } = useStreamStatus(initialStream);
  const [pane, setPane] = useState<Pane>('chat');
  const info = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [revision, setRevision] = useState(0);
  // Changes to channel availability must never replace a viewer's selection.
  const [selection, setSelection] = useState<Selection>(() => {
    const latest = videos?.[0];
    return initialStream?.isLive === false && latest
      ? { type: 'vod', id: latest.id, title: latest.title, poster: latest.thumbnail_url }
      : { type: 'live', id: channel, autoplay: false };
  });

  const isLive = status?.isLive;
  const watchingChannel = selection.type === 'live';
  const statusText = offline ? '通信オフライン' : stale ? '状況不明' : isLive ? 'LIVE' : 'OFF AIR';
  const title = watchingChannel
    ? status?.title || (isLive === false ? '現在は配信していません' : 'いぬまみや')
    : selection.title;
  const subtitle = watchingChannel ? status?.game : selection.type === 'vod' ? 'アーカイブ' : 'クリップ';
  const chatSrc = `https://www.twitch.tv/embed/${channel}/chat?parent=${encodeURIComponent(parentHost)}`;

  // The desktop profile precedes the player in document order.
  useEffect(() => {
    if (pane === 'info') info.current?.focus({ preventScroll: true });
  }, [pane]);

  function showPlayer() {
    setExpanded(false);
    setPane('chat');
    const player = document.getElementById('watch-player');
    player?.focus({ preventScroll: true });
    if (window.matchMedia(desktopQuery).matches) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduced ? 'instant' : 'smooth' });
    } else if (viewport.current?.scrollTop) {
      viewport.current.scrollTo({ top: 0, behavior: 'instant' });
    }
  }

  function selectLive() {
    feature('live');
    if (!watchingChannel) {
      recordEvent({ kind: 'select', media: 'live' });
      setSelection({ type: 'live', id: channel, autoplay: true });
    }
    showPlayer();
  }

  function selectMedia(type: 'vod' | 'clip', id: string, title: string, poster?: string) {
    // The latest VOD may already be mounted when the channel is offline.
    // Returning to it only changes the visible panel, without issuing play.
    if (selection.type !== type || selection.id !== id) {
      if (type === 'clip') feature('clip');
      else if (/^[1-9]\d{0,19}$/.test(id)) recordEvent({ kind: 'select', media: id });
      setSelection({ type, id, title, poster, autoplay: true });
    }
    showPlayer();
  }

  function changePane(next: Pane) {
    if (next === 'chat') feature('chat');
    if (next === 'menu') feature('library');
    setExpanded(false);
    setPane(next);
    // On short, narrow windows the player and the active panel cannot both
    // fit. Reveal the chosen panel without scrolling the panel itself.
    requestAnimationFrame(() => {
      const root = viewport.current;
      if (!root || root.dataset.pane !== next || root.hasAttribute('data-keyboard')) return;
      if (root.scrollHeight > root.clientHeight && !window.matchMedia(desktopQuery).matches) {
        root.scrollTo({ top: root.scrollHeight - root.clientHeight, behavior: 'instant' });
      }
    });
  }

  const actions = (
    <>
      <a
        href={`https://subs.twitch.tv/${channel}`}
        target="_blank"
        rel="noreferrer noopener"
        className="subscribeButton"
      >
        <span className="subscribeIcon" aria-hidden="true">★</span>
        サブスクする
      </a>
      {isLive && (
        <button type="button" className="liveWatchButton" onClick={selectLive}>
          {watchingChannel ? '配信へ移動' : '配信を見る'}
        </button>
      )}
    </>
  );

  return (
    <main
      ref={viewport}
      className="page watchPage"
      data-broadcast={stale || offline || isLive == null ? 'unknown' : isLive ? 'on' : 'off'}
      data-theater={pc.theater}
      data-side={pc.panel ?? (pc.chat ? 'chat' : 'none')}
      style={{ '--chat-width': pc.width + 'px' } as CSSProperties}
      data-pane={pane}
      data-expanded={expanded}
      lang="ja"
    >
      <h1 className="watchTitle">いぬまみや専用視聴ページ</h1>
      <header className="station">
        <button type="button" className="profileToggle" aria-expanded={pc.panel === 'profile'}
          title="プロフィールとプライバシー設定"
          aria-controls="channel-info" onClick={() => pc.togglePanel('profile')}>
          <Image src="/icon.png" width={55} height={55} unoptimized alt="" />
          <strong>いぬまみや</strong>
          <span>プロフィール <ChevronDown size={15} /></span>
        </button>
        <span className="airSign" data-live={statusText === 'LIVE'} role="status">
          {statusText}
          {stale && !offline && <button type="button" onClick={refresh} aria-label="配信状況を再確認"><RefreshCw size={15} /></button>}
        </span>
        <div className="neighborhood" aria-hidden="true" />
        <nav aria-label="視聴レイアウト">
          <button type="button" aria-pressed={pc.panel === 'library'} aria-controls="watch-menu"
            data-usage="library" onClick={() => pc.togglePanel('library')}><ListVideo />一覧を横に</button>
          <button type="button" aria-pressed={chatVisible} aria-controls="channel-chat"
            aria-keyshortcuts="c" onClick={pc.toggleChat}><MessageCircle />チャット<kbd>C</kbd></button>
          <button type="button" aria-pressed={pc.theater} aria-keyshortcuts="t"
            onClick={pc.toggleTheater}><PanelRight />{pc.theater ? '通常表示' : 'シアター'}<kbd>T</kbd></button>
        </nav>
      </header>
      <div className="watchGrid">
        <section className="watchInfo" ref={info} id="channel-info" aria-label="配信情報" tabIndex={-1}>
          <div className="heroSection">
            <div className="heroStatusBadge">
              <span className={`statusBadge ${isLive && !offline && !stale ? 'live' : 'offair'}`}>
                {statusText}
              </span>
            </div>
            {children}
          </div>
          {(offline || stale) && (
            <div className="statusBanner" role="status">
              {offline ? 'ネットワークに接続されていません。' : '配信状況を確認できませんでした。'}
              {!offline && <button type="button" onClick={refresh}>再確認</button>}
            </div>
          )}
          <div className="channelDetails">
            <p>{subtitle}</p>
            <h2>{title}</h2>
            <div className="channelActions">{actions}</div>
            <a data-usage="external" href={twitchUrl(selection)} target="_blank" rel="noopener noreferrer">
              Twitchで見る <ExternalLink size={17} aria-hidden="true" />
            </a>
            <a href={`https://www.twitch.tv/popout/${channel}/chat`} target="_blank" rel="noopener noreferrer">
              Twitchでチャットを開く <ExternalLink size={17} aria-hidden="true" />
            </a>
            <p>チャットはチャンネル共通です。ログインや投稿ができない場合はTwitchで開いてください。</p>
            <button data-usage="resetPlayer" type="button" onClick={() => { setRevision(n => n + 1); showPlayer(); }}>
              <RefreshCw size={17} aria-hidden="true" /> 映像を再読み込み
            </button>
          </div>
        </section>

        <section className="twitch-viewer-layout" aria-label="視聴エリア">
          <WatchPlayer
            startedAt={!stale && !offline && isLive ? status?.startedAt : undefined}
            onAir={!stale && !offline && !!isLive}
            selection={selection} title={title} parentHost={parentHost} revision={revision}
            poster={selection.type === 'live' ? status?.poster : selection.poster} />

          <nav className="watchBar" aria-label="視聴画面の切り替え">
            <button
              type="button"
              className="channelButton"
              aria-controls="channel-info"
              aria-expanded={pane === 'info'}
              aria-label={`いぬまみやの配信情報とプロフィール　${statusText}`}
              title="配信情報・プロフィール・プライバシー設定"
              onClick={() => changePane(pane === 'info' ? 'chat' : 'info')}
            >
              <Image src="/icon.png" width={40} height={40} alt="" unoptimized loading="eager" />
              <span className="channelSummary">
                <strong>いぬまみや <ChevronDown size={14} aria-hidden="true" /></strong>
                <span aria-live="polite">
                  {offline && <WifiOff size={14} aria-hidden="true" />}
                  <b className={isLive && !offline && !stale ? 'onAir' : ''}>{statusText}</b>
                  {subtitle}
                </span>
              </span>
            </button>
            {isLive && !watchingChannel && (
              <button type="button" className="backToLive" onClick={selectLive}>ライブへ</button>
            )}
            <button
              type="button"
              className="paneButton"
              aria-controls="channel-chat"
              aria-pressed={pane === 'chat'}
              onClick={() => changePane('chat')}
            >
              <MessageCircle aria-hidden="true" /> チャット
            </button>
            <button
              type="button"
              className="paneButton"
              aria-controls="watch-menu"
              aria-pressed={pane === 'menu'}
              onClick={() => changePane('menu')}
            >
              <ListVideo aria-hidden="true" /> メニュー
            </button>
            <button
              type="button"
              className="expandPlayer"
              aria-label={expanded ? '映像とパネルを並べる' : '映像を広げる'}
              aria-pressed={expanded}
              data-usage="expand" onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            </button>
          </nav>

          <div className="playerActions">
            <span className="mediaType">{subtitle || statusText}</span>
            <strong title={title}>{title}</strong>
            {selection.type === 'vod' && (
              <a href={`/archives/${encodeURIComponent(selection.id)}?view=highlights`} className="exploreNow">
                見どころを見る
              </a>
            )}
            {actions}
          </div>
          <div className="splitter" role="separator" tabIndex={0}
            aria-orientation="vertical" aria-label="チャット幅" aria-controls="channel-chat"
            aria-valuemin={280} aria-valuemax={620} aria-valuenow={pc.width}
            title="ドラッグまたは左右キーで幅を調整・ダブルクリックで元に戻す"
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              pc.setDragging(true);
            }}
            onPointerMove={pc.drag} onLostPointerCapture={() => pc.setDragging(false)}
            onDoubleClick={() => pc.resize(350)}
            onKeyDown={event => {
              if (event.key === 'ArrowLeft') pc.resize(pc.width + 16);
              else if (event.key === 'ArrowRight') pc.resize(pc.width - 16);
              else if (event.key === 'Home') pc.resize(280);
              else if (event.key === 'End') pc.resize(620);
              else return;
              event.preventDefault();
            }}>
            <GripVertical size={16} />
          </div>
          <ChatPanel src={chatSrc} />
          <div id="watch-menu" className="watchMenu">
            <TabPanel
              videos={videos}
              login={channel}
              initialVideoCursor={initialVideoCursor}
              selectedVideoId={selection.type === 'vod' ? selection.id : undefined}
              selectedClipId={selection.type === 'clip' ? selection.id : undefined}
              onSelectArchive={(id, title, poster) => selectMedia('vod', id, title, poster)}
              onSelectClip={(id, title) => selectMedia('clip', id, title)}
            />
          </div>
        </section>
      </div>
    </main>
  );
}
