import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, mkdir, rm, writeFile, link, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppTwitchVideo } from '../twitch/twitch.service';
import { ArchiveAdminService } from './archive-admin.service';
import { ArchiveLibrary } from './archive-library.service';
import { control, observeArchives } from './archive-database';
import { indexPublished, readCatalog } from './archive-catalog';
import { ArchiveMonitor } from './archive-monitor';
import type { HighlightAnalysis } from './highlight-analysis.types';

const video = (id: string) =>
  ({
    id,
    title: '雑談 ' + id,
    duration: '2m',
    createdAt: '2026-01-02T12:00:00Z',
    type: 'archive',
  }) as AppTwitchVideo;
function result(version = 'legacy-a'): HighlightAnalysis {
  return {
    vodId: '42',
    durationSeconds: 120,
    analysis: { algorithmVersion: version, settingsSha256: 'd'.repeat(64) },
    momentCandidates: [
      {
        timestampSeconds: 34,
        playbackStartSeconds: 23,
        endSeconds: 40,
        timestamp: '00:00:34',
        audioScore: 70,
        chatScore: 80,
        category: 'talk',
        categories: ['talk'],
        title: 'ふしぎな話',
        privateSource: 'private-value',
      },
    ],
  };
}
let root: string;
let library: ArchiveLibrary;
let admin: ArchiveAdminService;
let config: ConfigService;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archive-admin-'));
  config = new ConfigService({
    HIGHLIGHT_WORKER_TEMP_DIR: root,
    HIGHLIGHT_ADVANCED_ALLOWED: 'false',
  });
  library = new ArchiveLibrary(config);
  admin = new ArchiveAdminService(library, config);
  const db = library.db;
  observeArchives(
    db,
    ['42', '43', '44', '45', '46', '47'].map(video),
    undefined,
    0,
  );
  indexPublished(db, result());
  db.exec(`UPDATE archives SET available=0 WHERE vodId='47';UPDATE archives SET live=1 WHERE vodId='46';
 INSERT INTO jobs VALUES('45','2m','blocked',NULL,5,0,1);
 INSERT INTO jobs VALUES('44','2m','failed',NULL,1,4,1);`);
});
afterEach(async () => {
  await library.onModuleDestroy();
  await rm(root, { recursive: true, force: true });
});
test('limits actions to enumerated operations on known inactive archives', () => {
  for (const body of [
    null,
    [],
    {},
    { action: 'prune', path: root },
    { action: 'pause', args: ['--x'] },
    { action: 'enableAdvanced', cmd: 'extra' },
    { action: 'queue' },
    { action: 'reanalyze', vodId: '42' },
    { action: 'priority', vodId: '42', priority: 2 },
    { action: 'priority', vodId: '42', priority: '1' },
    { action: 'preview', vodId: '../42' },
    { action: 'analyze', vodId: 42 },
    { action: 'preview', vodId: ['42'] },
    { action: 'x'.repeat(5000) },
  ]) {
    expect(() => admin.command(body)).toThrow(BadRequestException);
  }
  expect(() => admin.command({ action: 'analyze', vodId: '88' })).toThrow(
    NotFoundException,
  );
  for (const vodId of ['46', '47'])
    expect(() => admin.command({ action: 'preview', vodId })).toThrow(
      ConflictException,
    );
  expect(control(library.db, 'prune')).toBeUndefined();
});
test('enqueues missing once and leaves blocked or delayed jobs alone until selected', async () => {
  expect(admin.command({ action: 'missing' })).toMatchObject({ queued: 1 });
  expect(admin.command({ action: 'missing' })).toMatchObject({ queued: 0 });
  expect(() => admin.command({ action: 'preview', vodId: '43' })).toThrow(
    ConflictException,
  );
  admin.command({
    action: 'retry',
    vodId: '45',
    confirmPublish: true,
    snapshot: null,
  });
  expect(
    library.db
      .prepare("SELECT attempts,retryAt FROM jobs WHERE vodId='45'")
      .get(),
  ).toMatchObject({ attempts: 0, retryAt: 0 });
  admin.command({ action: 'priority', vodId: '42', priority: 1 });
  const { snapshot } = await admin.detail('42');
  admin.command({
    action: 'reanalyze',
    vodId: '42',
    confirmPublish: true,
    snapshot,
  });
  expect(
    library.db
      .prepare("SELECT priority,request FROM archives WHERE vodId='42'")
      .get(),
  ).toMatchObject({ priority: 1, request: 'reanalyze' });
  expect(() =>
    admin.command({ action: 'reanalyze', vodId: '42', confirmPublish: true }),
  ).toThrow(ConflictException);
});
test('the approval is only valid for the result that the administrator inspected', async () => {
  const db = library.db;
  const request = {
    action: 'reanalyze',
    vodId: '42',
    confirmPublish: true,
    snapshot: (await admin.detail('42')).snapshot,
  };
  indexPublished(db, result('legacy-b'));
  expect(() => admin.command(request)).toThrow(ConflictException);
  expect(() => admin.command({ ...request, snapshot: null })).toThrow(
    ConflictException,
  );
  expect(control(db, 'writeBase:42')).toBeUndefined();
  db.exec("INSERT INTO jobs VALUES ('42','2m','failed',NULL,3,9999,1)");
  expect(() => admin.command({ ...request, action: 'retry' })).toThrow(
    ConflictException,
  );
  expect(
    db.prepare("SELECT attempts, retryAt FROM jobs WHERE vodId='42'").get(),
  ).toMatchObject({ attempts: 3, retryAt: 9999 });
  admin.command({ action: 'refreshIndex', vodId: '42' });
  const { snapshot } = await admin.detail('42');
  expect(() =>
    admin.command({ ...request, action: 'retry', snapshot }),
  ).toThrow(ConflictException);
});

