// Opt-in regression check. Run after "pnpm --filter api build" with Node 24.12.
// Only the scheduling, state, admin orders and search are real. All VODs,
// clocks, load averages, Twitch responses, publication objects and media work
// are synthetic. Disk and memory checks still use the actual test environment.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { inspect } = require('./check-archive-db.cjs');
const api = (file) => require('../apps/api/dist/highlights/' + file);
const { ArchiveLibrary } = api('archive-library.service');
const { ArchiveAdminService } = api('archive-admin.service');
const { HighlightWorkerService } = api('highlight-worker.service');
const { control, setControl } = api('archive-database');
const { ftsHealthy, readCatalog } = api('archive-catalog');

const permanent = '1005';
const ticks = 34 * 24 * 6;
const epoch = Date.UTC(2026, 1, 1);
const busy = new Set([1, 2, 3, 397, 967, 2009, 2880, 4000, 4222]);
const outages = new Set([31, 200, 201, 202, 203, 204, 205, 206, 1240, 3240]);
const listingErrors = new Set([337, 1910, 2111]);
const limited = new Set([503, 4003]);
const replacements = new Set([1017, 3011]);
const syntheticVod = (n) => ({
  id: String(1000 + n),
  title: '定期試験 ' + n,
  createdAt: new Date(Date.now() - 4_000_000).toISOString(),
  duration: '20m',
  type: 'archive',
  streamId: '44' + n,
});

