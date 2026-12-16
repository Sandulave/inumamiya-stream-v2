// Shared by the Next relay, the browser and Nest. No free-form strings,
// timestamps, player or chat identities, document titles, URLs or query text.
const pages = ['live', 'home', 'unknown', 'archive', 'search'] as const;
const sources = [
  'direct',
  'internal',
  'search',
  'twitch',
  'x',
  'discord',
  'youtube',
  'social',
  'other',
] as const;
const sorts = [
  'story',
  'recommended',
  'timestamp',
  'audio',
  'chat',
  'clips',
  'deck',
  'related',
] as const;
const origins = ['list', 'deck', 'related', 'graph', 'link'] as const;
const devices = ['desktop', 'mobile', 'tablet'] as const;
export const features = [
  'chapter',
  'graphAudio',
  'graphChat',
  'search',
  'speechSearch',
  'filter',
  'order',
  'highlights',
  'chat',
  'chatSeek',
  'chatHide',
  'chatShown',
  'currentChat',
  'graphZoom',
  'theater',
  'library',
  'expand',
  'live',
  'clip',
  'external',
  'resume',
  'previous',
  'next',
  'details',
  'savedList',
  'archiveList',
  'resetPlayer',
] as const;

export type Feature = (typeof features)[number];
export type Page = (typeof pages)[number];
export type Source = (typeof sources)[number];
export type Sort = (typeof sorts)[number];
export type Origin = (typeof origins)[number];
export type Device = (typeof devices)[number];
export type SceneKey = { at: number; rev: string };
type MediaKey = { media: string }; // 'live' or a numeric VOD id
export type AudienceEvent =
  | { kind: 'open' }
  | { kind: 'feature'; name: Feature }
  | ({ kind: 'select' } & MediaKey)
  | ({ kind: 'watch'; ms: number; start: boolean; slot: number } & MediaKey)
  | ({ kind: 'show'; rank: number; sort: Sort; image: boolean } & SceneKey)
  | ({ kind: 'pick' | 'save' | 'share' } & SceneKey)
  | ({
      kind: 'progress';
      n: number;
      origin: Origin;
      linked: boolean;
      ms: number;
      bounded: boolean;
      complete: boolean;
      after: number;
      adjust: boolean;
    } & SceneKey);

export type AudienceBatch = {
  v: 1;
  view: string;
  visit: string;
  seq: number;
  page: Page;
  vod: string;
  source: Source;
  previous: Page | 'none';
  events: AudienceEvent[];
};
export type Envelope = {
  batch: AudienceBatch;
  client: string;
  visitor: string;
  device: Device;
};
export const MAX_EVENTS = 24;
export const MAX_BODY = 8192;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;
const vod = /^[1-9]\d{0,19}$/;
function shape(value: unknown, keys: string): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const names = keys.split(' ');
  return (
    Object.keys(value).length === names.length &&
    names.every((k) => Object.hasOwn(value, k))
  );
}
function within(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}
function one(value: unknown, choices: readonly string[]): boolean {
  return typeof value === 'string' && choices.includes(value);
}
function event(
  value: unknown,
  page: unknown,
  id: unknown,
): value is AudienceEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  switch (e.kind) {
    case 'open':
      return shape(e, 'kind');
    case 'feature':
      return shape(e, 'kind name') && one(e.name, features);
    case 'select':
    case 'watch': {
      if (
        !shape(
          e,
          e.kind === 'watch' ? 'kind media ms start slot' : 'kind media',
        )
      )
        return false;
      const live = e.media === 'live';
      if (
        typeof e.media !== 'string' ||
        (!live && !vod.test(e.media)) ||
        page === 'search' ||
        (page === 'archive' && e.media !== id)
      )
        return false;
      return (
        e.kind === 'select' ||
        (within(e.ms, 1, 60000) &&
          typeof e.start === 'boolean' &&
          within(e.slot, live ? -1 : 0, live ? 96 : 576))
      );
    }
  }
  if (
    page !== 'archive' ||
    !('at' in e) ||
    !within(e.at, 0, 172800) ||
    !('rev' in e) ||
    typeof e.rev !== 'string' ||
    !/^(?:[a-f0-9]{16}|legacy)$/.test(e.rev)
  )
    return false;
  switch (e.kind) {
    case 'show':
      return (
        shape(e, 'kind at rev rank sort image') &&
        within(e.rank, 1, 1000) &&
        one(e.sort, sorts) &&
        typeof e.image === 'boolean'
      );
    case 'pick':
    case 'save':
    case 'share':
      return shape(e, 'kind at rev');
    case 'progress':
      return (
        shape(
          e,
          'kind at rev n origin linked ms bounded complete after adjust',
        ) &&
        within(e.n, 1, 10000) &&
        one(e.origin, origins) &&
        typeof e.linked === 'boolean' &&
        (e.origin !== 'link' || !e.linked) &&
        within(e.ms, 1, 3600000) &&
        typeof e.complete === 'boolean' &&
        typeof e.bounded === 'boolean' &&
        (e.bounded || (!e.complete && e.after === 0)) &&
        within(e.after, 0, 3600000) &&
        typeof e.adjust === 'boolean'
      );
    default:
      return false;
  }
}

export function validBatch(input: unknown): input is AudienceBatch {
  if (
    !shape(input, 'v view visit seq page vod source previous events') ||
    input.v !== 1 ||
    typeof input.view !== 'string' ||
    !uuid.test(input.view) ||
    typeof input.visit !== 'string' ||
    !uuid.test(input.visit) ||
    !within(input.seq, 0, 100000) ||
    !one(input.page, pages) ||
    !one(input.source, sources) ||
    (input.previous !== 'none' && !one(input.previous, pages)) ||
    typeof input.vod !== 'string' ||
    (input.page === 'archive' ? !vod.test(input.vod) : input.vod !== '') ||
    !Array.isArray(input.events) ||
    !within(input.events.length, 1, MAX_EVENTS)
  )
    return false;
  let watched = 0;
  for (const [i, item] of input.events.entries()) {
    if (!event(item, input.page, input.vod)) return false;
    if (item.kind === 'open' && (input.seq !== 0 || i !== 0)) return false;
    if (item.kind === 'watch') watched += item.ms;
  }
  return watched <= 90000;
}
export function validEnvelope(input: unknown): input is Envelope {
  return (
    shape(input, 'batch client visitor device') &&
    validBatch(input.batch) &&
    typeof input.client === 'string' &&
    hash.test(input.client) &&
    typeof input.visitor === 'string' &&
    hash.test(input.visitor) &&
    one(input.device, devices)
  );
}

export function jstDay(time: number) {
  return new Date(time + 9 * 3600000).toISOString().slice(0, 10);
}
export const DAY = 86_400_000;
export const KEEP_DAYS = 90;
export const periods = [1, 7, 30, 90] as const;
export type Period = (typeof periods)[number];
export function period(value: unknown): Period | null {
  return (
    periods.find((d) => typeof value === 'string' && String(d) === value) ??
    null
  );
}
