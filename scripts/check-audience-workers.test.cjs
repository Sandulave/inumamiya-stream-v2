// Integration checks against the actual built workers. All files are temporary.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { AudienceController } = require('../apps/api/dist/analytics/audience.controller');
const { AnalyticsService } = require('../apps/api/dist/analytics/analytics.service');
const { AudienceStore } = require('../apps/api/dist/analytics/audience-store');
const { openAudience } = require('../apps/api/dist/analytics/audience-schema');
const { DAY } = require('../apps/api/dist/analytics/audience-contract');

function setup(t, enabled = true, admin = true) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'qa-aud-workers-'));
  const file = path.join(root, 'stats.sqlite');
  const vars = {
    HIGHLIGHT_WORKER_TEMP_DIR: root,
    ANALYTICS_DB_PATH: file,
    ANALYTICS_API_TOKEN: randomUUID(),
    ANALYTICS_COLLECTION: enabled ? 'true' : 'false',
    ANALYTICS_ADMIN_PASSWORD: admin ? randomUUID() : '',
  };
  const config = { get: (name) => vars[name] };
  const auth = new AnalyticsService(config);
  const service = new AudienceController(auth, config);
  t.after(() => {
    service.onModuleDestroy();
    auth.onModuleDestroy();
    fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 70 });
  });
  const token = 'Bearer ' + vars.ANALYTICS_API_TOKEN;
  return {
    service,
    root,
    config,
    auth,
    file,
    report: (period = '7') => service.dashboard(token, period),
    post: (e) => service.collect(token, e),
  };
}
function draft() {
  return {
    visitor: 'd'.repeat(64),
    device: 'desktop',
    client: 'e'.repeat(64),
    batch: {
      visit: randomUUID(),
      view: randomUUID(),
      seq: 0,
      page: 'home',
      previous: 'none',
      source: 'direct',
      vod: '',
      v: 1,
      events: [{ kind: 'open' }],
    },
  };
}
const status = (expected) => (e) => e?.getStatus?.() === expected;

test('invalid requests and missing configuration create no file', async (t) => {
  const { service, post, report, file } = setup(t, true, false);
  service.onModuleInit();
  await assert.rejects(report('seven'), status(400));
  await assert.rejects(service.dashboard(undefined, '7'), status(401));
  await assert.rejects(post(draft()), status(503));
  assert.equal(fs.existsSync(file), false);
});
test('a new admin-only installation has a cleanup clock before any visits', async (t) => {
  const { service, auth, config, report, post, file } = setup(t, false);
  service.onModuleInit();
  const r = await report();
  assert.equal(r.enabled, false);
  assert.ok(r.purgedAt > Date.now() - 60_000);
  assert.equal(r.current.views, 0);
  assert.ok(fs.existsSync(file));
  assert.ok(
    auth.authenticate({ password: config.get('ANALYTICS_ADMIN_PASSWORD'), client: 'b'.repeat(64) }),
  );
  await assert.rejects(post(draft()), status(503));
});
test('a busy writer fails closed while an existing reader and the HTTP loop stay usable', async (t) => {
  const { service, post, report, file } = setup(t);
  await post(draft());
  const r = await Promise.all(Array.from({ length: 15 }, () => report()));
  assert.equal(r[0].current.views, 1);
  assert.equal(r[0].generatedAt, r.at(-1).generatedAt);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const stuck = post(draft());
    const failure = assert.rejects(stuck, status(503));
    const alive = await Promise.race([
      stuck.then(
        () => false,
        () => false,
      ),
      delay(20, true),
    ]);
    assert.equal(alive, true);
    assert.equal((await service.reader.request({ op: 'report', days: 7 })).current.views, 1);
    await failure;
    db.exec('ROLLBACK');
    await delay(2100);
    await post(draft());
    assert.equal((await report()).current.views, 2);
  } finally {
    db.close();
  }
});
test('forced termination loses no committed records, drops duplicate delivery, recovers after cooldown', async (t) => {
  const { service, file, post, report } = setup(t);
  const first = draft();
  await post(first);
  await report();
  await Promise.all([service.writer.thread.terminate(), service.reader.thread.terminate()]);
  await assert.rejects(post(draft()), status(503));
  await delay(2150);
  await post(first);
  await post(draft());
  assert.equal((await report()).current.views, 2);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
});
test('stopping collection still retires existing data and leaves the report available', async (t) => {
  const { auth, config, post, report, file } = setup(t, false);
  const db = openAudience(file);
  const store = new AudienceStore(db, randomUUID());
  store.accept(draft(), Date.now() - 105 * DAY);
  store.accept(draft(), Date.now());
  db.close();
  await assert.rejects(post(draft()), status(503));
  const paused = new AudienceController(auth, config);
  try {
    paused.onModuleInit();
    assert.equal(await paused.writer.request({ op: 'ready' }), true);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(reader.prepare('select count(*) n from audience_views').get().n, 1);
    } finally {
      reader.close();
    }
    const r = await report();
    assert.equal(r.enabled, false);
    assert.ok(r.purgedAt);
    assert.equal(r.current.views, 1);
  } finally {
    paused.onModuleDestroy();
  }
});
test('a damaged file is preserved, credentials and filesystem details do not leak, clean reopen works', async (t) => {
  const { service, post, file, report } = setup(t);
  fs.writeFileSync(file, 'fixture-unreadable');
  await assert.rejects(
    post(draft()),
    (e) =>
      status(503)(e) &&
      !JSON.stringify(e).includes('fixture-unreadable') &&
      !JSON.stringify(e).includes(file),
  );
  assert.equal(fs.readFileSync(file, 'utf8'), 'fixture-unreadable');
  fs.renameSync(file, file + '.saved');
  await delay(2150);
  await post(draft());
  assert.equal((await report()).current.views, 1);
  service.onModuleDestroy();
  assert.equal(await service.writer.request({ op: 'ready' }), undefined);
});
