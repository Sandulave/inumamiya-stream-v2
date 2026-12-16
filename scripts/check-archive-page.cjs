// Stop the web dev server. Build the API and use the Playwright setup from
// check-watch-page.cjs. The preview must contain chapters and at least two WebPs.
// node scripts/check-archive-page.cjs PREVIEW_DIR VOD_ID [OLDER_VOD_JSON]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { HighlightStorageService } = require('../apps/api/dist/highlights/highlight-storage.service');
const { HighlightAnalysisLoader } = require('../apps/api/dist/highlights/highlight-analysis.loader');
const { HighlightsService } = require('../apps/api/dist/highlights/highlights.service');
const { HighlightsController } = require('../apps/api/dist/highlights/highlights.controller');

const host = '127.0.0.1';

async function bounded(operation, label, seconds) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), seconds * 1000);
    });
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function openFixture(directory, id, legacy = false) {
  assert.match(id, /^\d+$/);
  const storage = HighlightStorageService.forPreview(path.resolve(directory));
  assert.equal(storage.isR2Enabled(), false);
  const service = new HighlightsService(
    new HighlightAnalysisLoader(storage), { getAllClipsByLogin: async () => [] }, storage,
  );
  const api = new HighlightsController(service);
  const { moments } = await api.getVodMoments(id);
  const { points, durationSeconds } = await api.getVodTimeline(id);
  const { chapters } = await api.getVodChapters(id);
  assert.ok(moments.length && points.length && chapters.length, 'Provide a complete local fixture');
  const images = moments.filter(moment => moment.thumbnailUrl);
  if (!legacy) assert.ok(images.length >= 2, 'Provide at least two generated thumbnails');
  return { api, service, id, moments, points, durationSeconds, chapters, images, legacy };
}

// Use the normal local analysis loader, stars, filters and thumbnail resolution.
// Only the Twitch metadata and clips are synthetic.
function localApi(fixtures) {
  return createServer(async (req, res) => {
    function json(data, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/twitch/videos/inumamiya') {
        return json({ videos: fixtures.map(({ id, durationSeconds }) => ({
          id, title: 'Test ' + id, published_at: '2026-01-01T00:00:00Z', duration: durationSeconds + 's',
        })) });
      }
      const match = /^\/highlights\/vods\/(\d+)\/(moments|timeline|chapters|thumbnails\/(\d+))$/.exec(pathname);
      const fixture = fixtures.find(item => item.id === match?.[1]);
      if (!fixture) return json({}, 404);
      const { api, service, id } = fixture;
      switch (match[2]) {
        case 'moments':
          return json(await api.getVodMoments(id, ...['sort', 'minAudioStars', 'minChatStars', 'hasClips']
            .map(key => searchParams.get(key) ?? undefined)));
        case 'timeline': return json(await api.getVodTimeline(id));
        case 'chapters': return json(await api.getVodChapters(id));
        default: {
          const image = await service.getVodThumbnail(id, match[3]);
          res.writeHead(200, { 'content-type': 'image/webp' });
          res.end(image);
        }
      }
    } catch (error) {
      console.error(error);
      json({}, 500);
    }
  });
}

function installPlayer() {
  class Player extends EventTarget {
    static READY = 'ready';
    static PLAYING = 'playing';
    static PLAYBACK_BLOCKED = 'blocked';
    constructor(elementId, options) {
      super();
      this.options = options;
      this.seeks = [];
      this.paused = true;
      window.testPlayer = this;
      document.getElementById(elementId).append(document.createElement('iframe'));
      queueMicrotask(() => this.dispatchEvent(new Event(Player.READY)));
    }
    seek(second) { this.seeks.push(second); }
    isPaused() { return this.paused; }
    play() {
      this.paused = false;
      queueMicrotask(() => this.dispatchEvent(new Event(Player.PLAYING)));
    }
  }
  window.Twitch = { Player };
}

