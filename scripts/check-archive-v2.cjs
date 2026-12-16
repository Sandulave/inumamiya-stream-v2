// Build the API first. Install Playwright outside the workspace as in check-watch-page.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { chromium, webkit } = require('playwright');
const { startPreview, option } = require('./preview-archive-v2.cjs');

const { playerFixture } = require('./archive-player-fixture.cjs');
const output = option('--screenshots') ? path.resolve(option('--screenshots')) : null;
if (output) fs.mkdirSync(output, { recursive: true });
const data = option('--data') ? path.resolve(option('--data')) : null;
const real = process.argv.includes('--real-player');
// Optional sustained VOD observation, only on one isolated QA preview.
const measure = real && process.argv.includes('--measure-in-preview');
const five = measure && process.argv.includes('--five-minutes');
const checkPause = process.argv.includes('--native-pause');
if (checkPause && !measure) throw new Error('--native-pause needs a measured real player');
if (measure && (!option('--width') || !option('--engine') || !data))
  throw new Error('Select one browser, viewport and a real local data set');
const requirePlayback = process.argv.includes('--require-playback');
if (requirePlayback && !real) throw new Error('--require-playback needs --real-player');
const dev = !process.argv.includes('--production');
const sizes = [
  [1440, 960],
  [390, 844],
  [768, 1024],
  [360, 740],
  [844, 390],
  [1024, 768],
  [320, 658],
  [414, 896],
];
const report = [];
async function capture(page, name) {
  if (output)
    await page.screenshot({
      path: path.join(output, name + '.png'),
      animations: 'disabled',
      caret: 'initial',
    });
}
async function checkWidth(page) {
  const width = await page.evaluate(() => ({
    inner: window.innerWidth,
    page: document.documentElement.scrollWidth,
    bad: [...document.querySelectorAll('main a,main button,main select,main input')]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && (box.right > window.innerWidth + 1 || box.left < -1);
      })
      .map((x) => [x.tagName, x.className, x.textContent.slice(0, 15)]),
  }));
  assert.ok(width.page <= width.inner + 1, JSON.stringify(width));
  assert.deepEqual(width.bad, []);
}
async function runViewer(env, browser, w, h) {
  const engine = browser.browserType().name();
  const tag = engine + '-' + w;
  const settings = {
    viewport: { width: w, height: h },
    reducedMotion: 'reduce',
    hasTouch: w < 1080,
    locale: 'ja-JP',
  };
  const context = await browser.newContext(settings);
  const page = await context.newPage();
  const errors = [];
  const metadataRequests = () =>
    env.timings.filter((item) => item.path === '/twitch/videos/inumamiya').length;
  const initialRequests = metadataRequests();
  let missing = false;
  let blockedScripts = 0;
  async function intercept(page, failSdk) {
    page.setDefaultTimeout(9000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (
        m.type() === 'error' &&
        /hydrat(?:ed|ion)|did(?: not|n't) match|encountered two|invalid .*prop/i.test(m.text())
      )
        errors.push(m.text().slice(0, 160));
    });
    await page.route('**/*', (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.href === 'https://player.twitch.tv/js/embed/v1.js') {
        if (failSdk) {
          blockedScripts++;
          return route.abort();
        }
        return route.fulfill({
          contentType: 'application/javascript',
          headers: { 'cache-control': 'no-store' },
          body: '(' + playerFixture + ')()',
        });
      }
      if (url.origin !== env.origin) return route.fulfill({ status: 204 });
      if (missing && url.pathname.includes('thumbnails/')) return route.fulfill({ status: 404 });
      return route.continue();
    });
  }
  await intercept(page, false);
  const goto = async (route, locator, target = page) => {
    const start = performance.now();
    await target.goto(env.origin + route, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await target.locator(locator).first().waitFor();
    const metrics = await target.evaluate(() => ({
      dom: performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd,
      fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
      els: document.querySelectorAll('*').length,
    }));
    report.push({
      engine,
      w,
      h,
      route: route.split('?')[0],
      scenario: new URL(route, env.origin).searchParams.get('test') ?? 'normal',
      ms: Math.round(performance.now() - start),
      ...metrics,
    });
    await checkWidth(target);
  };
  try {
    const route = '/archives/' + env.primary + '?view=highlights';
    await goto(route, '.momentList');
    await page.locator('.twitchVodPlayer iframe').waitFor();
    assert.equal(metadataRequests(), initialRequests, 'Fresh metadata should come from the inventory');
    const primaryInfo = env.db.prepare('SELECT title FROM archives WHERE vodId=?').get(env.primary);
    assert.equal(await page.locator('main h1').textContent(), primaryInfo.title);
    const cards = page.locator('.momentCard');
    const split = w >= 1080 || (w >= 810 && h <= 820);
    const indexed = (id, row) =>
      env.db
        .prepare("SELECT title FROM search_docs WHERE kind='moment' AND vodId=? AND at=?")
        .get(id, row.timestampSeconds).title;
    const cues = data && fs.existsSync(path.join(data, 'context', env.primary + '.json'));
    const drawer = page.getByRole('button', { name: '絞り込み', exact: true });
    await capture(page, 'initial-' + tag);
    const additions = (id, kind) => {
      const result = env.db.prepare('SELECT payload FROM enhancements WHERE vodId=?').get(id);
      return result
        ? JSON.parse(result.payload).moments.filter((m) => m.origin && (!kind || m.origin === kind))
        : [];
    };
    const extra = additions(env.primary, 'conversation');
    const sounds = additions(env.primary, 'acoustic');
    const expectedCount = 8 + extra.length + sounds.length;
    assert.equal(await cards.count(), expectedCount);
    assert.equal(await cards.first().locator('.momentTimestamp').textContent(), '00:08:22');
    // The order stored by the analyzer should survive the API and the
    // in-browser recommended sort, including a capped acoustic suggestion.
    if (sounds.length) {
      const payload = env.db.prepare('SELECT payload FROM enhancements WHERE vodId=?').get(env.primary);
      const predicted = JSON.parse(payload.payload).moments.map((m) => m.timestamp);
      const order = page.getByLabel('見どころの並び順');
      const topicsFirst = (await order.inputValue()) === 'story';
      if (topicsFirst) {
        const types = await cards.evaluateAll((list) => list.map((c) => c.dataset.story));
        const rank = { exchange: 3, speech: 2, chat: 1, reaction: 0, sound: 0 };
        assert.deepEqual(
          types.map((t) => rank[t]),
          types.map((t) => rank[t]).sort((a, b) => b - a),
        );
        await order.selectOption('recommended');
        await page.waitForFunction(
          (predicted) =>
            JSON.stringify(
              Array.from(
                document.querySelectorAll('.momentCard .momentTimestamp'),
                (e) => e.textContent,
              ),
            ) === JSON.stringify(predicted),
          predicted,
        );
      }
      assert.deepEqual(await cards.locator('.momentTimestamp').allTextContents(), predicted);
      if (topicsFirst) await order.selectOption('story');
    }
    await page.getByRole('button', { name: '配信情報' }).click();
    await page.locator('.archiveOverviewMeta').waitFor();
    assert.notEqual(await page.locator('.archiveOverviewMeta dd').first().textContent(), '不明');
    await page.getByRole('button', { name: '見どころを開く' }).click();
    await cards.first().waitFor();
    if (data) {
      await cards
        .first()
        .locator('.momentThumbnail img')
        .evaluate((img) => img.decode());
      await cards
        .first()
        .getByText(/じゃんけん/)
        .first()
        .waitFor();
    }
    const activeMode = page.getByRole('button', { name: '見どころ', exact: true });
    assert.ok(await activeMode.evaluate((el) => el === document.activeElement));
    const playerRect = await page.locator('.archiveDetailPlayer').boundingBox();
    const modeRect = await activeMode.boundingBox();
    assert.ok(modeRect.y >= -1 && modeRect.y + modeRect.height <= h + 1, tag + ' active tab visible');
    assert.ok(
      split
        ? modeRect.y + modeRect.height <= playerRect.y + 1
        : modeRect.y >= playerRect.y + playerRect.height - 1,
      tag + ' tabs clear the player',
    );
    const twitch = await page.getByRole('link', { name: 'Twitchで開く', exact: true }).boundingBox();
    assert.ok(Math.abs(twitch.y - modeRect.y) < 8, tag + ' external link aligned with tabs');
    assert.ok(playerRect.y >= 0 && playerRect.y < h, tag);
    if (split) {
      assert.ok(playerRect.y + playerRect.height <= h + 1, tag);
      const filtersRect = await page.getByLabel('見どころの並び順').boundingBox();
      assert.ok(filtersRect.y >= 0 && filtersRect.y + filtersRect.height <= h, tag);
    }
    await capture(page, 'viewer-' + tag);
    const card = cards.first();
    if (w < 768 && h >= 658) {
      const action = await card.locator('.watchMomentButton').boundingBox();
      assert.ok(
        action.y > playerRect.y + playerRect.height && action.y + action.height <= h + 1,
        tag + ' primary play control ' + JSON.stringify(action),
      );
      assert.ok(action.height >= 44);
      await page.getByRole('link', { name: 'ほかの配信を検索', exact: true }).waitFor();
    }
    if (data && sounds.length) {
      assert.equal(await card.locator('.starRating').first().isVisible(), false);
      await card.getByRole('button', { name: '00:08:22の見どころを見る（28秒）' }).waitFor();
      assert.doesNotMatch(await card.innerText(), /10秒間|音声から推定|スコア/);
      if (cues) {
        await card.getByText(/最初はグー.*パー.*チョキ/).waitFor();
        assert.equal(await card.getAttribute('data-story'), 'exchange');
      }
      const detail = card.locator('summary').first();
      await detail.click();
      await card.getByRole('img', { name: '音の変化: 4 / 5' }).waitFor();
      await card.getByRole('img', { name: 'チャット反応: 5 / 5' }).waitFor();
      await card.getByText(/10秒間に4人がコメント/).waitFor();
      await card.getByText(/11秒間のうち、約10秒/).waitFor();
      if (cues)
        await card
          .getByText(/掛け声/)
          .last()
          .waitFor();
      await capture(page, 'details-' + tag);
      await detail.click();
    }
    await drawer.click();
    if (w < 768 && h >= 740) {
      const more = page.locator('summary[aria-label="星・クリップの絞り込み"]');
      await more.click();
      await page.getByLabel('音の変化の最小星数').waitFor();
      await checkWidth(page);
      await more.click();
    }
    await page.getByLabel('見どころの並び順').selectOption('timestamp');
    await page.waitForFunction(
      () => document.querySelector('.momentTimestamp').textContent !== '00:08:22',
    );
    await page.getByLabel('見どころの並び順').selectOption('recommended');
    await cards.first().getByRole('button', { name: '00:08:22を保存' }).click();
    await page.getByRole('button', { name: '保存済み', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.momentCard').length === 1);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('.momentCard').length === n,
      expectedCount,
    );
    if (sounds.length) {
      // Two inputs can fire before the router has reflected the first change.
      // Both filters must survive, including after a subsequent edit.
      await page.evaluate(() => {
        for (const [label, value] of [
          ['見どころの並び順', 'timestamp'],
          ['見どころの種類', 'acoustic'],
        ]) {
          const control = document.querySelector('select[aria-label="' + label + '"]');
          control.value = value;
          control.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      const query = new URL(page.url()).searchParams;
      assert.equal(query.get('type'), 'acoustic');
      assert.equal(query.get('sort'), 'timestamp');
      await page.waitForFunction(() =>
        document.querySelector('.momentCard')?.textContent.includes('音から推定'),
      );
      await page.getByLabel('見どころの並び順').selectOption('recommended');
      await page.getByRole('button', { name: '絞り込みを解除' }).click();
      await page.waitForFunction(
        (n) => document.querySelectorAll('.momentCard').length === n,
        expectedCount,
      );
      const sound = sounds[0];
      await page.getByLabel('見どころの種類').selectOption('acoustic');
      await page.waitForFunction(
        (n) => document.querySelectorAll('.momentCard').length === n,
        sounds.length,
      );
      assert.equal(await cards.filter({ hasText: '音から推定' }).count(), sounds.length);
      const card = cards.filter({ hasText: indexed(env.primary, sound) }).first();
      await card.getByText('音から推定').waitFor();
      await card.locator('summary').first().click();
      await card.getByText(/誰の声かは特定できません/).waitFor();
      assert.equal(await card.locator('.starRating').count(), 0);
      await card.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
      await checkWidth(page);
      await capture(page, 'acoustic-' + tag);
    }
    await page.getByLabel('見どころの種類').selectOption('talk');
    await page.waitForFunction(() => {
      const rows = Array.from(document.querySelectorAll('.momentCard'));
      return (
        new URL(location.href).searchParams.get('type') === 'talk' &&
        rows.length > 0 &&
        rows.every((el) => !el.textContent.includes('音から推定'))
      );
    });
    if (extra.length) {
      const scene = extra[0];
      const card = cards.filter({ hasText: indexed(env.primary, scene) });
      await card.first().waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await card.locator('.starRating').count(), 0);
      assert.equal(await card.first().getAttribute('data-origin'), 'conversation');
      await card.locator('summary').first().click();
      await card.getByText(/複数の発言/).waitFor();
      await card.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
      if (w < 768 && h > 560) {
        const video = await page.locator('.archiveDetailPlayerColumn').boundingBox();
        const heading = await card.locator('h3').boundingBox();
        assert.ok(heading.y > video.y + video.height && heading.y + heading.height < h, tag);
      }
      await checkWidth(page);
      await capture(page, 'conversation-' + tag);
    }
    await page.getByLabel('見どころの種類').selectOption('');
    await page.waitForFunction(
      (n) => document.querySelectorAll('.momentCard').length === n,
      expectedCount,
    );
    await drawer.click();
    assert.equal(await page.evaluate(() => window.playerStarts), 1);
    await page.evaluate(() => {
      window.testPlayer.block = true;
    });
    await cards.first().locator('.watchMomentButton').click();
    await page.locator('.twitchPlaybackNotice').waitFor();
    assert.ok(
      (await page.locator('.twitchPlaybackNotice a').getAttribute('href')).endsWith('?t=0h8m14s'),
    );
    assert.equal(await page.evaluate(() => window.testPlayer.seeks.length), 0);
    await page.evaluate(() => {
      window.testPlayer.block = false;
      window.testPlayer.play();
    });
    await page.waitForFunction(() => window.testPlayer.seeks.at(-1) === 494);
    if (w === 390) {
      // A second tab writes a bookmark while the first tab has hidden its list.
      await page.getByRole('button', { name: '配信情報' }).click();
      await page.locator('.archiveOverviewMeta').waitFor();
      const other = await page.context().newPage();
      await other.route('**/*', (r) =>
        new URL(r.request().url()).origin === env.origin ? r.continue() : r.fulfill({ status: 204 }),
      );
      await other.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
      await other.evaluate((id) => {
        const key = 'inumamiya.archive.v2.' + id;
        const data = JSON.parse(localStorage.getItem(key));
        data.saved.push(475);
        localStorage.setItem(key, JSON.stringify(data));
      }, env.primary);
      await other.close();
      await page.bringToFront();
      await page.evaluate(() => {
        window.testPlayer.clock = 502;
      });
      await page.waitForTimeout(1100);
      await page.evaluate(() => {
        window.testPlayer.clock = 503;
      });
      await page.waitForFunction(
        (id) => JSON.parse(localStorage.getItem('inumamiya.archive.v2.' + id)).watched.includes(502),
        env.primary,
      );
      await page.getByRole('button', { name: '見どころを開く' }).click();
      await page.getByRole('button', { name: '00:07:55の保存を解除' }).waitFor();
    }
    await page.evaluate(() => {
      window.testPlayer.clock = 502;
    });
    await page.locator('line[data-time="502"]').first().waitFor({ state: 'attached' });
    await page.evaluate(() => {
      window.testPlayer.clock = 503;
    });
    await page.waitForFunction(() =>
      Object.entries(localStorage).some(
        ([k, v]) => k.startsWith('inumamiya.archive.v2.') && JSON.parse(v).watched.includes(502),
      ),
    );
    await page.locator('.twitchPlaybackNotice').waitFor({ state: 'hidden' });
    await cards.first().locator('.momentTimestamp').click();
    await page.waitForFunction(() => window.testPlayer.seeks.at(-1) === 502);
    await page.getByText('視聴済み', { exact: true }).first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get('t'), '502');
    await page.goBack();
    if (w === 390) {
      // The extra view switch added an overview history entry before the last exact seek.
      await page.locator('.archiveOverviewMeta').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('moment'), '502');
      await page.goForward();
      await page.waitForFunction(() => new URL(location.href).searchParams.get('t') === '502');
    }
    await page.locator('.momentList').waitFor();
    await page.reload();
    await page.locator('.twitchVodPlayer iframe').waitFor();
    await page.getByRole('button', { name: '00:08:22の保存を解除' }).waitFor();
    await page.locator('summary[aria-label="みんなのクリップ（1）"]').click();
    await checkWidth(page);
    const localClip = page.getByRole('link', { name: /確認用のクリップ/ });
    assert.equal(await localClip.getAttribute('href'), '?view=highlights&t=21');
    const playerCount = await page.evaluate(() => window.playerStarts);
    await localClip.click();
    assert.equal(await page.evaluate(() => window.playerStarts), playerCount);
    await page.waitForFunction(() => window.testPlayer.seeks.at(-1) === 21);
    if (!split) await page.getByRole('button', { name: 'グラフへ' }).click();
    const slider = page.locator('.timelineGraph-audio [role=slider]');
    await slider.press('End');
    await slider.press('Enter');
    const last = env.samples.get(env.primary).visualizationTimeline.points.at(-1)
      .audio.peakTimestampSeconds;
    await page.waitForFunction((t) => window.testPlayer.seeks.at(-1) === t, last);
    await page.getByLabel('音の変化の表示幅').selectOption('120');
    await slider.scrollIntoViewIfNeeded();
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + 5, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.55, box.y + 19, { steps: 7 });
    await page.mouse.up();
    const prior = await page.evaluate(() => window.testPlayer.seeks.length);
    await page.getByRole('img', { name: '音の変化の拡大図' }).click();
    await page.waitForFunction((n) => window.testPlayer.seeks.length > n, prior);
    await checkWidth(page);
    if (w === 844) {
      await page.waitForFunction(() => {
        const rect = document.querySelector('.archiveDetailPlayer iframe')?.getBoundingClientRect();
        return rect && rect.height >= 300 && rect.top >= -1 && rect.bottom <= window.innerHeight + 1;
      });
    }
    await capture(page, 'graph-' + tag);
    await goto(
      '/archives/search?q=' + encodeURIComponent('じゃんけん') + '&source=moment',
      'main ol li',
    );
    await capture(page, 'search-' + tag);
    const hit = page.locator('main ol li a[href^="/archives/' + env.primary + '?"]').first();
    await hit.waitFor();
    assert.ok((await hit.getAttribute('href')).includes('t=494'));
    await hit.click();
    await page.locator('.twitchVodPlayer iframe').waitFor();
    assert.equal(await page.evaluate(() => window.testPlayer.options.time), '0h8m14s');
    await page.locator('.momentSelectedText').waitFor();
    assert.equal(new URL(page.url()).pathname, '/archives/' + env.primary);
    if (w === 390 || w === 1440) {
      // Start using Twitch itself, with no page seek. Reproduce a stationary
      // clock and an ignored initial time on separate viewports.
      await page.evaluate((stall) => {
        const p = window.testPlayer;
        p.clock = stall ? 494 : 15;
        p.play();
        if (!stall) window.drift = window.setInterval(() => (p.clock += 1), 800);
      }, w === 390);
      const notice = page.locator('.twitchPlaybackNotice');
      await notice.waitFor({ timeout: 12000 });
      assert.ok((await notice.locator('a').getAttribute('href')).endsWith('?t=0h8m14s'));
      assert.equal(await page.evaluate(() => window.testPlayer.seeks.length), 0);
      await page.evaluate(() => {
        clearInterval(window.drift);
        window.testPlayer.clock = 494;
      });
      await page.waitForFunction(
        () => Number(document.querySelector('line[data-time]')?.dataset?.time) === 494,
      );
      await page.waitForTimeout(900);
      assert.ok(await notice.isVisible());
      await page.evaluate(() => (window.testPlayer.clock = 495));
      await notice.waitFor({ state: 'hidden', timeout: 4500 });
      assert.equal(await page.evaluate(() => window.testPlayer.seeks.length), 0);
    }
    if (sounds.length && (w === 390 || w === 1440)) {
      const row = sounds[0];
      await goto('/archives/search?q=' + encodeURIComponent(row.title) + '&source=moment', 'main ol li');
      const acoustic = page
        .locator('main ol li a[href^="/archives/' + env.primary + '?"]')
        .filter({ hasText: row.title })
        .first();
      assert.equal(
        new URL(await acoustic.getAttribute('href'), env.origin).searchParams.get('t'),
        String(row.playbackStartSeconds),
      );
      await acoustic.click();
      await page.locator('.momentSelectedText').waitFor();
      const selected = page.locator('.momentCard').filter({ has: page.locator('.momentSelectedText') });
      await selected.getByText('音から推定').waitFor();
      await selected.locator('.watchMomentButton').click();
      // The requested seek must survive a tap while the player SDK is still loading.
      await page.waitForFunction((t) => window.testPlayer?.seeks.at(-1) === t, row.playbackStartSeconds);
    }
    await goto(
      '/archives/search?q=' + encodeURIComponent('該当なしの非常に長いテスト検索語句'),
      'main h1',
    );
    await page.getByText('条件に合う場面はありません。', { exact: false }).waitFor();
    await page.getByLabel('検索キーワード').fill('ｻﾌﾞｽｸ');
    await page.getByRole('button', { name: '検索', exact: true }).click();
    await page.locator('main ol li').first().waitFor();
    await checkWidth(page);
    if (data) {
      await goto('/archives/search?q=' + encodeURIComponent('スマホ') + '&source=speech', 'main ol li');
      await page
        .getByText(/コメントの読み上げや聞き間違い/)
        .first()
        .waitFor();
      await page
        .locator('main ol li')
        .first()
        .getByText(/発言の自動認識/)
        .first()
        .waitFor();
    }
    if (extra.length) {
      const scene = extra[0];
      await goto(
        '/archives/search?q=' + encodeURIComponent(scene.topic) + '&type=talk&source=moment',
        'main ol li',
      );
      const conversation = page
        .locator('main ol li a[href^="/archives/' + env.primary + '?"]')
        .filter({ hasText: indexed(env.primary, scene) });
      const params = new URL(await conversation.getAttribute('href'), env.origin).searchParams;
      assert.equal(Number(params.get('t')), scene.playbackStartSeconds);
      assert.equal(Number(params.get('moment')), scene.timestampSeconds);
      await conversation.click();
      const selected = page.locator('.momentCard.isSelected');
      await selected.waitFor();
      assert.equal(await selected.getAttribute('data-origin'), 'conversation');
      const summary = page.locator('.selectedMomentSummary');
      await summary.getByText(indexed(env.primary, scene)).waitFor();
      assert.ok(
        (await summary.boundingBox()).y < (await page.locator('.timelinePanel').boundingBox()).y,
      );
      await checkWidth(page);
      await capture(page, 'selected-' + tag);
      if (!split) {
        assert.ok(
          (await summary.boundingBox()).y < (await page.locator('.highlightListPanel').boundingBox()).y,
        );
        await summary.getByRole('button', { name: '選択中の見どころの詳細へ' }).click();
        await page.waitForFunction(() => document.activeElement?.id === 'selected-moment');
        const pos = await selected.boundingBox();
        const video = await page.locator('.archiveDetailPlayerColumn').boundingBox();
        assert.ok(pos.y >= -1 && pos.y < h, tag);
        if (w < 768 && h > 560) assert.ok(pos.y >= video.y + video.height, tag);
      }
    }
    await goto('/archives/' + env.longId + '?view=highlights', '.momentList');
    await page.locator('.twitchVodPlayer iframe').waitFor();
    assert.equal(await cards.count(), 72 + additions(env.longId).length);
    const p = await page.locator('.timelineGraph-chat [role=slider] .timelineArea').getAttribute('d');
    assert.doesNotMatch(p, /NaN|Infinity/);
    assert.ok((p.match(/L /g) ?? []).length > 1700);
    const graphic = await page.locator('.timelineGraph-audio button svg').first().boundingBox();
    assert.ok(graphic.height < 24, 'Oversized SVG control');
    await page.locator('.timelineGraph-chat [role=slider]').press('End');
    await page.locator('.timelineGraph-chat [role=slider]').press('Enter');
    await page.waitForFunction(() => window.testPlayer.seeks.at(-1) > 44000);
    await capture(page, 'long-' + tag);
    if (data) {
      const payload = env.db.prepare('SELECT payload FROM enhancements WHERE vodId=?').get(env.longId);
      const end = env.samples.get(env.longId).durationSeconds;
      const latest = (
        payload ? JSON.parse(payload.payload).moments : env.samples.get(env.longId).momentCandidates
      )
        .filter((m) => m.endSeconds > end - 900)
        .sort((a, b) => a.playbackStartSeconds - b.playbackStartSeconds);
      await page.getByLabel('チャットの反応の表示幅').selectOption('900');
      const range = page.getByRole('group', { name: 'チャットの反応の拡大範囲の見どころ' });
      assert.ok(latest.length > 2);
      await range.locator('summary').click();
      const nearby = range.getByRole('button');
      assert.equal(await nearby.count(), latest.length);
      const last = latest.at(-1);
      assert.ok((await nearby.last().textContent()).includes(indexed(env.longId, last)));
      await nearby.last().scrollIntoViewIfNeeded();
      await checkWidth(page);
      await capture(page, 'zoom-' + tag);
      await nearby.last().click();
      await page.waitForFunction((t) => window.testPlayer.seeks.at(-1) === t, last.playbackStartSeconds);
      assert.equal(new URL(page.url()).searchParams.get('moment'), String(last.timestampSeconds));
      await range.locator('[aria-current="true"]').waitFor({ state: 'attached' });
    }
    assert.equal(metadataRequests(), initialRequests, 'Seek and search should reuse fresh metadata');
    if (w === 390 || w === 1440) {
      for (const [id, label] of [
        ['101', '音声のデータがありません。'],
        ['102', '解析待ち'],
        ['103', '基本解析中'],
        ['104', 'この配信で見どころは見つかりませんでした'],
        ['105', 'この配信は解析できませんでした'],
        ['106', 'このアーカイブは公開を終了しました'],
        ['107', '会話の解析なし'],
        ['108', 'グラフを表示できません。'],
        ['109', '00:08:22'],
        ['110', '見どころ情報を読み込めませんでした'],
        ['111', '00:08:22'],
        ['112', '音の変化のグラフはありません。'],
        ['113', 'チャットの反応のグラフはありません。'],
      ]) {
        const lookups = metadataRequests();
        await goto('/archives/' + id + '?view=highlights', 'main h1');
        const needsLookup = id === '110' || id === '111';
        assert.equal(metadataRequests() - lookups, Number(needsLookup), 'metadata lookup for ' + id);
        if (needsLookup) assert.ok((await page.locator('main h1').textContent()).endsWith(id));
        await page.getByText(label, { exact: false }).first().waitFor();
        if (id === '106') assert.equal(await page.locator('.twitchVodPlayer').count(), 0);
        if (id === '109') assert.equal(await page.locator('img[src="x"]').count(), 0);
        if (id === '111') {
          await page.locator('.twitchVodPlayer iframe').waitFor();
          await page.locator('.watchMomentButton').first().click();
          await page.waitForFunction(() => window.testPlayer.seeks.at(-1) === 497);
        }
        if (id === '112' || id === '113') {
          const kept = id === '112' ? 'chat' : 'audio';
          await page.locator('.timelineGraph-' + kept + ' [role=slider]').waitFor();
          assert.equal(await cards.count(), 1);
        }
      }
      if (w === 390) {
        await goto(route, '.momentCard');
        await page.locator('.twitchVodPlayer iframe').waitFor();
        await cards.first().locator('.watchMomentButton').click();
        await page.waitForFunction(() => window.testPlayer.seeks.at(-1) === 494);
        await page.locator('.twitchPlaybackNotice').waitFor({ timeout: 12000 });
        assert.ok(
          (await page.locator('.twitchPlaybackNotice a').getAttribute('href')).endsWith('?t=0h8m14s'),
        );
        // A failed lookup is different from a successfully checked zero.
        env.clipFixture.mode = 'unavailable';
        await goto(route + '&hasClips=true&test=cliperror', '.momentCard');
        assert.equal(await cards.count(), expectedCount);
        await page.getByText('クリップを取得できませんでした。', { exact: false }).waitFor();
        const retryClips = page.getByRole('button', { name: 'クリップを再確認' });
        await page.locator('.twitchVodPlayer iframe').waitFor();
        const starts = await page.evaluate(() => window.playerStarts);
        env.clipFixture.mode = 'ready';
        await retryClips.click();
        await retryClips.waitFor({ state: 'hidden' });
        await page.getByLabel('みんなのクリップ（1）').waitFor();
        assert.equal(await page.evaluate(() => window.playerStarts), starts);
        env.clipFixture.mode = 'partial';
        await goto(route + '&test=partial', '.momentCard');
        await page.getByText('一部の期間のみクリップを確認できました。').waitFor();
        env.clipFixture.mode = 'pending';
        await goto(route + '&test=slowclips', '.momentCard');
        await page.getByText('クリップを確認中です。', { exact: false }).waitFor();
        assert.ok(report.at(-1).ms < 2000, 'the moment list waited for the slow clip response');
        await page.getByLabel('みんなのクリップ（1）').waitFor({ timeout: 9000 });
        assert.equal(await page.evaluate(() => window.playerStarts), 1);
        // A warmed WebKit page can reuse the previously loaded SDK substitute.
        // Verify the network failure itself in a context with no script cache.
        const offline = await browser.newPage(settings);
        try {
          await intercept(offline, true);
          await goto(route + '&test=offline', '.momentCard', offline);
          await offline.locator('.twitchPlaybackNotice').waitFor({ timeout: 15000 });
          assert.ok(blockedScripts > 0, 'the SDK request was not intercepted');
          assert.equal(await offline.evaluate(() => !!window.testPlayer), false);
          await offline.locator('.momentCard .watchMomentButton').first().click();
          await offline.waitForFunction(() =>
            document.querySelector('.archiveDetailPlayer iframe')?.src.includes('0h8m14s'),
          );
          await checkWidth(offline);
        } catch (error) {
          await capture(offline, 'failure-offline-' + tag);
          throw error;
        } finally {
          await offline.close();
        }
      }
      if (data) {
        missing = true;
        await goto(route, '.momentCard');
        await page.locator('.momentThumbnail[hidden]').first().waitFor({ state: 'attached' });
        assert.equal(await cards.first().locator('.watchMomentButton').isVisible(), true);
      }
    }
    assert.deepEqual(errors, []);
    console.log(tag, 'verified');
  } catch (error) {
    await capture(page, 'failure-' + tag);
    console.log(
      tag,
      new URL(page.url()).pathname,
      'errors',
      errors,
      error.name,
      error.message.slice(0, 320),
    );
    throw error;
  } finally {
    await context.close();
  }
}
// This branch uses the public Twitch SDK with a fresh unauthenticated browser.
// Never log frame URLs, network responses, video or other user content.
async function runRealPlayer(env, browser, w, h) {
  const engine = browser.browserType().name();
  const page = await browser.newPage({
    viewport: { width: w, height: h },
    hasTouch: w < 1080,
    locale: 'ja-JP',
    ignoreHTTPSErrors: measure,
  });
  const result = {
    engine,
    w,
    h,
    real: true,
    sdk: false,
    frame: false,
    played: false,
    repositioned: false,
  };
  const events = new Set();
  page.on('requestfailed', (request) => {
    if (['script', 'document', 'media'].includes(request.resourceType()))
      events.add(
        request.resourceType() + ' ' + (request.failure()?.errorText ?? 'failed').split(' ')[0],
      );
  });
  page.setDefaultTimeout(15000);
  try {
    if (measure) {
      assert.match(env.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
      // Override only the loopback measurement headers. Leave Twitch requests alone.
      await page.route(env.origin + '/api/analytics/*', (r) =>
        r.continue({
          headers: { ...r.request().headers(), 'user-agent': 'audience-lab Playwright desktop' },
        }),
      );
      await page.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '利用状況とプライバシー' }).click();
      await page.getByRole('switch', { name: '利用状況の計測に協力する' }).click();
      await page.locator('dialog[open] [role=switch][aria-checked=true]').waitFor();
      await page.keyboard.press('Escape');
    }
    const route = '/archives/' + env.primary + '?view=highlights&t=494&moment=502';
    await page.goto(env.origin + route, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.locator('.momentCard').first().waitFor();
    const player = page.locator('.archiveDetailPlayer iframe').first();
    await player.waitFor();
    result.sdk = await page.evaluate(() => typeof window.Twitch?.Player === 'function');
    const target = new URL(await player.getAttribute('src'));
    result.frame =
      target.hostname === 'player.twitch.tv' &&
      target.searchParams.get('video')?.replace(/^v/, '') === env.primary;
    result.start = target.searchParams.get('time');
    const first = page.locator('.momentCard').first().locator('.watchMomentButton');
    const frame = page.frameLocator('.archiveDetailPlayer iframe');
    // A shared play/pause selector can pause a stream just as playback begins.
    // The full-frame background button has the same label as the center
    // overlay but is underneath it. Click the visible control itself.
    const play = frame
      .locator('button[data-a-target="player-overlay-play-button"]')
      .and(frame.getByRole('button', { name: /^(?:再生|Play)(?:$|\s|[(（])/i }));
    result.media = await page.evaluate(() => ({
      h264: document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"'),
      mediaSource:
        typeof MediaSource !== 'undefined' &&
        MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
      hls: document.createElement('video').canPlayType('application/vnd.apple.mpegurl'),
    }));
    const observed = () =>
      page
        .locator('line[data-time]')
        .first()
        .getAttribute('data-time', { timeout: 5000 })
        .then(Number)
        .catch(() => null);
    // Test the original timestamped link via native controls before any
    // watch button can issue a programmatic seek and mask an ignored time.
    await player.hover({ timeout: 3500 }).catch(() => {});
    await play.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
    if (await play.isVisible()) {
      await play
        .click({ timeout: 5000 })
        .then(() => {
          result.pressedPlay = true;
        })
        .catch(() => {});
    }
    await page
      .waitForFunction(
        () => Number(document.querySelector('line[data-time]')?.dataset?.time) >= 493,
        null,
        { timeout: 20000 },
      )
      .catch(() => {});
    const value = await observed();
    result.initialPosition = value;
    const advanced = async (from) => {
      if (!Number.isFinite(from)) return false;
      await page
        .waitForFunction(
          (previous) => {
            const current = Number(document.querySelector('line[data-time]')?.dataset?.time);
            return current > previous && current - previous <= 4;
          },
          from,
          { timeout: 8000 },
        )
        .catch(() => {});
      const next = await observed();
      return next > from && next - from <= 5 ? next : false;
    };
    result.initialProgress = await advanced(value);
    result.initialPlayed =
      !!result.pressedPlay && value >= 490 && value < 508 && !!result.initialProgress;
    result.initialNotice = await page.locator('.twitchPlaybackNotice').isVisible();
    await first.click();
    await page
      .waitForFunction(
        () => Math.abs(Number(document.querySelector('line[data-time]')?.dataset?.time) - 494) < 5,
        null,
        { timeout: 15000 },
      )
      .catch(() => {});
    result.position = await observed();
    result.progress = await advanced(result.position);
    result.played = result.position >= 490 && result.position < 508 && !!result.progress;
    if (result.played) {
      if (
        data &&
        env.db.prepare('SELECT 1 FROM controls WHERE name=?').get('sceneCues:' + env.primary)
      ) {
        const original = await player.elementHandle();
        const readTally = async () => {
          await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
          await page.waitForTimeout(1100);
          const res = await fetch(env.base + '/analytics/report?days=1', {
            headers: { authorization: 'Bearer ' + process.env.ANALYTICS_API_TOKEN },
          });
          assert.equal(res.status, 200);
          const stats = await res.json();
          const scene = stats.scenes.find((s) => s.vod === env.primary && s.at === 502);
          return { stats, scene };
        };
        await page.mouse.move(2, 2);
        await page.waitForFunction(
          () => Number(document.querySelector('line[data-time]')?.dataset?.time) >= 499,
          null,
          { timeout: 9000 },
        );
        await capture(page, 'player-topic-' + engine + '-' + w);
        if (measure) {
          const row = env.db
            .prepare("SELECT stop FROM search_docs WHERE vodId=? AND kind='moment' AND at=502")
            .get(env.primary);
          assert.ok(row?.stop > 502 && row.stop < 580);
          const until = row.stop + (five ? 310 : 66);
          await page.waitForFunction(
            (t) => Number(document.querySelector('line[data-time]')?.dataset.time) >= t,
            until,
            { timeout: five ? 435000 : 160000 },
          );
          result.continuedPosition = await observed();
          await capture(page, 'player-continued-' + engine + '-' + w);
          const { stats, scene } = await readTally();
          result.sustained = {
            stop: row.stop,
            disputed: stats.disputed,
            ms: stats.current.archiveMs,
            starts: scene?.starts,
            links: scene?.links,
            converted: scene?.converted,
            completed: scene?.completed,
            tail: scene?.tail,
            minute: scene?.minute,
            five: scene?.five,
          };
        }
        // Only the historical summaries. Do not load the live chat or post.
        await page.getByRole('button', { name: 'チャット', exact: true }).click();
        const log = page.getByRole('list', { name: '声とチャットの流れ' });
        await log.getByRole('button', { name: /チャット・チョキから再生/ }).click();
        result.historyStart = 509;
        await page.waitForFunction(
          () => Math.abs(Number(document.querySelector('line[data-time]')?.dataset?.time) - 509) < 3,
          null,
          { timeout: 14000 },
        );
        result.historyPosition = await observed();
        result.historyProgress = await advanced(result.historyPosition);
        result.historyPlayed = Math.abs(result.historyPosition - 509) < 3 && !!result.historyProgress;
        result.sameFrame = await original.evaluate(
          (e) => e.isConnected && document.querySelector('.archiveDetailPlayer iframe') === e,
        );
        await capture(page, 'player-history-' + engine + '-' + w);
        assert.equal(await page.locator('iframe[title="Twitch チャンネルチャット"]').count(), 0);
        await page.getByRole('button', { name: '見どころ', exact: true }).click();
        if (measure) {
          // Now playing ~510s, still within the first scene. Seek back to
          // its beginning. Stale ticks near 510 must not end the new run.
          result.nearFrom = await observed();
          await first.click();
          await page.waitForFunction(
            () => {
              const at = Number(document.querySelector('line[data-time]')?.dataset?.time);
              return at >= 490 && at < 499;
            },
            null,
            { timeout: 15000 },
          );
          result.nearAt = await observed();
          result.nearProgress = await advanced(result.nearAt);
          await page.waitForFunction(
            () => Number(document.querySelector('line[data-time]')?.dataset?.time) >= 499,
            null,
            { timeout: 10000 },
          );
          const { stats, scene } = await readTally();
          result.nearReplay = {
            starts: scene?.starts,
            adjusted: scene?.adjusted,
            completed: scene?.completed,
            minute: scene?.minute,
            five: scene?.five,
            converted: scene?.converted,
            disputed: stats.disputed,
          };
          assert.ok(result.nearProgress);
          assert.equal(scene?.starts, result.sustained.starts + 1);
          assert.equal(scene?.converted, 1);
          assert.equal(scene?.adjusted, 0);
          assert.equal(stats.disputed, 0);
          for (const key of ['completed', 'minute', 'five']) {
            assert.equal(scene?.[key], result.sustained[key], key + ' repeated after replay');
          }
          if (checkPause) {
            // Use the actual embed controls. Never infer a pause from a frozen
            // clock alone, and never treat a control click as proof of playback.
            const video = frame.locator('video').first();
            const control = frame.locator('button[data-a-target="player-play-pause-button"]');
            const pause = control.and(
              frame.getByRole('button', { name: /^(?:一時停止|Pause)(?:$|\s|[(（])/i }),
            );
            const resume = control.and(
              frame.getByRole('button', { name: /^(?:再生|Play)(?:$|\s|[(（])/i }),
            );
            const audit = (result.pause = { stage: 'pause' });
            await player.hover();
            await pause.click({ timeout: 6000 });
            await video.evaluate((v) => {
              if (!v.paused) throw new Error('Player did not pause');
            });
            await page.waitForTimeout(1700);
            const point = async () => {
              const { stats, scene } = await readTally();
              return {
                at: await observed(),
                paused: await video.evaluate((v) => v.paused),
                ms: stats.current.archiveMs,
                starts: scene.starts,
                tail: scene.tail,
                minute: scene.minute,
                disputed: stats.disputed,
              };
            };
            audit.stage = 'hold';
            audit.from = await point();
            const held = performance.now();
            await page.waitForTimeout(6000);
            audit.to = await point();
            audit.heldMs = Math.round(performance.now() - held);
            assert.equal(audit.from.paused, true);
            assert.deepEqual(audit.to, audit.from);
            audit.stage = 'resume';
            await player.hover();
            if (await play.isVisible()) await play.click({ timeout: 6000 });
            else await resume.click({ timeout: 6000 });
            assert.ok(await advanced(audit.to.at));
            await page.waitForTimeout(3000);
            audit.after = await point();
            assert.ok(!audit.after.paused && audit.after.at > audit.to.at);
            assert.ok(audit.after.ms > audit.to.ms);
            assert.equal(audit.after.starts, audit.to.starts);
            assert.equal(audit.after.disputed, 0);
            audit.stage = 'complete';
          }
        }
      }
      const at = await page.locator('.momentCard').nth(1).locator('.momentTimestamp').textContent();
      const goal = at.split(':').reduce((n, s) => n * 60 + Number(s), 0);
      await page.locator('.momentCard').nth(1).locator('.momentTimestamp').click();
      await page
        .waitForFunction(
          (t) => Math.abs(Number(document.querySelector('line[data-time]')?.dataset?.time) - t) < 6,
          goal,
          { timeout: 12000 },
        )
        .catch(() => {});
      result.next = await observed();
      result.nextProgress = await advanced(result.next);
      result.repositioned = Math.abs(result.next - goal) < 6 && !!result.nextProgress;
      // Verify forward and backward jumps via suggested starts, including
      // additions outside the base list. A changed URL alone is not playback.
      const row = env.db.prepare('SELECT payload FROM enhancements WHERE vodId=?').get(env.primary);
      const moments = row ? JSON.parse(row.payload).moments : [];
      for (const kind of ['conversation', 'acoustic']) {
        const scene = moments.find((m) => m.origin === kind);
        if (!scene) continue;
        const start = scene.playbackStartSeconds;
        const at = scene.timestampSeconds;
        assert.ok(start >= 0 && start < at);
        const card = page
          .locator('.momentCard[data-origin="' + kind + '"]')
          .filter({ has: page.locator('.momentTimestamp', { hasText: scene.timestamp }) })
          .first();
        await card.locator('.watchMomentButton').click();
        await page.waitForFunction(
          (moment) => new URL(location.href).searchParams.get('moment') === String(moment),
          at,
        );
        result[kind + 'Start'] = start;
        await page.waitForFunction(
          (t) => Math.abs(Number(document.querySelector('line[data-time]')?.dataset?.time) - t) < 6,
          start,
          { timeout: 16000 },
        );
        const position = await observed();
        const progress = await advanced(position);
        result[kind + 'Position'] = position;
        result[kind + 'Progress'] = progress;
        result[kind + 'Played'] = Math.abs(position - start) < 6 && !!progress;
      }
    } else {
      const body = await frame
        .locator('body')
        .innerText({ timeout: 3000 })
        .catch(() => '');
      result.playerState = /unavailable|利用できません|視聴できません|存在しません/i.test(body)
        ? 'unavailable'
        : /error|エラー|失敗/i.test(body)
          ? 'error'
          : /cookie|クッキー/i.test(body)
            ? 'cookie dialog'
            : body
              ? 'no position'
              : 'empty';
      result.errorCode = body.match(/(?:#|Code\s*:?\s*)(\d{3,5})/i)?.[1];
      result.blocked = await page.locator('.twitchPlaybackNotice').isVisible();
      result.external = await page
        .locator('.twitchPlaybackNotice a')
        .getAttribute('href', { timeout: 1500 })
        .then((url) => url.endsWith('?t=0h8m14s'))
        .catch(() => false);
      result.native = await frame
        .locator('video')
        .first()
        .evaluate(
          (v) => ({
            paused: v.paused,
            ready: v.readyState,
            code: v.error?.code ?? 0,
            duration: Math.round(v.duration),
          }),
          null,
          { timeout: 1500 },
        )
        .catch(() => null);
    }
  } catch (err) {
    result.failure = err.name;
  } finally {
    result.failedRequests = [...events];
    report.push(result);
    await capture(page, 'player-' + engine + '-' + w);
    console.log(JSON.stringify(result));
    await page.close();
  }
}
async function main() {
  const env = await startPreview({ data, dev, test: true, https: measure, audience: measure });
  try {
    for (const engine of [chromium, webkit]) {
      if (option('--engine') && option('--engine') !== engine.name()) continue;
      const browser = await engine.launch({ timeout: 30000 });
      try {
        for (const [w, h] of sizes) {
          if (option('--width') && w !== +option('--width')) continue;
          if (real) await runRealPlayer(env, browser, w, h);
          else await runViewer(env, browser, w, h);
        }
      } finally {
        await browser.close();
      }
    }
    assert.ok(report.length > 0, 'No browser cases selected');
    if (real) {
      for (const r of report) {
        const label = r.engine + '-' + r.w;
        assert.ok(!r.failure, label + ': player interaction failed (' + r.failure + ')');
        assert.ok(r.sdk && r.frame, label + ': Twitch player setup failed');
        if (measure) {
          assert.equal(r.sustained?.disputed, 0);
          if (checkPause) assert.equal(r.pause?.stage, 'complete', 'native pause and resume');
          if (five) assert.equal(r.sustained?.five, 1, 'five minutes continued');
          assert.ok(
            r.sustained?.tail >= 60000 && r.sustained?.minute === 1,
            'continuous post-scene viewing',
          );
          assert.ok(
            r.sustained?.completed >= 1 && r.sustained?.converted === 1,
            'confirmed completion and exposure',
          );
        }
        if (r.played) {
          if (process.argv.includes('--require-playback'))
            assert.ok(r.initialPlayed, label + ': native link did not progress');
          assert.ok(r.repositioned, label + ': seek did not progress');
          if (r.historyStart !== undefined)
            assert.ok(
              r.historyPlayed && r.sameFrame,
              label + ': archive reaction did not seek in the same player',
            );
          for (const kind of ['conversation', 'acoustic']) {
            if (r[kind + 'Start'] !== undefined)
              assert.ok(r[kind + 'Played'], label + ': ' + kind + ' did not progress');
          }
        } else {
          assert.ok(!requirePlayback && r.blocked && r.external, label + ': real playback unavailable');
          console.log(label + ' fallback only (playback unverified)');
        }
      }
    }
  } finally {
    if (output)
      fs.writeFileSync(
        path.join(output, 'viewer-metrics.json'),
        JSON.stringify({ dev, real, report, api: env.timings }, null, 2),
      );
    await env.close();
    assert.equal(fs.existsSync(env.dir), false);
  }
}
main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
