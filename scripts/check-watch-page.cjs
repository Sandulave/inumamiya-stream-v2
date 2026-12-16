// Run from the repository root with the web dev server stopped.
// PowerShell setup outside the repo (no app dependency):
//   npm install --prefix "$env:TEMP/watch-qa" playwright
//   $env:NODE_PATH = "$env:TEMP/watch-qa/node_modules"
//   node "$env:NODE_PATH/playwright/cli.js" install chromium webkit
//   node scripts/check-watch-page.cjs
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const host = '127.0.0.1';
const sizes = [
  [414, 896], [896, 414], [667, 375], [640, 360], [620, 580], [844, 390], [808, 320], [768, 1024],
  [430, 932], [400, 700], [393, 852], [390, 844], [375, 667], [360, 800],
  [1366, 768], [1920, 1080],
];

function mockApi(request, response) {
  const data = {
    users: { login: 'inumamiya', description: 'テスト', profile_image_url: '/icon.png' },
    streams: { isLive: true, stream: { title: '配信テスト', game_name: '長いタイトル'.repeat(10) } },
    videos: { videos: [{
      id: '123', title: 'アーカイブ', duration: '2h', published_at: '2026-01-01T00:00:00Z',
      thumbnail_url: '/icon.png', view_count: 42,
    }] },
    clips: { clips: [{ id: 'TestClip', title: 'クリップ', thumbnail_url: '/icon.png' }] },
  };
  const key = request.url.split('/')[2];
  response.writeHead(data[key] ? 200 : 404, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(data[key] ?? {}));
}

