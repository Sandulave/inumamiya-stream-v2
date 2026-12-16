// Exercise the real Next -> Nest -> SQLite path in one isolated process.
// No host, credentials or database can be supplied by the caller.
const { startPreview, option } = require('./preview-archive-v2.cjs');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const assert = require('node:assert/strict');
const round = (n) => Math.round(n * 100) / 100;
function times(list) {
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => a - b);
  const at = (p) => round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

async function main() {
  const data = option('--data') ? path.resolve(option('--data')) : undefined;
  const env = await startPreview({ dev: false, test: true, https: true, audience: true, data });
  assert.match(env.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.match(env.base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(path.basename(env.dir), /^archive-v2-preview-[a-zA-Z0-9]{6}$/);
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: 96,
    ca: fs.readFileSync(path.join(env.dir, 'local.crt')),
  });
  const event = '/api/analytics/events',
    pref = '/api/analytics/preference';
  const probes = ['/highlights/vods/' + env.primary + '/status', '/archives/' + env.primary];
  const count = 64;
  function wire(url, index = 0, data, cookie, net = index) {
    const start = performance.now();
    const content = data ? JSON.stringify(data) : '';
    const headers = {
      'user-agent': 'audience-lab synthetic mobile',
      'x-forwarded-for': '192.0.2.' + (net + 1),
      origin: env.origin,
    };
    if (data)
      Object.assign(headers, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(content),
      });
    if (cookie) headers.cookie = cookie;
    return new Promise((resolve, reject) => {
      let initial = 0;
      const req = https.request(
        env.origin + url,
        { agent, headers, method: data ? 'POST' : 'GET' },
        (res) => {
          const bytes = req.socket.bytesWritten - initial;
          res.on('error', reject);
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              cookie: res.headers['set-cookie']?.[0].split(';')[0],
              ms: performance.now() - start,
              body: Buffer.byteLength(content),
              bytes,
            }),
          );
          res.resume();
        },
      );
      req.on('socket', (s) => {
        initial = s.bytesWritten;
      });
      req.once('error', reject);
      req.setTimeout(12000, () => req.destroy(Error('loopback timeout')));
      req.end(content);
    });
  }
  async function report(days = 7) {
    const r = await fetch(env.base + '/analytics/report?days=' + days, {
      headers: { authorization: 'Bearer ' + process.env.ANALYTICS_API_TOKEN },
      signal: AbortSignal.timeout(19000),
    });
    assert.equal(r.status, 200);
    return r.json();
  }
  const cookies = [];
  const payload = () => ({
    v: 1,
    visit: randomUUID(),
    view: randomUUID(),
    seq: 0,
    source: 'direct',
    previous: 'none',
    page: 'archive',
    vod: env.primary,
    events: [
      { kind: 'open' },
      { kind: 'feature', name: 'highlights' },
      { kind: 'show', at: 502, rev: 'legacy', sort: 'story', rank: 1, image: true },
      { kind: 'pick', at: 502, rev: 'legacy' },
      { kind: 'watch', media: env.primary, start: true, slot: 1, ms: 2200 },
      {
        kind: 'progress',
        n: 1,
        at: 502,
        rev: 'legacy',
        ms: 2200,
        bounded: true,
        complete: false,
        adjust: false,
        linked: true,
        origin: 'list',
        after: 0,
      },
    ],
  });
  let expected = 0;
  let cursor = 0;
  const marker = monitorEventLoopDelay({ resolution: 10 });
  const samples = [];
  try {
    for (const url of probes) assert.equal((await wire(url)).status, 200);
    for (let i = 0; i < count; i++) {
      const r = await wire(pref, i, true);
      assert.equal(r.status, 204);
      assert.ok(r.cookie);
      cookies.push(r.cookie);
    }
    const first = payload();
    assert.equal((await wire(event, 0, first, cookies[0])).status, 204);
    assert.equal((await wire(event, 0, first, cookies[0])).status, 204);
    assert.equal((await report()).current.views, ++expected);
    marker.enable();
    for (const qps of [0, 2, 10, 40]) {
      const seconds = 10,
        jobs = [],
        post = [],
        status = [],
        ssr = [],
        api = [];
      let body = 0,
        wireBytes = 0,
        retry = 0,
        maxLag = 0;
      marker.reset();
      const cpu = process.cpuUsage(),
        start = performance.now();
      async function hit(i) {
        const v = payload(),
          r = await wire(event, i, v, cookies[i]);
        assert.equal(r.status, 204);
        post.push(r.ms);
        body += r.body;
        wireBytes += r.bytes;
        expected++;
        if (expected % 31 === 0) {
          retry++;
          assert.equal((await wire(event, i, v, cookies[i])).status, 204);
        }
      }
      async function check() {
        const before = performance.now();
        const [a, b] = await Promise.all([report(), report()]);
        for (const r of [a, b]) assert.equal(r.current.views, r.current.archiveStarts);
        api.push(performance.now() - before);
      }
      const steps = Math.max(2, qps);
      const pending = (promise) =>
        jobs.push(
          promise.then(
            () => null,
            (e) => e,
          ),
        );
      for (let j = 0; j < steps * seconds; j++) {
        const at = start + (j * 1000) / steps;
        if (at > performance.now()) await delay(Math.ceil(at - performance.now()));
        maxLag = Math.max(maxLag, performance.now() - at);
        if (qps) pending(hit(++cursor % count));
        if (j % Math.ceil(steps / 2) === 0)
          pending(
            wire(probes[0]).then((r) => {
              assert.equal(r.status, 200);
              status.push(r.ms);
            }),
          );
        if (j % steps === 0)
          pending(
            wire(probes[1]).then((r) => {
              assert.equal(r.status, 200);
              ssr.push(r.ms);
            }),
          );
        if (j === steps * 5) pending(check());
      }
      const failures = (await Promise.all(jobs)).filter(Boolean);
      if (failures.length) throw failures[0];
      const elapsed = performance.now() - start,
        use = process.cpuUsage(cpu),
        summary = await report();
      assert.equal(summary.current.views, expected);
      assert.equal(summary.current.archiveStarts, expected);
      assert.equal(summary.disputed, 0);
      samples.push({
        qps,
        seconds,
        post: times(post),
        probeStatus: times(status),
        probeSSR: times(ssr),
        pairedReport: times(api),
        body,
        wireBytes,
        retry,
        cpuMs: round((use.user + use.system) / 1000),
        elapsedMs: round(elapsed),
        maxLag: round(maxLag),
        loopP99: round(marker.percentile(99) / 1e6),
        peakKB: process.resourceUsage().maxRSS,
      });
    }
    marker.disable();
    const storm = {};
    const burst = await Promise.all(
      Array.from({ length: 60 }, () => wire(event, 0, payload(), cookies[0])),
    );
    for (const r of burst) storm[r.status] = (storm[r.status] || 0) + 1;
    assert.ok(storm[429] >= 30);
    assert.ok(!storm[500]);
    const final = await report();
    assert.equal(final.current.views, expected + (storm[204] || 0));
    const output = {
      synthetic: true,
      platform: process.platform,
      node: process.version,
      sqlite: process.versions.sqlite,
      samples,
      storm,
      views: final.current.views,
      visitors: final.current.visitors,
      disputed: final.disputed,
    };
    assert.equal(final.current.visitors, count);
    console.log(JSON.stringify(output));
  } finally {
    marker.disable();
    agent.destroy();
    await env.close();
    assert.ok(!fs.existsSync(env.dir));
  }
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(
      e.name,
      e.code || '',
      e.message.slice(0, 120),
      e.stack
        ?.split('\n')
        .filter((l) => l.includes('benchmark-audience-http.cjs'))
        .slice(0, 2),
    );
    process.exit(1);
  },
);
