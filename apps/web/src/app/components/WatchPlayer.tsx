'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RotateCcwSquare } from 'lucide-react';
import TwitchPlayerFrame from './TwitchPlayerFrame';

export type Selection =
  | { type: 'live'; id: string; autoplay: boolean }
  | { type: 'vod' | 'clip'; id: string; title: string };

export function twitchUrl({ type, id }: Selection) {
  const slug = encodeURIComponent(id);
  if (type === 'clip') return `https://clips.twitch.tv/${slug}`;
  if (type === 'vod') return `https://www.twitch.tv/videos/${slug}`;
  return `https://www.twitch.tv/${slug}`;
}

type Props = {
  selection: Selection;
  title: string;
  parentHost: string;
  revision: number;
};

export default function WatchPlayer({ selection, title, parentHost, revision }: Props) {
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
        <p className="playerPending" role="status">プレイヤーを準備中…</p>
      ) : fits ? (
        <TwitchPlayerFrame
          key={revision}
          type={selection.type}
          id={selection.id}
          parentHost={parentHost}
          autoplay={selection.type === 'live' && selection.autoplay}
          title={`Twitch プレイヤー　${title}`}
        />
      ) : (
        <div className="rotatePrompt">
          <div>
            <strong>{title}</strong>
            <p><RotateCcwSquare aria-hidden="true" size={18} /> 横向きにするとこのページで視聴できます</p>
          </div>
          <a href={twitchUrl(selection)} target="_blank" rel="noopener noreferrer">
            Twitchで見る <ArrowUpRight aria-hidden="true" size={18} />
          </a>
        </div>
      )}
    </div>
  );
}