test('no-op on an active run, requests only worker maintenance and separates permission from settings', () => {
  const db = library.db;
  const monitor = new ArchiveMonitor(db, root, 'scheduled');
  monitor.stage('finalizing', '42');
  expect(() => admin.command({ action: 'preview', vodId: '42' })).toThrow(
    ConflictException,
  );
  admin.command({ action: 'pause' });
  expect(monitor.paused()).toBe(true);
  admin.command({ action: 'resume' });
  expect(monitor.paused()).toBe(false);
  admin.command({ action: 'prune' });
  expect(control(db, 'prune')).toBe('1');
  admin.command({ action: 'repairFts' });
  expect(control(db, 'fts')).toBe('repair');
  admin.command({ action: 'refreshIndex', vodId: '42' });
  expect(control(db, 'indexError:42')).toBe('requested');
  expect(() => admin.command({ action: 'enableAdvanced' })).toThrow(
    ConflictException,
  );
  const configured = new ArchiveAdminService(
    library,
    new ConfigService({
      HIGHLIGHT_ADVANCED_ALLOWED: 'true',
      HIGHLIGHT_ASR_CLI: 'fixture',
      HIGHLIGHT_ASR_MODEL: 'fixture',
      HIGHLIGHT_ASR_MODEL_SHA256: 'a'.repeat(64),
    }),
  );
  configured.command({ action: 'enableAdvanced' });
  expect(control(db, 'advanced')).toBe('1');
  configured.command({ action: 'disableAdvanced' });
  expect(control(db, 'advanced')).toBe('0');
});
test('exports explicit start, end and category corrections for the same positive label and version', async () => {
  const { key } = await admin.detail('42');
  const common = { action: 'review', vodId: '42', at: 34, key };
  admin.command({ ...common, verdict: 'good' });
  admin.command({ ...common, verdict: 'early', start: 26 });
  admin.command({ ...common, verdict: 'late', start: 17 });
  admin.command({ ...common, verdict: 'end', end: 48 });
  admin.command({ ...common, verdict: 'category', category: 'voice' });
  const positive = () =>
    admin.labels('42').events.find((item) => item.verdict === 'good');
  expect(positive()).toMatchObject({
    startConfirmed: true,
    endConfirmed: true,
    start: 17,
    end: 48,
    category: 'voice',
  });
  const end = admin.labels('42').events.find((item) => item.verdict === 'end')!;
  admin.command({ action: 'withdraw', vodId: '42', feedbackId: end.id });
  expect(positive()).toMatchObject({
    startConfirmed: true,
    endConfirmed: false,
    end: 40,
  });
  indexPublished(library.db, result('changed'));
  const next = await admin.detail('42');
  admin.command({ ...common, key: next.key, verdict: 'early', start: 21 });
  expect(positive()?.startConfirmed).toBe(false);
});

