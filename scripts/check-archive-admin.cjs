// Operates exclusively on a throwaway SQLite database served by startPreview.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { startPreview, option } = require('./preview-archive-v2.cjs');
const output = option('--screenshots') ? path.resolve(option('--screenshots')) : null;
if (output) fs.mkdirSync(output, { recursive: true });
const data = option('--data') ? path.resolve(option('--data')) : null;
const dev = !process.argv.includes('--production');

const { playerFixture } = require('./archive-player-fixture.cjs');

// Keep a viewer open while the authenticated page edits the same VOD.
// Fast-forward only this browser page. The API timestamps use real time.
async function observeViewer(env, browser) {
  const viewer = await browser.newPage({
    ignoreHTTPSErrors: !dev,
    viewport: { width: 390, height: 844 },
  });
  viewer.setDefaultTimeout(10000);
  await viewer.clock.install();
  await viewer.route('**/*', (r) => {
    const url = new URL(r.request().url());
    if (url.href === 'https://player.twitch.tv/js/embed/v1.js')
      return r.fulfill({ contentType: 'application/javascript', body: '(' + playerFixture + ')()' });
    return url.origin === env.origin ? r.continue() : r.fulfill({ status: 204 });
  });
  const path = '/highlights/vods/' + env.primary;
  const momentRequests = () => env.timings.filter((r) => r.path === path + '/moments').length;
  const pulse = async (background = false) => {
    // Poll only while the viewer is visible, after React has installed its
    // next interval. The admin tab has just handled a separate click.
    await viewer.bringToFront();
    await viewer.waitForFunction(() => document.visibilityState === 'visible');
    await viewer.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
        ),
    );
    const statusUrl = env.origin + path + '/status';
    const calls = () => env.timings.filter((r) => r.path === path + '/status').length;
    const count = calls();
    if (background) {
      // Synthetic visibility transition, independent of headless window focus.
      await viewer.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await viewer.clock.fastForward(601000);
      assert.equal(calls(), count, 'no status request while hidden');
    }
    const next = viewer.waitForResponse((r) => r.url() === statusUrl);
    if (background) {
      await viewer.evaluate(() => {
        delete document.visibilityState;
        document.dispatchEvent(new Event('visibilitychange'));
      });
    } else await viewer.clock.fastForward(301000);
    const state = await (await next).json();
    assert.ok(state.availability);
    return state;
  };
  await viewer.goto(env.origin + '/archives/' + env.primary + '?view=highlights', {
    waitUntil: 'domcontentloaded',
    timeout: 35000,
  });
  await viewer.locator('.twitchVodPlayer iframe').waitFor();
  await viewer.locator('.momentCard .watchMomentButton').first().click();
  await viewer.waitForFunction(() => window.testPlayer?.seeks.includes(494));
  const player = await viewer.evaluate(() => [window.playerStarts, window.testPlayer.seeks.length]);
  const requests = momentRequests();
  assert.ok(requests > 0);
  const first = await pulse();
  assert.equal(first.availability, 'available');
  assert.match(first.revision, /^[0-9a-f]{24}$/);
  await viewer.waitForTimeout(350);
  assert.equal(momentRequests(), requests, 'unchanged data must not trigger a reload');
  return {
    async see(text) {
      const changed = await pulse();
      assert.notEqual(changed.revision, first.revision);
      await viewer.locator('.momentCard').first().getByText(text, { exact: true }).first().waitFor();
      assert.deepEqual(
        await viewer.evaluate(() => [window.playerStarts, window.testPlayer.seeks.length]),
        player,
      );
    },
    async ended() {
      const expired = await pulse(true);
      assert.equal(expired.availability, 'expired');
      await viewer.getByRole('heading', { name: 'このアーカイブは公開を終了しました' }).waitFor();
      assert.equal(await viewer.locator('.archiveDetailPlayer iframe').count(), 0);
      await viewer.close();
    },
  };
}

