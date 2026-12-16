// Offline QA only. No environment configuration, HTTP, or production DB paths.
// Build apps/api first. All writes go to a fresh OS temporary directory.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { performance } = require('node:perf_hooks');
const { AudienceStore } = require('../apps/api/dist/analytics/audience-store');
const { validEnvelope, DAY } = require('../apps/api/dist/analytics/audience-contract');
const { report } = require('../apps/api/dist/analytics/audience-report');
const { openAudience, purgeAudience } = require('../apps/api/dist/analytics/audience-schema');
const { sceneVersion } = require('../apps/api/dist/highlights/scene-version');

const digest = (name) =>
  createHash('sha256')
    .update('qa:' + name)
    .digest('hex');
function scenes(db, vod) {
  return db
    .prepare(
      "SELECT at,play,stop,title,detail,importance,categories FROM search_docs WHERE kind='moment' AND vodId=? ORDER BY importance DESC",
    )
    .all(vod)
    .filter((d) => d.stop && d.stop > d.play)
    .map((d) => ({
      at: d.at,
      rev: sceneVersion(d.at, d.play, d.stop, d.title, d.detail, d.importance, d.categories),
      slot: Math.floor(d.play / 300),
      duration: d.stop - d.play,
    }));
}
function catalog(db) {
  const ids = db.prepare('SELECT vodId FROM catalog ORDER BY vodId DESC LIMIT 25').all();
  return ids.map((r) => ({ vod: r.vodId, rows: scenes(db, r.vodId) })).filter((r) => r.rows.length >= 5);
}
const sample = Array.from({ length: 16 }, (_, id) => ({
  vod: String(10000 + id),
  rows: Array.from({ length: 18 }, (_, i) => ({
    at: 300 * i + 22,
    slot: i,
    duration: 20,
    rev: digest(id + '/' + i).slice(0, 16),
  })),
}));
function* session(i, now, videos = sample, minutes = 4) {
  const browser = i % 4 === 1 ? 'regular' + (i % 23) : 'visitor' + i;
  const visit = randomUUID(),
    visitor = digest(browser),
    client = digest('n' + i);
  const device = ['mobile', 'desktop', 'mobile', 'tablet', 'desktop'][i % 5];
  const source = ['direct', 'x', 'search', 'twitch', 'other', 'discord', 'direct'][i % 7];
  const live = i % 5 === 0;
  const page = live ? 'live' : 'home';
  function view(page, vod, previous, source) {
    let seq = 0;
    const view = randomUUID();
    return (events) => ({
      batch: { v: 1, view, visit, seq: seq++, page, vod, source, previous, events },
      client,
      device,
      visitor,
    });
  }
  const first = view(page, '', 'none', source);
  const open = { kind: 'open' };
  yield [now, first([open, { kind: 'feature', name: live ? 'chat' : 'archiveList' }])];
  if (live) {
    for (let n = 0; n < minutes * 2; n++)
      yield [
        now + (n + 1) * 30000,
        first([{ kind: 'watch', media: 'live', ms: 30000, start: !n, slot: i % 11 }]),
      ];
    return;
  }
  const { vod, rows } = videos[i % 3 === 0 ? 0 : i % videos.length];
  const second = view('archive', vod, page, 'internal');
  const seen = rows.slice(0, Math.min(8, rows.length));
  const index = i % 11 < 5 ? 0 : i % 11 === 5 ? seen.length - 1 : i % seen.length;
  const { at, rev, slot, duration } = seen[index];
  const order = i % 9 ? 'story' : 'timestamp';
  const show = seen.map(({ at, rev }, j) => ({
    kind: 'show',
    at,
    rev,
    sort: order,
    rank: j + 1,
    image: i % 7 !== 0,
  }));
  const pick = i % 13 !== 0;
  yield [
    now + 6000,
    second([
      open,
      ...show,
      ...(pick ? [{ kind: 'pick', at, rev }] : []),
      {
        kind: 'feature',
        name: [
          'graphChat',
          'search',
          'chat',
          'chapter',
          'graphAudio',
          'order',
          'filter',
          'speechSearch',
        ][i % 8],
      },
      ...(i % 7 === 1 ? [{ kind: 'save', at, rev }] : []),
      ...(i % 17 === 1 ? [{ kind: 'share', at, rev }] : []),
    ]),
  ];
  if (!pick || i % 17 === 0) return;
  const complete = i % 9 > 1;
  const steps = complete ? minutes * 2 : 1;
  for (let n = 0; n < steps; n++) {
    const ms = complete ? 30000 : Math.min(8000, duration * 500);
    const total = 30000 * n + ms;
    const progress = {
      kind: 'progress',
      at,
      rev,
      n: 1,
      origin: 'list',
      linked: true,
      ms: Math.round(Math.min(duration * 1000, total)),
      bounded: true,
      complete: complete && total >= duration * 1000,
      after: Math.round(Math.max(0, total - duration * 1000)),
      adjust: !complete && i % 2 === 0,
    };
    yield [
      now + 6000 + total,
      second([{ kind: 'watch', media: vod, ms, start: !n, slot: slot + Math.floor(n / 10) }, progress]),
    ];
  }
}
function seedPreview(env, count = 34) {
  // Only an isolated startPreview instance can reach this path.
  assert.match(path.basename(env.dir), /^archive-v2-preview-[a-zA-Z0-9]{6}$/);
  assert.match(env.origin, /^https?:\/\/127\.0\.0\.1:\d+$/);
  const all = catalog(env.db);
  const actual = all.filter((r) => r.vod.length >= 9);
  const videos = actual.length ? actual : all;
  assert.ok(videos.length);
  const db = openAudience(path.join(env.dir, 'stats.sqlite'));
  try {
    const store = new AudienceStore(db, randomUUID());
    const today = Date.parse(
      new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10) + 'T00:00:00+09:00',
    );
    let i = 0;
    for (let d = 63; d >= 0; d--) {
      const traffic = Math.floor(count * (1.06 + 0.34 * Math.sin(d * 1.95) + 0.18 * Math.cos(d * 0.44)));
      for (let j = 0; j < traffic; j++) {
        const time =
          today -
          d * DAY +
          Math.floor(
            ((j + 0.5) / traffic) * (d ? DAY - 600000 : Math.max(0, Date.now() - today - 600000)),
          );
        for (const [at, item] of session(i++, time, videos, j % 3 === 0 ? 6 : 3)) {
          assert.ok(validEnvelope(item));
          assert.equal(store.accept(item, at), 'ok');
        }
      }
    }
  } finally {
    db.close();
  }
}
module.exports = { seedPreview, session, catalog };
function stats(samples) {
  samples.sort((a, b) => a - b);
  const q = (p) =>
    Number(samples[Math.min(samples.length - 1, Math.floor(p * samples.length))].toFixed(3));
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}
function trial(daily, days, minutes) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'qa-audience-'));
  const file = path.join(root, 'mock.sqlite');
  const db = openAudience(file);
  let i = 0,
    bytes = 0,
    batches = 0,
    events = 0,
    latency = [];
  const now = Date.parse('2026-12-15T23:59:59+09:00');
  const store = new AudienceStore(db, randomUUID());
  try {
    const begin = performance.now(),
      cpu = process.cpuUsage();
    for (let day = days; day > 0; day--) {
      for (let j = 0; j < daily; j++) {
        const time = now - day * DAY + 1000 + Math.round((j / daily) * (DAY - minutes * 60000 - 10000));
        for (const [at, input] of session(i++, time, sample, minutes)) {
          ++batches;
          events += input.batch.events.length;
          bytes += Buffer.byteLength(JSON.stringify(input.batch));
          const t = performance.now();
          assert.ok(validEnvelope(input));
          const status = store.accept(input, at);
          assert.equal(status, 'ok');
          if (latency.length < 50000) latency.push(performance.now() - t);
          else if (batches % 19 === 0) latency[(batches / 19) % 50000] = performance.now() - t;
        }
      }
      while (purgeAudience(db, now - day * DAY + 1000)) {}
    }
    const elapsed = performance.now() - begin;
    const load = process.cpuUsage(cpu);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const views = db.prepare('SELECT count(*) n FROM audience_views').get().n;
    const dbBytes = fs.statSync(file).size;
    const reports = [];
    for (const period of [1, 7, 30, 90]) {
      const start = performance.now();
      const result = report(db, path.join(root, 'absent.sqlite'), period, now);
      const ms = performance.now() - start;
      assert.ok(result.current.views > 0);
      assert.equal(result.current.visits, Math.min(period, days) * daily);
      reports.push({
        period,
        ms: +ms.toFixed(2),
        pv: result.current.views,
        visits: result.current.visits,
        visitors: result.current.visitors,
        scenes: result.scenes.length,
        bytes: Buffer.byteLength(JSON.stringify(result)),
      });
    }
    const integrity = db.prepare('PRAGMA quick_check').get().quick_check;
    assert.equal(integrity, 'ok');
    const start = performance.now();
    while (purgeAudience(db, now + DAY)) {}
    const purgeMs = performance.now() - start;
    const peakKB = process.resourceUsage().maxRSS;
    console.log(
      JSON.stringify({
        synthetic: true,
        platform: process.platform,
        node: process.version,
        daily,
        days,
        minutes,
        visits: i,
        views,
        batches,
        events,
        requestBytes: bytes,
        dbBytes,
        writeMs: +elapsed.toFixed(1),
        cpuMs: (load.user + load.system) / 1000,
        peakKB,
        purgeMs: +purgeMs.toFixed(2),
        latency: stats(latency),
        reports,
        integrity,
      }),
    );
  } finally {
    db.close();
    for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
    fs.rmdirSync(root);
  }
}
if (require.main === module) {
  const values = process.argv.slice(2).map(Number);
  const [daily = 100, days = 90, minutes = 4] = values;
  assert.ok([daily, days, minutes].every((n) => Number.isInteger(n) && n >= 1));
  assert.ok(daily <= 5000 && days <= 90 && minutes <= 30 && daily * days * minutes <= 500000);
  trial(daily, days, minutes);
}