async function check(engine, origin) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 414, height: 896 }, hasTouch: true, isMobile: true,
      reducedMotion: 'reduce',
    });
    const loads = [];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname.endsWith('.twitch.tv')) {
        loads.push(url);
        return route.fulfill({
          contentType: 'text/html',
          body: url.pathname.includes('/chat') ? '<input style="font-size:16px">' : 'player',
        });
      }
      if (url.origin !== origin || url.pathname.startsWith('/_next/image')) {
        return route.fulfill({ status: 204 });
      }
      if (url.pathname === '/api/feedback') return route.fulfill({ json: { posts: [] } });
      if (route.request().method() !== 'GET') return route.fulfill({ status: 204 });
      return route.continue();
    });

    await page.goto(origin);
    const video = page.locator('#watch-player iframe');
    const chat = page.locator('#channel-chat iframe');
    const draft = page.frameLocator('#channel-chat iframe').locator('input');
    const menu = page.locator('.watchBar [aria-controls="watch-menu"]');
    const showChat = page.locator('.watchBar [aria-controls="channel-chat"]');
    await video.waitFor();
    await draft.fill('変換中');
    // Emulate a short visual viewport, without faking the iframe's focus handling.
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { value: 432, configurable: true });
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.waitForFunction(() => {
      const bottom = document.querySelector('#channel-chat iframe').getBoundingClientRect().bottom;
      return Math.abs(bottom - 432) < 1;
    });
    assert.ok((await video.boundingBox()).height >= 300);
    await page.evaluate(() => {
      delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await menu.click();
    await page.locator('#tab-feedback').click();
    await page.locator('.feedbackField textarea').fill('下書き');
    await showChat.click();

    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(([w, h]) => {
        const root = document.querySelector('.watchPage');
        return innerWidth === w && innerHeight === h &&
          (w >= 1080 || (root.clientHeight === h && !root.hasAttribute('data-keyboard')));
      }, [width, height]);
      // Container queries and VisualViewport resize notifications can run in
      // adjacent frames, particularly across the short landscape breakpoint.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.locator(width < 400 ? '.rotatePrompt' : '#watch-player iframe').waitFor();
      const player = width < 400 ? null : await video.boundingBox();
      const panel = await chat.boundingBox();
      const requiredChatWidth = width === 640 ? width - 400 : 250;
      assert.ok(panel && panel.width >= requiredChatWidth && panel.height >= 200, `chat at ${width}×${height}: ${JSON.stringify(panel)}`);
      if (width < 1080) {
        assert.ok(panel.y + panel.height <= height + 1);
        assert.ok(panel.x + panel.width <= width + 1);
      }
      if (width < 400) {
        assert.equal(await video.count(), 0);
      } else {
        assert.ok(player && player.width >= 400 && player.height >= 300);
        assert.ok(player.x + player.width <= panel.x + 1 || player.y + player.height <= panel.y + 1);
      }
      if (width === 640 || width === 620) {
        await menu.click();
        await page.locator('#watch-menu').waitFor();
        assert.equal(await page.locator('.feedbackField textarea').inputValue(), '下書き');
        await showChat.click();
        await chat.waitFor();
      }
      if (width === 896) {
        await page.locator('.expandPlayer').click();
        await chat.waitFor({ state: 'hidden' });
        await page.locator('.expandPlayer').click();
        await chat.waitFor();
        assert.equal(await draft.inputValue(), '変換中');
        assert.equal(loads.length, 2);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    // Shorter than the player + controls + chat. Switch panes without
    // leaving controls under the iframe or the chosen pane below the fold.
    await page.setViewportSize({ width: 568, height: 320 });
    await page.waitForFunction(() => document.querySelector('.watchPage').clientHeight === 320);
    await menu.click();
    await page.waitForFunction(() => document.querySelector('#watch-menu').getBoundingClientRect().bottom <= 321);
    await showChat.click();
    await chat.waitFor();
    assert.equal(await draft.inputValue(), '変換中');
    assert.equal(loads.filter(url => url.hostname === 'player.twitch.tv').length, 2);
    assert.equal(loads.filter(url => url.hostname === 'www.twitch.tv').length, 1);
    assert.ok(loads.every(url => url.searchParams.get('parent') === host));

    await page.setViewportSize({ width: 414, height: 896 });
    await menu.click();
    assert.equal(await page.locator('.feedbackField textarea').inputValue(), '下書き');
    await page.locator('#tab-archive').click();
    await page.locator('.archiveWatchLink').click();
    await page.waitForFunction(() => document.querySelector('#watch-player iframe').src.includes('video=v123'));
    await menu.click();
    await page.locator('#tab-clips').click();
    await page.locator('.clipCard').click();
    await page.waitForFunction(() => document.querySelector('#watch-player iframe').src.includes('clip=TestClip'));
    await page.locator('.backToLive').click();
    await page.waitForFunction(() => document.querySelector('#watch-player iframe').src.includes('channel=inumamiya'));
    assert.equal(await draft.inputValue(), '変換中');
    await page.setViewportSize({ width: 1440, height: 900 });
    const splitter = page.locator('.splitter');
    await splitter.waitFor();
    const waitForWidth = width => page.waitForFunction(expected =>
      document.querySelector('#channel-chat iframe').getBoundingClientRect().width === expected &&
      document.querySelector('#watch-player iframe').getBoundingClientRect().height > 500, width);
    await waitForWidth(350);
    await splitter.focus();
    const count = loads.length;
    const initial = await video.boundingBox();
    const handle = await splitter.boundingBox();
    const x = handle.x + handle.width / 2;
    const y = handle.y + 20;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 60, y, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction(() => Math.abs(document.querySelector('#channel-chat iframe').getBoundingClientRect().width - 410) <= 1);
    await splitter.dblclick();
    await waitForWidth(350);
    await splitter.press('ArrowLeft');
    await waitForWidth(366);
    assert.equal((await chat.boundingBox()).width, 366);
    await splitter.press('ArrowRight');
    await waitForWidth(350);
    await page.keyboard.press('t');
    await page.waitForSelector('main[data-theater="true"]');
    await page.waitForFunction(() => document.querySelector('#watch-player iframe').getBoundingClientRect().height === innerHeight - 44);
    assert.ok((await video.boundingBox()).height > initial.height);
    await page.keyboard.press('c');
    await chat.waitFor({state:'hidden'});
    assert.equal(await chat.isVisible(), false);
    await page.keyboard.press('c');
    await page.keyboard.press('Escape');
    await page.locator('.station [aria-controls="watch-menu"]').click();
    await page.locator('#tab-feedback').click();
    await page.locator('.feedbackField textarea').press('t');
    assert.equal(await page.locator('main').getAttribute('data-theater'), 'false');
    await page.locator('#tab-archive').click();
    await page.locator('.station [aria-controls="channel-chat"]').click();
    assert.equal(await draft.inputValue(), '変換中');
    assert.equal(loads.length, count);
    await waitForWidth(350);
    assert.deepEqual(await video.boundingBox(), initial);
    await page.keyboard.press('t');
    await page.keyboard.press('c');
    await page.waitForFunction(() => {
      const prefs = JSON.parse(localStorage.getItem('inumamiya.viewer.pc.v1'));
      return prefs?.theater && !prefs.chat;
    });
    await page.reload();
    await page.waitForSelector('main[data-theater="true"][data-side="none"]');
    await page.setViewportSize({ width: 414, height: 896 });
    await chat.waitFor();
    assert.deepEqual(errors, []);
    console.log(engine.name(), sizes.length, 'sizes passed');
  } finally {
    await browser.close();
  }
}

async function main() {
  const api = createServer(mockApi);
  const web = createServer();
  let app;
  try {
    api.listen(0, host);
    await once(api, 'listening');
    process.env.NEXT_PUBLIC_API_URL = `http://${host}:${api.address().port}`;
    process.env.ARCHIVE_API_URL = process.env.NEXT_PUBLIC_API_URL;
    process.env.ARCHIVE_LOCAL_PREVIEW='1';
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
      await check(engine, `http://${host}:${port}`);
    }
  } finally {
    web.close();
    api.close();
    await app?.close();
  }
}

// Turbopack's dev workers keep sockets open after app.close().
main().then(() => process.exit(0), error => {
  console.error(error);
  process.exit(1);
});
