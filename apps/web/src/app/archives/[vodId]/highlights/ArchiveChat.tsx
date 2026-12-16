'use client';

import { AudioLines, Crosshair, MessagesSquare, Play, Radio } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { HighlightMoment } from '../../../highlights/types';
import { archiveTurns, clockTime, playbackStart } from '../../../highlights/presentation';
import type { PlaybackClock } from '../playback';
import styles from '../archive.module.css';

function reactions(moments: HighlightMoment[]) {
  return moments
    .flatMap((m) => {
      const turns = archiveTurns(m);
      return turns.map((e, i) => ({
        ...e,
        start: playbackStart(m),
        end: m.endSeconds ?? m.timestampSeconds + 8,
        title: i === 0 ? m.title : null,
        key: m.timestampSeconds + '-' + i,
      }));
    })
    .sort((a, b) => a.seconds - b.seconds);
}

type Log = ReturnType<typeof reactions>;

function atTime(log: Log, t: number | null) {
  if (t == null) return -1;
  // Keep the last entry in view only within its own scene.
  let left = 0,
    right = log.length;
  while (left < right) {
    const index = (left + right) >>> 1;
    if (log[index].seconds <= t) left = index + 1;
    else right = index;
  }
  const last = log[left - 1];
  if (last && t < last.end) return left - 1;
  // During the lead-in, bring the upcoming group into view without
  // highlighting a response that has not happened yet.
  return left < log.length && log[left].start <= t ? -left - 2 : -1;
}

function ArchiveLog({
  log,
  clock,
  visible,
  onSeek,
}: {
  log: Log;
  clock: PlaybackClock;
  visible: boolean;
  onSeek: (n: number) => void;
}) {
  const box = useRef<HTMLOListElement>(null);
  const [follow, setFollow] = useState(true);
  const opened = useRef(false);
  const active = useSyncExternalStore(
    clock.listen,
    () => (visible ? atTime(log, clock.read()) : -1),
    () => -1,
  );
  useLayoutEffect(() => {
    const list = box.current;
    if (!list || !visible || !follow || list.querySelector(':focus-visible')) return;
    // On a very short screen the first few speech cues could otherwise
    // push every chat entry below the fold. Expose one reply on first open.
    if (!opened.current) {
      opened.current = true;
      if (active === -1) {
        const reply = list.querySelector('li[data-type="chat"] button');
        if (reply)
          list.scrollTop += Math.max(
            0,
            reply.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom,
          );
      }
    }
    // Scroll this pane only. Never move the player, document or tab focus.
    if (active <= -2) {
      const upcoming = list.children[-active - 2];
      if (upcoming)
        list.scrollTop += upcoming.getBoundingClientRect().top - list.getBoundingClientRect().top;
      return;
    }
    const button = list.querySelector<HTMLElement>('[aria-current="time"]');
    if (!button) return;
    const delta = button.getBoundingClientRect().bottom - list.getBoundingClientRect().top;
    if (delta < 50 || delta > list.clientHeight - 28) {
      const center = Math.max(button.offsetHeight, list.clientHeight * 0.58);
      list.scrollTop += delta - center;
    }
  }, [active, follow, visible]);
  return (
    <div className={styles.history} hidden={!visible}>
      <div className={styles.logIntro}>
        <p>当時の声とチャットの要約です。聞き違いや読み上げを含むことがあります。</p>
        <button
          type="button"
          aria-pressed={follow}
          aria-label="自動送り　再生位置に合わせてスクロール"
          title="再生位置に合わせてスクロール"
          onClick={() => setFollow(!follow)}
        >
          <Crosshair size={16} aria-hidden />
          自動送り
        </button>
      </div>
      <ol
        className={styles.turns}
        ref={box}
        aria-label="声とチャットの流れ"
        onWheel={() => setFollow(false)}
        onTouchMove={() => setFollow(false)}
        onKeyDown={(e) => {
          if (['PageDown', 'PageUp', 'End', 'Home', 'ArrowUp', 'ArrowDown'].includes(e.key))
            setFollow(false);
        }}
      >
        {log.map((turn, i) => (
          <li key={turn.key} data-type={turn.source}>
            {turn.title ? <h2>{turn.title}</h2> : null}
            <button
              type="button"
              aria-current={i === active ? 'time' : undefined}
              onClick={() => onSeek(Math.floor(turn.seconds))}
              aria-label={
                clockTime(turn.seconds) +
                ' ' +
                (turn.source === 'chat' ? 'チャット' : '声') +
                '・' +
                turn.label +
                'から再生'
              }
            >
              <span>{clockTime(turn.seconds)}</span>
              {turn.source === 'chat' ? (
                <MessagesSquare size={16} aria-hidden />
              ) : (
                <AudioLines size={16} aria-hidden />
              )}
              <strong>{turn.label}</strong>
              <Play size={13} fill="currentColor" aria-hidden />
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export default function ArchiveChat({
  clock,
  visible,
  moments,
  parentHost,
  onSeek,
}: {
  clock: PlaybackClock;
  visible: boolean;
  moments: HighlightMoment[];
  parentHost: string;
  onSeek: (time: number) => void;
}) {
  const log = useMemo(() => reactions(moments), [moments]);
  const [mode, setMode] = useState<'archive' | 'current'>('archive');
  const current = mode === 'current';
  const [requested, setRequested] = useState(false);
  return (
    <aside data-chat-area="" aria-label="チャット" className={styles.channel} hidden={!visible}>
      <div className={styles.chatSwitch} role="group" aria-label="チャットの表示">
        <button type="button" aria-pressed={!current} onClick={() => setMode('archive')}>
          <MessagesSquare size={16} aria-hidden />
          当時の反応
        </button>
        <button
          type="button"
          data-usage="currentChat" aria-pressed={current}
          onClick={() => {
            setRequested(true);
            setMode('current');
          }}
        >
          <Radio size={16} aria-hidden />
          現在のチャット
        </button>
      </div>
      {log.length ? (
        <ArchiveLog clock={clock} log={log} visible={!current && visible} onSeek={onSeek} />
      ) : (
        <div className={styles.emptyLog} hidden={current}>
          <p>この配信では、チャットの内容を確認できる見どころがありません。</p>
          <p>現在のチャットを開くと、いまのチャンネルの書き込みが表示されます。</p>
        </div>
      )}
      {requested ? (
        <div
          className={styles.liveLog}
          role="region"
          aria-label="現在のチャットと投稿先の案内"
          tabIndex={0}
          hidden={!current}
        >
          <p>いまのチャンネルのチャットです。ここでの投稿は現在のチャットに表示されます。</p>
          <iframe
            src={'https://www.twitch.tv/embed/inumamiya/chat?parent=' + encodeURIComponent(parentHost)}
            referrerPolicy="origin"
            title="Twitch チャンネルチャット"
          />
        </div>
      ) : null}
    </aside>
  );
}
