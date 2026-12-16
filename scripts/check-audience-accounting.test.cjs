// Cross-check the built SQL report against a ledger of intended actions.
// No database tables, period helpers or query logic from the report are
// used to calculate expectations. Run after "pnpm --filter api build".
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AudienceStore } = require('../apps/api/dist/analytics/audience-store');
const { openAudience, purgeAudience } = require('../apps/api/dist/analytics/audience-schema');
const { report } = require('../apps/api/dist/analytics/audience-report');
const { validEnvelope } = require('../apps/api/dist/analytics/audience-contract');

const instant = Date.parse('2024-03-01T23:59:59+09:00');
const day = 86400000;
const calendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const count = (rows, field) => new Set(rows.map((r) => r[field])).size;
const sum = (rows, field) => rows.reduce((n, r) => n + Number(r[field]), 0);

function timeline() {
  const rows = [];
  // Include both sides of midnight, the new year, and February 29.
  // Visit IDs are deliberately scoped to a browser, not a page.
  for (let age = 110; age >= 0; age--) {
    for (let j = 0; j < 12; j++) {
      const i = (110 - age) * 12 + j;
      const ms = instant - age * day - (j === 0 ? day - 1000 : j === 11 ? 0 : (11 - j) * 7200000);
      const visitor = (i % 5 === 0 ? 1000 + i : i % 29).toString(16).padStart(64, '0');
      const visit = randomUUID();
      const device = ['desktop', 'mobile', 'tablet'][i % 3];
      const live = i % 8 === 0;
      const source = i % 2 ? 'search' : 'twitch';
      rows.push({
        age,
        ms,
        visitor,
        visit,
        device,
        day: calendar.format(ms),
        source,
        page: live ? 'live' : 'home',
        previous: 'none',
        start: live && i % 16 === 0,
        duration: i % 16 === 0 ? 3000 : 0,
      });
      if (i % 9 === 0) continue;
      const shown = i % 7 !== 0,
        link = i % 13 === 0,
        picked = !link && i % 3 !== 0;
      const start = (picked || link) && i % 11 !== 0;
      const twice = start && picked && i % 17 === 0;
      const after = start ? [0, 9999, 10000, 59999, 60000, 66700][i % 6] : 0;
      const completed = start && i % 5 !== 0;
      rows.push({
        age,
        ms,
        visitor,
        visit,
        device,
        day: calendar.format(ms),
        source: 'internal',
        page: 'archive',
        previous: live ? 'live' : 'home',
        vod: String(20800 + (i % 4)),
        at: 30 + (i % 5) * 13,
        rev: i % 2 ? 'e'.repeat(16) : '0'.repeat(16),
        rank: 1 + (i % 14),
        image: i % 5 === 0,
        sort: i % 7 === 1 ? 'deck' : 'story',
        shown,
        link,
        picked,
        start,
        twice,
        after,
        completed,
        saved: i % 10 === 0,
        shared: i % 8 === 0,
        duration: (start ? 8000 : 0) + after + (twice ? 6000 : 0),
      });
    }
  }
  return rows;
}

function submit(store, r, reversed) {
  const view = randomUUID(),
    { visit, visitor, device, page, source, previous, vod = '' } = r;
  const open = [{ kind: 'open' }];
  const chunks = [open];
  if (page !== 'archive') {
    if (r.start) open.push({ kind: 'watch', media: 'live', start: true, ms: 3000, slot: 0 });
  } else {
    const key = { at: r.at, rev: r.rev };
    if (r.shown) open.push({ kind: 'show', ...key, rank: r.rank, image: r.image, sort: r.sort });
    if (r.saved) open.push({ kind: 'save', ...key });
    if (r.shared) open.push({ kind: 'share', ...key });
    if (r.picked) open.push({ kind: 'pick', ...key });
    if (r.start) {
      const clock = { kind: 'watch', media: vod, slot: 0 };
      const checkpoint = {
        kind: 'progress',
        ...key,
        origin: r.link ? 'link' : r.sort === 'deck' ? 'deck' : 'list',
        n: 1,
        linked: r.picked && r.shown,
        bounded: true,
        adjust: false,
      };
      chunks.push([
        { ...clock, start: true, ms: 3000 },
        { ...checkpoint, ms: 3000, complete: false, after: 0 },
      ]);
      const k = [{ ...clock, start: false, ms: 5000 + Math.min(r.after, 50000) }];
      if (r.after > 50000) k.push({ ...clock, start: false, ms: r.after - 50000 });
      k.push({ ...checkpoint, ms: 8000, complete: r.completed, after: r.after });
      chunks.push(k);
      if (r.twice)
        chunks.push([
          { kind: 'pick', ...key },
          { ...clock, start: true, ms: 6000 },
          { ...checkpoint, n: 2, ms: 6000, complete: false, after: 0 },
        ]);
    }
  }
  const envelopes = chunks.map((events, seq) => ({
    visitor,
    device,
    client: visitor,
    batch: { v: 1, visit, view, page, previous, source, vod, seq, events },
  }));
  if (reversed) envelopes.reverse();
  for (const input of envelopes) {
    assert.ok(validEnvelope(input));
    assert.equal(store.accept(input, r.ms), 'ok');
    assert.equal(store.accept(input, r.ms), 'replay');
  }
}

