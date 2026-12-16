'use client';

import { useEffect, useId, useRef, useState, type ComponentProps } from 'react';
import Script from 'next/script';
import { LiveMeter, type LiveStats } from '@/lib/playback-meter';
import { liveView, optedIn, recordEvent, resetPlayer, sampleVod } from '@/lib/audience';
import TwitchPlayerFrame from './TwitchPlayerFrame';

type Instance = {
  addEventListener(name: string, fn: () => void): void;
  removeEventListener(name: string, fn: () => void): void;
  getCurrentTime(): number;
  isPaused(): boolean;
  getPlaybackStats?(): LiveStats;
};
type SDK = {
  Player: {
    new (id: string, options: Record<string, unknown>): Instance;
    PLAYING: string;
    PAUSE: string;
    ENDED: string;
    OFFLINE: string;
    PLAYBACK_BLOCKED: string;
    PLAY: string;
  };
};
type Props = ComponentProps<typeof TwitchPlayerFrame> & { startedAt?: number; onAir: boolean };

// WatchPlayer only mounts a player once the reserved box fits. Enabling or
// disabling measurement must never tear down the iframe during playback.
export default function ChannelPlayer({ onAir, startedAt, ...frame }: Props) {
  const [sdk] = useState(() => frame.type !== 'clip' && optedIn());
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const el = useId();
  const { type, id, title, parentHost, autoplay = false } = frame;
  const status = useRef({ startedAt, onAir });
  useEffect(() => {
    status.current = { startedAt, onAir };
  }, [startedAt, onAir]);
  const caption = useRef(title);
  useEffect(() => {
    caption.current = title;
    const iframe = host.current?.querySelector('iframe');
    if (iframe && title) iframe.title = title;
  }, [title]);
  useEffect(() => {
    if (!sdk || failed) return;
    const fallback = () => setFailed(true);
    if (!ready) {
      const timeout = window.setTimeout(fallback, 7500);
      return () => clearTimeout(timeout);
    }
    const root = host.current;
    const twitch = (window as Window & { Twitch?: SDK }).Twitch;
    if (!root || !twitch?.Player) {
      const timeout = window.setTimeout(fallback, 0);
      return () => clearTimeout(timeout);
    }
    let instance: Instance;
    try {
      instance = new twitch.Player(el, {
        parent: [parentHost],
        autoplay,
        width: '100%',
        height: '100%',
        ...(type === 'live' ? { channel: id } : { video: 'v' + id }),
      });
      const iframe = root.querySelector('iframe');
      if (iframe) iframe.title = caption.current ?? 'Twitch プレイヤー';
    } catch {
      const timeout = window.setTimeout(fallback, 0);
      return () => clearTimeout(timeout);
    }
    const meter = new LiveMeter(recordEvent);
    let active = false;
    const playing = () => {
      active = true;
      meter.playing();
    };
    const paused = () => {
      active = false;
      meter.paused();
      if (type === 'vod') sampleVod(id, 0, false);
    };
    const hidden = () => {
      meter.interrupt();
      if (type === 'vod') sampleVod(id, 0, false);
    };
    const events: [string, () => void][] = [
      [twitch.Player.PLAYING, playing],
      [twitch.Player.PAUSE, paused],
      [twitch.Player.ENDED, paused],
      [twitch.Player.OFFLINE, paused],
      [twitch.Player.PLAYBACK_BLOCKED, paused],
      [twitch.Player.PLAY, paused],
    ];
    try {
      for (const [name, cb] of events) if (name) instance.addEventListener(name, cb);
    } catch {
      /* Retain the player. */
    }
    document.addEventListener('visibilitychange', hidden);
    const timer = window.setInterval(() => {
      if (!active || document.hidden || !optedIn()) return;
      try {
        if (instance.isPaused()) {
          hidden();
          return;
        }
        if (type === 'vod') {
          sampleVod(id, instance.getCurrentTime(), true);
          return;
        }
        const { onAir, startedAt } = status.current;
        if (!onAir) {
          meter.interrupt();
          return;
        }
        const elapsed = startedAt ? Date.now() - startedAt : -1;
        const slot = elapsed >= 0 ? Math.min(96, Math.floor(elapsed / 1800000)) : -1;
        const view = liveView();
        if (view) meter.observe(performance.now(), instance.getPlaybackStats?.(), slot, view);
        else meter.interrupt();
      } catch {
        hidden();
      }
    }, 1000);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', hidden);
      try {
        for (const [name, cb] of events) if (name) instance.removeEventListener(name, cb);
      } catch {
        /* Unmounted */
      }
      root.replaceChildren();
      resetPlayer();
    };
  }, [sdk, failed, ready, el, id, type, parentHost, autoplay]);
  if (!sdk || failed) return <TwitchPlayerFrame {...frame} />;
  return (
    <>
      <Script
        src="https://player.twitch.tv/js/embed/v1.js"
        onReady={() => setReady(true)}
        onError={() => setFailed(true)}
      />
      <div id={el} ref={host} style={{ width: '100%', height: '100%' }} />
      {!ready ? (
        <span className="playerPending" role="status">
          プレイヤーを準備中…
        </span>
      ) : null}
    </>
  );
}
