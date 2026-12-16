import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppTwitchVideo } from '../twitch/twitch.service';
import { indexPublished, maintainFts } from './archive-catalog';
import { observeArchives } from './archive-database';
import { ArchiveLibrary } from './archive-library.service';
import { parseSearch, searchArchives } from './archive-search';
import { ArchiveSearchReader } from './archive-search-reader';

let root: string;
let library: ArchiveLibrary;
let options: Record<string, string>;
const query = { q: 'サイコロ' };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archive-reader-'));
  options = {
    HIGHLIGHT_WORKER_TEMP_DIR: root,
    HIGHLIGHT_SEARCH_INLINE: 'false',
    HIGHLIGHT_SPEECH_SEARCH: 'false',
  };
  library = new ArchiveLibrary(new ConfigService(options));
  const videos = [
    {
      id: '25',
      duration: '30m',
      title: 'すごろく',
      type: 'archive',
      createdAt: '2026-03-01T00:00:00Z',
    },
  ] as AppTwitchVideo[];
  observeArchives(library.db, videos, undefined, 0);
  indexPublished(library.db, {
    vodId: '25',
    durationSeconds: 1800,
    momentCandidates: [
      {
        title: 'サイコロで大笑い',
        timestampSeconds: 71,
        timestamp: '00:01:11',
        playbackStartSeconds: 61,
        endSeconds: 78,
        audioScore: 61,
        chatScore: 83,
      },
    ],
  });
});

afterEach(async () => {
  jest.useRealTimers();
  await library.onModuleDestroy();
  await rm(root, { recursive: true, force: true });
});

test('serializes a bounded batch in order, rejects overload before doing work and supports explicit inline use', async () => {
  await expect(library.search({ q: ['bad'] })).rejects.toBeInstanceOf(
    BadRequestException,
  );
  const paramList = Array.from({ length: 12 }, (_, i) => ({
    q: ['ｻｲｺﾛ', '対象外', '笑い'][i % 3],
  }));
  const all = Promise.all(paramList.map((q) => library.search(q)));
  await expect(library.search(query)).rejects.toBeInstanceOf(
    ServiceUnavailableException,
  );
  const rows = await all;
  expect(rows).toEqual(
    paramList.map((q) => searchArchives(library.db, parseSearch(q), false)),
  );
  expect(rows[0]).toMatchObject({
    total: 1,
    items: [{ vodId: '25', title: 'サイコロで大笑い' }],
  });
  options.HIGHLIGHT_SEARCH_INLINE = 'true';
  expect(await library.search(query)).toEqual(rows[0]);
});
test('reads only committed publications and notices other connections damaging and rebuilding FTS', async () => {
  const db = library.db;
  const initial = await library.search(query);
  expect(initial.total).toBe(1);
  db.exec("UPDATE archive_fts SET body='不一致'");
  expect(await library.search(query)).toEqual(initial);
  maintainFts(db);
  expect(await library.search(query)).toEqual(initial);
  db.exec('BEGIN IMMEDIATE; UPDATE archives SET available=0');
  try {
    expect(await library.search(query)).toEqual(initial);
  } finally {
    db.exec('COMMIT');
  }
  expect((await library.search(query)).total).toBe(0);
  expect(
    (await library.search({ ...query, expired: 'true' })).items[0],
  ).toMatchObject({ link: null, availability: 'expired' });
});

test('returns no data on reader errors and can search a repaired catalog', async () => {
  const db = library.db;
  db.exec('ALTER TABLE search_docs RENAME TO hidden_test_docs');
  await expect(library.search(query)).rejects.toThrow(
    'いまは検索を利用できません。',
  );
  db.exec('ALTER TABLE hidden_test_docs RENAME TO search_docs');
  expect((await library.search(query)).total).toBe(1);
});

test('clears the entire queue on timeout, does not expose paths and can restart', async () => {
  jest.useFakeTimers();
  const done = Promise.allSettled([
    library.search(query),
    library.search(query),
  ]);
  jest.advanceTimersByTime(4501);
  const results = await done;
  for (const r of results) {
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') {
      expect(r.reason).toBeInstanceOf(ServiceUnavailableException);
      expect(String(r.reason)).not.toContain(root);
    }
  }
  jest.useRealTimers();
  await library.onModuleDestroy();
  expect((await library.search(query)).total).toBe(1);
});

test('stops the idle reader and accepts a later search without a write connection in the reader', async () => {
  const reader = new ArchiveSearchReader(join(root, 'worker-v2.sqlite'));
  const request = {
    params: parseSearch(query),
    allowSpeech: false,
    now: Date.now(),
  };
  try {
    jest.useFakeTimers();
    expect((await reader.read(request)).total).toBe(1);
    jest.advanceTimersByTime(60_001);
    expect(jest.getTimerCount()).toBe(0);
    await reader.close();
    jest.useRealTimers();
    expect((await reader.read(request)).total).toBe(1);
  } finally {
    await reader.close();
  }
});

test('does not create a DB during reader start and discards the queued operations if the worker exits', async () => {
  const missing = join(root, 'no-such-file.sqlite');
  const reader = new ArchiveSearchReader(missing);
  try {
    const q = {
      params: parseSearch(query),
      allowSpeech: false,
      now: Date.now(),
    };
    const results = await Promise.allSettled([reader.read(q), reader.read(q)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await reader.close();
  }
});
