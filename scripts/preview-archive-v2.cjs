// Standalone local preview. This script never loads the real worker, Twitch
// credentials or R2 storage as destinations. See docs/highlight-v2/viewer.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { createServer: createSecureServer } = require('node:https');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const root = path.resolve(__dirname, '..');
const api = createRequire(path.join(root, 'apps/api/package.json'));
const { ConfigService, ConfigModule } = api('@nestjs/config');
const { Test } = api('@nestjs/testing');
const { AnalyticsModule } = api('./dist/analytics/analytics.module');
const { HighlightsModule } = api('./dist/highlights/highlights.module');
const { HighlightStorageService } = api('./dist/highlights/highlight-storage.service');
const { TwitchService } = api('./dist/twitch/twitch.service');
const { ArchiveLibrary } = api('./dist/highlights/archive-library.service');
const { observeArchives } = api('./dist/highlights/archive-database');
const { indexPublished } = api('./dist/highlights/archive-catalog');
const { normalizeChapterNodes } = api('./dist/highlights/highlight-chapters.service');
const { validateSupplement } = api('./dist/highlights/archive-supplement');
const host = '127.0.0.1';
const primary = '2951901903',
  longId = '2878482828';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const option = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const localSecret = () => randomBytes(32).toString('hex');
// A saved list can point into the actual VOD without requesting a fresh
// token or storing uploader identities. Never accept a target URL from it.
function savedClips(data, samples) {
  const file = data && path.join(data, 'clip-references.json');
  if (!file || !fs.existsSync(file)) return [];
  const clips = read(file);
  if (!Array.isArray(clips) || clips.length > 1000) throw new Error('Invalid preview clip list');
  const seen = new Set();
  return clips.map(({ id, videoId, title, vodOffset, duration, viewCount }) => {
    const length = samples.get(videoId)?.durationSeconds;
    if (
      !length ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(id) ||
      seen.has(id) ||
      typeof title !== 'string' ||
      title.length > 300 ||
      !Number.isSafeInteger(vodOffset) ||
      vodOffset < 0 ||
      vodOffset >= length ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      vodOffset + duration > length ||
      !Number.isSafeInteger(viewCount) ||
      viewCount < 0
    )
      throw new Error('Invalid preview clip');
    seen.add(id);
    return {
      id,
      videoId,
      title,
      vodOffset,
      duration,
      viewCount,
      url: 'https://clips.twitch.tv/' + id,
      embedUrl: '',
      thumbnailUrl: '',
      creatorName: '',
      createdAt: '',
    };
  });
}

