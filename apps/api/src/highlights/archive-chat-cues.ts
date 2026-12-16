import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { control, setControl } from './archive-database';
import { baseId, inputAvailability, record } from './archive-projection';
import {
  acts,
  canonical,
  classify,
  themes,
  type Act,
  type Theme,
} from './archive-story-language';
import type { HighlightAnalysis } from './highlight-analysis.types';

export const CUE_VERSION = 'chat-cues-ja-3';
const RAW_LIMIT = 4 * 1024 * 1024;
const MAX_ROWS = 7500;
const MAX_BYTES = 768 * 1024;
type Label = Theme | Act;
// p stores the time of a different participant posting the same cue. It
// carries neither the author's identifier nor a persistent pseudonym.
export type Cue = {
  t: number;
  k: Theme[];
  a: Act[];
  p?: [Label, number][];
};
export type ChatContext = {
  version: typeof CUE_VERSION;
  vodId: string;
  baseId: string;
  duration: number;
  rows: Cue[];
};

function supported(base: HighlightAnalysis) {
  return (
    /^[0-9]{1,20}$/.test(base.vodId) &&
    baseId(base) &&
    base.durationSeconds &&
    base.durationSeconds > 0 &&
    record(base.analysis) &&
    inputAvailability(base.analysis).chat === true
  );
}
function labels(input: unknown, keys: readonly string[], max: number) {
  return (
    Array.isArray(input) &&
    input.length <= max &&
    input.every(
      (key: unknown) => typeof key === 'string' && keys.includes(key),
    ) &&
    new Set(input).size === input.length
  );
}
export function validContext(
  data: unknown,
  base: HighlightAnalysis,
): data is ChatContext {
  if (
    !supported(base) ||
    !record(data) ||
    Object.keys(data).length !== 5 ||
    data.version !== CUE_VERSION ||
    data.baseId !== baseId(base) ||
    data.duration !== base.durationSeconds ||
    data.vodId !== base.vodId ||
    !Array.isArray(data.rows) ||
    data.rows.length > MAX_ROWS
  )
    return false;
  let last = -1;
  const previous = new Map<Label, Set<number>>();
  for (const row of data.rows as unknown[]) {
    if (
      !record(row) ||
      Object.keys(row).some((k) => !['t', 'k', 'a', 'p'].includes(k)) ||
      typeof row.t !== 'number' ||
      !Number.isFinite(row.t) ||
      row.t < 0 ||
      row.t < last ||
      row.t >= base.durationSeconds! ||
      !labels(row.k, themes, 4) ||
      !labels(row.a, acts, 8)
    )
      return false;
    last = row.t;
    const tags = [...(row.k as Theme[]), ...(row.a as Act[])];
    if (!tags.length) return false;
    const pairs = row.p === undefined ? [] : row.p;
    if (!Array.isArray(pairs) || pairs.length > tags.length) return false;
    const paired = new Set<unknown>();
    for (const pair of pairs as unknown[]) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !tags.includes(pair[0] as Label) ||
        typeof pair[1] !== 'number' ||
        !Number.isFinite(pair[1]) ||
        pair[1] < Math.max(0, last - 16) ||
        pair[1] > last ||
        paired.has(pair[0]) ||
        !previous.get(pair[0] as Label)?.has(pair[1])
      )
        return false;
      paired.add(pair[0]);
    }
    for (const tag of tags) {
      const history = previous.get(tag) ?? new Set<number>();
      history.add(last);
      previous.set(tag, history);
    }
  }
  return true;
}

function cleanComment(
  value: unknown,
  id: string,
  offset: number,
  duration: number,
) {
  if (
    !record(value) ||
    value.content_id !== id ||
    value.content_type !== 'video' ||
    typeof value.content_offset_seconds !== 'number' ||
    !Number.isFinite(value.content_offset_seconds) ||
    !record(value.commenter) ||
    !record(value.message) ||
    typeof value.message.body !== 'string' ||
    !value.message.body.trim() ||
    value.message.body.length > 200
  )
    return null;
  const person = value.commenter,
    body = value.message.body,
    actor = person._id;
  const time =
    Math.round((value.content_offset_seconds - offset) * 1000) / 1000;
  if (
    time < 0 ||
    time >= duration ||
    typeof actor !== 'string' ||
    !/^\d{1,22}$/.test(actor) ||
    typeof person.name !== 'string' ||
    /bot$|streamelements|streamlabs|moobot|nightbot|bot_/i.test(person.name) ||
    /^(?:[!/]\S|.+(?:さんが|さんから).{0,25}(?:ギフト|サブスク|レイド))|(?:gifted|subscribed|cheered|raiding)/iu.test(
      body.trim(),
    ) ||
    /[\p{Cc}\p{Cf}]/u.test(body)
  )
    return null;
  return { t: time, actor, body: canonical(body) };
}

