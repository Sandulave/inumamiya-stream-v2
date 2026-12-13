'use client';

import Image from 'next/image';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  ChevronDown, ExternalLink, ListVideo, Maximize2, MessageCircle,
  Minimize2, RefreshCw, WifiOff,
} from 'lucide-react';
import type { StreamStatus } from '@/lib/stream-status';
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
      ? { type: 'vod', id: latest.id, title: latest.title }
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
    if (window.matchMedia('(min-width: 1080px)').matches) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      player?.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth', block: 'start' });
    }
  }

  function selectLive() {
    if (!watchingChannel) setSelection({ type: 'live', id: channel, autoplay: true });
    showPlayer();
  }

  function changePane(next: Pane) {
    setExpanded(false);
    setPane(next);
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
      data-pane={pane}
      data-expanded={expanded}
      lang="ja"
    >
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
            <a href={twitchUrl(selection)} target="_blank" rel="noopener noreferrer">
              Twitchで見る <ExternalLink size={17} aria-hidden="true" />
            </a>
            <a href={`https://www.twitch.tv/popout/${channel}/chat`} target="_blank" rel="noopener noreferrer">
              Twitchでチャットを開く <ExternalLink size={17} aria-hidden="true" />
            </a>
            <p>チャットはチャンネル共通です。ログインや投稿ができない場合はTwitchで開いてください。</p>
            <button type="button" onClick={() => { setRevision(n => n + 1); showPlayer(); }}>
              <RefreshCw size={17} aria-hidden="true" /> 映像を再読み込み
            </button>
          </div>
        </section>

        <section className="twitch-viewer-layout" aria-label="視聴エリア">
          <WatchPlayer selection={selection} title={title} parentHost={parentHost} revision={revision} />

          <nav className="watchBar" aria-label="視聴画面の切り替え">
            <button
              type="button"
              className="channelButton"
              aria-controls="channel-info"
              aria-expanded={pane === 'info'}
              aria-label={`いぬまみやの配信情報とプロフィール　${statusText}`}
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
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            </button>
          </nav>

          <div className="playerActions">{actions}</div>
          <ChatPanel src={chatSrc} />
          <div id="watch-menu" className="watchMenu">
            <TabPanel
              videos={videos}
              login={channel}
              initialVideoCursor={initialVideoCursor}
              selectedVideoId={selection.type === 'vod' ? selection.id : undefined}
              selectedClipId={selection.type === 'clip' ? selection.id : undefined}
              onSelectArchive={(id, title) => { setSelection({ type: 'vod', id, title }); showPlayer(); }}
              onSelectClip={(id, title) => { setSelection({ type: 'clip', id, title }); showPlayer(); }}
            />
          </div>
        </section>
      </div>
    </main>
  );
}
