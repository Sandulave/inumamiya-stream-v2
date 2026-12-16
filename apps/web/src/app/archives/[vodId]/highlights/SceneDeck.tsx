'use client';
import { useSyncExternalStore } from 'react';
import { sceneAttributes } from '@/lib/audience';

import { ArrowRight, AudioLines, SkipBack, SkipForward, Play } from 'lucide-react';
import { clockTime, playbackStart } from '../../../highlights/presentation';
import type { HighlightMoment } from '../../../highlights/types';
import { usePlayhead, type PlaybackClock } from '../playback';
import styles from '../archive.module.css';

export default function SceneDeck({
  clock,
  moments,
  selected,
  playing,
  onSelect,
  jump,
}: {
  clock: PlaybackClock;
  moments: HighlightMoment[];
  playing: HighlightMoment | null;
  selected?: HighlightMoment;
  onSelect: (m: HighlightMoment) => void;
  jump: (id: string) => void;
}) {
  const time = usePlayhead(clock);
  const running = useSyncExternalStore(clock.listen, clock.isPlaying, () => false);
  const current = playing ?? selected;
  const from = current ? playbackStart(current) : 0;
  const end = current?.endSeconds ?? (current?.timestampSeconds ?? 0) + 8;
  // The end of a selection never stops or advances the player. Keep the
  // live clock and distinguish it from the saved point of entry.
  const beyond = !playing && time != null && current?.endSeconds != null && time >= current.endSeconds;
  // Limit subtitles to the turn that has actually begun. Never announce
  // unrelated neighboring scenes or expose an upcoming reaction on pause.
  const turn =
    playing && time != null
      ? playing.story?.evidence
          .filter((e) => e.label && e.seconds <= time && e.seconds > time - 5)
          .at(-1)
      : undefined;
  const index = current ? moments.indexOf(current) : -1;
  const previous = index > 0 ? moments[index - 1] : undefined;
  const next = moments[index + 1];
  if (!current && !moments.length) return null;
  return (
    <div
      className={`selectedMomentSummary ${styles.selected}`}
      data-playing={!!playing}
      data-beyond={beyond}
    >
      {current ? (
        <>
          <span className="selectedMomentBadge">
            {beyond ? (
              <>
                {running ? '本編再生中' : '再生位置'}
                <time>{clockTime(time)}</time>
              </>
            ) : (
              <>
                {playing ? <AudioLines aria-hidden size={15} /> : null}
                {playing ? '再生中' : '選択中'}
              </>
            )}
          </span>
          <button
            className={styles.deckLabel}
            disabled={index < 0}
            type="button"
            onClick={() => jump(playing ? 'playing-moment' : 'selected-moment')}
            aria-label={(playing ? '再生中' : '選択中') + 'の見どころの詳細へ'}
          >
            <span className={styles.deckTitle}>
              <span>{current.title ?? current.timestamp}</span>
              {beyond ? <b className={styles.caption}>選択中の見どころ</b> : null}
              {turn ? (
                <b className={styles.caption}>
                  {turn.source === 'chat' ? '当時のチャット' : '声'}　{turn.label}
                </b>
              ) : null}
            </span>
            {!beyond ? (
              <small>{playing && time != null ? clockTime(time) : clockTime(from) + 'から'}</small>
            ) : null}
          </button>
          <button
            type="button"
            data-usage="previous"
            aria-label="前の見どころを再生"
            title={previous?.title ?? '前の見どころ'}
            disabled={!previous}
            className={styles.step}
            onClick={() => previous && onSelect(previous)}
          >
            <SkipBack size={18} fill="currentColor" aria-hidden />
          </button>
          <button
            type="button"
            data-usage="next"
            aria-label="次の見どころを再生"
            title={next?.title ?? '次の見どころ'}
            disabled={!next}
            className={styles.step}
            onClick={() => next && onSelect(next)}
          >
            <SkipForward size={18} fill="currentColor" aria-hidden />
          </button>
          {playing && time != null && end > from ? (
            <span
              aria-hidden
              className={styles.progress}
              style={{ width: Math.min(100, Math.max(0, ((time - from) / (end - from)) * 100)) + '%' }}
            />
          ) : null}
        </>
      ) : (
        <>
          <button
            type="button"
            className={styles.first}
            {...sceneAttributes(moments[0], 1, 'deck')}
            onClick={() => onSelect(moments[0])}
            aria-label={'最初の見どころから再生 ' + (moments[0].title ?? moments[0].timestamp)}
          >
            <Play size={15} aria-hidden fill="currentColor" />
            <small className={styles.fromList}>{moments[0].timestamp}</small>
            <span>{moments[0].title ?? moments[0].timestamp}</span>
            <ArrowRight size={17} aria-hidden />
          </button>
        </>
      )}
    </div>
  );
}
