// Linux, in a clean build tree. Real Next and Nest entry points, loopback only.
// No operational env files, target URLs or credentials. A separate locked
// backup (not a running database) may be supplied for search regression.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { createServer } = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { runtime, inspect } = require('./check-archive-db.cjs');
const host = '127.0.0.1';
const project = resolve(__dirname, '..');
const api = join(project, 'apps/api');
const web = join(project, 'apps/web');
const file = process.argv[2] ? resolve(process.argv[2]) : null;
const pref = '/api/analytics/preference';
const events = '/api/analytics/events';
const dashboard = '/admin/analytics';
const cpu = process.hrtime.bigint;
const ms = (from) => Math.round(Number(cpu() - from) / 1e4) / 100;
const rss = (child) => {
  const status = fs.readFileSync('/proc/' + child.pid + '/status', 'utf8');
  return Number(/^VmHWM:\s+(\d+)/m.exec(status)[1]);
};
async function port() {
  const s = createServer();
  s.listen(0, host);
  await once(s, 'listening');
  const p = s.address().port;
  s.close();
  await once(s, 'close');
  return p;
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'exit');
  child.kill('SIGKILL');
  await closed;
}
async function ready(child, url) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      await r.arrayBuffer();
      if (r.ok) return;
    } catch {
      /* starting */
    }
    await delay(150);
  }
  throw new Error('Isolated process did not become ready');
}

// Optional test of a TLS-terminating reverse proxy. It runs only as a child
// of this check, on a different unprivileged loopback port. Do not use any
// system configuration, real credentials, DNS names or persistent trust store.
function startProxy(dir, binary, listen, upstream) {
  const tls = require('node:tls');
  const { execFileSync } = require('node:child_process');
  assert.notEqual(process.getuid(), 0);
  assert.ok(require('node:path').isAbsolute(binary));
  const cwd = fs.mkdtempSync(join(dir, 'edge-'));
  const opts = {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd },
    stdio: ['ignore', 'ignore', 'pipe'],
  };
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    opts,
  );
  // The requesting test process trusts only the throwaway test certificate.
  tls.setDefaultCACertificates([fs.readFileSync(join(cwd, 'cert.pem'), 'utf8')]);
  fs.writeFileSync(
    join(cwd, 'nginx.conf'),
    `
  worker_processes 1;
  daemon off;
  master_process off;
  pid nginx.pid;
  error_log stderr crit;
  events { worker_connections 256; }
  http {
    access_log off;
    client_body_temp_path request;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
    server {
      listen 127.0.0.1:${listen} ssl;
      ssl_certificate cert.pem;
      ssl_certificate_key key.pem;
      server_name 127.0.0.1;
      proxy_http_version 1.1;
      proxy_set_header Host 127.0.0.1:${listen};
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header Connection "";
      location ^~ /analytics/ { return 404; }
      location ^~ /api/analytics/ { client_max_body_size 8k; proxy_pass ${upstream}; }
      location = /api/admin/login { client_max_body_size 4k; proxy_pass ${upstream}; }
      location / { proxy_pass ${upstream}; }
    }
  }
`,
  );
  const args = ['-e', 'stderr', '-p', cwd + '/', '-c', 'nginx.conf'];
  execFileSync(binary, [...args, '-t'], opts);
  return spawn(binary, args, { ...opts, stdio: 'ignore' });
}

