'use client';
import {
  DAY,
  MAX_EVENTS,
  type AudienceBatch,
  type AudienceEvent,
  type Feature,
  type Origin,
  type Page,
  type SceneKey,
  type Source,
  type Sort,
} from '@audience/audience-contract';
import { PlaybackMeter } from './playback-meter';
import type { HighlightMoment } from '@/app/highlights/types';
import { playbackStart } from '@/app/highlights/presentation';

const pref = 'inumamiya.usage.v1';
const visitKey = pref + '.tab';
const pauseKey = pref + '.paused';
const refresh = 'portal:usage-preference';
const idle = 30 * 60000;
type Tab = { id: string; until: number; page: Page };
type State = {
  data: Omit<AudienceBatch, 'events'>;
  queue: AudienceEvent[];
  shown: Set<string>;
  until: number;
  meter?: PlaybackMeter;
  serial: number;
  media?: string;
  alarm?: number;
  observe?: () => void;
  stopped?: boolean;
  entryLink: boolean;
};
let current: State | undefined;
let path = '';
let blockedUntil = 0;

function localLab() {
  return location.hostname === '127.0.0.1' && document.querySelector('[data-audience-lab]') !== null;
}
export function privateMode() {
  return (
    navigator.doNotTrack === '1' ||
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true
  );
}
export function choiceSaved() {
  try {
    return Number(localStorage.getItem(pref)) > Date.now();
  } catch {
    return false;
  }
}
export function optedIn() {
  try {
    return (
      document.body?.dataset.audienceEnabled === 'on' &&
      !privateMode() &&
      !paused() &&
      (!navigator.webdriver || localLab()) &&
      typeof crypto.randomUUID === 'function' &&
      choiceSaved()
    );
  } catch {
    return false;
  }
}
export function preferenceChanges(notify: () => void) {
  window.addEventListener(refresh, notify);
  function stored(e: StorageEvent) {
    if (e.key === pref || e.key === null) notify();
  }
  window.addEventListener('storage', stored);
  return () => {
    window.removeEventListener(refresh, notify);
    window.removeEventListener('storage', stored);
  };
}
// A lost connection or blocked Storage API must never re-start delivery
// when a user turns measurement off. No identity in the per-tab fallback.
let blockedHere = false;
function pauseTab(blocked: boolean) {
  blockedHere = blocked;
  try {
    if (blocked) sessionStorage.setItem(pauseKey, '1');
    else sessionStorage.removeItem(pauseKey);
  } catch {
    // The in-memory stop still applies to this page.
  }
}
function paused() {
  if (blockedHere) return true;
  try {
    return sessionStorage.getItem(pauseKey) === '1';
  } catch {
    return false;
  }
}
function clearLocal() {
  let removed = true;
  try {
    localStorage.removeItem(pref);
  } catch {
    // A browser policy can refuse removal but allow replacing a value.
    try {
      localStorage.setItem(pref, '0');
    } catch {
      removed = false;
    }
  }
  pauseTab(!removed);
  try {
    sessionStorage.removeItem(visitKey);
  } catch {
    /* Storage blocked */
  }
  if (current) stop(current, false);
  window.dispatchEvent(new Event(refresh));
  return removed;
}
async function sendPreference(on: boolean) {
  return fetch('/api/analytics/preference', {
    method: 'POST',
    referrerPolicy: 'strict-origin',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(on),
    cache: 'no-store',
    keepalive: !on,
    signal: AbortSignal.timeout(5000),
  });
}
export async function setPreference(on: boolean) {
  if (!on) {
    const removed = clearLocal();
    try {
      return (await sendPreference(false)).ok && removed;
    } catch {
      return false;
    }
  }
  if (privateMode() || (navigator.webdriver && !localLab()) || typeof crypto.randomUUID !== 'function')
    return false;

  // Negative is pending, never consent. A later opt-out in another tab
  // removes this marker even when the first response is still in flight.
  const pending = String(-Date.now());
  try {
    localStorage.setItem(pref, pending);
    const r = await sendPreference(true);
    const value = localStorage.getItem(pref);
    if (value !== pending) {
      if (r.ok && (!value || value === '0')) await sendPreference(false);
      return optedIn();
    }
    if (!r.ok || privateMode()) {
      clearLocal();
      if (r.ok) await sendPreference(false);
      return false;
    }
    localStorage.setItem(pref, String(Date.now() + 60 * DAY));
    pauseTab(false);
    window.dispatchEvent(new Event(refresh));
    return true;
  } catch {
    try {
      if (localStorage.getItem(pref) === pending) clearLocal();
    } catch {
      pauseTab(true);
    }
    if (!choiceSaved()) void sendPreference(false).catch(() => {});
    return false;
  }
}
function source(internal: boolean): Source {
  if (internal) return 'internal';
  try {
    const url = new URL(document.referrer);
    if (url.origin === location.origin) return 'internal';
    const host = url.hostname;
    const is = (suffix: string) => host === suffix || host.endsWith('.' + suffix);
    if (is('twitch.tv')) return 'twitch';
    if (['google.co.jp', 'google.com', 'yahoo.co.jp', 'bing.com', 'duckduckgo.com'].some(is))
      return 'search';
    if (['x.com', 'twitter.com', 't.co'].some(is)) return 'x';
    if (['discord.com', 'discord.gg'].some(is)) return 'discord';
    if (['youtube.com', 'youtu.be'].some(is)) return 'youtube';
    if (['instagram.com', 'facebook.com', 'bsky.app', 'line.me', 'tiktok.com'].some(is)) return 'social';
    return 'other';
  } catch {
    return 'direct';
  }
}
function tab(): Tab | undefined {
  try {
    const t = JSON.parse(sessionStorage.getItem(visitKey) ?? 'null') as Tab | null;
    if (
      t &&
      typeof t.id === 'string' &&
      t.until > Date.now() &&
      t.until <= Date.now() + idle &&
      ['home', 'live', 'unknown', 'archive', 'search'].includes(t.page)
    )
      return t;
  } catch {
    /* Per-page fallback */
  }
}
function touch(s: State) {
  s.until = Date.now() + idle;
  try {
    sessionStorage.setItem(
      visitKey,
      JSON.stringify({ id: s.data.visit, page: s.data.page, until: s.until }),
    );
  } catch {
    /* Per-page fallback */
  }
}