// Worker-only. Bind every byte to the original download before parsing it.
// In particular, a raw search result, unverified caption or VOD title is
// never accepted here as an alternate source of chat.
export function parseChatContext(
  base: HighlightAnalysis,
  bytes: Buffer,
): ChatContext | undefined {
  const meta = base.analysis;
  const duration = base.durationSeconds;
  const offset = base.vodOffsetSeconds ?? 0;
  if (
    !supported(base) ||
    !duration ||
    !Number.isFinite(offset) ||
    !record(meta) ||
    !record(meta.inputSha256) ||
    bytes.length > RAW_LIMIT ||
    createHash('sha256').update(bytes).digest('hex') !== meta.inputSha256.chat
  )
    return;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  } catch {
    return;
  }
  if (
    !record(raw) ||
    !record(raw.video) ||
    String(raw.video.id) !== base.vodId ||
    !Array.isArray(raw.comments) ||
    raw.comments.length > MAX_ROWS
  )
    return;
  const items = (raw.comments as unknown[])
    .map((v) => cleanComment(v, base.vodId, offset, duration))
    .filter((x) => x !== null)
    .sort((a, b) => a.t - b.t);
  const rows: Cue[] = [];
  type Item = (typeof items)[number];
  const recent = new Map<Label, Item[]>();
  const lastPost = new Map<string, Item>();
  const unique = new Map<string, number>();
  for (const item of items) {
    const { t, actor, body } = item;
    const prev = lastPost.get(actor);
    if (prev && t - prev.t < (prev.body === body ? 30 : 1)) continue;
    lastPost.set(actor, item);
    // Repeated long copy-pastes are not independent corroboration.
    if (body.length > 7 && t - (unique.get(body) ?? -Infinity) < 25) continue;
    unique.set(body, t);
    const match = classify(body);
    if (!match || !(match.topics.length || match.actions.length)) continue;
    const p: [Label, number][] = [];
    for (const tag of [...match.topics, ...match.actions]) {
      const history = recent.get(tag) ?? [];
      const other = history.find((x) => x.actor !== actor && t - x.t <= 16);
      if (other) p.push([tag, other.t]);
      recent.set(tag, [
        item,
        ...history.filter((x) => x.actor !== actor).slice(0, 2),
      ]);
    }
    rows.push({
      t,
      k: match.topics,
      a: match.actions,
      ...(p.length ? { p } : {}),
    });
  }
  const context: ChatContext = {
    version: CUE_VERSION,
    vodId: base.vodId,
    baseId: baseId(base)!,
    duration,
    rows,
  };
  if (Buffer.byteLength(JSON.stringify(context)) <= MAX_BYTES) return context;
}

async function privateCacheFile(
  root: string,
  base: HighlightAnalysis,
  kind: 'chat' | 'result',
) {
  if (!supported(base)) return;
  try {
    const rootDir = resolve(root);
    if ((await realpath(rootDir)) !== rootDir) return;
    const cache = join(rootDir, 'cache-v2'),
      dir = join(cache, base.vodId);
    const directories = [cache, dir];
    if (kind === 'result') directories.push(join(dir, 'result'));
    for (const path of directories) {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    }
    const file =
      kind === 'chat'
        ? join(dir, 'chat.json')
        : join(dir, 'result', 'highlights.json');
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > RAW_LIMIT ||
      !stat.size ||
      (await realpath(file)) !== file
    )
      return;
    const handle = await open(
      file,
      constants.O_RDONLY |
        (process.platform === 'win32'
          ? 0
          : constants.O_NOFOLLOW | constants.O_NONBLOCK),
    );
    try {
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        opened.ino !== stat.ino ||
        opened.dev !== stat.dev ||
        opened.size !== stat.size ||
        opened.nlink !== 1
      )
        return;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size || (await handle.stat()).size !== stat.size)
        return;
      return bytes;
    } finally {
      await handle.close();
    }
  } catch {
    // Cache expiration, unavailable drive or malformed input is a normal
    // fallback. Never retry a download or invalidate an otherwise usable VOD.
    return;
  }
}

export async function cachedChatContext(root: string, base: HighlightAnalysis) {
  const bytes = await privateCacheFile(root, base, 'chat');
  if (!bytes) return;
  try {
    return parseChatContext(base, bytes);
  } catch {
    return;
  }
}
export async function previousAnalysis(
  root: string,
  base: HighlightAnalysis,
): Promise<unknown> {
  const bytes = await privateCacheFile(root, base, 'result');
  if (!bytes) return;
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return;
  }
}

const key = (id: string) => 'sceneCues:' + id;
export function storeChatContext(
  db: DatabaseSync,
  base: HighlightAnalysis,
  context?: ChatContext,
) {
  if (context && validContext(context, base)) {
    const json = JSON.stringify(context);
    if (Buffer.byteLength(json) <= MAX_BYTES) {
      setControl(db, key(base.vodId), json);
      return;
    }
  }
  // A second index pass (including the ASR job) need not have a chat file.
  if (!getChatContext(db, base))
    db.prepare('DELETE FROM controls WHERE name=?').run(key(base.vodId));
}
export function getChatContext(
  db: DatabaseSync,
  base: HighlightAnalysis,
): ChatContext | undefined {
  if (!supported(base)) return;
  try {
    const raw = control(db, key(base.vodId));
    if (typeof raw !== 'string' || raw.length > MAX_BYTES) return;
    const data: unknown = JSON.parse(raw);
    if (validContext(data, base)) return data;
  } catch {
    return;
  }
}