async function exercise(dir) {
  const apiPort = await port(),
    webPort = await port();
  assert.notEqual(apiPort, webPort);
  const address = 'http://' + host + ':' + apiPort;
  const upstream = 'http://' + host + ':' + webPort;
  const binary = process.env.QA_RUNTIME_NGINX;
  const publicPort = binary ? await port() : webPort;
  if (binary) assert.ok(![webPort, apiPort].includes(publicPort));
  const origin = 'https://' + host + ':' + publicPort;
  const local = binary ? origin : upstream;
  const token = randomUUID(),
    password = randomUUID();
  const stats = join(dir, 'analytics.sqlite');
  const work = join(dir, 'work');
  const copy = join(work, 'worker-v2.sqlite');
  fs.mkdirSync(work);
  fs.mkdirSync(join(dir, 'results'));
  if (file) {
    for (const ext of ['-wal', '-shm', '-journal']) assert.ok(!fs.existsSync(file + ext));
    assert.ok(fs.lstatSync(file).isFile());
    fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
    const check = inspect(copy);
    assert.equal(check.ok, true);
    console.log('search documents', check.docs);
  }
  // Change only the new temporary copy. A stale source must remain
  // withdrawn until a synthetic positive availability check is recorded.
  const simulateSync = (time) => {
    const db = new DatabaseSync(copy);
    try {
      db.exec('pragma busy_timeout=1000; begin immediate');
      db.prepare('update archives set seenAt=? where available=1').run(time);
      db.prepare("insert or replace into controls(name,value) values('lastSync',?)").run(String(time));
      db.exec('commit');
    } finally {
      db.close();
    }
  };
  if (file) simulateSync(1);
  const common = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    ANALYTICS_API_TOKEN: token,
    ANALYTICS_COLLECTION: 'true',
  };
  const startApi = () =>
    spawn(process.execPath, [join(api, 'dist/main.js')], {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...common,
        PORT: String(apiPort),
        API_BIND_ADDRESS: host,
        HIGHLIGHT_WORKER_TEMP_DIR: work,
        HIGHLIGHT_ANALYSIS_DIR: join(dir, 'results'),
        ANALYTICS_DB_PATH: stats,
        ANALYTICS_ADMIN_PASSWORD: password,
      },
    });
  const startWeb = () =>
    spawn(
      process.execPath,
      [join(web, 'node_modules/next/dist/bin/next'), 'start', '-H', host, '-p', String(webPort)],
      {
        cwd: web,
        stdio: 'ignore',
        env: {
          ...common,
          ANALYTICS_SESSION_SECRET: randomUUID(),
          ANALYTICS_SITE_ORIGIN: origin,
          ANALYTICS_API_URL: address,
          ARCHIVE_API_URL: address,
        },
      },
    );
  const wire = async (url, { cookie, post, form, net = 0 } = {}) => {
    const time = cpu();
    const res = await fetch(local + url, {
      method: post ? 'POST' : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(19000),
      headers: {
        origin,
        'user-agent': 'Mozilla/5.0 desktop local-qa',
        'x-forwarded-for': '192.0.2.' + (net + 1),
        ...(cookie ? { cookie } : {}),
        ...(post
          ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' }
          : {}),
      },
      body: post,
    });
    const content = await res.text();
    return { status: res.status, content, ms: ms(time), headers: res.headers };
  };
  const cookie = (r) => {
    const value = r.headers.get('set-cookie') || '';
    for (const flag of ['Secure', 'HttpOnly', 'SameSite=strict'])
      assert.ok(value.includes(flag), 'missing ' + flag);
    return value.split(';')[0];
  };
  const report = async () => {
    const r = await fetch(address + '/analytics/report?days=7', {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(19000),
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  const draft = () =>
    JSON.stringify({
      v: 1,
      visit: randomUUID(),
      view: randomUUID(),
      seq: 0,
      source: 'direct',
      previous: 'none',
      page: 'archive',
      vod: '2951901903',
      events: [
        { kind: 'open' },
        { kind: 'feature', name: 'highlights' },
        { kind: 'show', at: 502, rev: 'legacy', sort: 'story', rank: 1, image: true },
        { kind: 'pick', at: 502, rev: 'legacy' },
        { kind: 'watch', media: '2951901903', start: true, slot: 1, ms: 2200 },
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
  let nest, next, proxy;
  try {
    const started = cpu();
    nest = startApi();
    next = startWeb();
    await Promise.all([ready(nest, address + '/health'), ready(next, upstream + dashboard)]);
    if (binary) {
      proxy = startProxy(dir, binary, publicPort, upstream);
      await ready(proxy, local + dashboard);
      assert.equal((await wire('/analytics/report')).status, 404);
      assert.equal((await wire('/api/admin/login', { post: 'a'.repeat(4097), form: true })).status, 413);
      assert.equal((await wire(events, { post: 'a'.repeat(8193) })).status, 413);
    }
    const bootMs = ms(started);
    const denied = await fetch(address + '/analytics/report');
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    const login = await wire('/api/admin/login', { post: 'password=' + password, form: true });
    assert.equal(login.status, 303);
    assert.ok(login.headers.get('location') === origin + dashboard);
    const admin = cookie(login);
    const first = await wire(dashboard, { cookie: admin });
    assert.ok(first.content.includes('まだ訪問の記録がありません'));
    assert.ok(first.headers.get('cache-control')?.includes('no-store'));
    const cookies = [];
    const seconds = Number(process.env.QA_RUNTIME_SECONDS || 10);
    assert.ok(Number.isInteger(seconds) && seconds >= 10 && seconds <= 300);
    const count = binary ? 16 : seconds > 15 ? 120 : 48;
    for (let i = 0; i < count; i++) cookies.push(cookie(await wire(pref, { post: 'true', net: i })));
    const onceOnly = draft();
    const test = async (post, n) => wire(events, { post, cookie: cookies[n % count], net: n % count });
    assert.equal((await test(onceOnly, 0)).status, 204);
    assert.equal((await test(onceOnly, 0)).status, 204);
    assert.equal((await report()).current.views, 1);
    if (file) {
      const stale = await wire('/archives/search');
      assert.equal(stale.status, 200);
      assert.doesNotMatch(stale.content, /href="\/archives\/[0-9]+/);
      const hidden = await fetch(address + '/highlights/search');
      assert.equal(hidden.status, 200);
      assert.equal((await hidden.json()).total, 0);
      simulateSync(Date.now());
    }
    const probe = await wire('/archives/search');
    assert.equal(probe.status, 200);
    if (file) assert.ok(/href="\/archives\/[0-9]+/.test(probe.content), 'search not rendered');
    console.log('boot', {
      bootMs,
      firstDashboardMs: first.ms,
      firstSearchMs: probe.ms,
      webKiB: rss(next),
      apiKiB: rss(nest),
    });
    const sequences = [
      [0, 20, 40],
      [40, 0, 20],
      [20, 40, 0],
    ];
    const order = Number(process.env.QA_RUNTIME_ORDER || '0');
    assert.ok(Number.isInteger(order) && sequences[order]);
    // A real proxy collapses the loopback clients into one network quota.
    const stages = binary
      ? order === 1
        ? [2, 0]
        : [0, 2]
      : seconds > 15
        ? [
            [0, 2, 20, 40],
            [40, 0, 20, 2],
            [20, 40, 2, 0],
          ][order]
        : sequences[order];
    let cursor = 0;
    const group = fs.readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.+)$/m)?.[1];
    const usage = (name = 'cpu.stat', pattern = /^usage_usec (\d+)/m) => {
      if (!group) return 0;
      const path = join('/sys/fs/cgroup', group, name);
      if (!fs.existsSync(path)) return 0;
      return Number(pattern.exec(fs.readFileSync(path, 'utf8'))?.[1]) || 0;
    };
    const blocked = () => usage('io.pressure', /^some .*total=(\d+)/m);
    const throttled = () => usage('cpu.stat', /^throttled_usec (\d+)/m);
    for (const rate of stages) {
      const prior = usage(),
        priorIO = blocked(),
        priorLimit = throttled();
      let bodyBytes = 0;
      const start = cpu();
      const failures = [];
      const submit = (task) => requests.push(task.catch((error) => failures.push(error)));
      const requests = [],
        search = [],
        eventsMs = [],
        lag = [],
        adminMs = [];
      for (let i = 0; i < seconds * 40; i++) {
        const wait = i * 25 - ms(start);
        if (wait > 0) await delay(wait);
        lag.push(Math.max(0, Math.round((ms(start) - i * 25) * 100) / 100));
        if (rate && i % (40 / rate) === 0) {
          const packet = draft();
          bodyBytes += Buffer.byteLength(packet);
          submit(
            test(packet, cursor++).then((r) => {
              assert.equal(r.status, 204);
              eventsMs.push(r.ms);
            }),
          );
        }
        if (i % 20 === 0)
          submit(
            wire('/archives/search').then((r) => {
              assert.equal(r.status, 200);
              if (file) assert.ok(/href="\/archives\/[0-9]+/.test(r.content));
              search.push(r.ms);
            }),
          );
        if (i % 80 === 0)
          submit(
            wire(dashboard, { cookie: admin }).then((r) => {
              assert.ok(r.content.includes('analyticsStats'));
              adminMs.push(r.ms);
            }),
          );
      }
      await Promise.all(requests);
      if (failures.length) throw failures[0];
      const display = (a) =>
        a.length
          ? {
              n: a.length,
              p50: a.sort((a, b) => a - b)[Math.ceil(a.length * 0.5) - 1],
              p95: a[Math.ceil(a.length * 0.95) - 1],
              p99: a[Math.ceil(a.length * 0.99) - 1],
              over500: a.filter((v) => v > 500).length,
              max: a.at(-1),
            }
          : null;
      console.log(
        JSON.stringify({
          rate,
          ms: ms(start),
          groupCpuUs: usage() - prior || null,
          ioPressureUs: blocked() - priorIO,
          throttledUs: throttled() - priorLimit,
          schedulerLagMs: display(lag),
          bodyBytes,
          events: display(eventsMs),
          search: display(search),
          admin: display(adminMs),
          webKiB: rss(next),
          apiKiB: rss(nest),
        }),
      );
    }
    if (proxy) console.log('local TLS proxy peak KiB', rss(proxy));
    const expected = 1 + seconds * stages.reduce((sum, n) => sum + n, 0);
    const a = await report();
    assert.equal(a.current.views, expected);
    assert.equal(a.current.visitors, cookies.length);
    await stop(nest);
    assert.equal((await test(draft(), 1)).status, 503);
    assert.ok((await wire(dashboard, { cookie: admin })).content.includes('集計を読み込めませんでした'));
    const restart = cpu();
    nest = startApi();
    await ready(nest, address + '/health');
    assert.equal((await test(onceOnly, 0)).status, 204);
    const b = await report();
    assert.deepEqual(a.current, b.current);
    assert.ok((await wire(dashboard, { cookie: admin })).content.includes('analyticsStats'));
    assert.equal((await test(draft(), 1)).status, 204);
    assert.equal((await report()).current.views, expected + 1);
    const restartMs = ms(restart);
    await stop(next);
    const webRestart = cpu();
    next = startWeb();
    await ready(next, local + dashboard);
    // Rotation on this isolated web restart invalidates both signed cookies.
    assert.equal((await test(draft(), 1)).status, 403);
    assert.ok((await wire(dashboard, { cookie: admin })).content.includes('type="password"'));
    const webRestartMs = ms(webRestart);
    await stop(nest);
    const db = new DatabaseSync(stats, { readOnly: true });
    try {
      assert.equal(db.prepare('pragma integrity_check').get().integrity_check, 'ok');
      assert.equal(db.prepare('pragma foreign_key_check').get(), undefined);
      assert.equal(db.prepare('select count(*) n from audience_disputes').get().n, 0);
      const dbBytes = ['', '-wal', '-shm'].reduce(
        (s, x) => s + (fs.statSync(stats + x, { throwIfNoEntry: false })?.size ?? 0),
        0,
      );
      console.log('recovered', { apiMs: restartMs, webMs: webRestartMs, views: expected + 1, dbBytes });
    } finally {
      db.close();
    }
  } finally {
    await Promise.all([stop(nest), stop(next), stop(proxy)]);
  }
}

async function main() {
  assert.equal(process.platform, 'linux', 'Use an isolated Linux build.');
  assert.ok(process.argv.length <= 3);
  assert.ok(runtime().walFixByVersion);
  for (const d of [project, api, web]) {
    for (const env of ['.env', '.env.local', '.env.production', '.env.production.local'])
      assert.ok(!fs.existsSync(join(d, env)), 'Run in a clean deployment copy without .env files.');
  }
  process.umask(0o077);
  const dir = fs.mkdtempSync(join(tmpdir(), 'portal-runtime-'));
  try {
    await exercise(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, maxRetries: 3 });
  }
}
main().catch((e) => {
  console.error(
    e.name,
    e.message?.slice(0, 220),
    e.stack?.split('\n').find((x) => x.includes('check-service-runtime.cjs:')),
  );
  process.exitCode = 1;
});