// Later checkpoints are cumulative. If a packet is permanently lost the
// server can no longer reconcile them with incremental watch time. Keep
// the last confirmed checkpoint and wait for another explicit selection.
function coolDown(s: State, ms: number) {
  if (s !== current) return;
  blockedUntil = performance.now() + ms;
  s.meter?.abandon();
  s.queue = [];
  clearTimeout(s.alarm);
  s.alarm = undefined;
}

async function deliver(s: State, body: string, closing: boolean) {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!optedIn() || s.stopped || blockedUntil > performance.now()) return;
      try {
        const result = await fetch('/api/analytics/events', {
          method: 'POST',
          referrerPolicy: 'strict-origin',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body,
          cache: 'no-store',
          keepalive: true,
          signal: AbortSignal.timeout(4500),
        });
        if (result.ok) return;
        if (result.status === 403) {
          if (current === s) clearLocal();
          return;
        }
        if (result.status === 429) {
          coolDown(s, 60000);
          return;
        }
        if (result.status < 500) {
          coolDown(s, 30000);
          return;
        }
      } catch {
        /* Playback never waits for delivery. */
      }
      if (closing || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    coolDown(s, 30000);
  } catch {
    /* No persistent retry queue. */
  }
}
function flush(s: State, closing = false) {
  clearTimeout(s.alarm);
  s.alarm = undefined;
  if (!s.queue.length) return;
  const events = s.queue.splice(0, MAX_EVENTS);
  if (!optedIn() || blockedUntil > performance.now()) return;
  touch(s);
  const body = JSON.stringify({ ...s.data, events } satisfies AudienceBatch);
  s.data.seq++;
  void deliver(s, body, closing);
}
function stop(s: State, flushFirst: boolean) {
  s.observe?.();
  if (flushFirst) flush(s, true);
  else {
    s.stopped = true;
    clearTimeout(s.alarm);
    s.queue = [];
  }
  if (current === s) current = undefined;
}
// Rotate *before* reading a player clock or acting on a card. Mutating a
// view in the watch callback would let the old meter emit its cumulative
// progress into the new visit. Stale observers must never write to it.
function activeView() {
  if (!current || document.visibilityState !== 'visible' || blockedUntil > performance.now()) return;
  if (Date.now() > current.until) {
    stop(current, false);
    start(true);
  }
  return current;
}
export function liveView() {
  return activeView()?.data.view;
}
function enqueue(s: State, e: AudienceEvent) {
  if (s !== current || s !== activeView()) return;
  let merged = false;
  if (e.kind === 'progress') {
    const i = s.queue.findIndex(
      (x) => x.kind === 'progress' && x.n === e.n && x.at === e.at && x.rev === e.rev,
    );
    if (i >= 0) {
      s.queue[i] = e;
      merged = true;
    }
  } else if (e.kind === 'watch' && !e.start) {
    let prior: AudienceEvent | undefined;
    for (let i = s.queue.length - 1; i >= 0; i--) {
      const x = s.queue[i];
      if (x.kind === 'watch' && x.slot === e.slot && x.media === e.media) {
        prior = x;
        break;
      }
    }
    if (prior?.kind === 'watch' && prior.ms + e.ms <= 60000) {
      prior.ms += e.ms;
      merged = true;
    }
  }
  if (!merged) s.queue.push(e);
  if (s.queue.length >= MAX_EVENTS) {
    flush(s);
    return;
  }
  if (s.alarm === undefined) {
    const delay = e.kind === 'open' ? 3500 : e.kind === 'watch' || e.kind === 'progress' ? 30000 : 7500;
    s.alarm = window.setTimeout(() => flush(s), delay);
  }
}
export function recordEvent(e: AudienceEvent) {
  const s = activeView();
  if (s) enqueue(s, e);
}
export function feature(name: Feature) {
  recordEvent({ kind: 'feature', name });
}
function key(m: HighlightMoment): SceneKey {
  return { at: Math.floor(m.timestampSeconds), rev: m.sceneVersion ?? 'legacy' };
}
const code = (k: SceneKey) => k.at + '.' + k.rev;
export function sceneAttributes(m: HighlightMoment, rank: number, sort: Sort) {
  return {
    'data-audience-scene': code(key(m)),
    'data-audience-rank': rank,
    'data-audience-order': sort,
  };
}
export function sceneAction(kind: 'share' | 'save', m: HighlightMoment) {
  recordEvent({ kind, ...key(m) });
}
function player(s: State, id: string) {
  if (!s.meter || s.media !== id) {
    s.media = id;
    s.meter = new PlaybackMeter(
      id,
      (e) => enqueue(s, e),
      () => ++s.serial,
    );
  }
  return s.meter;
}
export function chooseMoment(m: HighlightMoment, origin: Origin = 'list') {
  const s = activeView();
  if (!s || !s.data.vod) return;
  const from = playbackStart(m),
    k = key(m);
  const to = typeof m.endSeconds === 'number' && m.endSeconds > k.at ? m.endSeconds : null;
  if (origin !== 'link') enqueue(s, { kind: 'pick', ...k });
  player(s, s.data.vod).request(from, {
    ...k,
    from,
    to,
    origin,
    linked: origin !== 'link' && s.shown.has(code(k)),
  });
}
export function requestTime(seconds: number) {
  const s = activeView();
  if (!s || !s.data.vod) return;
  enqueue(s, { kind: 'select', media: s.data.vod });
  player(s, s.data.vod).request(seconds);
}
export function sampleVod(id: string, at: number, playing: boolean, moments?: HighlightMoment[]) {
  const s = playing ? activeView() : current;
  if (!s || (s.data.vod && s.data.vod !== id) || !id.match(/^[1-9]\d{0,19}$/)) return;
  if (!s.meter && s.entryLink && s.data.vod && moments) {
    const param = new URLSearchParams(location.search).get('moment');
    const selected = param && moments.find((m) => Math.floor(m.timestampSeconds) === Number(param));
    if (selected) chooseMoment(selected, 'link');
  }
  s.entryLink = false;
  player(s, id).observe(at, playing && document.visibilityState === 'visible', performance.now());
}
export function resetPlayer() {
  if (current) current.meter = undefined;
}
function watchExposures(s: State) {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  const timers = new Map<HTMLElement, number>();
  const visible = new Set<HTMLElement>();
  const selector = '[data-audience-scene],#channel-chat,[data-chat-area]';
  const measurementKey = (el: HTMLElement) => el.dataset.audienceScene ?? 'chat';
  const clear = (el: HTMLElement) => {
    clearTimeout(timers.get(el));
    timers.delete(el);
  };
  function confirm(el: HTMLElement) {
    timers.delete(el);
    const value = measurementKey(el);
    if (
      s !== activeView() ||
      !el.isConnected ||
      !value ||
      s.shown.has(value) ||
      !visible.has(el) ||
      document.visibilityState !== 'visible'
    )
      return;
    const rect = el.getBoundingClientRect();
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    if (!el.contains(document.elementFromPoint(x, y))) return;
    if (value === 'chat') {
      s.shown.add(value);
      enqueue(s, { kind: 'feature', name: 'chatShown' });
      return;
    }
    const [at, rev] = value.split('.');
    const image = Array.from(el.querySelectorAll('img')).some(
      (img) => img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 36,
    );
    s.shown.add(value);
    enqueue(s, {
      kind: 'show',
      at: Number(at),
      rev,
      sort: el.dataset.audienceOrder as Sort,
      rank: Number(el.dataset.audienceRank),
      image,
    });
  }
  function schedule(el: HTMLElement) {
    clear(el);
    if (!s.shown.has(measurementKey(el)) && document.visibilityState === 'visible')
      timers.set(
        el,
        window.setTimeout(() => confirm(el), 1000),
      );
  }
  const observer = new IntersectionObserver(
    (entries) => {
      // When the compact shortcut and its full card appear in the same
      // frame, record the visible list rank and image. A shortcut already
      // seen in an earlier frame keeps its original exposure.
      const compact = (e: IntersectionObserverEntry) =>
        Number((e.target as HTMLElement).dataset.audienceOrder === 'deck');
      for (const entry of entries.sort((a, b) => a.time - b.time || compact(a) - compact(b))) {
        const el = entry.target as HTMLElement;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          visible.add(el);
          schedule(el);
        } else {
          visible.delete(el);
          clear(el);
        }
      }
    },
    { threshold: [0, 0.5] },
  );
  function observe(el: Element) {
    if (el.matches(selector)) observer.observe(el);
    el.querySelectorAll(selector).forEach((n) => observer.observe(n));
  }
  function remove(el: Element) {
    const release = (n: Element) => {
      observer.unobserve(n);
      clear(n as HTMLElement);
      visible.delete(n as HTMLElement);
    };
    if (el.matches(selector)) release(el);
    el.querySelectorAll(selector).forEach(release);
  }
  observe(document.body);
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        // Opening a modal masks the list, but does not cause a new
        // intersection entry when dismissed. Require a fresh second.
        if (record.attributeName === 'open' && record.target instanceof HTMLDialogElement)
          visible.forEach(schedule);
        else if (visible.has(record.target as HTMLElement)) schedule(record.target as HTMLElement);
        continue;
      }
      record.removedNodes.forEach((n) => {
        if (n instanceof Element) remove(n);
      });
      record.addedNodes.forEach((n) => {
        if (n instanceof Element) observe(n);
      });
    }
  });
  mutations.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'data-audience-scene', 'data-audience-order', 'data-audience-rank'],
  });
  const changed = () => visible.forEach(schedule);
  document.addEventListener('visibilitychange', changed);
  return () => {
    mutations.disconnect();
    observer.disconnect();
    document.removeEventListener('visibilitychange', changed);
    timers.forEach((n) => clearTimeout(n));
  };
}

