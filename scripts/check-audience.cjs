// All HTTP requests and all writes are scoped to a freshly created loopback
// preview. No production database, account, media server, R2 or live traffic.
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { option, startPreview } = require('./preview-archive-v2.cjs');
const { seedPreview } = require('./benchmark-audience.cjs');
const { playerFixture } = require('./archive-player-fixture.cjs');
const { validBatch } = require('../apps/api/dist/analytics/audience-contract');
const folder = path.resolve(
  option('--screenshots') || 'tools/highlight-worker-temp/audience-lab/browser',
);
const data = option('--data') ? path.resolve(option('--data')) : undefined;
const phase = option('--phase') || 'all';
const sizes = [
  [320, 710],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1440, 960],
];
fs.mkdirSync(folder, { recursive: true });
const errors = [];
const results = [];
function instrumentPlayer() {
  Object.assign(window.Twitch.Player, {
    PAUSE: 'pause',
    ENDED: 'ended',
    OFFLINE: 'offline',
    PLAY: 'play',
  });
  window.Twitch.Player.prototype.getPlaybackStats = function () {
    return this.stats ?? { fps: 30, bufferSize: 2, playbackRate: 2400 };
  };
}
async function body(env, route) {
  const response = await fetch(env.base + '/analytics/' + route, {
    headers: { authorization: 'Bearer ' + process.env.ANALYTICS_API_TOKEN },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  return response.json();
}
async function init(env, browser, w, h) {
  const engine = browser.browserType().name(),
    tag = engine + '-' + w;
  const p = await (
    await browser.newContext({
      viewport: { width: w, height: h },
      locale: 'ja-JP',
      ignoreHTTPSErrors: true,
      reducedMotion: 'reduce',
      hasTouch: w < 900,
      userAgent: 'audience-lab Playwright ' + (w < 768 ? 'Mobile' : w <= 1024 ? 'Tablet' : 'Desktop'),
    })
  ).newPage();
  p.setDefaultTimeout(10000);
  const batches = [];
  p.on('pageerror', (error) => errors.push([tag, 'js', error.name, error.message.slice(0, 90)]));
  p.on('console', (m) => {
    if (m.type() === 'error' && /hydration|did not match|encountered two|invalid .*prop/i.test(m.text()))
      errors.push([tag, 'react', m.text().slice(0, 100)]);
  });
  p.on('request', (req) => {
    if (req.url() !== env.origin + '/api/analytics/events') return;
    const b = req.postDataJSON();
    if (!validBatch(b) || /\?|private-test|https?:|password/i.test(req.postData()))
      errors.push([tag, 'schema']);
    if ((req.headers().referer ?? '').includes('?')) errors.push([tag, 'referrer']);
    batches.push(b);
  });
  await p.route('**/*', (r) => {
    const u = new URL(r.request().url());
    if (u.href === 'https://player.twitch.tv/js/embed/v1.js')
      return r.fulfill({
        contentType: 'application/javascript',
        body: '(' + playerFixture + ')();(' + instrumentPlayer + ')();',
      });
    return u.origin === env.origin ? r.continue() : r.fulfill({ status: 204 });
  });
  async function capture(scene, fullPage = false, page = p) {
    await page.waitForFunction(() => document.title.trim().length > 0);
    await page.evaluate(() => document.fonts.ready);
    const bad = await page.evaluate(() => {
      const margin = document.documentElement.clientWidth;
      return [
        ...document.querySelectorAll(
          'main, .anPanel,.anRow,header,dialog[open],.anFilters,.anPlot,.analyticsPeriod,.analyticsStats, .anNav, .anPositions, .anPositions ul, .anGroup, .anFeatures, .anWindows',
        ),
      ]
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            (rect.right > margin + 2 || rect.left < -2 || el.scrollWidth > el.clientWidth + 3)
          );
        })
        .map((el) => el.className + ' ' + el.scrollWidth + '/' + el.clientWidth);
    });
    if (bad.length) errors.push([tag, scene, 'geometry', bad]);
    await page.screenshot({
      path: path.join(folder, scene + '-' + tag + '.png'),
      animations: 'disabled',
      fullPage,
    });
    if (!process.argv.includes('--skip-axe')) {
      if (!(await page.evaluate(() => !!window.axe)))
        await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
      const issues = await page.evaluate(async () => {
        const result = await window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
          resultTypes: ['violations'],
        });
        return result.violations.map((v) => [v.id, v.nodes.length, v.nodes[0]?.target]);
      });
      if (issues.length) errors.push([tag, scene, 'a11y', issues]);
    }
    results.push(tag + ' ' + scene);
  }
  const button = (name) => p.getByRole('button', { name, exact: true });
  return { p, button, capture, batches, tag };
}
async function login(env, p) {
  await p.goto(env.origin + '/admin/analytics', { waitUntil: 'domcontentloaded' });
  await p.locator('input[type=password]').fill(env.password);
  await p.getByRole('button', { name: 'ログイン', exact: true }).click();
  await p.locator('.analyticsStats').waitFor();
  assert.ok((await p.locator('main').innerText()).includes('ローカル確認用'));
  assert.ok(!(await p.content()).includes(process.env.ANALYTICS_API_TOKEN));
}
// Overflow checks on the containing panel cannot see overlapping tick
// labels. Measure the visible ticks after fonts and the current unit settle.
async function checkScale(p, tag) {
  const layout = await p.locator('.anPlot').evaluate(async (plot) => {
    await document.fonts.ready;
    const ticks = [...plot.querySelectorAll('.anTicks > span')]
      .map((t) => t.getBoundingClientRect())
      .filter((b) => b.width > 0);
    const area = plot.querySelector('.anPlotArea').getBoundingClientRect();
    const y = [...plot.querySelectorAll('.anAxis > span')].map((el, i) => {
      const r = el.getBoundingClientRect();
      return Math.abs((r.top + r.bottom) / 2 - (area.top + (area.height * i) / 2));
    });
    return {
      ticks: ticks.length,
      left: ticks[0].left - plot.getBoundingClientRect().left,
      right: plot.getBoundingClientRect().right - ticks.at(-1).right,
      gaps: ticks.slice(1).map((r, i) => r.left - ticks[i].right),
      y,
    };
  });
  assert.ok(
    layout.ticks > 0 &&
      layout.left >= -1 &&
      layout.right >= -1 &&
      layout.gaps.every((n) => n >= 4) &&
      layout.y.length === 3 &&
      layout.y.every((n) => n <= 1),
    tag + ' scale ' + JSON.stringify(layout),
  );
}
async function dashboard(env, browser, w, h) {
  const { p, capture, button, batches, tag } = await init(env, browser, w, h);
  async function checkEnlarged(scene) {
    if (w !== 320 && w !== 390) return;
    // Text-only zoom does not trigger a viewport media query. Retain access
    // to every date and all controls without horizontal panning.
    const style = await p.addStyleTag({ content: 'html { font-size: 32px !important }' });
    try {
      await p.evaluate(() => document.fonts.ready);
      if (scene === 'overview') {
        await checkScale(p, tag + ' enlarged');
        const range = await p.getByRole('slider').getAttribute('aria-valuemax');
        assert.equal(range, '7');
      }
      await capture(scene + '-large-type');
    } finally {
      await style.evaluate((element) => element.remove());
    }
  }
  try {
    await login(env, p);
    await capture('overview', true);
    await checkScale(p, tag + ' 7d');
    await checkEnlarged('overview');
    await p.getByRole('slider').focus();
    await p.keyboard.press('Home');
    await p.keyboard.press('ArrowRight');
    assert.equal(await p.getByRole('slider').getAttribute('aria-valuenow'), '2');
    await button('グラフの次の値').click();
    assert.equal(await p.getByRole('slider').getAttribute('aria-valuenow'), '3');
    await button('時間帯').click();
    await checkScale(p, tag + ' hours');
    assert.equal(await p.getByRole('slider').getAttribute('aria-valuemax'), '24');
    await p.getByLabel('縦軸の指標').selectOption('visitors');
    if ([320, 390, 1440].includes(w)) {
      const plot = p.getByRole('slider');
      await p.getByRole('link', { name: '90日間', exact: true }).click();
      await p.locator('.anPlotArea[aria-valuemax="90"]').waitFor();
      // The fixture covers only 64 days. The first date must not be shown
      // as a measured zero, including in the aggregate-only CSV.
      await plot.press('Home');
      assert.match(await plot.getAttribute('aria-valuetext'), /記録範囲外/);
      assert.ok((await p.locator('.anPlotArea [data-missing=true]').count()) >= 25);
      await button('グラフの次の値').click();
      assert.equal(await plot.getAttribute('aria-valuenow'), '2');
      await button('グラフの前の値').click();
      assert.equal(await plot.getAttribute('aria-valuenow'), '1');
      const [missing] = await Promise.all([p.waitForEvent('download'), button('CSV').click()]);
      assert.match(
        fs.readFileSync(await missing.path(), 'utf8').split('\r\n')[1],
        /,"","","","記録範囲外"$/,
      );
      await plot.press('End');
      await capture('ninety', true);
      await checkScale(p, tag + ' 90d');
      await p.getByRole('link', { name: '今日', exact: true }).first().click();
      await p.locator('.anPlotArea[aria-valuemax="24"]').waitFor();
      const actual = Number(await plot.getAttribute('aria-valuenow'));
      const latest = await p.locator('.anPlotArea [data-missing=false]').count();
      assert.ok(actual > 0 && latest > 0 && actual === latest);
      await capture('today', true);
    }
    await p.getByRole('link', { name: '30日間', exact: true }).click();
    await p.waitForURL(env.origin + '/admin/analytics?days=30');
    await p.locator('a[aria-current=page]').filter({ hasText: '30日間' }).waitFor();
    await button('日別').click();
    await checkScale(p, tag + ' 30d');
    await button('週別').click();
    await checkScale(p, tag + ' weeks');
    const [first, last] = (await p.locator('.anDate strong').innerText())
      .split(' – ')
      .map((date) => date.split('/').slice(1).map(Number).join('/'));
    const week = p.locator('.anReadout strong').first();
    await p.getByRole('slider').press('Home');
    assert.equal((await week.innerText()).split('〜')[0], first);
    await p.getByRole('slider').press('End');
    assert.equal((await week.innerText()).split('〜').at(-1), last);
    await button('月別').click();
    await checkScale(p, tag + ' months');
    await button('曜日').click();
    await checkScale(p, tag + ' weekdays');
    await button('見どころ').click();
    await p.locator('.anRow').first().waitFor();
    await p.getByLabel('場面の並び替え').selectOption('minuteRate');
    await p.locator('.anRow>summary').first().click();
    await p.locator('.anRow[open] .anDetail').first().waitFor();
    await capture('scenes');
    await p
      .locator('.anRow[open]')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await capture('detail');
    if ([320, 390, 1440].includes(w)) {
      const link = p.getByRole('link', { name: '評価画面で開く', exact: true });
      const href = new URL(await link.getAttribute('href'), env.origin);
      assert.match(href.searchParams.get('review'), /^\d+\.[a-f0-9]{16}$/);
      assert.equal(href.origin, env.origin);
      const at = href.searchParams.get('review').split('.')[0];
      const playerLink = p.locator('.anReviewLinks a').first();
      assert.equal(
        new URL(await playerLink.getAttribute('href'), env.origin).searchParams.get('moment'),
        at,
      );
      const writes = [];
      const block = (r) => {
        if (r.request().method() !== 'GET') writes.push(r.request().method());
        return new URL(r.request().url()).origin === env.origin
          ? r.continue()
          : r.fulfill({ status: 204 });
      };
      await p.context().route('**/*', block);
      const [tab] = await Promise.all([p.context().waitForEvent('page'), link.click()]);
      tab.setDefaultTimeout(12000);
      await tab.waitForURL(href.href);
      await tab.locator('[data-review-target]:focus').waitFor();
      const row = tab.locator('[data-review-target]');
      assert.equal(await row.count(), 1);
      const top = (await row.boundingBox()).y;
      assert.ok(top >= -1 && top < h * 0.55, 'selected review row is on screen: ' + top);
      await capture('review', false, tab);
      // The same second in a later edit is not necessarily the same scene.
      const stale = href.href.slice(0, -1) + (href.href.endsWith('a') ? 'b' : 'a');
      await tab.goto(stale, { waitUntil: 'domcontentloaded' });
      await tab.getByText('利用状況を開いた時点と同じ見どころ', { exact: false }).waitFor();
      assert.equal(await row.count(), 0);
      assert.deepEqual(writes, []);
      await tab.close();
      await p.context().unroute('**/*', block);
      assert.equal(await p.getByLabel('場面の並び替え').inputValue(), 'minuteRate');
      assert.equal(await p.locator('.anRow[open]').count(), 1);
    }
    const [download] = await Promise.all([p.waitForEvent('download'), button('CSV').click()]);
    const csv = fs.readFileSync(await download.path(), 'utf8');
    assert.ok(
      download.suggestedFilename().includes('テスト用') &&
        csv.includes('1分以上') &&
        csv.split('\r\n').length > 3,
    );
    assert.ok(!csv.includes('visitor') && !csv.includes(env.password));
    await p.getByLabel('話題・分類・ゲーム').fill('no-matches-in-qa');
    await p.locator('.anRank .anEmpty').waitFor();
    await p.getByLabel('話題・分類・ゲーム').fill('');
    await p.getByLabel('確認候補を絞り込む').selectOption('carry');
    await button('配信別').click();
    await p.getByLabel('配信の並び替え').selectOption('ms');
    await p.locator('.anRow>summary').first().click();
    await p.locator('.anPanel summary').first().click();
    await capture('archive');
    await checkEnlarged('archive');
    await button('利用経路').click();
    await capture('paths', true);
    await checkEnlarged('paths');
    assert.equal(batches.length, 0);
    await button('ログアウト').click();
    await p.locator('input[type=password]').waitFor();
  } finally {
    await p.context().close();
  }
}
// The home player can already contain the newest VOD when the channel
// is offline. Bringing it back into view is not a playback request.
async function homeVod(env, browser, width) {
  const { p, button, capture, batches, tag } = await init(
    env,
    browser,
    width,
    width === 414 ? 896 : 960,
  );
  const fetched = new Set();
  await p.route('**/_next/image*', async (r) => {
    const target = new URL(r.request().url()).searchParams.get('url') || '';
    if (!target.startsWith('https://inumamiya-stream.vercel.app/profile/')) return r.fallback();
    fetched.add(target);
    if (width < 1024 || target.endsWith('1.png')) return r.fulfill({ status: 503 });
    return r.fulfill({ response: await p.request.get(env.origin + '/icon.png') });
  });
  const stats = async () => (await body(env, 'report?days=7')).current;
  const flush = async () => {
    const sent = p.waitForResponse((r) => r.url() === env.origin + '/api/analytics/events');
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal((await sent).status(), 204);
  };
  const list = async () => {
    const tab = p.locator('#tab-archive');
    if (!(await tab.isVisible())) await p.locator('.watchBar [aria-controls="watch-menu"]').click();
    await tab.click();
  };
  const toggle = p.getByRole('switch', { name: '利用状況の計測に協力する' });
  try {
    await p.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
    await button('利用状況とプライバシー').click();
    await toggle.click();
    await p.locator('dialog[open] [role=switch][aria-checked=true]').waitFor();
    await p.keyboard.press('Escape');
    await p.goto(env.origin, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(() => !!window.testPlayer?.options?.video);
    const frame = p.locator('#watch-player iframe');
    const initialFrame = await frame.elementHandle();
    const before = await stats();
    await list();
    const selected = p.locator('.archiveWatchLink').filter({ hasText: '視聴に戻る' });
    await selected.click();
    await flush();
    const back = await stats();
    assert.equal(back.archivePicks, before.archivePicks, tag + ' return to the current VOD');
    assert.equal(back.archiveStarts, before.archiveStarts);
    assert.ok(await initialFrame.evaluate((n) => n.isConnected));
    const initial = await p.evaluate(() => window.testPlayer.options.video);
    await list();
    await p.locator('article[data-selected="false"] .archiveWatchLink').first().click();
    await p.waitForFunction(
      (id) => window.testPlayer?.options?.video && window.testPlayer.options.video !== id,
      initial,
    );
    const nextFrame = await frame.elementHandle();
    await p.evaluate(() => window.testPlayer.play());
    await p.waitForTimeout(1200);
    await p.evaluate(() => {
      window.testPlayer.clock += 1;
    });
    await p.waitForTimeout(1120);
    await flush();
    const playing = await stats();
    assert.equal(playing.archivePicks, before.archivePicks + 1);
    assert.equal(playing.archiveStarts, before.archiveStarts + 1);
    assert.ok(playing.archiveMs > before.archiveMs && playing.archiveMs <= before.archiveMs + 1001);
    for (const key of ['archiveViews', 'liveViews', 'liveStarts', 'liveMs'])
      assert.equal(playing[key], before[key], key);
    const settings = button('利用状況とプライバシー');
    if (!(await settings.isVisible()))
      await p
        .locator(width < 1024 ? '.watchBar [aria-controls="channel-info"]' : '.profileToggle')
        .click();
    const portrait = p.locator('.profileSliderViewport');
    await portrait.waitFor();
    assert.equal(fetched.size, 0, 'a closed gallery must not fetch other photos');
    const loaded = async (alt) =>
      p.waitForFunction((expected) => {
        const n = document.querySelector('.profileSliderViewport img');
        return n?.alt === expected && n.complete && n.naturalWidth > 0;
      }, alt);
    await loaded('いぬまみや');
    if (width < 1024) {
      await portrait.tap();
      await p.locator('.profileSliderViewport:disabled').waitFor();
      assert.equal(fetched.size, 4, 'stop after the four missing photos');
      await loaded('いぬまみや');
    } else {
      await portrait.press('ArrowRight');
      await loaded('プロフ画像 2');
      assert.equal(fetched.size, 2, 'skip first missing picture and stop on the next');
      await portrait.press('ArrowLeft');
      await loaded('いぬまみや');
      const r = await portrait.boundingBox();
      const y = r.y + r.height / 2;
      await p.mouse.move(r.x + r.width * 0.78, y);
      await p.mouse.down();
      await p.mouse.move(r.x + r.width * 0.2, y, { steps: 5 });
      await p.mouse.up();
      await loaded('プロフ画像 2');
      await portrait.press('Enter');
      await loaded('プロフ画像 3');
    }
    await capture('home-portrait');
    await settings.click();
    await toggle.click();
    await p.locator('dialog[open] [role=switch][aria-checked=false]').waitFor();
    await capture('home-optout');
    await p.keyboard.press('Escape');
    const count = batches.length;
    await p.evaluate(() => {
      window.testPlayer.clock += 1;
    });
    await p.waitForTimeout(1200);
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await p.waitForTimeout(260);
    assert.ok(await nextFrame.evaluate((n) => n.isConnected));
    assert.equal(await p.evaluate(() => window.testPlayer.paused), false);
    assert.equal(batches.length, count);
    assert.deepEqual(await stats(), playing);
    results.push(tag + ' off-air VOD, return to player, distinct selection and opt-out');
  } finally {
    await p.context().close();
  }
}

async function viewer(env, browser) {
  const { p, capture, button, batches, tag } = await init(env, browser, 1280, 902);
  const pref = env.origin + '/api/analytics/preference';
  const events = env.origin + '/api/analytics/events';
  const stats = () => body(env, 'report?days=7');
  const post = async (url, data, more = {}) =>
    (
      await p.request.post(url, {
        headers: { origin: env.origin, 'content-type': 'application/json', ...more },
        data: JSON.stringify(data),
      })
    ).status();
  const fire = async () => {
    const done = p.waitForResponse((r) => r.url() === events);
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal((await done).status(), 204);
  };
  const open =
    env.origin + '/archives/' + env.primary + '?view=highlights&moment=502&t=494&other=private-test';
  try {
    const initial = await stats();
    assert.equal((await p.request.get(env.base + '/analytics/report')).status(), 401);
    assert.equal((await p.request.post(env.base + '/analytics/events', { data: {} })).status(), 401);
    assert.equal(await post(events, {}), 403);
    assert.equal(await post(pref, true, { origin: 'https://other.invalid' }), 403);
    assert.equal(await post(pref, true, { dnt: '1' }), 403);
    assert.equal(await post(pref, true, { 'sec-gpc': '1' }), 403);
    assert.equal(await post(pref, true, { 'user-agent': 'crawler' }), 403);
    assert.equal(await post(pref, true, { 'content-type': 'text/plain' }), 415);
    assert.equal(await post(pref, 'a'.repeat(80)), 413);
    await p.goto(open, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(() => !!window.testPlayer);
    const card = p.locator('.momentCard[data-audience-scene^="502."]');
    await card.waitFor();
    await p.waitForTimeout(1200);
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal(batches.length, 0);
    await button('利用状況とプライバシー').click();
    await p.locator('dialog[open]').waitFor();
    await capture('privacy');
    const toggle = p.getByRole('switch', { name: '利用状況の計測に協力する' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const opt = p.waitForResponse((r) => r.url() === pref);
    await toggle.click();
    assert.equal((await opt).status(), 204);
    await p.waitForFunction(
      () =>
        document.querySelector('dialog[open] [role=switch]')?.getAttribute('aria-checked') === 'true',
    );
    await p.keyboard.press('Escape');
    const cookie = (await p.context().cookies()).find((c) => c.name === 'portal_audience_v1');
    assert.ok(
      cookie?.httpOnly &&
        cookie.secure &&
        cookie.sameSite === 'Strict' &&
        cookie.path === '/api/analytics',
    );
    assert.equal(await post(events, { email: 'private-test' }), 400);
    assert.equal(await post(events, 'a'.repeat(9000)), 413);
    await card.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await p.waitForTimeout(1250);
    await p.evaluate(() => {
      window.testPlayer.block = true;
    });
    await card.locator('.watchMomentButton').click();
    await fire();
    const failed = await stats();
    assert.equal(failed.current.views - initial.current.views, 1);
    assert.equal(failed.current.archivePicks - initial.current.archivePicks, 1);
    assert.equal(failed.current.archiveStarts - initial.current.archiveStarts, 0);
    assert.equal(failed.current.archiveMs - initial.current.archiveMs, 0);
    const scene = (r) => r.scenes.find((s) => s.vod === env.primary && s.at === 502);
    assert.equal(scene(failed)?.status, 'match');
    assert.ok(scene(failed).shown > 0);
    await p.evaluate(() => {
      window.testPlayer.block = false;
    });
    await card.locator('.watchMomentButton').click();
    await p.waitForFunction(() => window.testPlayer.seeks.at(-1) === 494);
    await p.waitForTimeout(1050);
    await p.evaluate(() => {
      window.testPlayer.clock += 0.87;
    });
    await p.waitForTimeout(930);
    await p.evaluate(() => {
      window.testPlayer.clock += 0.88;
    });
    await p.waitForTimeout(960);
    await card.getByRole('button', { name: /を保存$/ }).click();
    await card.locator('.shareMomentButton').click();
    await fire();
    const started = await stats();
    assert.equal(started.current.archiveStarts - initial.current.archiveStarts, 1);
    assert.equal(scene(started).converted - (scene(initial)?.converted ?? 0), 1);
    assert.equal(scene(started).saves - (scene(initial)?.saves ?? 0), 1);
    assert.equal(scene(started).shares - (scene(initial)?.shares ?? 0), 1);
    const observed = started.current.archiveMs - initial.current.archiveMs;
    assert.ok(observed > 0 && observed <= 1800);
    // fire() emits pagehide to flush; allow the SDK to establish a fresh
    // baseline before changing the clock in both engines.
    await p.waitForTimeout(1250);
    await p.evaluate(() => {
      window.testPlayer.clock += 120;
    });
    await p.waitForTimeout(1100);
    await fire();
    const jump = await stats();
    assert.equal(jump.current.archiveMs, started.current.archiveMs);
    assert.equal(scene(jump).adjusted - scene(started).adjusted, 1);
    assert.equal(scene(jump).minute, 0);
    for (const b of batches.slice()) assert.equal(await post(events, b), 204);
    assert.deepEqual((await stats()).current, jump.current);
    // Rotate the clock of this page only. The player remains mounted and
    // the URL still contains a selection, which is not a new link visit.
    const step = async () => {
      await p.evaluate(() => {
        window.testPlayer.clock += 0.95;
      });
      await p.waitForTimeout(940);
    };
    const shift = (ms) =>
      p.evaluate((ms) => {
        window.qaDate ??= Date.now;
        Date.now = () => window.qaDate() + ms;
      }, ms);
    await card.locator('.watchMomentButton').click();
    await p.waitForFunction(() => window.testPlayer.seeks.at(-1) === 494);
    await p.waitForTimeout(1150);
    await step();
    await step();
    await fire();
    const oldBatch = batches.at(-1);
    assert.ok(oldBatch.events.some((e) => e.kind === 'progress'));
    await shift(31 * 60000);
    await p.waitForTimeout(1170);
    await step();
    await step();
    await fire();
    const newBatch = batches.at(-1);
    assert.notEqual(newBatch.view, oldBatch.view);
    assert.notEqual(newBatch.visit, oldBatch.visit);
    assert.equal(newBatch.events[0].kind, 'open');
    assert.ok(newBatch.events.some((e) => e.kind === 'watch' && e.start));
    assert.ok(!newBatch.events.some((e) => e.kind === 'progress'));
    const returned = await stats();
    assert.equal(returned.disputed, 0);
    assert.equal(returned.current.views - jump.current.views, 1);
    assert.equal(returned.current.visits - jump.current.visits, 1);
    assert.equal(scene(returned).starts - scene(jump).starts, 1);

    await card.locator('.watchMomentButton').click();
    await p.waitForTimeout(1160);
    await step();
    await step();
    await p.route(events, (r) => r.fulfill({ status: 429 }), { times: 1 });
    const limited = p.waitForResponse((r) => r.url() === events);
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal((await limited).status(), 429);
    assert.ok(batches.at(-1).events.some((e) => e.kind === 'progress'));
    await p.waitForTimeout(400);
    const count = batches.length;
    await step();
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal(batches.length, count);
    // Advance only the monotonic clock past a throttling interval. Changing
    // the wall clock must not bypass or restore an expired cooldown.
    await p.evaluate(() => {
      const clock = performance.now.bind(performance);
      Object.defineProperty(performance, 'now', { value: () => clock() + 62000 });
    });
    await p.waitForTimeout(1180);
    await step();
    await step();
    await fire();
    assert.equal(batches.at(-1).view, newBatch.view);
    assert.ok(!batches.at(-1).events.some((e) => e.kind === 'progress'));
    assert.equal((await stats()).disputed, 0);
    await shift(0);
    // Keep the visit active when the synthetic testing clock is restored.
    await card.locator('.watchMomentButton').click();
    await fire();
    await p.goto(env.origin + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(() => !!window.testPlayer?.options?.channel);
    await p.evaluate(() => window.testPlayer.play());
    await p.waitForTimeout(4300);
    await p.evaluate(() => {
      window.testPlayer.paused = true;
      window.testPlayer.dispatchEvent(new Event('pause'));
    });
    await fire();
    const live = await stats();
    assert.equal(live.current.liveStarts - initial.current.liveStarts, 1);
    assert.equal(live.current.liveViews - initial.current.liveViews, 1);
    assert.ok(
      live.current.liveMs > initial.current.liveMs &&
        live.current.liveMs - initial.current.liveMs < 4600,
    );
    assert.ok(live.live.some((p) => p.slot === 2));
    assert.ok(live.transitions.some((t) => t.label === 'archive>live'));
    const beforeList = batches.length;
    await p.goto(env.origin + '/archives/' + env.primary + '?view=highlights', {
      waitUntil: 'domcontentloaded',
    });
    await card.waitFor();
    await p.waitForFunction(() => !!window.testPlayer);
    await p.waitForTimeout(1600);
    await fire();
    const visible = batches
      .slice(beforeList)
      .flatMap((b) => b.events)
      .filter((e) => e.kind === 'show' && e.at === 502);
    if (visible.length !== 1 || visible[0].sort !== 'story') {
      console.log(
        'placement',
        tag,
        batches
          .slice(beforeList)
          .flatMap((b) => b.events.map((e) => ({ kind: e.kind, at: e.at, sort: e.sort }))),
      );
      await p.screenshot({ path: path.join(folder, 'placement-' + tag + '.png') });
    }
    assert.equal(visible.length, 1);
    assert.equal(visible[0].sort, 'story');
    assert.equal(visible[0].rank, 1);
    assert.equal(visible[0].image, true);
    await p.goto(env.origin + '/archives/search?q=private-test', { waitUntil: 'domcontentloaded' });
    await button('利用状況とプライバシー').click();
    const off = p.waitForResponse((r) => r.url() === pref);
    await toggle.click();
    assert.equal((await off).status(), 204);
    const after = batches.length;
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await p.waitForTimeout(500);
    assert.equal(batches.length, after);
    assert.ok(!(await p.context().cookies()).some((c) => c.name === 'portal_audience_v1'));
    assert.equal(await post(events, batches[0]), 403);
    assert.ok(!JSON.stringify(live).includes('private-test'));
    results.push(
      tag + ' consent, visibility, seek, save, share, idle, throttling, live, replay, revoke',
    );
    console.log(tag, {
      batches: after,
      bodyBytes: batches.reduce((n, b) => n + Buffer.byteLength(JSON.stringify(b)), 0),
      vodMs: observed,
      liveMs: live.current.liveMs - initial.current.liveMs,
    });
  } finally {
    await p.context().close();
  }
}
async function resilience(env, browser) {
  const { p, capture, button, batches, tag } = await init(env, browser, 390, 844);
  const pref = env.origin + '/api/analytics/preference',
    events = env.origin + '/api/analytics/events';
  const headers = { origin: env.origin, 'content-type': 'application/json' };
  const draft = {
    v: 1,
    view: randomUUID(),
    visit: randomUUID(),
    seq: 0,
    page: 'search',
    vod: '',
    source: 'direct',
    previous: 'none',
    events: [{ kind: 'open' }],
  };
  const send = async (extras = {}) =>
    (await p.request.post(events, { headers: { ...headers, ...extras }, data: draft })).status();
  let lock;
  try {
    await p.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
    await button('利用状況とプライバシー').click();
    await capture('privacy-mobile');
    await p.keyboard.press('Escape');
    assert.equal((await p.request.post(pref, { headers, data: 'true' })).status(), 204);
    const prior = (await p.context().cookies()).find((c) => c.name === 'portal_audience_v1');
    assert.ok(prior);
    await p
      .context()
      .addCookies([
        { ...prior, value: prior.value.slice(0, -1) + (prior.value.endsWith('f') ? 'a' : 'f') },
      ]);
    assert.equal(await send(), 403);
    await p.context().addCookies([prior]);
    for (const extra of [
      { dnt: '1' },
      { 'sec-gpc': '1' },
      { purpose: 'prefetch' },
      { 'user-agent': 'HeadlessChrome' },
    ])
      assert.equal(await send(extra), 204);
    const loginUrl = env.origin + '/api/admin/login';
    const form = { ...headers, 'content-type': 'application/x-www-form-urlencoded' };
    for (const [input, expected] of [
      [{ headers: form, data: 'password=' + 'あ'.repeat(1400) }, 413],
      [{ headers, data: '{}' }, 415],
      [{ headers: { ...form, origin: 'https://invalid.example' }, data: 'password=no' }, 403],
    ]) {
      assert.equal((await p.request.post(loginUrl, { ...input, maxRedirects: 0 })).status(), expected);
    }
    await p.goto(env.origin + '/admin/analytics?error=constructor', { waitUntil: 'domcontentloaded' });
    await p.locator('input[type=password]').waitFor();
    await login(env, p);
    assert.equal(await send(), 204);
    assert.equal((await body(env, 'report?days=7')).current.views, 0);
    await p.getByText(/まだ訪問の記録がありません/).waitFor();
    await capture('empty');
    // Simulate write contention on the preview process only. The API
    // worker must fail promptly, expose no details and reopen on demand.
    const alt = await browser.newContext({ ignoreHTTPSErrors: true, userAgent: 'audience-lab' });
    try {
      await alt.addCookies([prior]);
      assert.match(path.basename(env.dir), /^archive-v2-preview-[a-zA-Z0-9]{6}$/);
      lock = new DatabaseSync(path.join(env.dir, 'stats.sqlite'));
      lock.exec('BEGIN IMMEDIATE');
      const failed = await alt.request.post(events, { headers, data: draft });
      assert.equal(failed.status(), 503);
      assert.equal(await failed.text(), '');
      lock.exec('ROLLBACK');
      await p.reload({ waitUntil: 'domcontentloaded' });
      await p.getByText('集計を読み込めませんでした').waitFor();
      await capture('unavailable');
      await p.waitForTimeout(2150);
      const retry = await alt.request.post(events, { headers, data: draft });
      assert.equal(retry.status(), 204);
      assert.equal((await body(env, 'report?days=7')).current.views, 1);
      await p.reload({ waitUntil: 'domcontentloaded' });
      await p.locator('.analyticsStats').waitFor();
      assert.equal(batches.length, 0);
    } finally {
      await alt.close();
    }
    await button('ログアウト').click();
    await p.locator('input[type=password]').waitFor();
    await p.goto(env.origin + '/archives/' + env.primary + '?view=highlights', {
      waitUntil: 'domcontentloaded',
    });
    await p.waitForFunction(() => !!window.testPlayer);
    await p.route(events, (r) => r.fulfill({ status: 503 }));
    await button('利用状況とプライバシー').click();
    await p.getByRole('switch', { name: '利用状況の計測に協力する' }).click();
    await p.locator('dialog[open] [role=switch][aria-checked=true]').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('.momentCard[data-audience-scene^="502."] .watchMomentButton').click();
    await p.waitForFunction(() => window.testPlayer.seeks.at(-1) === 494);
    await p.waitForTimeout(5900);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[0], batches[1]);
    await p.locator('.momentCard[data-audience-scene^="475."] .watchMomentButton').click();
    await p.waitForFunction(() => window.testPlayer.seeks.at(-1) !== 494);
    assert.equal((await body(env, 'report?days=7')).current.views, 1);
    results.push(
      tag + ' signed cookie, tracking refusal, admin, DB contention, recovery, playback during outage',
    );
  } finally {
    lock?.close();
    await p.context().close();
  }
}
async function revocation(env, browser) {
  const { p, capture, button, batches, tag } = await init(env, browser, 390, 844);
  const pref = env.origin + '/api/analytics/preference';
  const toggle = (page) => page.locator('dialog[open] [role=switch]');
  const opened = (page, on) =>
    page.locator('dialog[open] [role=switch][aria-checked="' + on + '"]:enabled').waitFor();
  const open = async (page) => {
    await page.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '利用状況とプライバシー' }).first().click();
  };
  const leave = async () => {
    const n = batches.length;
    await p.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await p.waitForTimeout(200);
    assert.equal(batches.length, n);
  };
  const cookie = async () => (await p.context().cookies()).some((c) => c.name === 'portal_audience_v1');
  let resume;
  try {
    await open(p);
    await toggle(p).click();
    await opened(p, true);
    const alt = await p.context().newPage();
    await alt.route('**/*', (r) =>
      new URL(r.request().url()).origin === env.origin ? r.continue() : r.fulfill({ status: 204 }),
    );
    await open(alt);
    await opened(alt, true);

    // Keep localStorage readable while deletion fails, and lose the server
    // response. Neither this page nor the existing second tab may send data.
    await p.evaluate(() => {
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (key === 'inumamiya.usage.v1') throw new DOMException('denied', 'SecurityError');
        return remove.call(this, key);
      };
    });
    await p.route(pref, (r) => r.fulfill({ status: 503 }));
    const refused = p.waitForResponse((r) => r.url() === pref);
    await toggle(p).click();
    assert.equal((await refused).status(), 503);
    await toggle(p).and(p.locator(':enabled')).waitFor();
    assert.equal(await toggle(p).getAttribute('aria-checked'), 'false');
    await opened(alt, false);
    assert.equal(await cookie(), true);
    await leave();
    await capture('privacy-retry');
    await p.unroute(pref);
    await button('削除を再試行').click();
    await p.waitForFunction(() =>
      document.querySelector('dialog[open] [role=status]')?.textContent.includes('停止しました'),
    );
    assert.equal(await cookie(), false);

    // A delayed opt-in from another tab must not override a newer opt-out.
    const suspended = new Promise((resolve) => {
      resume = resolve;
    });
    await p.route(pref, async (r) => {
      if (r.request().postData() === 'true') await suspended;
      return r.continue();
    });
    const pending = p.waitForRequest((r) => r.url() === pref && r.postData() === 'true');
    await toggle(p).click();
    await pending;
    await toggle(alt).click();
    await opened(alt, true);
    await toggle(alt).click();
    await opened(alt, false);
    assert.equal(await cookie(), false);
    resume();
    await opened(p, false);
    assert.equal(await cookie(), false);
    await leave();
    assert.equal(await toggle(alt).getAttribute('aria-checked'), 'false');
    await alt.close();
    await toggle(p).click();
    await opened(p, true);
    await p.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'inumamiya.usage.v1') throw new DOMException('denied', 'SecurityError');
        return set.call(this, key, value);
      };
    });
    await p.unroute(pref);
    await p.route(pref, (r) => r.fulfill({ status: 503 }));
    await toggle(p).click();
    await opened(p, false);
    await button('削除を再試行').waitFor();
    assert.equal(await cookie(), true);
    await leave();
    await p.unroute(pref);
    // Even if storage becomes writable after navigating, this tab's
    // session-only fallback must still block the previous permission.
    await open(p);
    await opened(p, false);
    await leave();
    await button('保存した同意と識別子を削除').click();
    await p.waitForFunction(() =>
      document.querySelector('dialog[open] [role=status]')?.textContent.includes('停止しました'),
    );
    assert.equal(await cookie(), false);
    results.push(tag + ' revoke across tabs, blocked storage, offline deletion, late consent');
  } finally {
    resume?.();
    await p.context().close();
  }
}
async function main() {
  assert.ok(['all', 'viewer', 'dashboard', 'failure', 'privacy', 'home'].includes(phase));
  // One Next runtime per origin. The server and its fetch cache outlive
  // close() within one process. Keep real-time and historical fixtures apart.
  if (phase === 'all' || (phase === 'failure' && !option('--engine'))) {
    const variants =
      phase === 'all' ? ['viewer', 'home', 'failure', 'privacy', 'dashboard'] : ['chromium', 'webkit'];
    const args = process.argv.slice(2);
    const apply = phase === 'all' ? '--phase' : '--engine';
    const i = args.indexOf(apply);
    if (i !== -1) args.splice(i, 2);
    for (const variant of variants) {
      const r = require('node:child_process').spawnSync(
        process.execPath,
        [__filename, ...args, apply, variant],
        { stdio: 'inherit' },
      );
      if (r.error) throw r.error;
      const checks = JSON.parse(fs.readFileSync(path.join(folder, 'checks.json'), 'utf8'));
      results.push(...checks.results);
      errors.push(...checks.errors);
      assert.equal(r.status, 0, variant);
    }
    fs.writeFileSync(path.join(folder, 'checks.json'), JSON.stringify({ results, errors }, null, 2));
    return;
  }
  const env = await startPreview({
    data,
    dev: false,
    test: true,
    https: true,
    audience: true,
    live: phase !== 'home',
  });

  try {
    const engines = [chromium, webkit].filter(
      (e) => !option('--engine') || option('--engine') === e.name(),
    );
    const widths = sizes.filter(([w]) => !option('--width') || Number(option('--width')) === w);
    assert.ok(engines.length && widths.length);
    const initial = await body(env, 'report?days=7');
    assert.equal(initial.current.views, 0);
    if (phase === 'privacy') {
      for (const engine of engines) {
        const browser = await engine.launch();
        try {
          await revocation(env, browser);
        } finally {
          await browser.close();
        }
      }
    } else if (phase === 'failure') {
      for (const engine of engines) {
        const browser = await engine.launch();
        try {
          await resilience(env, browser);
        } finally {
          await browser.close();
        }
      }
    } else if (phase !== 'dashboard') {
      for (const engine of engines) {
        const browser = await engine.launch();
        try {
          if (phase === 'home') {
            for (const width of [414, 1440]) await homeVod(env, browser, width);
          } else await viewer(env, browser);
        } finally {
          await browser.close();
        }
      }
    }
    if (phase === 'dashboard') {
      seedPreview(env, 20);
      const r = await body(env, 'report?days=30');
      console.log(
        JSON.stringify({
          fixture: true,
          scenes: r.scenes.length,
          matched: r.scenes.filter((s) => s.status === 'match').length,
          withSubject: r.scenes.filter((s) => s.subject).length,
          subjects: new Set(r.scenes.map((s) => s.subject).filter(Boolean)).size,
          flags: r.scenes.flatMap((s) => s.signals).length,
        }),
      );
      assert.equal(r.disputed, 0);
      assert.ok(r.scenes.some((s) => s.status === 'match' && s.signals.length));
      if (data) assert.ok(r.scenes.some((s) => s.subject && s.subject !== s.title));
      for (const engine of engines) {
        const browser = await engine.launch();
        try {
          for (const [w, h] of widths) await dashboard(env, browser, w, h);
        } finally {
          await browser.close();
        }
      }
    }
  } finally {
    fs.writeFileSync(path.join(folder, 'checks.json'), JSON.stringify({ results, errors }, null, 2));
    await env.close();
    assert.ok(!fs.existsSync(env.dir));
  }
  console.log(results.length + ' browser states');
  assert.deepEqual(errors, []);
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
