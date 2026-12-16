'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { HighlightMoment } from '../../highlights/types';
import { sampleVod } from '@/lib/audience';
import { playbackStart } from '../../highlights/presentation';

export type PlaybackClock = ReturnType<typeof createPlaybackClock>;

export function createPlaybackClock() {
  const listeners = new Set<() => void>();
  let time: number | null = null;
  let playing = false;
  return {
    read: () => time,
    isPlaying: () => playing,
    listen: (callback: () => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    update: (value: number, active = false) => {
      if (!Number.isFinite(value) || value < 0 || (time === Math.floor(value) && active === playing))
        return;
      playing = active;
      time = Math.floor(value);
      listeners.forEach((fn) => fn());
    },
  };
}
export function usePlayhead(clock: PlaybackClock) {
  return useSyncExternalStore(clock.listen, clock.read, () => null);
}

// Return a stable row so the whole list only renders on a scene change.
export function usePlayingMoment(clock: PlaybackClock, all: HighlightMoment[]) {
  return useSyncExternalStore(
    clock.listen,
    () => {
      const time = clock.read();
      if (time == null || !clock.isPlaying()) return null;
      let active: HighlightMoment | null = null;
      for (const m of all) {
        if (time < playbackStart(m) || time >= (m.endSeconds ?? m.timestampSeconds + 8)) continue;
        if (!active || Math.abs(time - m.timestampSeconds) < Math.abs(time - active.timestampSeconds))
          active = m;
      }
      return active;
    },
    () => null,
  );
}

type Flags = { saved: number[]; watched: number[] };
const empty = (): Flags => ({ saved: [], watched: [] });
const cache = new Map<string, Flags>();
const ephemeral = new Set<string>();
const change = 'archive-local-marks';
const key = (id: string) => 'inumamiya.archive.v2.' + id;

function read(id: string, fresh = false) {
  const prior = cache.get(id);
  if (prior && (!fresh || ephemeral.has(id))) return prior;
  const result = empty();
  try {
    const value = JSON.parse(localStorage.getItem(key(id)) ?? '{}') as Partial<Flags>;
    for (const k of ['saved', 'watched'] as const) {
      if (Array.isArray(value?.[k])) result[k] = value[k]!.filter((n) => Number.isFinite(n) && n >= 0);
    }
  } catch {
    if (prior) return prior;
  }
  if (
    prior &&
    (['watched', 'saved'] as const).every(
      (k) => result[k].length === prior[k].length && result[k].every((n, i) => prior[k][i] === n),
    )
  )
    return prior;
  cache.set(id, result);
  return result;
}
function notify(id: string, next: Flags) {
  cache.set(id, next);
  try {
    localStorage.setItem(key(id), JSON.stringify(next));
    ephemeral.delete(id);
  } catch {
    ephemeral.add(id);
  }
  window.dispatchEvent(new CustomEvent(change, { detail: id }));
}
function subscribe(id: string, callback: () => void) {
  // Changes from another tab may have arrived while the archive tab
  // was showing only the player and had no active subscriber.
  read(id, true);
  const onStorage = (e: StorageEvent) => {
    if (e.key === key(id) || e.key === null) {
      if (!ephemeral.has(id)) cache.delete(id);
      callback();
    }
  };
  const onChange = (e: Event) => {
    if ((e as CustomEvent).detail === id) callback();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(change, onChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(change, onChange);
  };
}
const server = empty();
export function useMarks(id: string) {
  const flags = useSyncExternalStore(
    useCallback((callback: () => void) => subscribe(id, callback), [id]),
    () => read(id),
    () => server,
  );
  return {
    ...flags,
    temporary: ephemeral.has(id),
    toggle: (at: number) => {
      const { saved, watched } = read(id, true);
      notify(id, {
        saved: saved.includes(at) ? saved.filter((s) => s !== at) : [...saved, at],
        watched,
      });
    },
  };
}

// A link or a blocked play attempt is not a view. Require actual forward
// playback in the scene, with no time jump between the observed samples.
export function trackPlayback(id: string, clock: PlaybackClock, moments: HighlightMoment[]) {
  let previous = -1;
  return (seconds: number, playing: boolean) => {
    clock.update(seconds, playing);
    sampleVod(id, seconds, playing, moments);
    const valid = previous >= 0 && seconds > previous && seconds - previous <= 2.5;
    previous = playing ? seconds : -1;
    if (!playing || !valid) return;
    // Legacy files may overlap. A recommendation sort must not cause a
    // more distant scene to receive credit for watching this one.
    let hit: HighlightMoment | undefined;
    for (const m of moments) {
      if (
        seconds < Math.max(playbackStart(m), m.timestampSeconds - 1) ||
        seconds >= (m.endSeconds ?? m.timestampSeconds + 8)
      )
        continue;
      if (!hit || Math.abs(seconds - m.timestampSeconds) < Math.abs(seconds - hit.timestampSeconds))
        hit = m;
    }
    if (!hit) return;
    const data = read(id, true);
    if (!data.watched.includes(hit.timestampSeconds))
      notify(id, { ...data, watched: [...data.watched, hit.timestampSeconds] });
  };
}