function synthetic(id, length, count) {
  const step = Math.ceil(length / 1800);
  const points = Array.from({ length: Math.ceil(length / step) }, (_, i) => {
    const start = i * step,
      at = Math.min(length - 1, start + step - 1);
    return {
      timestampSeconds: (start + at) / 2,
      audio: {
        level: Math.round(15 + 70 * Math.pow(Math.sin(i * 1.1), 12)),
        peakTimestampSeconds: at,
        rawDelta: 6,
      },
      chat: {
        level: Math.round(10 + 70 * Math.pow(Math.cos(i * 0.8), 10)),
        peakTimestampSeconds: start,
        messageCount10s: 6,
        rawScore: 4,
      },
    };
  });
  const rows = Array.from({ length: count }, (_, i) => {
    const t = 502 + i * Math.floor((length - 750) / count);
    const at = i === 1 ? 475 : t;
    const title =
      id.length === 3
        ? '反応の表示確認'
        : i === 0
          ? 'じゃんけんが話題に'
          : i === 1
            ? 'チャットでも話題のサブスク'
            : '声が弾み、コメントも届く';
    const category = i === 0 ? 'laugh' : i === 1 ? 'talk' : 'interaction';
    return {
      timestampSeconds: at,
      timestamp: new Date(at * 1000).toISOString().slice(11, 19),
      playbackStartSeconds: at - 8,
      startSeconds: at - 7,
      endSeconds: at + 14,
      causeSeconds: at - 5,
      rankScore: 91 - i,
      audioScore: 80 - i,
      chatScore: 91 - i,
      importance: 92 - i,
      category,
      categories: [category],
      title,
      description: '表示確認用の合成サンプル。10秒間に4人がコメント。',
      wording: 'signals',
      evidence: 'multiple',
      audioPeakTimestampSeconds: at,
      chatPeakTimestampSeconds: at + 7,
      evidenceTimes: [
        { source: 'audio', seconds: at },
        { source: 'chat', seconds: at + 7 },
      ],
    };
  });
  return {
    vodId: id,
    durationSeconds: length,
    momentCandidates: rows,
    chapters: [{ categoryName: '雑談', startSeconds: 0, endSeconds: length, durationSeconds: length }],
    visualizationTimeline: { source: 'samples', maxPoints: 1800, durationSeconds: length, points },
  };
}
// Production session cookies require HTTPS, including in WebKit. A private
// one-day fixture is used only for loopback tests. No OS trust store changes.
function localTestServer(dir) {
  const bundled =
    process.platform === 'win32'
      ? path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe')
      : '';
  const openssl = bundled && fs.existsSync(bundled) ? bundled : 'openssl';
  const cert = path.join(dir, 'local.crt'),
    key = path.join(dir, 'local.key');
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe', timeout: 12000, windowsHide: true },
  );
  return createSecureServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
}
async function startPreview({
  data,
  port = 0,
  dev = true,
  test = false,
  https = false,
  audience = false,
  sampleUsage = false,
  live = false,
} = {}) {
  if (sampleUsage && !test && !process.env.ARCHIVE_PREVIEW_PASSWORD)
    throw new Error('確認専用のパスワードを ARCHIVE_PREVIEW_PASSWORD に設定してください。');
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'archive-v2-preview-'));
  const identity = fs.lstatSync(dir);
  let backend,
    server,
    web,
    closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (server?.listening) server.close();
    try {
      await Promise.allSettled([web?.close(), backend?.close()]);
    } finally {
      // Only the newly created, private directory for this invocation.
      // A replaced directory, symlink, or alternate parent is never followed.
      if (fs.existsSync(dir)) {
        const current = fs.lstatSync(dir);
        const actual = fs.realpathSync(dir);
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          identity.ino !== current.ino ||
          identity.dev !== current.dev ||
          actual !== dir ||
          path.dirname(actual) !== parent ||
          !/^archive-v2-preview-[a-zA-Z0-9]{6}$/.test(path.basename(actual))
        )
          throw new Error('Unexpected preview directory identity');
        fs.rmSync(actual, { recursive: true, maxRetries: 4, retryDelay: 120 });
      }
    }
  };
  try {
    const output = path.join(dir, 'published');
    const temp = path.join(dir, 'work');
    const storage = HighlightStorageService.forPreview(output);
    if (storage.isR2Enabled()) throw Error('Expected private preview');
    const password = test ? localSecret() : process.env.ARCHIVE_PREVIEW_PASSWORD || localSecret();
    if (password.length < 16)
      throw new Error('ローカル確認用のパスワードは16文字以上で設定してください。');
    const vars = {
      HIGHLIGHT_WORKER_TEMP_DIR: temp,
      HIGHLIGHT_ANALYSIS_DIR: output,
      HIGHLIGHT_SPEECH_SEARCH: 'true',
      HIGHLIGHT_ADVANCED_ALLOWED: test ? 'true' : 'false',
      ...(test
        ? {
            HIGHLIGHT_ASR_CLI: 'fixture',
            HIGHLIGHT_ASR_MODEL: 'fixture',
            HIGHLIGHT_ASR_MODEL_SHA256: 'e'.repeat(64),
          }
        : {}),
      ANALYTICS_COLLECTION: 'true',
      ANALYTICS_DB_PATH: path.join(dir, 'stats.sqlite'),
      ANALYTICS_API_TOKEN: localSecret(),
      ANALYTICS_SESSION_SECRET: localSecret(),
      ANALYTICS_ADMIN_PASSWORD: password,
    };
    const samples = new Map();
    const videos = [];
    const real = data ? read(path.join(data, 'public-references.json')).videos : [];
    const ids = data
      ? fs
          .readdirSync(path.join(data, 'dev'))
          .filter(
            (k) => /^\d{1,20}$/.test(k) && fs.existsSync(path.join(data, 'dev', k, 'highlights.json')),
          )
      : [primary, longId];
    if (test)
      ids.push(
        '101',
        '102',
        '103',
        '104',
        '105',
        '106',
        '107',
        '108',
        '109',
        '110',
        '111',
        '112',
        '113',
      );
    for (const id of ids) {
      const fixture = test && id.length === 3;
      const result =
        data && !fixture
          ? read(path.join(data, 'dev', id, 'highlights.json'))
          : id === longId
            ? synthetic(id, 44457, 72)
            : synthetic(id, 2866, fixture ? 1 : 8);
      if (id !== result.vodId) throw new Error('Wrong preview fixture');
      const found = real.find((x) => x.id === id);
      const length = result.durationSeconds;
      const video = {
        id,
        title: found?.title ?? '表示テスト　いぬまみやの配信 ' + id,
        createdAt: found?.createdAt ?? '2026-05-01T12:00:00Z',
        duration: length + 's',
        type: 'archive',
      };
      videos.push(video);
      if (fixture) {
        if (id === '101')
          result.analysis = { sources: { audio: { status: 'missing' }, chat: { status: 'available' } } };
        if (id === '104') result.momentCandidates = [];
        if (id === '108') delete result.visualizationTimeline;
        if (id === '109') result.momentCandidates[0].title = '<img src=x onerror=alert(1)>';
        if (id === '111') {
          delete result.durationSeconds;
          delete result.visualizationTimeline;
          delete result.chapters;
          delete result.momentCandidates[0].endSeconds;
          result.momentCandidates[0].playbackStartSeconds = 482;
        }
        if (id === '112' || id === '113') {
          for (const p of result.visualizationTimeline.points) delete p[id === '112' ? 'audio' : 'chat'];
        }
      }
      const local = data && !fixture ? path.join(data, 'g-work', 'cache-v2', id) : undefined;
      if (local && fs.existsSync(path.join(local, 'result', 'chapters.json'))) {
        result.chapters = normalizeChapterNodes(
          read(path.join(local, 'result', 'chapters.json')).nodes ?? [],
          length,
        );
      }
      if (local && fs.existsSync(path.join(local, 'thumbnails'))) {
        const files = new Set(fs.readdirSync(path.join(local, 'thumbnails')));
        result.thumbnailSeconds = result.momentCandidates
          .map((m) => Math.floor(m.timestampSeconds))
          .filter((t) => files.has(t + '.webp'));
      }
      if (!['102', '103', '105', '110'].includes(id)) {
        samples.set(id, result);
        await storage.putAnalysisJson(id, JSON.stringify(result));
      }
      if (local && fs.existsSync(path.join(local, 'thumbnails'))) {
        for (const name of fs.readdirSync(path.join(local, 'thumbnails'))) {
          if (/^\d+\.webp$/.test(name))
            await storage.putThumbnail(
              id,
              Number(name.split('.')[0]),
              fs.readFileSync(path.join(local, 'thumbnails', name)),
            );
        }
      }
    }
    const localClips = test ? [] : savedClips(data, samples);
    const clipFixture = { mode: 'ready' };
    const mockTwitch = {
      getVideosByLogin: async () => ({
        data: videos.map((v) => ({
          ...v,
          published_at: v.createdAt,
          created_at: v.createdAt,
          thumbnail_url: '',
          view_count: 0,
        })),
        pagination: {},
      }),
      getStreamByLogin: async () => null,
      getAllClipsByLogin: async () => localClips,
      getArchiveClips: async () => {
        if (test && clipFixture.mode === 'unavailable') throw new Error('test clip error');
        if (test && clipFixture.mode === 'pending') {
          clipFixture.mode = 'ready';
          await new Promise((resolve) => setTimeout(resolve, 2800));
        }
        return {
          partial: test && clipFixture.mode === 'partial',
          clips: test
            ? [
                {
                  id: 'sampleClip',
                  videoId: primary,
                  vodOffset: 21,
                  title: '確認用のクリップ',
                  duration: 9,
                  viewCount: 1,
                  url: 'https://clips.twitch.tv/sampleClip',
                },
              ]
            : localClips,
        };
      },
    };
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true }),
        AnalyticsModule,
        HighlightsModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService(vars))
      .overrideProvider(HighlightStorageService)
      .useValue(storage)
      .overrideProvider(TwitchService)
      .useValue(mockTwitch)
      .compile();
    backend = mod.createNestApplication({ logger: false });
    const timings = [];
    backend.use((req, res, next) => {
      if (test) {
        const start = performance.now();
        res.once('finish', () =>
          timings.push({ path: req.path, status: res.statusCode, ms: performance.now() - start }),
        );
      }
      if (req.path === '/twitch/streams/inumamiya') {
        return res.json(test&&live?{isLive:true,stream:{title:'配信テスト',game_name:'Just Chatting',started_at:new Date(Date.now()-3900000).toISOString()}}:{ isLive: false, stream: null });
      }
      if (req.path === '/twitch/users/inumamiya')
        return res.json({
          login: 'inumamiya',
          profile_image_url: '/icon.png',
          description: 'ローカル確認用の配信一覧です。',
        });
      if (req.path === '/feedback' || req.path.startsWith('/feedback/')) {
        if (req.method === 'GET') return res.json({ posts: [] });
        return res.status(403).json({ message: '確認画面からは送信できません。' });
      }
      if (req.path === '/twitch/videos/inumamiya') {
        const offset = /^\d{1,4}$/.test(req.query.after ?? '') ? Number(req.query.after) : 0;
        const first = Math.min(100, Math.max(1, Number(req.query.first) || 6));
        const sorted = videos
          .filter((v) =>
            test && first === 30
              ? v.id !== '106'
              : samples.has(v.id) && (!test || (v.id !== '106' && v.id !== '111')),
          )
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const list = sorted.slice(offset, offset + first).map((v) => {
          const frame = samples.get(v.id)?.thumbnailSeconds?.[0];
          const seconds = samples.get(v.id)?.durationSeconds ?? Number.parseInt(v.duration, 10);
          return {
            id: v.id,
            title: v.title,
            published_at: v.createdAt,
            duration:
              Math.floor(seconds / 3600) +
              'h' +
              Math.floor((seconds / 60) % 60) +
              'm' +
              Math.floor(seconds % 60) +
              's',
            view_count: 0,
            url: 'https://www.twitch.tv/videos/' + v.id,
            thumbnail_url: Number.isSafeInteger(frame)
              ? '/highlights/vods/' + v.id + '/thumbnails/' + frame
              : '',
          };
        });
        return res.json({
          videos: list,
          pagination: offset + first < sorted.length ? { cursor: String(offset + first) } : {},
        });
      }
      if (req.path === '/twitch/clips/inumamiya') {
        return res.json({
          clips: localClips.map((c) => ({
            id: c.id,
            title: c.title,
            url: c.url,
            view_count: c.viewCount,
            creator_name: '',
            thumbnail_url: '',
            created_at: '',
            embed_url: '',
          })),
          pagination: {},
        });
      }
      if (test && req.path.includes('/vods/110/'))
        return res.status(503).json({ message: 'Simulated outage' });
      next();
    });
    await backend.listen(0, host);
    const db = backend.get(ArchiveLibrary).db;
    observeArchives(db, videos, undefined, 0);
    for (const [id, x] of samples) {
      const extra = data && path.join(data, 'g-work', 'base-' + id + '.json');
      if (extra && fs.existsSync(extra)) {
        const supplement = validateSupplement(read(extra), x);
        db.prepare('INSERT INTO enhancements VALUES(?,?,?,?)').run(
          id,
          supplement.baseId,
          Date.now(),
          JSON.stringify(supplement),
        );
        db.prepare("UPDATE archives SET advanced='complete',advancedMetrics=? WHERE vodId=?").run(
          JSON.stringify(supplement.recognition),
          id,
        );
      }
      if (test && id === '111') {
        db.prepare('DELETE FROM archives WHERE vodId=?').run(id);
        continue;
      }
      if (test && id === primary)
        indexPublished(db, {
          vodId: id,
          durationSeconds: x.durationSeconds,
          momentCandidates: x.momentCandidates.slice(-2),
        });
      const context = data && path.join(data, 'context', id + '.json');
      indexPublished(db, x, context && fs.existsSync(context) ? read(context) : undefined);
    }
    if (test) {
      const now = Date.now();
      db.prepare(
        "INSERT INTO runs (kind,startedAt,finishedAt,stage,failed,error,nextTick) VALUES ('scheduled',?,?,'waiting',0,'load',?)",
      ).run(now - 20000, now - 19000, now + 580000);
      db.exec(`UPDATE archives SET available=0 WHERE vodId='106';
      UPDATE archives SET partial=1 WHERE vodId='101';
      UPDATE archives SET advanced='failed' WHERE vodId='107';
      INSERT INTO jobs VALUES('103','2866s','preparing',NULL,0,0,1);
      INSERT INTO jobs VALUES('105','2866s','blocked',NULL,5,0,1);`);
    }
    if (https && !test) throw new Error('Local TLS fixture requires test mode');
    server = https ? localTestServer(dir) : createServer();
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address().port;
    const origin = (https ? 'https://' : 'http://') + host + ':' + address;
    const base = await backend.getUrl();
    Object.assign(process.env, {
      NEXT_TELEMETRY_DISABLED: '1',
      ARCHIVE_LOCAL_PREVIEW: '1',
      AUDIENCE_TEST_DB: test && audience ? '1' : '0',
      ANALYTICS_COLLECTION: 'true',
      ARCHIVE_API_URL: base,
      NEXT_PUBLIC_API_URL: base,
      ANALYTICS_API_URL: base,
      ANALYTICS_SITE_ORIGIN: origin,
      ANALYTICS_SESSION_SECRET: vars.ANALYTICS_SESSION_SECRET,
      ANALYTICS_API_TOKEN: vars.ANALYTICS_API_TOKEN,
    });
    process.chdir(path.join(root, 'apps/web'));
    const next = require('../apps/web/node_modules/next');
    web = next({ dev, hostname: host, port: address, httpServer: server });
    await web.prepare();
    const env = {
      origin,
      base,
      primary,
      longId,
      dir,
      temp,
      db,
      password,
      timings,
      samples,
      clipFixture,
      close,
    };
    // Deliberately opt-in. Only this loopback preview owns the temporary
    // database and the sample rows. No HTTP route can invoke the seeder.
    if (sampleUsage) require('./benchmark-audience.cjs').seedPreview(env, 20);
    server.on('request', web.getRequestHandler());
    return env;
  } catch (error) {
    await close();
    throw error;
  }
}
module.exports = { startPreview, option };
if (require.main === module) {
  const data = option('--data');
  startPreview({
    data: data ? path.resolve(data) : null,
    port: Number(option('--port') ?? 3510),
    dev: !process.argv.includes('--production'),
    sampleUsage: process.argv.includes('--sample-usage'),
  })
    .then((env) => {
      console.log('Local preview only. Stop with Ctrl+C. No worker, R2 or production API.');
      if (!data) console.log('Synthetic test records. Scene descriptions are examples.');
      console.log(
        env.origin + '/archives/search',
        env.origin + '/archives/' + primary + '?view=highlights',
      );
      if (process.env.ARCHIVE_PREVIEW_PASSWORD) {
        console.log(env.origin + '/admin/analytics', env.origin + '/admin/highlights');
        if (process.argv.includes('--sample-usage'))
          console.log('アクセス解析に確認用の模擬データを入れました。利用実績ではありません。');
        console.log(
          '確認用の評価と編集は終了時に消えます。必要な評価は配信ごとにファイルへ保存してください。',
        );
      }
      for (const signal of ['SIGINT', 'SIGTERM'])
        process.once(signal, async () => {
          await env.close();
          process.exit(0);
        });
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
