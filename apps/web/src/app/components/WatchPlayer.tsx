'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import styles from './narrow-player.module.css';
import { ArrowUpRight, RotateCcwSquare, ListVideo } from 'lucide-react';
import ChannelPlayer from './ChannelPlayer';

export type Selection =
  | { type: 'live'; id: string; autoplay: boolean }
  | { type: 'vod' | 'clip'; autoplay?: boolean; id: string; title: string; poster?: string };

export function twitchUrl({ type, id }: Selection) {
  const slug = encodeURIComponent(id);
  if (type === 'clip') return `https://clips.twitch.tv/${slug}`;
  if (type === 'vod') return `https://www.twitch.tv/videos/${slug}`;
  return `https://www.twitch.tv/${slug}`;
}

type Props = {
  selection: Selection;
  onAir:boolean;
  startedAt?:number;
  title: string;
  parentHost: string;
  revision: number;
  poster?: string;
};

export default function WatchPlayer({ selection, title, parentHost, revision, poster, onAir, startedAt }: Props) {
  const [failed, setFailed] = useState('');
  const image = poster?.replace(/%?\{width\}/g, '640').replace(/%?\{height\}/g, '360') ?? '';
  const local = /^\/highlights\/vods\/\d{1,20}\/thumbnails\/\d+$/.test(image);
  const supported = local || image.startsWith('https://static-cdn.jtvnw.net/');
  const container = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState<boolean | null>(null);

  useEffect(() => {
    // Only the content box counts towards Twitch's 400 × 300 minimum.
    // Height is reserved by CSS even when the keyboard is open.
    const observer = new ResizeObserver(([entry]) => {
      setFits(entry.contentRect.width >= 400);
    });
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={container}
      className="playerWrapper"
      id="watch-player"
      data-narrow={fits === false}
      tabIndex={-1}
    >
      {fits === null ? (
        <p className="playerPending" role="status">
          プレイヤーを準備中…
        </p>
      ) : fits ? (
        <ChannelPlayer
          onAir={onAir} startedAt={startedAt}
          key={revision+':'+selection.type+':'+selection.id}
          type={selection.type}
          id={selection.id}
          parentHost={parentHost}
          autoplay={selection.autoplay}
          title={`Twitch プレイヤー　${title}`}
        />
      ) : (
        <div className={`rotatePrompt ${styles.prompt}`}>
          <div className={styles.preview}>
            {supported && image !== failed ? (
              <div className={styles.photo}>
                <Image
                  unoptimized={local}
                  src={image}
                  sizes="144px"
                  fill
                  alt=""
                  style={{ objectFit: 'cover' }}
                  onError={() => setFailed(image)}
                />
              </div>
            ) : null}
            <div>
              <strong>{title}</strong>
              <p>
                <RotateCcwSquare aria-hidden size={16} /> 横向きでページ内再生
              </p>
            </div>
          </div>
          <div className={styles.actions}>
            <a data-usage="external" href={twitchUrl(selection)} target="_blank" rel="noopener noreferrer">
              Twitchで見る <ArrowUpRight aria-hidden size={17} />
            </a>
            {selection.type === 'vod' ? (
              <Link
                prefetch={false}
                href={'/archives/' + encodeURIComponent(selection.id) + '?view=highlights'}
              >
                <ListVideo size={18} aria-hidden />
                見どころ
              </Link>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