async function run(env, browser, w, h) {
  const tag = browser.browserType().name() + '-' + w;
  const page = await browser.newPage({
    ignoreHTTPSErrors: !dev,
    viewport: { width: w, height: h },
    hasTouch: w < 768,
    locale: 'ja-JP',
  });
  const request = page.request;
  const errors = [];
  page.setDefaultTimeout(8500);
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (dialog) => dialog.accept());
  page.on('console', (m) => {
    if (m.type() === 'error' && /hydration|did not match|encountered two|invalid .*prop/i.test(m.text()))
      errors.push(m.text().slice(0, 120));
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === env.origin
      ? route.continue()
      : route.fulfill({ status: 204 }),
  );
  const ui = env.origin + '/admin/highlights';
  const backend = env.origin + '/api/admin/highlights';
  const stats = backend + '?view=overview';
  const url = backend + '?view=detail&vodId=' + env.primary;
  const labels = backend + '?view=labels&vodId=' + env.primary;
  const search = async (q) =>
    (await (await request.get(env.base + '/highlights/search?q=' + encodeURIComponent(q))).json()).items;
  const load = async (uri) => {
    const response = await request.get(uri);
    assert.equal(response.status(), 200);
    assert.match(response.headers()['cache-control'], /no-store/);
    return response.json();
  };
  const control = (name) => env.db.prepare('SELECT value FROM controls WHERE name=?').get(name)?.value;
  const capture = async (name) => {
    if (output)
      await page.screenshot({ path: path.join(output, name + '-' + tag + '.png'), caret: 'initial' });
  };
  const button = (name) => page.getByRole('button', { name, exact: true });
  const check = async () =>
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= window.innerWidth + 1 &&
          [...document.querySelectorAll('main input, main button, main select, main a')].every((el) => {
            const b = el.getBoundingClientRect();
            return !b.width || !b.height || (b.left >= -1 && b.right <= window.innerWidth + 1);
          }),
      ),
      'overflow',
    );
  const command = async (locator) => {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === backend && r.request().method() === 'POST'),
      locator.click(),
    ]);
    assert.equal(response.status(), 200);
  };
  try {
    for (const uri of [stats, url, labels]) assert.equal((await request.get(uri)).status(), 401);
    assert.equal(
      (
        await request.post(backend, { data: { action: 'pause' }, headers: { Origin: env.origin } })
      ).status(),
      401,
    );
    await page.goto(ui, { waitUntil: 'domcontentloaded', timeout: 30000 });
    assert.equal(new URL(page.url()).pathname, '/admin/analytics');
    await page.locator('input[type=password]').fill(env.password);
    await button('ログイン').click();
    await page.waitForURL(ui);
    await page
      .getByRole('complementary', { name: 'ローカル確認用' })
      .filter({ hasText: /終了時に評価と編集は消えます/ })
      .waitFor();
    await page.getByText('前回見送り', { exact: true }).waitFor();
    await check();
    await page.getByText('運用チェック', { exact: true }).waitFor();
    await page.getByText('基本解析の最終正常終了', { exact: true }).waitFor();
    await page.getByText(/検査済みのバックアップ/).waitFor();
    await page.getByText(/空き容量が不足しています/).waitFor();
    const raw = await page.content();
    assert.ok(!raw.includes('fixture-private-value'));
    assert.ok(
      !raw.includes(env.password) &&
        !raw.includes(process.env.ANALYTICS_API_TOKEN) &&
        !raw.includes(process.env.ANALYTICS_SESSION_SECRET),
    );
    const cookie = (await page.context().cookies()).find((c) => c.name === 'portal_analytics_admin');
    assert.ok(cookie?.httpOnly && cookie.sameSite === 'Strict');
    if (!dev) assert.equal(cookie.secure, true);
    assert.equal(
      (
        await request.post(backend, {
          data: { action: 'pause' },
          headers: { Origin: 'https://example.invalid' },
        })
      ).status(),
      403,
    );
    assert.equal(
      (
        await request.post(backend, {
          data: { action: 'pause', file: 'not-allowed' },
          headers: { Origin: env.origin },
        })
      ).status(),
      400,
    );
    assert.equal(
      (
        await request.post(backend, {
          data: { action: 'x'.repeat(9000) },
          headers: { Origin: env.origin },
        })
      ).status(),
      413,
    );
    assert.equal(
      (
        await request.post(backend, {
          data: 'action=pause',
          headers: { Origin: env.origin, 'Content-Type': 'text/plain' },
        })
      ).status(),
      415,
    );
    await capture('admin');
    // The two dashboards share the original sign-in. Exercise the links
    // and the pre-existing summary with the local, empty analytics database.
    await page.getByRole('link', { name: 'アクセス解析', exact: true }).click();
    await page.waitForURL(env.origin + '/admin/analytics');
    await page.locator('.analyticsStats dt').filter({ hasText: 'ページ閲覧数' }).waitFor();
    await page.getByRole('link', { name: '7日間', exact: true }).click();
    await page.waitForURL(env.origin + '/admin/analytics?days=7');
    await page.locator('.analyticsStats dt').filter({ hasText: 'ページ閲覧数' }).waitFor();
    await check();
    await capture('analytics');
    await page.getByRole('link', { name: 'アーカイブ解析', exact: true }).click();
    await page.waitForURL(ui);
    await page.getByText('前回見送り', { exact: true }).waitFor();
    await check();
    await command(button('一時停止'));
    await button('再開').waitFor();
    assert.equal(control('paused'), '1');
    await command(button('再開'));
    await button('一時停止').waitFor();
    assert.equal(control('paused'), '0');
    await page.getByText('自動処理の設定とメンテナンス', { exact: true }).click();
    await command(button('高度解析を有効化'));
    await command(button('高度解析を停止'));
    assert.equal(control('advanced'), '0');
    await check();
    await page.getByLabel('配信を絞り込む').fill(env.primary);
    await page.getByRole('button', { name: new RegExp(env.primary) }).click();
    await page
      .getByText(/見どころの評価/)
      .first()
      .waitFor();
    await check();
    const before = await load(url);
    assert.ok(before.history.length);
    assert.ok(before.original.momentCandidates.length >= 8);
    if (before.model) {
      const meta = before.original.analysis.recognition;
      assert.equal(meta.modelSha256, before.model);
      assert.equal(meta.selectedSeconds, 168);
      assert.equal(before.basis.analysis.recognition, undefined);
      assert.equal(meta.engine, 'whisper-cpp-ja-1');
      assert.equal(meta.segments, undefined);
      if (meta.runtime) {
        assert.match(meta.runtime.cliSha256, /^[a-f0-9]{64}$/);
        assert.equal(meta.runtime.threads, 1);
      }
    }
    const originalTitle = before.published.momentCandidates[0].title;
    await page.getByLabel('解析の優先度').selectOption('1');
    await page.waitForFunction(
      () => document.querySelector('select[aria-label="解析の優先度"]').value === '1',
    );
    assert.equal((await load(url)).archive.vodId, env.primary);
    await page.getByText('解析版の比較と評価データの出力', { exact: true }).click();
    await page.getByText('編集前の自動解析', { exact: true }).waitFor();
    if (before.model)
      await page
        .getByText(/区間選択 /)
        .first()
        .waitFor();
    await check();
    if (before.original.analysis.recognition?.runtime) {
      const { platform: os, cliSha256 } = before.original.analysis.recognition.runtime;
      await page
        .getByText(new RegExp('実行環境 ' + os + '.*' + cliSha256.slice(0, 10)))
        .first()
        .waitFor();
    }
    const sounds = before.original.analysis.recognition?.events;
    if (sounds?.status === 'ready') {
      await page
        .getByText(new RegExp('音声分類 ' + sounds.version + '.*追加 ' + sounds.added + '件'))
        .first()
        .waitFor();
    }
    await capture('versions');
    await page.getByText('解析版の比較と評価データの出力', { exact: true }).click();
    if (sounds?.added) {
      const soundScene = page
        .locator('li')
        .filter({ has: button('良い') })
        .filter({ hasText: '笑い声のような響き' })
        .first();
      await soundScene.getByText('選ばれた根拠と時刻', { exact: true }).click();
      await soundScene.getByText(/音声分類で笑い声に似た音/).waitFor();
      await soundScene.getByText(/原因は特定していません/).waitFor();
      await check();
    }
    const scene = page
      .locator('li')
      .filter({ has: button('良い') })
      .first();
    await scene.scrollIntoViewIfNeeded();
    await scene.getByText('選ばれた根拠と時刻', { exact: true }).click();
    await scene
      .getByText(/音声 00:/)
      .first()
      .waitFor();
    await scene
      .getByText(data ? /音声入力 あり.*チャット入力 あり/ : /音声入力 記録なし.*チャット入力 記録なし/)
      .first()
      .waitFor();
    await scene
      .getByText(/複数の根拠/)
      .first()
      .waitFor();
    await scene
      .getByText(/区間開始 00:.*原因の推定 00:/)
      .first()
      .waitFor();
    const facts = scene.locator('details[open] p > span');
    const factLabels = await facts.evaluateAll((spans) =>
      spans.map((span) => ({
        label: span.textContent,
        lines: Math.round(
          span.getBoundingClientRect().height / parseFloat(getComputedStyle(span).lineHeight),
        ),
      })),
    );
    assert.ok(
      factLabels.some(({ label }) => /^推薦 \d+$/.test(label)),
      'rank label and value',
    );
    assert.ok(
      factLabels.some(({ label }) => /^音声 00:/.test(label)),
      'evidence label and timestamp',
    );
    assert.deepEqual(
      factLabels.filter(({ lines }) => lines !== 1),
      [],
      'keep evidence labels with their values',
    );
    await check();
    await command(scene.getByRole('button', { name: '良い', exact: true }));
    await scene.getByRole('button', { name: '取消', exact: true }).first().waitFor();
    await check();
    await capture('review');
    const first = (await load(labels)).events[0];
    assert.ok(first?.verdict === 'good' && !first.startConfirmed && !first.endConfirmed);
    assert.deepEqual((await load(url)).published, before.published);
    await command(scene.getByRole('button', { name: '取消', exact: true }).first());
    await scene.getByRole('button', { name: '取消', exact: true }).waitFor({ state: 'hidden' });
    assert.equal((await load(labels)).events.length, 0);
    await scene.getByText('時刻・タイトル・分類の評価、理由を入力', { exact: true }).click();
    const review = scene.locator('form').first();
    await review.locator('[name=verdict]').selectOption('late');
    await review.locator('[name=reason]').fill('表示テスト');
    await review.locator('[name=start]').fill('489');
    await command(review.getByRole('button', { name: '評価を保存' }));
    await scene
      .getByText(/表示テスト/)
      .first()
      .waitFor();
    await command(scene.getByRole('button', { name: '良い', exact: true }));
    const updated = (await load(labels)).events.find((e) => e.verdict === 'good');
    assert.equal(updated.start, 489);
    assert.equal(updated.startConfirmed, true);
    assert.equal(updated.endConfirmed, false);
    await scene.getByText('時刻・タイトル・分類の評価、理由を入力', { exact: true }).click();
    await page.getByText('検出漏れを記録', { exact: true }).click();
    const extra = page.locator('form').filter({ has: button('検出漏れを保存') });
    await extra.locator('[name=start]').fill('401');
    await extra.locator('[name=end]').fill('421');
    await extra.locator('[name=importance]').selectOption('4');
    await command(button('検出漏れを保存'));
    const human = await load(labels);
    assert.ok(
      !human.complete &&
        human.events.find((e) => e.verdict === 'missed' && e.start === 401 && e.importance === 4),
    );
    await page.getByText('検出漏れを記録', { exact: true }).click();
    const editor = scene.locator('form').last();
    await scene.getByText('公開内容の編集', { exact: true }).click();
    const rows = before.published.momentCandidates;
    const current = rows.find((m) => m.timestampSeconds === 502);
    const preceding = Math.max(
      0,
      ...rows.filter((m) => m.timestampSeconds < 502).map((m) => Math.ceil(m.endSeconds)),
    );
    const following = Math.min(
      before.archive.durationSeconds,
      ...rows.filter((m) => m.timestampSeconds > 502).map((m) => m.playbackStartSeconds),
    );
    assert.ok(current && current.playbackStartSeconds >= preceding && current.endSeconds <= following);
    const start = editor.locator('[name=playbackStartSeconds]');
    const end = editor.locator('[name=endSeconds]');
    assert.equal(await start.getAttribute('min'), String(preceding));
    assert.equal(await end.getAttribute('max'), String(following));
    await end.fill(String(following + 1));
    assert.equal(await end.evaluate((input) => input.validity.rangeOverflow), true);
    await end.fill('');
    await start.fill(String(preceding - 1));
    assert.equal(await start.evaluate((input) => input.validity.rangeUnderflow), true);
    await start.fill('');
    const watcher = w === 390 ? await observeViewer(env, browser) : null;
    const key = '見出し検査テスト';
    assert.equal((await search(key)).length, 0);
    await editor.locator('[name=title]').fill(key);
    await command(editor.getByRole('button', { name: '公開に反映' }));
    await scene.getByText(/見出し検査テスト（編集済み）/).waitFor();
    assert.equal((await search(key))[0].vodId, env.primary);
    await watcher?.see(key);
    assert.equal((await load(url)).original.momentCandidates[0].title, originalTitle);
    await check();
    await command(scene.getByRole('button', { name: '自動判定に戻す' }));
    await scene.getByRole('button', { name: '自動判定に戻す' }).waitFor({ state: 'hidden' });
    assert.equal((await search(key)).length, 0);
    await watcher?.see(originalTitle);
    assert.deepEqual((await load(url)).published, before.published);
    assert.equal(
      (
        await request.post(backend, {
          data: { action: 'review', vodId: env.primary, verdict: 'good', key: before.key, at: 502 },
          headers: { Origin: env.origin },
        })
      ).status(),
      409,
    );
    env.db.prepare('UPDATE archives SET available=0 WHERE vodId=?').run(env.primary);
    await watcher?.ended();
    await page.getByRole('button', { name: /^更新/ }).click();
    await page.getByText('公開終了', { exact: true }).waitFor();
    assert.equal(await page.locator('a[href^="/archives/' + env.primary + '?"]').count(), 0);
    assert.equal(await button('プレビューを予約').count(), 0);
    await check();
    await page.getByRole('button', { name: '一覧へ' }).click();
    await page.getByText('配信一覧', { exact: false }).first().waitFor();
    await page.getByLabel('配信を絞り込む').fill('101');
    await page.getByRole('button', { name: /配信 101/ }).click();
    const partial = await load(backend + '?view=detail&vodId=101');
    assert.deepEqual(partial.published.analysis.inputs, { audio: false, chat: true });
    await scene.getByText('選ばれた根拠と時刻', { exact: true }).click();
    const evidence = scene.locator('details').filter({ hasText: '選ばれた根拠と時刻' }).first();
    await evidence.getByText(/音声入力 欠損.*チャット入力 あり/).waitFor();
    await evidence
      .getByText(/チャット 00:/)
      .first()
      .waitFor();
    assert.doesNotMatch(await evidence.innerText(), /音声 [0-9]/);
    assert.equal(
      (
        await request.post(backend, {
          data: { action: 'reanalyze', vodId: '101', snapshot: '0'.repeat(64), confirmPublish: true },
          headers: { Origin: env.origin },
        })
      ).status(),
      409,
    );
    await command(button('再解析を予約'));
    const approved = JSON.parse(control('writeBase:101'));
    assert.equal(approved[3], partial.snapshot);
    assert.equal(
      env.db.prepare("SELECT request FROM archives WHERE vodId='101'").get().request,
      'reanalyze',
    );
    await check();
    await page.getByRole('button', { name: '一覧へ' }).click();
    await page.getByLabel('配信を絞り込む').fill('108');
    await page.getByRole('button', { name: /配信 108/ }).click();
    env.db
      .prepare("INSERT OR REPLACE INTO controls VALUES('indexError:108',?)")
      .run('verify:1:' + (Date.now() + 1800_000));
    await page.getByRole('button', { name: /^更新/ }).click();
    await page.getByText(/公開結果の再確認は/).waitFor();
    assert.equal(await button('再解析を予約').isDisabled(), true);
    await command(button('配信の再索引を予約'));
    await page.getByText(/次の実行で公開結果を再確認します/).waitFor();
    assert.equal(control('indexError:108'), 'requested');
    assert.equal(await button('配信の再索引を予約').isDisabled(), true);
    await command(button('プレビューを予約'));
    await page.getByText('プレビューを受付済み', { exact: false }).first().waitFor();
    assert.equal(
      env.db.prepare("SELECT request FROM archives WHERE vodId='108'").get().request,
      'preview',
    );
    const [logout] = await Promise.all([
      page.waitForResponse((r) => r.url() === env.origin + '/api/admin/logout'),
      button('ログアウト').click(),
    ]);
    assert.equal(logout.status(), 303);
    await page.locator('input[type=password]').waitFor();
    assert.equal((await request.get(labels)).status(), 401);
    // A direct visit to analytics must retain its original destination.
    await page.goto(env.origin + '/admin/analytics', { waitUntil: 'domcontentloaded' });
    await page.locator('input[type=password]').fill(env.password);
    await button('ログイン').click();
    await page.locator('.analyticsStats dt').filter({ hasText: 'ページ閲覧数' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/admin/analytics');
    await button('ログアウト').click();
    await page.locator('input[type=password]').waitFor();
    assert.equal((await request.get(stats)).status(), 401);
    assert.deepEqual(errors, []);
    console.log(tag, 'verified');
  } catch (e) {
    await capture('failure');
    console.log(tag, new URL(page.url()).pathname, errors);
    throw e;
  } finally {
    await page.close();
  }
}

async function main() {
  const sizes = [
    [1440, 960],
    [390, 844],
    [320, 640],
  ];
  const engines = [chromium, webkit];
  if (option('--engine'))
    assert.ok(
      engines.some((e) => e.name() === option('--engine')),
      'Unknown engine',
    );
  if (option('--width'))
    assert.ok(
      sizes.some(([w]) => w === +option('--width')),
      'Unknown width',
    );
  if (!option('--engine') || !option('--width')) {
    const { spawnSync } = require('node:child_process');
    // Next can only own one development server per process.
    for (const engine of engines)
      for (const [width] of sizes) {
        if (option('--engine') && option('--engine') !== engine.name()) continue;
        if (option('--width') && +option('--width') !== width) continue;
        const args = [
          __filename,
          '--engine',
          engine.name(),
          '--width',
          String(width),
          ...process.argv.slice(2),
        ];
        const result = spawnSync(process.execPath, args, {
          stdio: 'inherit',
          windowsHide: true,
          shell: false,
        });
        if (result.status !== 0) throw new Error('Administration browser check failed');
      }
    return;
  }
  const engine = engines.find((type) => type.name() === option('--engine'));
  const [w, h] = sizes.find(([width]) => width === +option('--width'));
  const env = await startPreview({ data, dev, test: true, https: !dev });
  try {
    assert.equal(path.dirname(env.temp), env.dir);
    const state = path.join(env.temp, 'ops-v1');
    fs.mkdirSync(state, { mode: 0o700 });
    fs.writeFileSync(
      path.join(state, 'health.json'),
      JSON.stringify({
        version: 1,
        checkedAt: Date.now(),
        backupAt: Date.now() - 3600000,
        backupBytes: 2500000,
        analyticsBytes: 54800,
        freeBytes: 730000000,
        issues: ['capacity', 'fixture-private-value'],
        key: 'fixture-private-value',
      }),
      { flag: 'wx' },
    );
    const browser = await engine.launch();
    try {
      await run(env, browser, w, h);
    } finally {
      await browser.close();
    }
  } finally {
    await env.close();
    assert.equal(fs.existsSync(env.dir), false);
  }
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