async function simulate(library, config) {
  const db = library.db;
  const admin = new ArchiveAdminService(library, config);
  let tick = 0;
  let writeCheck;
  const counts = {
    lists: 0,
    reads: 0,
    attempts: 0,
    paused: 0,
    loadWaits: 0,
    blocked: 0,
    apiErrors: 0,
    storageErrors: 0,
    rateLimited: 0,
    searches: 0,
    repaired: 0,
    restarts: 0,
    interrupted: 0,
    orders: 0,
    staleOrders: 0,
    updated: 0,
    conflicts: 0,
  };
  const records = new Map(),
    attempts = new Map();
  const videos = [];
  const twitch = {
    async getAllArchiveVideosByLogin() {
      if (outages.has(tick)) throw new Error('Test outage');
      if (limited.has(tick))
        throw Object.assign(new Error('Twitch 429'), { retryAt: Date.now() + 1_200_000 });
      return videos;
    },
    async getStreamByLogin() {
      return null;
    },
  };
  const storage = {
    isR2Enabled: () => true,
    async listAnalysisRefs() {
      counts.lists++;
      if (listingErrors.has(tick)) throw new Error('Test listing error');
      return Array.from(records, ([vodId, row]) => ({ vodId, etag: row.etag, ref: vodId }));
    },
    async getAnalysis(id) {
      counts.reads++;
      return records.get(id)?.doc ?? null;
    },
  };

  function makeWorker() {
    const worker = new HighlightWorkerService(config, twitch, storage, {});
    worker.processVod = async (video, context) => {
      const id = video.id;
      const tried = attempts.get(id) ?? 0;
      counts.attempts++;
      attempts.set(id, tried + 1);
      const old = records.get(id);
      // The worker catches processing errors. Verify the precondition outside
      // its catch block so a guard failure cannot look like a planned retry.
      writeCheck = { expected: context.guard?.expectedEtag, stored: old?.etag ?? null };
      if (id === permanent || (Number(id) % 9 === 0 && !tried))
        throw new Error('Synthetic media failure');
      if (old) counts.updated++;
      const doc = {
        vodId: id,
        durationSeconds: 1200,
        momentCandidates: [
          { timestampSeconds: 120, chatScore: 26, audioScore: 56, timestamp: '00:02:00' },
        ],
      };
      records.set(id, { doc, etag: 'e' + (tried + 1) });
      return {};
    };
    return worker;
  }

  function requestReplacement(id) {
    const snapshot = db.prepare('SELECT snapshot FROM catalog WHERE vodId=?').get(id)?.snapshot;
    assert.ok(snapshot, 'Missing publication at tick ' + tick);
    const order = { action: 'reanalyze', vodId: id, confirmPublish: true, snapshot };
    assert.throws(
      () => admin.command({ ...order, snapshot: '0'.repeat(64) }),
      (err) => err.getStatus() === 409,
    );
    counts.staleOrders++;
    assert.equal(admin.command(order).accepted, true);
    counts.orders++;
    if (replacements.has(tick)) {
      // A different publisher wins after the operator sees the confirmation.
      const { doc } = records.get(id);
      records.set(id, {
        etag: 'external-' + tick,
        doc: { ...doc, momentCandidates: [{ ...doc.momentCandidates[0], audioScore: 75 }] },
      });
    }
  }

  async function runOnce(worker) {
    const last = control(db, 'lastSync');
    const attempted = counts.attempts;
    writeCheck = undefined;
    let result;
    try {
      result = await worker.run({ scheduled: true });
    } catch (error) {
      if (outages.has(tick)) {
        assert.match(error.message, /Test outage/);
        counts.apiErrors++;
        assert.equal(control(db, 'lastSync'), last);
      } else if (listingErrors.has(tick)) {
        assert.match(error.message, /Test listing error/);
        counts.storageErrors++;
      } else if (limited.has(tick)) {
        counts.rateLimited++;
        assert.equal(Number(control(db, 'twitchRetryAt')), Date.now() + 1_200_000);
      } else throw error;
      return;
    }
    assert.ok(result.target <= 1 && counts.attempts - attempted <= 1);
    if (writeCheck) {
      assert.equal(writeCheck.expected, writeCheck.stored);
      assert.ok(!writeCheck.stored?.startsWith('external-'), 'Replaced original must survive');
    }
    if (result.failed.some((x) => x.reason === 'publication_conflict')) counts.conflicts++;
    if (busy.has(tick)) {
      assert.equal(result.waiting, 'load');
      assert.equal(result.target, 0);
      assert.equal(counts.attempts, attempted);
      assert.equal(control(db, 'lastSync'), last);
      counts.loadWaits++;
    } else if (result.waiting === 'paused') counts.paused++;
    else if (result.waiting === 'rate_limited') counts.blocked++;
    else if (result.waiting) throw new Error('Unexpected deferral: ' + result.waiting);
  }

  // Keep the production thresholds. Feed known samples into the isolated Node
  // process so the 34-day workload does not depend on a host's one-minute load.
  const cores = os.availableParallelism();
  os.loadavg = () => [(busy.has(tick) ? 1.2 : 0.15) * cores, 0, 0];
  Date.now = () => epoch + tick * 600_000;
  let worker = makeWorker();
  for (let i = 0; i <= 6; i++) videos.push(syntheticVod(i));
  for (; tick < ticks; tick++) {
    if (tick > 0 && tick % 72 === 0) {
      videos.unshift(syntheticVod(6 + tick / 72));
      if (videos.length > 16) videos.pop();
    }
    if ([1050, 3050].includes(tick)) {
      db.prepare("UPDATE jobs SET stage='preparing' WHERE vodId=?").run(videos[3].id);
      db.prepare("INSERT INTO runs(kind,startedAt,stage) VALUES('scheduled',?,'preparing')").run(
        Date.now() - 200_000,
      );
      counts.interrupted++;
    }
    if (tick > 0 && tick % 31 === 0) {
      worker = makeWorker();
      counts.restarts++;
    }
    if (tick === 1700) db.exec('DROP TABLE archive_fts');
    if (tick === 2100 || tick === 4100) {
      db.exec("UPDATE archive_fts SET body='damaged' WHERE rowid=1");
      assert.equal(ftsHealthy(db), false);
    }
    if (tick === 88 || tick === 2000) setControl(db, 'paused', '1');
    if (tick === 93 || tick === 2003) setControl(db, 'paused', '0');
    if (listingErrors.has(tick)) db.exec("DELETE FROM controls WHERE name='r2Inventory'");
    if (tick % 997 === 20) requestReplacement(videos[1].id);
    await runOnce(worker);
    if (tick % 28 === 0 || tick === 206) {
      const result = await library.search({ q: '定期試験' });
      if (tick === 206) assert.equal(result.total, 0);
      for (const hit of result.items) {
        assert.equal(hit.availability, 'available');
        assert.ok(videos.some((v) => v.id === hit.vodId));
        assert.ok(records.has(hit.vodId));
        assert.notEqual(hit.vodId, permanent);
      }
      counts.searches++;
    }
    if ([1700, 2100, 4100].includes(tick)) {
      assert.ok(ftsHealthy(db));
      counts.repaired++;
    }
  }
  assert.equal(attempts.get(permanent), 5);
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get().n, 4320);
  assert.equal(db.prepare('SELECT count(*) n FROM runs WHERE finishedAt IS NULL').get().n, 0);
  // Check the committed WAL with a fresh connection first. A long-lived FTS
  // reader can report a stale checksum until its first read after a commit
  // by another connection. Compare all documents on this connection as well.
  const file = path.join(config.get('HIGHLIGHT_WORKER_TEMP_DIR'), 'worker-v2.sqlite');
  const verified = inspect(file);
  assert.ok(verified.ok && verified.matches && verified.catalog);
  assert.ok(ftsHealthy(db));
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const v of videos) {
    assert.equal(library.status(v.id).state, 'complete');
    assert.equal(readCatalog(db, v.id).vodId, v.id);
  }
  assert.equal(library.status('1000').availability, 'expired');
  assert.equal(counts.apiErrors, outages.size);
  assert.equal(counts.storageErrors, listingErrors.size);
  assert.equal(counts.rateLimited, limited.size);
  assert.equal(counts.paused, 8);
  assert.equal(counts.loadWaits, busy.size);
  assert.equal(counts.blocked, 2);
  assert.equal(records.size, 73);
  assert.equal(counts.searches, 176);
  assert.equal(counts.repaired, 3);
  assert.equal(counts.interrupted, 2);
  assert.equal(counts.orders, 5);
  assert.equal(counts.staleOrders, counts.orders);
  assert.equal(counts.updated, counts.orders - replacements.size);
  assert.equal(counts.conflicts, replacements.size);
  assert.equal(
    [...records.values()].filter((x) => x.etag.startsWith('external-')).length,
    replacements.size,
  );
  return { ticks, stored: records.size, documents: verified.docs, ...counts };
}

async function main() {
  const tmp = fs.mkdtempDisposableSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-schedule-'));
  const values = {
    HIGHLIGHT_WORKER_TEMP_DIR: tmp.path,
    HIGHLIGHT_ANALYSIS_DIR: path.join(tmp.path, 'out'),
    HIGHLIGHT_R2_INVENTORY_SECONDS: '3600',
    R2_ENDPOINT: 'http://127.0.0.1:1',
    R2_BUCKET: 'test',
    R2_ACCESS_KEY_ID: 'test',
  };
  const config = { get: (key) => values[key] };
  const library = new ArchiveLibrary(config);
  const realNow = Date.now;
  const realLoad = os.loadavg;
  const { log, warn, error } = console;
  try {
    const started = performance.now();
    // Thousands of normal worker messages would hide any assertion failure.
    console.log = console.warn = console.error = () => {};
    const summary = await simulate(library, config);
    log(
      JSON.stringify({
        ...summary,
        wallSeconds: (performance.now() - started) / 1000,
        maxRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  } finally {
    Date.now = realNow;
    os.loadavg = realLoad;
    Object.assign(console, { log, warn, error });
    await library.onModuleDestroy();
    tmp.remove();
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
