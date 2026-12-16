// Optional browser audit. Requires a local production build plus Playwright
// and axe-core on the test module path. Never load an external player or API.
'use strict';
const { startPreview, option } = require('./preview-archive-v2.cjs');
const { playerFixture } = require('./archive-player-fixture.cjs');
const { chromium, webkit } = require('playwright');
const fs = require('node:fs'),
  path = require('node:path');
const assert = require('node:assert/strict');
const source = require.resolve('axe-core/axe.min.js');
const folder = option('--screenshots') ? path.resolve(option('--screenshots')) : null;
if (folder) fs.mkdirSync(folder, { recursive: true });
const data = option('--data') ? path.resolve(option('--data')) : null;
const results = [];
async function probe(env, engine, w, h = w > 800 ? 960 : 844) {
  const br = await engine.launch();
  try {
    const p = await br.newPage({
      viewport: { width: w, height: h },
      locale: 'ja-JP',
      reducedMotion: 'reduce',
      hasTouch: w < 1080,
      ignoreHTTPSErrors: true,
    });
    p.setDefaultTimeout(9000);
    await p.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.href === 'https://player.twitch.tv/js/embed/v1.js')
        return route.fulfill({
          contentType: 'application/javascript',
          body: '(' + playerFixture + ')()',
        });
      return url.origin === env.origin ? route.continue() : route.fulfill({ status: 204 });
    });
    const name = engine.name() + '-' + w;
    async function scan(scene) {
      await p.waitForTimeout(180);
      if (!(await p.evaluate(() => !!window.axe))) await p.addScriptTag({ path: source });
      const info = await p.evaluate(async () => {
        // Keep selectors, HTML, page text and credentials out of reports.
        // axe leaves star glyphs and labels over thumbnails for manual review.
        // Check these CSS colors explicitly. For the translucent dark label
        // assume the brightest possible image (white) behind the white text.
        const rgb = (value) => value.match(/[\d.]+/g).map(Number);
        const luminance = (channels) => {
          const [r, g, b] = channels.map((v) => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const contrast = (selector, container) => {
          const ratios = Array.from(document.querySelectorAll(selector), (el) => {
            const fg = rgb(getComputedStyle(el).color);
            const bg = rgb(getComputedStyle(el.closest(container)).backgroundColor);
            const alpha = bg[3] ?? 1;
            const a = 0.05 + luminance(fg);
            const b = 0.05 + luminance(bg.map((n) => n * alpha + 255 * (1 - alpha)));
            return Math.max(a, b) / Math.min(a, b);
          });
          return ratios.length ? Math.min(...ratios) : null;
        };
        const result = await window.axe.run(document, {
          resultTypes: ['violations', 'incomplete'],
          iframes: false,
        });
        const summary = (rules) =>
          rules.map(({ id, impact, nodes }) => ({ id, impact, count: nodes.length }));
        return {
          starContrast: contrast('.starRating > span', 'details > div'),
          durationContrast: contrast('.momentThumbnail > span:not([aria-hidden])', 'span'),
          violations: summary(result.violations),
          incomplete: summary(result.incomplete),
          passed: result.passes.length,
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });
      for (const value of [info.starContrast, info.durationContrast])
        if (value !== null) assert.ok(value >= 4.5, name + ' ' + scene + ' label contrast ' + value);
      if (scene === 'moments') {
        assert.ok(info.starContrast);
        if (data) assert.ok(info.durationContrast);
      }
      results.push({ name, scene, ...info });
      if (folder)
        await p.screenshot({
          path: path.join(folder, name + '-' + scene + '.png'),
          animations: 'disabled',
        });
    }
    const goto = async (u) =>
      await p.goto(env.origin + u, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await goto('/archives/' + env.primary + '?view=highlights');
    await p.locator('.twitchVodPlayer iframe').waitFor();
    await scan('moments');
    await p.locator('summary[aria-label="みんなのクリップ（1）"]').click();
    await p.locator('.momentCard').first().locator('summary').first().click();
    await scan('expanded');
    await p.locator('.momentCard .watchMomentButton').first().click();
    await p.locator('.momentCard.isSelected').waitFor();
    await p.getByRole('button', { name: '絞り込み', exact: true }).click();
    await p.locator('summary[aria-label="星・クリップの絞り込み"]').click();
    await scan('selected');
    await p.getByRole('button', { name: 'この配信内を検索' }).click();
    await p.getByLabel('見どころの話題・内容').fill('じゃんけん');
    await scan('phrase');
    await p.getByRole('button', { name: 'チャット', exact: true }).click();
    await p.getByRole('button', { name: '当時の反応' }).waitFor();
    await scan('reactions');
    await p.getByRole('button', { name: '現在のチャット', exact: true }).click();
    await p.getByTitle('Twitch チャンネルチャット').waitFor();
    await scan('channel');
    await goto('/archives/' + env.longId + '?view=highlights');
    await p.locator('.twitchVodPlayer iframe').waitFor();
    const slider = p.locator('.timelineGraph-chat [role=slider]');
    await slider.press('End');
    await slider.press('Enter');
    await p.getByLabel('チャットの反応の表示幅').selectOption('900');
    await scan('zoom');
    await goto('/archives/' + env.primary + '?view=archive');
    await p.locator('.archiveOverviewMeta').waitFor();
    await scan('archive');
    await goto('/archives/search?q=' + encodeURIComponent('じゃんけん'));
    await p.locator('main ol li').first().waitFor();
    await p.locator('summary').first().click();
    await scan('search');
    const speech = p.locator('main ol summary').first();
    if (await speech.count()) await speech.click();
    await scan('recognition');
    await goto('/archives/search?q=' + encodeURIComponent('該当する配信がないテスト用の語句'));
    await p.locator('main input').first().waitFor();
    await scan('empty');
    await goto('/');
    await p.locator('.watchGrid').waitFor();
    if (w < 1080) await p.locator('.watchBar [aria-controls="watch-menu"]').click();
    await p.locator('.archiveGrid article').first().waitFor();
    await scan('library');
    const ui = env.origin + '/admin/highlights';
    await goto('/admin/highlights');
    await p.locator('input[type=password]').waitFor();
    await scan('login');
    await p.locator('input[type=password]').fill(env.password);
    await p.getByRole('button', { name: 'ログイン' }).click();
    await p.waitForURL(ui);
    await p.getByText('前回見送り', { exact: true }).waitFor();
    await scan('overview');
    await p.getByLabel('配信を絞り込む').fill(env.primary);
    await p.getByRole('button', { name: new RegExp(env.primary) }).click();
    await p
      .getByText(/見どころの評価/)
      .first()
      .waitFor();
    await p.getByText('選ばれた根拠と時刻', { exact: true }).first().click();
    await p.getByText('公開内容の編集', { exact: true }).first().click();
    await scan('editor');
    console.log(name, 'inspected', results.filter((r) => r.name === name).length, 'states');
  } finally {
    await br.close();
  }
}
async function main() {
  const env = await startPreview({ test: true, https: true, dev: false, data });
  try {
    const viewports = [
      [chromium, 390],
      [chromium, 1440],
      [chromium, 320],
      [chromium, 640, 360],
      [webkit, 844, 390],
      [webkit, 390],
    ];
    for (const [engine, w, h] of viewports) {
      const baseline = results.length;
      await probe(env, engine, w, h);
      assert.equal(new Set(results.slice(baseline).map((r) => r.scene)).size, 15);
    }
    const findings = results.filter((r) => r.violations.length || r.overflow);
    if (folder) fs.writeFileSync(path.join(folder, 'audit.json'), JSON.stringify(results, null, 2));
    console.log('Manual review still needed:', [
      ...new Set(results.flatMap((r) => r.incomplete.map((t) => t.id))),
    ]);
    assert.deepEqual(findings, []);
    assert.equal(results.length, 15 * viewports.length);
  } finally {
    await env.close();
    assert.ok(!fs.existsSync(env.dir));
  }
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e.message.slice(0, 500));
    process.exit(1);
  },
);
