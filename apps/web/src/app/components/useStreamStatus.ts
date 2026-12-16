'use client';

import { useEffect, useRef, useState } from 'react';
import type { StreamStatus } from '@/lib/stream-status';

const POLL_MS = 90_000;
const MIN_GAP_MS = 5_000;

export function useStreamStatus(initial: StreamStatus | null) {
  const [status, setStatus] = useState(initial);
  const [offline, setOffline] = useState(false);
  const [stale, setStale] = useState(initial === null);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let due = Date.now() + POLL_MS;
    let lastAttempt = -Infinity;
    let retryOnReturn = initial === null;
    let timer: number;
    let request: AbortController | null = null;

    function schedule() {
      window.clearTimeout(timer);
      if (document.hidden || !navigator.onLine || request) return;
      const next = Math.max(due, lastAttempt + MIN_GAP_MS);
      timer = window.setTimeout(poll, Math.max(0, next - Date.now()));
    }

    async function poll() {
      if (document.hidden || !navigator.onLine) return;
      const current = new AbortController();
      request = current;
      lastAttempt = Date.now();
      const timeout = window.setTimeout(() => current.abort(), 10_000);
      try {
        const response = await fetch('/api/twitch/stream', {
          signal: current.signal,
          cache: 'no-store',
        });
        if (!response.ok) throw new Error('Stream status unavailable');
        const next: StreamStatus = await response.json();
        if (
          typeof next?.isLive !== 'boolean' ||
          typeof next.title !== 'string' ||
          typeof next.game !== 'string'
        ) {
          throw new Error('Invalid stream status');
        }
        if (request !== current) return;
        retryOnReturn = false;
        setStatus((previous) =>
          previous?.isLive === next.isLive &&
          previous.title === next.title &&
          previous.game === next.game &&
          previous.poster === next.poster &&
          previous.startedAt === next.startedAt
            ? previous
            : next,
        );
        setStale(false);
      } catch {
        if (request === current) {
          retryOnReturn = true;
          setStale(true);
        }
      } finally {
        window.clearTimeout(timeout);
        if (request === current) {
          request = null;
          due = Date.now() + POLL_MS;
          schedule();
        }
      }
    }

    function stop() {
      window.clearTimeout(timer);
      request?.abort();
      request = null;
    }

    function sync() {
      setOffline(!navigator.onLine);
      if (!navigator.onLine || (document.hidden && retryOnReturn)) due = 0;
      if (document.hidden || !navigator.onLine) stop();
      else schedule();
    }

    refresh.current = () => {
      due = 0;
      schedule();
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    window.addEventListener('pageshow', sync);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
      window.removeEventListener('pageshow', sync);
    };
  }, [initial]);

  return { status, offline, stale, refresh: () => refresh.current() };
}