test('keeps unedited decisions, deduplicates a changed opinion, records checks and supports withdrawal', async () => {
  const { key, published } = await admin.detail('42');
  const base = { action: 'review', vodId: '42', at: 34, key };
  for (const verdict of [
    'good',
    'good',
    'low',
    'false_positive',
    'early',
    'late',
    'end',
    'category',
    'title',
  ]) {
    admin.command({ ...base, verdict });
  }
  const first = admin.labels('42');
  expect(first.complete).toBe(false);
  expect(first.events.map((e) => e.verdict)).toEqual([
    'title',
    'category',
    'end',
    'late',
    'false_positive',
  ]);
  expect(first.events[0]).toMatchObject({
    start: 23,
    end: 40,
    startConfirmed: false,
    endConfirmed: false,
  });
  expect((await admin.detail('42')).published).toEqual(published);
  expect(library.db.prepare('SELECT count(*) n FROM feedback').get()?.n).toBe(
    9,
  );
  expect(
    library.db.prepare('SELECT original FROM feedback LIMIT 1').get()?.original,
  ).toContain('ふしぎな話');
  const feedbackId = first.events[0].id;
  admin.command({ action: 'withdraw', vodId: '42', feedbackId });
  expect(() =>
    admin.command({ action: 'withdraw', vodId: '42', feedbackId }),
  ).toThrow(ConflictException);
  admin.command({
    ...base,
    verdict: 'missed',
    start: 79,
    end: 88,
    category: 'talk',
    reason: '雑談',
    importance: 4,
  });
  expect(admin.labels('42').events[0]).toMatchObject({
    verdict: 'missed',
    importance: 4,
    startConfirmed: true,
    endConfirmed: true,
  });
  const check = { ...base, verdict: 'reviewed', confirmRange: true };
  admin.command({ ...check, start: 0, end: 40 });
  admin.command({ ...check, start: 41, end: 120 });
  expect(admin.labels('42').complete).toBe(false);
  admin.command({ ...check, start: 40, end: 41 });
  expect(admin.labels('42').complete).toBe(true);
});
test('validates editorial fields, review boundaries and explicit confirmation before writing', async () => {
  const { key } = await admin.detail('42');
  const target = { vodId: '42', at: 34, key };
  for (const patch of [
    { at: 33 },
    { start: -1 },
    { end: 122 },
    { end: 33 },
    { start: 35 },
    { importance: 0 },
    { importance: 5.1 },
    { verdict: 'no' },
    { verdict: 'reviewed', start: 10, end: 20 },
    { verdict: 'missed', start: 10 },
    { reason: '<img>' },
    { category: 'www' },
    { extra: true },
  ]) {
    expect(() =>
      admin.command({ ...target, action: 'review', verdict: 'good', ...patch }),
    ).toThrow(BadRequestException);
  }
  for (const changes of [
    {},
    null,
    { category: 'new' },
    { title: '<b>' },
    { description: 'http://invalid.test' },
    { title: 'a'.repeat(81) },
    { playbackStartSeconds: 35 },
    { endSeconds: 34 },
    { endSeconds: 121 },
    { title: '名前', unknown: 'value' },
  ])
    expect(() =>
      admin.command({
        ...target,
        action: 'edit',
        changes,
        confirmPublish: true,
      }),
    ).toThrow(BadRequestException);
  expect(() =>
    admin.command({
      ...target,
      action: 'edit',
      changes: { title: 'タイトル' },
    }),
  ).toThrow(BadRequestException);
  expect((await admin.detail('42')).edits).toEqual([]);
  expect(admin.labels('42').events).toEqual([]);
});
test('rejects editing a stale catalog until it is repaired', async () => {
  const { key } = await admin.detail('42');
  const change = {
    action: 'edit',
    vodId: '42',
    key,
    at: 34,
    changes: { title: 'お知らせ' },
    confirmPublish: true,
  };
  admin.command({ action: 'refreshIndex', vodId: '42' });
  expect(() => admin.command(change)).toThrow(ConflictException);
  expect((await library.search({ q: 'ふしぎな話' })).total).toBe(0);
  expect(library.effective(result()).moments[0].title).toBe('ふしぎな話');
  indexPublished(library.db, result());
  admin.command(change);
  expect((await library.search({ q: 'お知らせ' })).total).toBe(1);
});

