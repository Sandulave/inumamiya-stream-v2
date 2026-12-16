'use client';

import Script from 'next/script';
import { useEffect, useId, useRef, useState } from 'react';
import TwitchPlayerFrame, { formatTwitchTime } from './TwitchPlayerFrame';

type Player = {
  seek: (seconds: number) => void;
  play: () => void;
  isPaused: () => boolean;
  getCurrentTime?: () => number;
  addEventListener: (event: string, callback: () => void) => void;
  removeEventListener: (event: string, callback: () => void) => void;
};

type TwitchSDK = {
  Player: {
    new (id: string, options: Record<string, unknown>): Player;
    READY: string;
    PLAYING: string;
    PLAYBACK_BLOCKED: string;
  };
};

export default function TwitchVodPlayer({
  id,
  parentHost,
  startSeconds,
  playbackRequestId,
  onTime,
  onProblem,
}: {
  id: string;
  parentHost: string;
  startSeconds: number;
  playbackRequestId: number;
  onTime?: (seconds: number, playing: boolean) => void;
  onProblem: (blocked: boolean) => void;
}) {
  const elementId = useId();
  const timeRef = useRef(onTime);
  useEffect(() => {
    timeRef.current = onTime;
  }, [onTime]);
  const containerRef = useRef<HTMLDivElement>(null);
  const requestPlaybackRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef({ startSeconds, playbackRequestId });
  const [sdkReady, setSdkReady] = useState(false);
  const [sdkFailed, setSdkFailed] = useState(false);
  const progression = useRef({ previous: -1, advanced: false });

  // Keep the latest request even if the user clicks before Twitch is ready.
  useEffect(() => {
    pendingRef.current = { startSeconds, playbackRequestId };
    progression.current = { previous: -1, advanced: false };
    requestPlaybackRef.current?.();
    if (!playbackRequestId) return;
    const timer = window.setTimeout(() => {
      if (!progression.current.advanced) onProblem(true);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [startSeconds, playbackRequestId, onProblem]);

  useEffect(() => {
    if (sdkFailed) {
      onProblem(true);
      return;
    }
    if (!sdkReady) {
      const timeout = window.setTimeout(() => setSdkFailed(true), 12000);
      return () => window.clearTimeout(timeout);
    }
    const twitch = (window as Window & { Twitch?: TwitchSDK }).Twitch;
    const container = containerRef.current;
    if (!container) return;
    if (!twitch?.Player) {
      const timer = window.setTimeout(() => setSdkFailed(true), 0);
      return () => window.clearTimeout(timer);
    }

    let player: Player;
    try {
      player = new twitch.Player(elementId, {
        video: `v${id}`,
        parent: [parentHost],
        width: '100%',
        height: '100%',
        autoplay: false,
        time: formatTwitchTime(pendingRef.current.startSeconds),
      });
    } catch {
      const timer = window.setTimeout(() => setSdkFailed(true), 0);
      return () => window.clearTimeout(timer);
    }
    let ready = false;
    let hasStartedPlayback = false;
    let seekOnPlayback: number | null = null;
    let initialCheck: number | undefined;

    function requestPlayback() {
      if (!ready) return;
      const request = pendingRef.current;
      try {
        if (!hasStartedPlayback || seekOnPlayback !== null || player.isPaused()) {
          // READY only means commands are accepted. A paused mobile player may
          // update its displayed time while loading/resuming the previous video.
          // Wait for real playback before applying the most recent target.
          seekOnPlayback = request.startSeconds;
          if (request.playbackRequestId > 0) {
            player.play();
          }
        } else {
          seekOnPlayback = null;
          player.seek(request.startSeconds);
        }
      } catch {
        onProblem(true);
      }
    }
    requestPlaybackRef.current = requestPlayback;
    const iframe = container.querySelector('iframe');
    if (iframe) iframe.title = 'Twitchアーカイブプレイヤー';

    const report = () => {
      if (
        !ready ||
        !hasStartedPlayback ||
        document.visibilityState === 'hidden' ||
        !player.getCurrentTime
      )
        return;
      try {
        const seconds = player.getCurrentTime();
        if (!Number.isFinite(seconds) || seconds < 0) return;
        const playing = !player.isPaused();
        const progress = progression.current;
        const step = seconds - progress.previous;
        const target = pendingRef.current.startSeconds;
        // PLAYING can also be sent while buffering or before an ignored seek.
        // Do not dismiss the recovery link until the clock actually advances.
        if (
          !progress.advanced &&
          playing &&
          progress.previous >= 0 &&
          step > 0 &&
          step <= 3 &&
          seconds >= target - 4 &&
          seconds <= target + 18
        ) {
          progress.advanced = true;
          onProblem(false);
        }
        progress.previous = playing ? seconds : -1;
        timeRef.current?.(seconds, playing);
      } catch {
        /* A transient player error need not interrupt playback. */
      }
    };
    const interval = window.setInterval(report, 800);
    document.addEventListener('visibilitychange', report);
    function onReady() {
      ready = true;
      // The constructor's `time` already initializes shared-link playback.
      // Only defer an explicit page action: queuing the initial position here
      // would overwrite a native Twitch seek when the user first presses play.
      if (pendingRef.current.playbackRequestId > 0) requestPlayback();
    }
    function onPlaying() {
      const request = pendingRef.current;
      // A visitor can open a timestamped link and use Twitch's own play
      // button. Never autoplay or override a native seek on that path.
      if (
        !request.playbackRequestId &&
        request.startSeconds > 0 &&
        !progression.current.advanced &&
        initialCheck === undefined
      ) {
        initialCheck = window.setTimeout(() => {
          initialCheck = undefined;
          if (pendingRef.current !== request || progression.current.advanced) return;
          try {
            if (!player.isPaused()) onProblem(true);
          } catch {
            onProblem(true);
          }
        }, 8000);
      }
      hasStartedPlayback = true;
      if (seekOnPlayback !== null) {
        const target = seekOnPlayback;
        // Clear before seeking: seeking may itself emit another PLAYING event.
        seekOnPlayback = null;
        try {
          player.seek(target);
        } catch {
          onProblem(true);
        }
      }
    }
    function onPlaybackBlocked() {
      progression.current = { previous: -1, advanced: false };
      onProblem(true);
    }
    player.addEventListener(twitch.Player.READY, onReady);
    player.addEventListener(twitch.Player.PLAYING, onPlaying);
    player.addEventListener(twitch.Player.PLAYBACK_BLOCKED, onPlaybackBlocked);
    return () => {
      document.removeEventListener('visibilitychange', report);
      window.clearInterval(interval);
      window.clearTimeout(initialCheck);
      player.removeEventListener(twitch.Player.READY, onReady);
      player.removeEventListener(twitch.Player.PLAYING, onPlaying);
      player.removeEventListener(twitch.Player.PLAYBACK_BLOCKED, onPlaybackBlocked);
      requestPlaybackRef.current = null;
      container.replaceChildren();
    };
  }, [sdkReady, sdkFailed, elementId, id, parentHost, onProblem]);

  return (
    <>
      <Script
        src="https://player.twitch.tv/js/embed/v1.js"
        onReady={() => setSdkReady(true)}
        onError={() => setSdkFailed(true)}
      />
      {sdkFailed ? (
        <TwitchPlayerFrame
          key={playbackRequestId}
          type="vod"
          id={id}
          parentHost={parentHost}
          startSeconds={startSeconds}
          autoplay={playbackRequestId > 0}
          title="Twitchアーカイブプレイヤー"
        />
      ) : (
        <div id={elementId} ref={containerRef} className="twitchVodPlayer" />
      )}
    </>
  );
}
