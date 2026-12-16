// Windows or Linux QA. Use Playwright on NODE_PATH and a production build.
// This measures the site up to working controls, not a Twitch video download.
// Only disposable consent and loopback requests. Never load an external embed.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { option, startPreview } = require('./preview-archive-v2.cjs');
const { playerFixture } = require('./archive-player-fixture.cjs');
const data = option('--data') ? path.resolve(option('--data')) : undefined;
const iterations = Number(option('--iterations') || 10);
assert.ok(Number.isInteger(iterations) && iterations >= 2 && iterations <= 20);

async function setup(browser, env, width, state) {
  const page = await browser.newPage({
    locale: 'ja-JP',
    viewport: { width, height: width < 600 ? 844 : 960 },
    hasTouch: width < 600,
    userAgent: 'audience-lab Playwright ' + (width < 600 ? 'Mobile' : 'Desktop'),
    storageState: state,
    ignoreHTTPSErrors: true,
  });
  const packets = [];
  const url = env.origin + '/api/analytics/events';
  page.setDefaultTimeout(12000);
  await page.route('**/*', (route) => {
    const req = route.request();
    if (req.url() === 'https://player.twitch.tv/js/embed/v1.js')
      return route.fulfill({
        contentType: 'application/javascript',
        body: '(' + playerFixture + ')();',
      });
    if (req.url() === url) packets.push(req.postDataBuffer().length);
    if (new URL(req.url()).origin !== env.origin) return route.fulfill({ status: 204 });
    return route.continue();
  });
  return { page, packets, url };
}
async function authorize(browser, env, width) {
  const { page } = await setup(browser, env, width);
  try {
    await page.goto(env.origin + '/archives/search', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '利用状況とプライバシー' }).first().click();
    const toggle = page.getByRole('switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await toggle.click();
    await page.locator('dialog [role=switch][aria-checked=true]').waitFor();
    return await page.context().storageState();
  } finally {
    await page.context().close();
  }
}
async function measure(browser, env, width, state) {
  const { page, packets, url } = await setup(browser, env, width, state);
  try {
    await page.goto(env.origin + '/archives/' + env.primary + '?view=highlights', {
      waitUntil: 'domcontentloaded',
    });
    const cta = page.locator('.momentCard .watchMomentButton').first();
    await cta.waitFor();
    await page.waitForFunction(() => window.testPlayer && window.playerStarts === 1);
    const ready = await page.evaluate(() => performance.now());
    await page.evaluate(() => document.fonts.ready);
    const first = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      return { dom: nav.domContentLoadedEventEnd, entry: nav.encodedBodySize };
    });
    const early = packets.length;
    await page.waitForTimeout(1200);
    const clickAt = await page.evaluate(() => {
      // Separate dispatch in the page from Playwright's wait for a stable
      // click target. Do not include a decoder or a network round trip here.
      document.addEventListener(
        'click',
        () => {
          window.inputTime = performance.now();
        },
        { capture: true, once: true },
      );
      const fixture = window.testPlayer;
      const seek = fixture.seek.bind(fixture);
      fixture.seek = (seconds) => {
        window.dispatchTime ??= performance.now() - window.inputTime;
        seek(seconds);
      };
      return performance.now();
    });
    await cta.click();
    await page.waitForFunction(() => window.testPlayer.seeks.length > 0);
    const result = await page.evaluate((clicked) => {
      const assets = performance
        .getEntriesByType('resource')
        .filter((e) => e.name.startsWith(location.origin + '/_next/static/'));
      return {
        seek: performance.now() - clicked,
        dispatch: window.dispatchTime,
        script: assets.filter((e) => /\.js\b/.test(e.name)).reduce((n, e) => n + e.encodedBodySize, 0),
        css: assets.filter((e) => /\.css\b/.test(e.name)).reduce((n, e) => n + e.encodedBodySize, 0),
      };
    }, clickAt);
    const response = state ? page.waitForResponse((r) => r.url() === url) : null;
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    if (response) assert.equal((await response).status(), 204);
    await page.waitForTimeout(60);
    if (!state) assert.equal(packets.length, 0);
    assert.equal(early, 0);
    assert.ok(Number.isFinite(result.dispatch) && result.dispatch >= 0);
    return {
      ...first,
      ...result,
      ready,
      batches: packets.length,
      body: packets.reduce((n, x) => n + x, 0),
    };
  } finally {
    await page.context().close();
  }
}
function summarize(rows) {
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => {
      const samples = rows.map((row) => row[key]).sort((a, b) => a - b);
      const pick = (f) => Math.round(samples[Math.ceil(samples.length * f) - 1] * 100) / 100;
      return [key, { median: pick(0.5), p90: pick(0.9), max: pick(1) }];
    }),
  );
}
async function run() {
  const env = await startPreview({ data, dev: false, test: true, https: true, audience: true });
  try {
    for (const engine of [chromium, webkit]) {
      const b = await engine.launch();
      try {
        for (const width of [1440, 390]) {
          const state = await authorize(b, env, width);
          const rows = { off: [], on: [] };
          for (let i = -1; i < iterations; i++)
            for (const on of i % 2 ? [true, false] : [false, true]) {
              const sample = await measure(b, env, width, on ? state : undefined);
              if (i >= 0) rows[on ? 'on' : 'off'].push(sample);
            }
          console.log(
            JSON.stringify({
              engine: engine.name(),
              width,
              iterations,
              off: summarize(rows.off),
              on: summarize(rows.on),
            }),
          );
        }
      } finally {
        await b.close();
      }
    }
  } finally {
    await env.close();
  }
}
run().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