test('changes the viewer revision for a published correction but not for a review or heartbeat', async () => {
  const initial = library.status('42');
  expect(initial.revision).toMatch(/^[a-f0-9]{24}$/);
  expect(library.effective(result()).status.revision).toBe(initial.revision);
  const { key } = await admin.detail('42');
  admin.command({
    action: 'review',
    vodId: '42',
    key,
    at: 34,
    verdict: 'good',
  });
  library.db.exec("UPDATE archives SET seenAt=seenAt+1000 WHERE vodId='42'");
  expect(library.status('42').revision).toBe(initial.revision);
  admin.command({
    action: 'edit',
    vodId: '42',
    key,
    at: 34,
    changes: { title: 'お知らせ' },
    confirmPublish: true,
  });
  const edited = library.status('42');
  expect(edited.state).toBe(initial.state);
  expect(edited.revision).not.toBe(initial.revision);
  expect(library.effective(result()).status.revision).toBe(edited.revision);
  expect(library.status('47').revision).toBeUndefined();
});

test('reindexes and undoes in a single transaction and rejects stale clients and changed result versions', async () => {
  const db = library.db;
  const before = await admin.detail('42');
  expect(JSON.stringify(before)).not.toContain('private-value');
  const edit = {
    action: 'edit',
    vodId: '42',
    key: before.key,
    at: 34,
    changes: {
      title: '星空',
      category: 'surprise',
      playbackStartSeconds: 28,
      endSeconds: 49,
    },
    confirmPublish: true,
  };
  db.exec(
    "CREATE TRIGGER test_failure BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT,'fixture'); END;",
  );
  expect(() => admin.command(edit)).toThrow();
  db.exec('DROP TRIGGER test_failure;');
  expect((await admin.detail('42')).edits).toHaveLength(0);
  admin.command(edit);
  expect(() => admin.command(edit)).toThrow(ConflictException);
  const after = await admin.detail('42');
  expect(after.original).toEqual(before.original);
  expect(after.published?.momentCandidates[0]).toMatchObject(edit.changes);
  expect((await library.search({ q: '星空' })).items).toMatchObject([
    { vodId: '42', playbackStartSeconds: 28 },
  ]);
  expect(readCatalog(db, '42')?.momentCandidates[0].title).toBe('ふしぎな話');
  const shifted = result('legacy-b');
  shifted.momentCandidates[0].timestampSeconds = 35;
  indexPublished(db, shifted);
  const changed = await admin.detail('42');
  expect(changed.edits[0].matched).toBe(false);
  expect(changed.published?.momentCandidates[0].title).toBe('ふしぎな話');
  expect(changed.history).toHaveLength(1);
  expect(() => admin.command({ ...edit, key: after.key })).toThrow(
    ConflictException,
  );
  indexPublished(db, result());
  const restored = await admin.detail('42');
  expect(restored.published).toEqual(after.published);
  admin.command({
    action: 'undo',
    key: restored.key,
    vodId: '42',
    at: 34,
    confirmPublish: true,
  });
  expect((await admin.detail('42')).published).toEqual(before.published);
  expect((await library.search({ q: '星空' })).items).toHaveLength(0);
});
test('rejects overlap, preserves edits across changed neighbors and rechecks them on undo', async () => {
  const two = (play: number) => {
    const base = result();
    base.momentCandidates.unshift({
      ...base.momentCandidates[0],
      title: '次の場面',
      timestampSeconds: 60,
      timestamp: '00:01:00',
      playbackStartSeconds: play,
      endSeconds: 70,
    });
    return base;
  };
  const edit = async (at: number, changes?: Record<string, unknown>) => {
    const { key } = await admin.detail('42');
    return admin.command({
      vodId: '42',
      at,
      key,
      confirmPublish: true,
      ...(changes ? { action: 'edit', changes } : { action: 'undo' }),
    });
  };
  const db = library.db;
  indexPublished(db, two(50));
  await expect(edit(34, { endSeconds: 50.1 })).rejects.toThrow(
    BadRequestException,
  );
  await expect(edit(60, { playbackStartSeconds: 39.99 })).rejects.toThrow(
    BadRequestException,
  );
  expect((await admin.detail('42')).edits).toHaveLength(0);
  await edit(34, { title: '残すタイトル', endSeconds: 50 });
  await expect(edit(60, { playbackStartSeconds: 49 })).rejects.toThrow(
    BadRequestException,
  );
  indexPublished(db, two(48));
  const held = await admin.detail('42');
  expect(held.edits[0]).toMatchObject({
    timingHeld: true,
    changes: { endSeconds: 50 },
  });
  expect(held.published?.momentCandidates[1]).toMatchObject({
    title: '残すタイトル',
    endSeconds: 40,
  });
  expect(library.effective(two(48)).moments[1].endSeconds).toBe(40);
  expect(
    (await library.search({ q: '残すタイトル' })).items[0].endSeconds,
  ).toBe(40);
  indexPublished(db, two(50));
  expect(library.effective(two(50)).moments[1].endSeconds).toBe(50);
  await edit(34, { endSeconds: 38 });
  await edit(60, { playbackStartSeconds: 38, title: '次も残す' });
  await edit(34);
  expect(library.effective(two(50)).moments[0]).toMatchObject({
    title: '次も残す',
    playbackStartSeconds: 50,
  });
  expect((await admin.detail('42')).edits[0].timingHeld).toBe(true);
  expect(readCatalog(db, '42')?.momentCandidates[0].title).toBe('次の場面');
});