function start(resumed = false) {
  if (current || !optedIn() || document.visibilityState !== 'visible') return;
  const vod = path.match(/^\/archives\/([1-9]\d{0,19})$/)?.[1] ?? '';
  const home = document.querySelector('[data-broadcast]')?.getAttribute('data-broadcast');
  const page: Page | null = vod
    ? 'archive'
    : path === '/archives/search'
      ? 'search'
      : path === '/'
        ? home === 'on'
          ? 'live'
          : home === 'off'
            ? 'home'
            : 'unknown'
        : null;
  if (!page) return;
  const previous = resumed ? undefined : tab();
  const s: State = {
    data: {
      v: 1,
      visit: previous?.id ?? crypto.randomUUID(),
      view: crypto.randomUUID(),
      page,
      vod,
      source: resumed ? 'direct' : source(!!previous),
      previous: previous?.page ?? 'none',
      seq: 0,
    },
    shown: new Set(),
    entryLink: !resumed,
    serial: 0,
    queue: [],
    until: Date.now() + idle,
  };
  current = s;
  touch(s);
  enqueue(s, { kind: 'open' });
  if (vod || path === '/') s.observe = watchExposures(s);
}
export function trackPage(pathname: string) {
  path = pathname;
  try {
    sessionStorage.removeItem('portal_analytics_visit');
  } catch {
    /* Obsolete tab key. */
  }
  // Deferring once avoids opening a page twice in strict-mode effect replay.
  let live = true;
  const renew = () => {
    if (!live) return;
    if (!optedIn()) {
      if (current) stop(current, false);
      try {
        sessionStorage.removeItem(visitKey);
      } catch {
        /* Optional */
      }
    } else if (current) activeView();
    else start();
  };
  const shown = () => {
    if (current) current.meter?.interrupt();
    if (document.visibilityState === 'visible') renew();
    else if (current) flush(current, true);
  };
  const hidden = () => {
    if (current) {
      current.meter?.interrupt();
      flush(current, true);
    }
  };
  const listen = preferenceChanges(renew);
  const action = (e: Event) => {
    if (!current || !(e.target instanceof Element)) return;
    const name = e.target.closest<HTMLElement>('[data-usage]')?.dataset.usage;
    if (name) feature(name as Feature);
  };
  const search = (e: Event) => {
    if (!current || !(e.target instanceof HTMLFormElement) || e.target.getAttribute('role') !== 'search')
      return;
    const source = e.target.elements.namedItem('source');
    feature(
      source instanceof HTMLSelectElement && source.value === 'speech' ? 'speechSearch' : 'search',
    );
  };
  document.addEventListener('submit', search, true);
  document.addEventListener('click', action, true);
  document.addEventListener('visibilitychange', shown);
  window.addEventListener('pagehide', hidden);
  window.addEventListener('pageshow', renew);
  queueMicrotask(renew);
  return () => {
    live = false;
    listen();
    document.removeEventListener('submit', search, true);
    document.removeEventListener('click', action, true);
    document.removeEventListener('visibilitychange', shown);
    window.removeEventListener('pagehide', hidden);
    window.removeEventListener('pageshow', renew);
    if (current) stop(current, true);
  };
}