async function check(browser, origin, fixture) {
  const { id, moments, points, chapters, images, durationSeconds, legacy } = fixture;
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === 'https://player.twitch.tv/js/embed/v1.js') {
      return route.fulfill({ contentType: 'application/javascript', body: '(' + installPlayer + ')()' });
    }
    if (url.origin !== origin || route.request().method() !== 'GET') return route.fulfill({ status: 204 });
    if (!legacy && url.pathname === images[1].thumbnailUrl) return route.fulfill({ status: 404 });
    return route.continue();
  });
  async function expectSeek(action, seconds) {
    const previous = await page.evaluate(() => window.testPlayer.seeks.length);
    await action();
    await page.waitForFunction(([length, expected]) => {
      const seeks = window.testPlayer.seeks;
      return seeks.length > length && seeks.at(-1) === expected;
    }, [previous, Math.max(0, Math.floor(seconds))]);
  }

  await page.goto(origin + '/archives/' + id + (legacy ? '/highlights' : ''));
  if (!legacy) await page.locator('.highlightExploreLink').click();
  await page.locator('.twitchVodPlayer iframe').waitFor();
  await page.locator('.momentList').waitFor();
  assert.equal(await page.evaluate(() => window.testPlayer.options.video), 'v' + id);
  const cards = page.locator('.momentCard');
  assert.deepEqual(await cards.locator('.momentTimestamp').allTextContents(), moments.map(m => m.timestamp));
  assert.deepEqual(
    await cards.locator('.starRating').evaluateAll(stars => stars.map(star => star.getAttribute('aria-label'))),
    moments.flatMap(m => ['音の変化: ' + m.audioStars + ' / 5', 'チャット反応: ' + m.chatStars + ' / 5']),
  );
  if (chapters.length>1) await page.locator('summary').filter({hasText:'チャプター'}).click();
  const chapterButtons = page.getByRole('group',{name:'チャプター'}).getByRole('button');
  assert.deepEqual(await chapterButtons.locator('strong').allTextContents(),chapters.map(c=>c.categoryName==='Just Chatting'?'雑談':c.categoryName||'カテゴリなし'));

  if (!legacy) {
    const img = page.locator('.momentThumbnail img').first();
    await img.scrollIntoViewIfNeeded();
    assert.equal(await img.evaluate(image => image.src), origin + images[0].thumbnailUrl);
    assert.ok(await img.evaluate(async image => { await image.decode(); return image.naturalWidth > 0; }));
    const missing = cards.filter({ hasText: images[1].timestamp });
    await missing.scrollIntoViewIfNeeded();
    await missing.locator('.momentThumbnail[hidden]').waitFor({ state: 'attached' });
    assert.ok(await missing.locator('.momentThumbnail').isHidden());
    assert.ok(await missing.locator('.watchMomentButton').isVisible());
  }

  // The viewer uses a five-second lead for the main button and an exact seek
  // for timestamp, graph and chapter actions.
  const selected = legacy ? moments[0] : images[1];
  const card = cards.filter({ hasText: selected.timestamp });
  await expectSeek(() => card.locator('.watchMomentButton').click(), selected.timestampSeconds - 5);
  await card.locator('.momentSelectedText').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('moment'), String(selected.timestampSeconds));
  await expectSeek(() => card.locator('.momentTimestamp').click(), selected.timestampSeconds);
  assert.ok(!new URL(page.url()).searchParams.has('moment'));
  await expectSeek(() => chapterButtons.last().click(), chapters.at(-1).startSeconds);

  await page.mouse.move(1, 1);
  for (const kind of ['audio', 'chat']) {
    const slider = page.locator('.timelineGraph-' + kind + ' [role=slider]');
    assert.equal(Number(await slider.getAttribute('aria-valuemax')), durationSeconds);
    const graph = await slider.locator('.timelineArea').getAttribute('d');
    assert.doesNotMatch(graph, /NaN|Infinity/);
    assert.equal(graph.match(/L /g).length, points.length + 1);
    await slider.press('End');
    await expectSeek(() => slider.press('Enter'), points.at(-1)[kind].peakTimestampSeconds);
  }
  assert.deepEqual(errors, []);
  console.log(browser.browserType().name(), id, moments.length, 'moments,', points.length,
    'points,', chapters.length, 'chapter(s), seek and viewer checks passed');
  await page.close();
}

async function main() {
  const [, , directory, id, oldFile] = process.argv;
  assert.ok(directory && id, 'Expected PREVIEW_DIR VOD_ID [OLDER_VOD_JSON]');
  const fixtures = [await openFixture(directory, id)];
  if (oldFile) fixtures.push(await openFixture(path.dirname(oldFile), path.basename(oldFile, '.json'), true));
  const api = localApi(fixtures);
  const web = createServer();
  let app;
  try {
    api.listen(0, host);
    await once(api, 'listening');
    process.env.NEXT_PUBLIC_API_URL = 'http://' + host + ':' + api.address().port;
    process.env.ARCHIVE_API_URL = process.env.NEXT_PUBLIC_API_URL;
    process.env.ANALYTICS_API_URL = process.env.NEXT_PUBLIC_API_URL;
    process.env.NEXT_TELEMETRY_DISABLED = '1';
    process.chdir(path.resolve(__dirname, '../apps/web'));
    web.listen(0, host);
    await once(web, 'listening');
    const port = web.address().port;
    const next = require('../apps/web/node_modules/next');
    app = next({ dev: !process.argv.includes('--production'), hostname: host, port, httpServer: web });
    await app.prepare();
    web.on('request', app.getRequestHandler());
    for (const engine of [chromium, webkit]) {
      console.log('Starting', engine.name());
      const browser = await engine.launch({timeout: 20000});
      try {
        for (const fixture of fixtures) {
          await bounded(check(browser, 'http://' + host + ':' + port, fixture),
            engine.name() + ' VOD ' + fixture.id, 60);
        }
      } finally {
        await bounded(browser.close(), engine.name() + ' shutdown', 10);
      }
    }
  } finally {
    web.close();
    api.close();
    // Keep any assertion failure visible if a dev socket takes too long to close.
    if (app) await bounded(app.close(), 'Next dev shutdown', 10).catch(error => console.warn(error.message));
  }
}

main().then(() => process.exit(0), error => {
  console.error(error);
  process.exit(1);
});