test('supports fractional legacy durations without accepting stale or unpublished results', async () => {
  const base = result('legacy-fractional');
  base.durationSeconds = 120.38;
  indexPublished(library.db, base);
  const update = async () => {
    const { key } = await admin.detail('42');
    return () =>
      admin.command({
        action: 'edit',
        at: 34,
        vodId: '42',
        key,
        confirmPublish: true,
        changes: { title: '休憩中の話', endSeconds: 120 },
      });
  };
  expect(await update()).not.toThrow();
  expect((await library.search({ q: '休憩中' })).items).toHaveLength(1);
  library.db.exec("UPDATE archives SET durationSeconds=130 WHERE vodId='42'");
  expect(await update()).toThrow(ConflictException);
  library.db.exec(
    "UPDATE archives SET durationSeconds=120,completedAt=NULL WHERE vodId='42'",
  );
  expect(await update()).toThrow(ConflictException);
});
test('separates missing inputs from absent metadata without exposing private source details', async () => {
  const original = (await admin.detail('42')).original;
  expect(original?.analysis.inputs.audio).toBeUndefined();
  expect(original?.analysis.inputs.chat).toBeUndefined();
  const partial = result('legacy-partial');
  partial.analysis = {
    algorithmVersion: 'legacy-partial',
    sources: {
      audio: { status: 'missing', path: 'private-value' },
      chat: { status: 'available', url: 'private-value' },
    },
  };
  indexPublished(library.db, partial);
  const detail = await admin.detail('42');
  for (const variant of [detail.basis, detail.original, detail.published]) {
    expect(variant?.analysis.inputs).toEqual({ audio: false, chat: true });
    expect(JSON.stringify(variant)).not.toContain('private-value');
  }
  expect(library.status('42', partial)).toMatchObject({
    audio: false,
    chat: true,
    state: 'partial',
  });
  partial.analysis = { sources: { audio: { status: 'other' }, chat: null } };
  expect(library.status('42', partial).audio).toBeUndefined();
});

