// Local, isolated browser verification. No messages are sent and the real
// system clipboard, Twitch, publication storage and worker are never used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { startPreview, option } = require('./preview-archive-v2.cjs');
const { playerFixture } = require('./archive-player-fixture.cjs');
const data = option('--data');
if (!data) throw new Error('Use --data with prepared local VOD copies and verified context.');
const output = option('--screenshots') ? path.resolve(option('--screenshots')) : null;
if (output) fs.mkdirSync(output, { recursive: true });
const sizes = [
  [1440, 960],
  [390, 844],
  [320, 658],
  [768, 1024],
  [640, 360],
  [740, 360],
  [844, 390],
  [1024, 768],
  [1280, 800],
  [1920, 1080],
];
const reports = [];
async function check(env, browser, w, h) {
  const engine = browser.browserType().name();
  const tag = engine + '-' + w;
  const context = await browser.newContext({
    viewport: { width: w, height: h },
    locale: 'ja-JP',
    hasTouch: w < 1080,
    reducedMotion: 'reduce',
  });
  const p = await context.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message.slice(0, 80)));
  p.on('console', (m) => {
    if (m.type() === 'error' && /hydrati|did not match|encountered two|in html/i.test(m.text()))
      errors.push(m.text().slice(0, 140));
  });
  let chatRequests = 0;
  await p.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          if (window.rejectCopy) throw Error('Denied in test');
          window.sharedURL = text;
        },
      },
    });
  });
  await p.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.origin === env.origin) return route.continue();
    if (u.href === 'https://player.twitch.tv/js/embed/v1.js')
      return route.fulfill({
        contentType: 'application/javascript',
        body: '(' + playerFixture + ')()',
      });
    if (u.hostname === 'www.twitch.tv' && u.pathname.endsWith('/chat')) {
      chatRequests++;
      return route.fulfill({
        contentType: 'text/html;charset=utf-8',
        body: '<html lang="ja"><body>現在のチャット（表示テスト）<p><input aria-label="未送信の入力" style="font-size:16px"></p></body></html>',
      });
    }
    return route.fulfill({ status: 204 });
  });
  p.setDefaultTimeout(7000);
  const open = async (relative, selector) => {
    await p.goto(env.origin + relative, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p.locator(selector).first().waitFor();
    await p.evaluate(() => document.fonts.ready);
  };
  const btn = (name, scope = p) => scope.getByRole('button', { name, exact: true });
  const shots = [];
  async function capture(id) {
    const overflow = await p.evaluate(() => ({
      page: document.documentElement.scrollWidth > innerWidth + 1,
      clips: [
        ...document.querySelectorAll(
          '.momentCard h3, .momentCard p, main button, main select, main input',
        ),
      ]
        .filter((n) => {
          const r = n.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.left < -2 || r.right > innerWidth + 2);
        })
        .map((n) => n.className)
        .slice(0, 4),
    }));
    assert.deepEqual(
      overflow,
      { page: false, clips: [] },
      tag + ' ' + id + ' ' + JSON.stringify(overflow),
    );
    if (output)
      await p.screenshot({
        path: path.join(output, tag + '-' + id + '.png'),
        animations: 'disabled',
      });
    shots.push(id);
  }
  async function checkControls(state) {
    const hidden = await p.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          '.highlightHeader a, .highlightHeader button[aria-haspopup="dialog"], .selectedMomentSummary button, .archiveModeButton',
        ),
      )
        .filter((el) => {
          const r = el.getBoundingClientRect();
          // The privacy policy link is intentionally hidden until its
          // native dialog opens. Include its visible trigger in this check.
          if (
            !r.width &&
            !r.height &&
            (el.matches(':disabled') || el.closest('dialog:not([open])'))
          )
            return false;
          return (
            r.top < -1 ||
            r.bottom > innerHeight + 1 ||
            !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
          );
        })
        .map(
          (el) =>
            el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 24) || el.tagName,
        ),
    );
    assert.deepEqual(hidden, [], tag + ' ' + state + ' ' + JSON.stringify(hidden));
  }
  const sought = async (n) =>
    p.waitForFunction((expected) => window.testPlayer.seeks.at(-1) === expected, n);
  const drive = async (n, paused = false) =>
    p.evaluate(
      ([t, paused]) => {
        window.testPlayer.clock = t;
        window.testPlayer.paused = paused;
      },
      [n, paused],
    );
  const first = p.locator('.momentCard').first();
  const vod = '/archives/' + env.primary;
  async function checkGraph(size) {
    await p.evaluate((size) => (document.documentElement.style.fontSize = size + 'px'), size);
    const chart = p.locator('.timelineGraph-chat');
    const slider = chart.locator('[role=slider]');
    // The active point must stay under the cursor, even when reading
    // the value introduces two extra lines below the graph. Start
    // without keyboard focus, which can change browser scroll anchoring.
    await p.mouse.move(1, 1);
    // The previous zoom may still be closing after Escape. Do not
    // measure a hover until reflow from the text-size change has ended.
    await chart.locator('.timelineTooltip').waitFor({ state: 'detached' });
    const center = () =>
      slider.evaluate(async (el) => {
        el.blur();
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const column = document.querySelector('.archiveDetailPlayerColumn');
        const deck = document.querySelector('.selectedMomentSummary');
        const top =
          getComputedStyle(column).position === 'sticky'
            ? column.offsetHeight + deck.offsetHeight
            : 0;
        const rect = el.getBoundingClientRect();
        window.scrollBy({
          top: rect.top + rect.height / 2 - top - (innerHeight - top) * 0.45,
          behavior: 'instant',
        });
        let stable = 0;
        let last;
        for (let frame = 0; frame < 60 && stable < 4; frame++) {
          await new Promise((done) => requestAnimationFrame(done));
          const box = el.getBoundingClientRect();
          const state = [box.top, box.height, scrollY, document.documentElement.scrollHeight].join();
          stable = state === last ? stable + 1 : 0;
          last = state;
        }
        if (stable < 4) throw new Error('Graph layout not stable before hover');
      });
    const point = () =>
      slider.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const x = rect.x + 35;
        const y = rect.y + rect.height / 2;
        return { x, y, ready: el.contains(document.elementFromPoint(x, y)) };
      });
    await center();
    let start = await point();
    for (let trial = 0; !start.ready && trial < 5; trial++) {
      await center();
      start = await point();
    }
    assert.ok(start.ready, tag + ' graph behind another control at ' + size);
    await p.mouse.move(start.x, start.y);
    await chart.locator('.timelineTooltip').waitFor();
    await p.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const end = await point();
    assert.ok(
      end.ready && Math.abs(end.y - start.y) <= 1,
      tag + ' graph shifted at ' + size + ' ' + JSON.stringify({ start, end }),
    );
    await p.mouse.move(1, 1);
    await slider.press('End');
    await chart.locator('.timelineTooltip').waitFor();
    await p.getByLabel('チャットの反応の表示幅').selectOption('900');
    const errors = await chart.evaluate((graph) => {
      const errors = [];
      const rect = (el) => el.getBoundingClientRect();
      for (const row of graph.querySelectorAll('.timelineAxis')) {
        const ticks = [...row.children].filter((n) => n.offsetWidth).map(rect);
        const { left, width } = rect(row);
        for (const [i, t] of ticks.entries()) {
          if (i && t.left <= ticks[i - 1].right) errors.push('overlap');
          if (i && i < ticks.length - 1) {
            const expected = left + (width * i) / (ticks.length - 1);
            if (Math.abs(t.left + t.width / 2 - expected) > 1) errors.push('time');
          }
        }
      }
      for (const svg of graph.querySelectorAll('svg[role=slider], svg[role=img]')) {
        const scale = svg.previousElementSibling;
        const ticks = [...scale.children].map(rect);
        if (ticks.some((r) => r.left < rect(scale).left - 1)) errors.push('level');
        if (ticks.some((r, i) => i && r.top <= ticks[i - 1].bottom)) errors.push('spacing');
      }
      const label = graph.querySelector('.timelineTooltip');
      if (label.scrollWidth > label.clientWidth + 1) errors.push('reading');
      return errors;
    });
    assert.deepEqual(errors, [], tag + ' ' + size + 'px ' + errors.join(', '));
    if (w === 390 && size === 16) {
      // A persistent zoom range cannot disable scroll anchoring. Resizing
      // text above the graph can grow the list by tens of thousands of px.
      const select = p.getByLabel('チャットの反応の表示幅');
      await select.focus();
      await select.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await p.evaluate(() => (document.documentElement.style.fontSize = '32px'));
      await p.waitForFunction(() => {
        const el = document.activeElement;
        const r = el.getBoundingClientRect();
        return el.matches('select') && el.contains(document.elementFromPoint(r.x + 4, r.y + 5));
      });
    }
    await slider.press('Escape');
  }
  // Text-only enlargement keeps the device viewport and the player size.
  // Click the real controls after reflow. Overflow hidden on the document
  // alone is insufficient, as the external link can still be unreachable.
  async function checkEnlarged(size) {
    await open(vod + '?view=highlights', '.twitchVodPlayer iframe');
    await p.evaluate(async (size) => {
      document.documentElement.style.fontSize = size + 'px';
      await document.fonts.ready;
    }, size);
    const fits = async (selector) => {
      const problems = await p.locator(selector).evaluateAll((elements) => {
        const failures = [];
        for (const el of elements) {
          const box = el.getBoundingClientRect();
          if (
            !box.height &&
            !box.width &&
            !el.matches('.archiveModeButton, .archiveModeSwitch + a')
          )
            continue;
          if (
            box.width < 32 ||
            box.left < -1 ||
            box.right > document.documentElement.clientWidth + 1 ||
            el.scrollWidth > el.clientWidth + 2
          ) {
            failures.push([el.className || el.tagName, box.x, box.width, el.scrollWidth]);
          }
        }
        return failures.slice(0, 5);
      });
      assert.deepEqual(problems, [], tag + ' ' + size + 'px ' + JSON.stringify(problems));
    };
    await first
      .locator('img')
      .first()
      .evaluate((img) => img.decode());
    await fits(
      '.archiveModeButton, .archiveModeSwitch + a, .momentCardActions > button, .momentCardActions summary',
    );
    await first.locator('.watchMomentButton').click();
    await sought(494);
    await first.locator('.shareMomentButton').click();
    await first.getByText('リンクをコピーしました').waitFor();
    await btn('チャット').click();
    await btn('当時の反応').waitFor();
    const follow = p.getByRole('button', { name: /自動送り/ });
    await follow.click();
    assert.equal(await follow.getAttribute('aria-pressed'), 'false');
    await fits('button[aria-label^="自動送り"]');
    await btn('配信情報').click();
    await p.locator('.archiveOverviewMeta').waitFor();
    await fits('.archiveOverviewMeta, .archiveOverviewMeta div');
    await btn('見どころ').click();
    await first.locator('.watchMomentButton').waitFor();
    assert.equal(await p.evaluate(() => window.playerStarts), 1);
  }
  try {
    // A direct VOD link must open history without a request to the live channel.
    await open(vod, '.twitchVodPlayer iframe');
    const historyButton = btn('当時の反応');
    await historyButton.waitFor();
    assert.equal(await historyButton.getAttribute('aria-pressed'), 'true');
    const firstTurn = p
      .getByRole('list', { name: '声とチャットの流れ' })
      .getByRole('button', { name: /チャット・/ })
      .first();
    const turnRect = await firstTurn.boundingBox();
    assert.ok(
      turnRect && turnRect.y >= 0 && turnRect.y + turnRect.height <= h + 1,
      JSON.stringify({ w, turnRect }),
    );
    assert.equal(chatRequests, 0);
    await capture('opening');
    await btn('配信情報').click();
    await p.locator('.archiveOverviewPanel').waitFor();
    await p.goBack();
    await historyButton.waitFor();
    assert.equal(chatRequests, 0);

    await open(vod + '?view=highlights', '.twitchVodPlayer iframe');
    assert.equal(await p.getByLabel('見どころの並び順').inputValue(), 'story');
    assert.match(await first.locator('h3').innerText(), /じゃんけん/);
    const titleParts = await p
      .locator('.momentCard h3')
      .filter({ hasText: '仕事は休み' })
      .first()
      .evaluate((title) => [...title.children].map((part) => part.textContent.trim()));
    assert.deepEqual(titleParts, ['仕事は休み？', 'チャットのやり取り']);
    const poster = first.locator('.momentThumbnail img');
    await poster.evaluate((img) => img.decode());
    await capture('start');
    const cta = await first.locator('.watchMomentButton').boundingBox();
    const player = p.locator('.archiveDetailPlayer iframe');
    const baseline = await player.boundingBox();
    await checkControls('initial');
    assert.ok(cta.y + cta.height <= h + 1, JSON.stringify({ w, cta, h }));
    await btn('この配信内を検索').click();
    const q = p.getByLabel('見どころの話題・内容');
    await q.fill(' ｼﾞｬﾝ ｹﾝ');
    await p.waitForFunction(() => document.querySelectorAll('.momentCard').length === 1);
    const t0 = Date.now();
    await q.press('Enter');
    await sought(494);
    const seekMs = Date.now() - t0;
    await drive(509);
    await p
      .locator('.selectedMomentSummary')
      .getByText(/当時のチャット.*チョキ/)
      .waitFor();
    const top = await player.boundingBox();
    assert.ok(top.y >= -1 && top.y + top.height <= h + 1, JSON.stringify({ w, top, h }));
    if (h <= 409) await checkControls('caption');
    await capture('subtitle');
    await btn('チャット').click();
    const history = p.getByRole('list', { name: '声とチャットの流れ' });
    await history.waitFor();
    assert.equal(chatRequests, 0);
    const now = history.locator('[aria-current=time]');
    await now.waitFor();
    assert.match(await now.innerText(), /チョキ/);
    await capture('reactions');
    await history.getByRole('button', { name: /チャット・パーから再生/ }).press('Enter');
    await sought(503);
    assert.equal(new URL(p.url()).searchParams.get('view'), 'chat');
    assert.equal(new URL(p.url()).searchParams.get('t'), '503');
    // A later speech fragment in the same second must not cover this chat turn.
    await drive(503);
    await p.waitForFunction(() =>
      document
        .querySelector('ol[aria-label="声とチャットの流れ"] [aria-current="time"]')
        ?.textContent.includes('パー'),
    );
    const follow = p.getByRole('button', { name: /自動送り/ });
    await follow.click();
    assert.equal(await follow.getAttribute('aria-pressed'), 'false');
    await follow.click();
    assert.equal(await follow.getAttribute('aria-pressed'), 'true');
    await btn('現在のチャット').click();
    // The notice can take more than one line in compact landscape. The
    // enclosing scroll region needs to be reachable before the iframe.
    await btn('現在のチャット').focus();
    await p.keyboard.press('Tab');
    const liveRegion = p.getByRole('region', { name: '現在のチャットと投稿先の案内' });
    assert.ok(await liveRegion.evaluate((el) => document.activeElement === el));
    if (await liveRegion.evaluate((el) => el.scrollHeight > el.clientHeight + 3)) {
      await p.keyboard.press('PageDown');
      await p.waitForFunction(
        () => document.querySelector('[aria-label="現在のチャットと投稿先の案内"]').scrollTop > 0,
      );
    }
    const live = p
      .frameLocator('iframe[title="Twitch チャンネルチャット"]')
      .getByLabel('未送信の入力');
    await live.fill('入力保持のテスト');
    await btn('見どころ').click();
    assert.equal(await q.inputValue(), ' ｼﾞｬﾝ ｹﾝ');
    await q.press('Escape');
    await p.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'この配信内を検索',
    );
    await btn('チャット').click();
    assert.equal(await live.inputValue(), '入力保持のテスト');
    await btn('当時の反応').click();
    await btn('見どころ').click();
    assert.equal(chatRequests, 1);
    await drive(502);
    await p.locator('.momentCard[data-playing=true]').first().waitFor();
    await btn('次の見どころを再生').click();
    await p.waitForFunction(() => new URL(location.href).searchParams.get('moment') === '475');
    await drive(475);
    await p.locator('.selectedMomentSummary').getByText('サブスクの話と、お礼の続き').waitFor();
    await btn('前の見どころを再生').click();
    await sought(494);
    const deck = p.locator('.selectedMomentSummary');
    await drive(588);
    await deck.getByText('本編再生中').waitFor();
    await deck.getByText('00:09:48').waitFor();
    await deck.getByText('選択中の見どころ').waitFor();
    await checkControls('continued');
    await capture('continued');
    assert.equal(new URL(p.url()).searchParams.get('moment'), '502');
    await drive(588, true);
    await deck.getByText('再生位置').waitFor();
    await drive(502, true);
    await deck.getByText('選択中', { exact: true }).waitFor();
    assert.equal(await p.locator('.momentCard[data-playing=true]').count(), 0);
    assert.equal(await p.evaluate(() => window.playerStarts), 1);
    await first.locator('.shareMomentButton').click();
    await first.getByText('リンクをコピーしました').waitFor();
    const copied = new URL(await p.evaluate(() => window.sharedURL));
    assert.equal(copied.origin, env.origin);
    assert.equal(copied.pathname, vod);
    assert.equal(copied.searchParams.get('moment'), '502');
    assert.equal(copied.searchParams.get('t'), '494');
    await p.evaluate(() => (window.rejectCopy = true));
    await first.locator('.shareMomentButton').click();
    const field = first.getByLabel('見どころの共有リンク');
    await field.waitFor();
    assert.equal(await field.inputValue(), copied.href);
    await field.focus();
    assert.equal(
      await field.evaluate((n) => n.selectionEnd - n.selectionStart),
      copied.href.length,
    );
    await capture('manual');
    await first.locator('.shareMomentButton').click();
    await first.locator('summary').first().click();
    await first.getByRole('button', { name: /チャット・チョキ/ }).click();
    await sought(509);
    await btn('00:08:22を保存', first).click();
    assert.equal(await p.evaluate(() => window.playerStarts), 1);
    await open('/archives/search?q=' + encodeURIComponent('ジャンケン'), 'main ol>li');
    await p.locator('main a[href*="t=494"]').first().waitFor();
    const group = p
      .locator('main ol > li')
      .filter({ has: p.locator('a[href*="t=494"]') })
      .first();
    assert.match(await group.innerText(), /じゃんけん/);
    const transcripts = group.locator('details').filter({ hasText: 'この区間の自動認識' });
    assert.equal(await transcripts.count(), 1);
    assert.equal(await transcripts.evaluate((n) => n.open), false);
    await capture('search');
    await transcripts.locator('summary').click();
    assert.ok((await transcripts.locator('a').count()) > 0);
    await p.getByRole('link', { name: '話題あり', exact: true }).click();
    await p.waitForURL((url) => url.searchParams.get('source') === 'topic');
    await p.locator('main ol>li').first().waitFor();
    await p.waitForFunction(
      () =>
        ![...document.querySelectorAll('main details summary')].some((el) =>
          el.textContent.includes('自動認識'),
        ),
    );
    await open('/', '.watchGrid');
    if (w < 1080) await p.locator('.watchBar [aria-controls="watch-menu"]').click();
    const saved = p.locator('.archiveGrid a[href*="' + env.primary + '"][href*="saved=1"]');
    await saved.waitFor();
    await saved.click();
    await p.locator('.twitchVodPlayer iframe').waitFor();
    await p.waitForFunction(() => document.querySelectorAll('.momentCard').length === 1);
    assert.match(await first.locator('h3').innerText(), /じゃんけん/);
    await capture('saved');
    await open('/archives/' + env.longId + '?view=highlights', '.twitchVodPlayer iframe');
    const chapters = env.samples.get(env.longId).chapters;
    if (chapters?.length > 1) {
      const original = await p.locator('.momentCard').count();
      await btn('絞り込み').click();
      const menu = p.getByLabel('見どころのチャプター');
      const selected = chapters[0];
      await menu.selectOption(String(selected.startSeconds));
      await p.waitForFunction((n) => document.querySelectorAll('.momentCard').length < n, original);
      assert.equal(new URL(p.url()).searchParams.get('chapter'), String(selected.startSeconds));
      const shown = await p.locator('.momentTimestamp').allTextContents();
      assert.ok(shown.length > 0);
      for (const text of shown) {
        const seconds = text.split(':').reduce((t, x) => t * 60 + Number(x), 0);
        assert.ok(seconds >= selected.startSeconds && seconds < selected.endSeconds, text);
      }
      await capture('chapter');
      // Filtering must neither play nor navigate to the beginning of the chapter.
      assert.equal(await p.evaluate(() => window.testPlayer.seeks.length), 0);
      await p.getByRole('button', { name: /絞り込みを解除/ }).click();
      await p.waitForFunction(
        (n) => document.querySelectorAll('.momentCard').length === n,
        original,
      );
      assert.equal(new URL(p.url()).searchParams.has('chapter'), false);
      await btn('絞り込み').click();
    }
    const longItem = p.locator('.momentCard').filter({ hasText: '長文の検査' }).first();
    await longItem.waitFor();
    await longItem.scrollIntoViewIfNeeded();
    await capture('long-text');
    const layout = await longItem.evaluate((n) => {
      const root = n.getBoundingClientRect();
      return {
        width: n.clientWidth,
        text: n.scrollWidth,
        over: [...n.querySelectorAll('*')]
          .filter(
            (e) =>
              e.getBoundingClientRect().right > root.right + 1 ||
              (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0),
          )
          .map((e) => [
            e.tagName,
            e.className,
            e.getBoundingClientRect().right - root.right,
            e.scrollWidth - e.clientWidth,
          ])
          .slice(0, 6),
      };
    });
    assert.ok(layout.text <= layout.width + 1, JSON.stringify(layout));
    for (const size of [16, 24, 32]) await checkGraph(size);
    for (const size of [24, 32]) await checkEnlarged(size);
    assert.deepEqual(errors, []);
    reports.push({
      tag,
      firstHistoryTurnBottom: Math.round(turnRect.y + turnRect.height),
      seekMs,
      firstPlayButtonBottom: Math.round(cta.y + cta.height),
      playerHeight: Math.round(baseline.height),
      shots,
    });
    console.log(tag, 'verified');
  } catch (error) {
    if (output)
      await p.screenshot({ path: path.join(output, tag + '-failed.png') }).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
async function main() {
  const env = await startPreview({ test: true, dev: false, data: path.resolve(data) });
  try {
    assert.ok(
      env.db.prepare('SELECT 1 FROM controls WHERE name=?').get('sceneCues:' + env.primary),
      'missing scene context',
    );
    // A full-length manual edit on the *disposable* test DB, never the source.
    const snap = env.db.prepare('SELECT snapshot FROM catalog WHERE vodId=?').get(env.longId);
    const at = env.samples.get(env.longId).momentCandidates[0].timestampSeconds;
    env.db
      .prepare(
        'INSERT INTO revisions(vodId,snapshot,at,createdAt,original,changes) VALUES(?,?,?,?,?,?)',
      )
      .run(
        env.longId,
        snap.snapshot,
        at,
        1,
        '{}',
        JSON.stringify({
          title: ('長文の検査　' + '長い見出しでの折り返しを確かめます。'.repeat(5)).slice(0, 80),
          description: (
            '会話の一部を編集したときの表示を確認しています。' +
            'A'.repeat(104) +
            '説明の最後が欠けないかも確認します。'.repeat(5)
          ).slice(0, 200),
        }),
      );
    for (const engine of [chromium, webkit]) {
      if (option('--engine') && option('--engine') !== engine.name()) continue;
      const browser = await engine.launch({ headless: true });
      try {
        for (const [w, h] of sizes) {
          if (option('--width') && Number(option('--width')) !== w) continue;
          await check(env, browser, w, h);
        }
      } finally {
        await browser.close();
      }
    }
    assert.ok(reports.length);
    if (output)
      fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(reports, null, 2));
  } finally {
    await env.close();
    assert.ok(!fs.existsSync(env.dir));
  }
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e.stack.slice(0, 1600));
    process.exit(1);
  },
);