function compareWindow(report, ledger, days) {
  const active = ledger.filter((r) => r.age < days);
  const visitors = new Set(active.map((r) => r.visitor));
  const prior = new Set(ledger.filter((r) => r.age >= days && r.age < 90).map((r) => r.visitor));
  const who = [...visitors];
  const archives = active.filter((r) => r.page === 'archive');
  const live = active.filter((r) => r.page === 'live');
  const { current: c } = report;
  assert.equal(report.disputed, 0);
  assert.equal(c.views, active.length);
  assert.equal(c.visitors, visitors.size);
  assert.equal(c.visits, count(active, 'visit'));
  assert.equal(c.priorVisitors, who.filter((v) => prior.has(v)).length);
  assert.equal(
    c.repeat,
    who.filter(
      (v) =>
        prior.has(v) ||
        count(
          active.filter((r) => r.visitor === v),
          'visit',
        ) > 1,
    ).length,
  );
  assert.equal(c.liveViews, live.length);
  assert.equal(c.archiveViews, archives.length);
  assert.equal(c.archivePicks, sum(archives, 'picked') + sum(archives, 'twice'));
  assert.equal(c.archiveStarts, sum(archives, 'start') + sum(archives, 'twice'));
  assert.equal(c.archiveMs, sum(archives, 'duration'));
  assert.equal(c.liveMs, sum(live, 'duration'));
  assert.equal(c.liveStarts, sum(live, 'start'));
  for (const [group, field] of [
    [report.trend.day, 'day'],
    [report.devices, 'device'],
    [report.pages, 'page'],
    [report.sources, 'source'],
  ]) {
    assert.equal(group.length, count(active, field));
    for (const bucket of group) {
      const rows = active.filter((r) => r[field] === bucket.label);
      assert.equal(bucket.views, rows.length);
      assert.equal(bucket.visitors, count(rows, 'visitor'));
      assert.equal(bucket.visits, count(rows, 'visit'));
    }
  }
  for (const { label, views } of report.transitions)
    assert.equal(views, archives.filter((r) => r.previous + '>archive' === label).length);
  assert.equal(sum(report.transitions, 'views'), archives.length);
  assert.equal(report.archives.length, count(archives, 'vod'));
  for (const a of report.archives) {
    const rows = archives.filter((r) => r.vod === a.vod);
    const played = rows.filter((r) => r.start);
    const all = ledger.filter((r) => r.vod === a.vod && r.age < 90 && r.start);
    assert.equal(a.views, rows.length);
    assert.equal(a.ms, sum(rows, 'duration'));
    assert.equal(a.viewers, count(played, 'visitor'));
    assert.equal(
      a.repeat,
      new Set(
        played
          .filter(
            (r) =>
              count(
                all.filter((p) => p.visitor === r.visitor),
                'visit',
              ) > 1,
          )
          .map((r) => r.visitor),
      ).size,
    );
    assert.equal(sum(a.positions, 'ms'), a.ms);
    assert.equal(sum(a.positions, 'starts'), a.starts);
  }
  const scenes = archives.filter((r) => r.shown || r.picked || r.start || r.saved || r.shared);
  assert.equal(report.scenes.length, new Set(scenes.map((r) => [r.vod, r.at, r.rev].join('/'))).size);
  for (const s of report.scenes) {
    const rows = scenes.filter((r) => r.vod === s.vod && r.at === s.at && r.rev === s.rev);
    const seen = rows.filter((r) => r.shown);
    const playing = rows.filter((r) => r.start);
    assert.equal(s.shown, seen.length);
    assert.equal(s.exposed, count(seen, 'visitor'));
    assert.equal(s.links, sum(playing, 'link'));
    assert.equal(s.converted, seen.filter((r) => r.picked && r.start).length);
    assert.equal(
      s.linkedViewers,
      count(
        seen.filter((r) => r.picked && r.start),
        'visitor',
      ),
    );
    assert.equal(s.starts, playing.length + sum(playing, 'twice'));
    assert.equal(s.viewers, count(playing, 'visitor'));
    assert.equal(s.completed, sum(playing, 'completed'));
    assert.equal(s.ms, playing.length * 8000 + sum(playing, 'twice') * 6000);
    assert.equal(s.ten, playing.filter((r) => r.after >= 10000).length);
    assert.equal(s.minute, playing.filter((r) => r.after >= 60000).length);
    assert.equal(s.tail, sum(playing, 'after'));
    assert.equal(s.saves, sum(rows, 'saved'));
    assert.equal(s.savedViews, sum(seen, 'saved'));
    assert.equal(s.shares, sum(rows, 'shared'));
    assert.equal(sum(s.strata, 'shown'), seen.length);
    assert.equal(sum(s.strata, 'converted'), s.converted);
  }
}

for (const reversed of [false, true])
  test(
    '111 days agree with an independent ledger, duplicate packets ' +
      (reversed ? 'in reverse order' : 'in order'),
    (t) => {
      const db = openAudience(':memory:');
      t.after(() => db.close());
      const store = new AudienceStore(db, randomUUID());
      const ledger = timeline();
      for (const r of ledger) submit(store, r, reversed);
      for (const days of [1, 7, 30, 90]) {
        const before = report(db, '', days, instant);
        compareWindow(before, ledger, days);
        if (days < 90)
          assert.equal(
            before.previous.views,
            ledger.filter((r) => r.age >= days && r.age < days * 2).length,
          );
        else assert.equal(before.previous, null);
      }
      while (purgeAudience(db, instant)) {}
      compareWindow(report(db, '', 90, instant), ledger, 90);
    },
  );