test('ignores malformed optional legacy fields and whitelists evidence details', async () => {
  const sample = result('legacy-partial');
  Object.assign(sample.momentCandidates[0], {
    title: { hidden: 'private-value' },
    description: ['malformed'],
    reasons: 'invalid',
    evidenceTimes: [
      null,
      { source: 'chat', seconds: 34, raw: 'private-value' },
      { source: 'other', seconds: 22 },
    ],
    evidence: 'multiple',
    participantCount: ['malformed'],
    rankScore: 'private-value',
  });
  indexPublished(library.db, sample);
  const view = (await admin.detail('42')).published;
  expect(view?.momentCandidates[0]).toMatchObject({
    title: null,
    description: null,
    reasons: [],
    evidenceTimes: [{ source: 'chat', seconds: 34 }],
  });
  expect(JSON.stringify(view)).not.toContain('private-value');
});
test('separates automatic successes and displays only reviewed maintenance fields', async () => {
  const t = Date.now();
  library.db
    .exec(`INSERT INTO runs(kind,startedAt,finishedAt,stage,error) VALUES
  ('scheduled',1,10,'done',NULL),('advanced',11,20,'done',NULL),('manual',21,30,'done',NULL),
  ('scheduled',31,40,'waiting','capacity'),('scheduled',41,50,'failed','network')`);
  expect((await admin.overview()).maintenance).toBeNull();
  config.set('HIGHLIGHT_MONITORING', 'true');
  expect((await admin.overview()).maintenance?.stale).toBe(true);
  await mkdir(join(root, 'ops-v1'));
  const path = join(root, 'ops-v1', 'health.json');
  const meta = {
    version: 1,
    checkedAt: t,
    backupAt: t - 1000,
    backupBytes: 24234,
    issues: ['capacity', 'fixture-private', 'capacity'],
    secret: 'fixture-private',
  };
  await writeFile(path, JSON.stringify(meta));
  const first = await admin.overview();
  expect(first).toMatchObject({
    lastSuccess: 10,
    lastAdvancedSuccess: 20,
    maintenance: {
      stale: false,
      checkedAt: t,
      backupBytes: 24234,
      issues: ['capacity'],
    },
  });
  expect(JSON.stringify(first)).not.toContain('fixture-private');
  for (const when of [t - 21 * 60000, t + 5 * 60000]) {
    await writeFile(path, JSON.stringify({ ...meta, checkedAt: when }));
    expect((await admin.overview()).maintenance?.stale).toBe(true);
  }
  await writeFile(path, JSON.stringify(meta));
  await link(path, join(root, 'shadow'));
  expect((await admin.overview()).maintenance?.stale).toBe(true);
});
test('reads only fresh measured counters and drops log, secret, hardlink and stale file contents', async () => {
  const db = library.db;
  const monitor = new ArchiveMonitor(db, root, 'scheduled');
  monitor.stage('preparing', '43');
  const dir = join(root, 'cache-v2', '43');
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, '.worker.lock'), '{}');
  const path = join(dir, 'progress.json');
  await writeFile(
    path,
    JSON.stringify({
      stage: 'acquiring',
      vodId: '43',
      durationSeconds: 120,
      secret: 'fixture-secret',
    }),
  );
  await writeFile(
    join(dir, 'audio.partial.progress.json'),
    JSON.stringify({
      identity: { vodId: '43', durationSeconds: 120 },
      seconds: 60,
      tsBytes: 8400,
      access: 'fixture-secret',
    }),
  );
  const measured = await admin.overview();
  expect(measured.progress).toMatchObject({
    stage: 'acquiring',
    seconds: 60,
    tsBytes: 8400,
  });
  expect(measured.counts).toMatchObject({
    done: 1,
    running: 1,
    failed: 2,
    live: 1,
    expired: 1,
  });
  expect(JSON.stringify(measured)).not.toContain('fixture-secret');
  await link(path, join(dir, 'duplicate'));
  expect((await admin.overview()).progress).toBeNull();
  monitor.stage('advanced', '43');
  const asr = join(dir, 'asr-progress.json');
  await writeFile(
    asr,
    JSON.stringify({ selected: 6, completed: 3, raw: 'fixture-secret' }),
  );
  expect((await admin.overview()).progress).toEqual({
    selected: 6,
    completed: 3,
  });
  await utimes(asr, 0, 0);
  expect((await admin.overview()).progress).toEqual({});
  await utimes(join(root, '.worker.lock'), 0, 0);
  expect((await admin.overview()).recent).toBe(false);
  expect((await admin.overview()).counts.running).toBe(0);
});
