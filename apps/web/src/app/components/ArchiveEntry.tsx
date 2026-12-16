'use client';

import Image from 'next/image';
import Link from 'next/link';
import { Bookmark, Check, ListVideo, Play } from 'lucide-react';
import { useState } from 'react';
import { useMarks } from '../archives/[vodId]/playback';
import { clockTime } from '../highlights/presentation';
import type { TwitchVideo } from './TabPanel';
import styles from './archive-list.module.css';

type Props = {
  video: TwitchVideo;
  date: string;
  selected: boolean;
  onSelect?: (id: string, title: string, poster?: string) => void;
};

function duration(value: string) {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match || !value) return '';
  const s = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  return Number.isSafeInteger(s) ? clockTime(s).replace(/^00:/, '') : '';
}

export default function ArchiveEntry({ video, date, selected, onSelect }: Props) {
  const [missing, setMissing] = useState('');
  const { saved, watched } = useMarks(video.id);
  const highlightsHref = '/archives/' + encodeURIComponent(video.id) + '?view=highlights';
  const image =
    video.thumbnail_url?.replace(/%?\{width\}/g, '640').replace(/%?\{height\}/g, '360') || '';
  const display = duration(video.duration);
  const play = () => onSelect?.(video.id, video.title, image);
  const dateText = date.split(' ')[0];
  return (
    <article
      className={styles.entry}
      data-selected={selected}
      aria-current={selected ? 'true' : undefined}
    >
      <button
        type="button"
        className={styles.preview}
        aria-label={video.title + ' を見る'}
        disabled={!onSelect}
        onClick={play}
      >
        {image && image !== missing ? (
          <Image
            src={image}
            unoptimized={image.startsWith('/highlights/')}
            alt=""
            fill
            sizes="(max-width: 520px) 37vw, (max-width: 1150px) 30vw, 310px"
            style={{ objectFit: 'cover' }}
            onError={() => setMissing(image)}
          />
        ) : (
          <span className={styles.dateArt} aria-hidden>
            <strong>{dateText.replaceAll('/', '.')}</strong>
          </span>
        )}
        {display ? <span className={styles.duration}>{display}</span> : null}
        {selected ? <span className={styles.selected}>選択中</span> : null}
      </button>
      <div className={styles.copy}>
        <button
          type="button"
          title={video.title}
          className={styles.title}
          onClick={play}
          disabled={!onSelect}
        >
          {video.title}
        </button>
        <p className={styles.meta}>
          <time dateTime={video.published_at}>{date}</time>
          {video.view_count > 0 ? <span>{video.view_count.toLocaleString('ja-JP')} 回</span> : null}
        </p>
        {saved.length || watched.length ? (
          <div className={styles.marks}>
            {saved.length ? (
              <Link
                prefetch={false}
                href={highlightsHref + '&saved=1'}
                aria-label={'保存済みの見どころ ' + saved.length + '件を開く'}
              >
                <Bookmark fill="currentColor" size={14} aria-hidden />
                保存済み {saved.length}
              </Link>
            ) : null}
            {watched.length ? (
              <span>
                <Check size={15} aria-hidden />
                視聴済み {watched.length}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={styles.actions}>
        <button type="button" disabled={!onSelect} className="archiveWatchLink" onClick={play}>
          <Play size={14} aria-hidden fill="currentColor" />
          {selected ? '視聴に戻る' : '見る'}
        </button>
        <Link prefetch={false} className="archiveHighlightLink" href={highlightsHref}>
          <ListVideo size={18} aria-hidden />
          見どころ
        </Link>
      </div>
    </article>
  );
}
