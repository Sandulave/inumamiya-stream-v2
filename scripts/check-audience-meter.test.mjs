// Node 24. Run with node --experimental-transform-types --test scripts/check-audience-meter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackMeter, LiveMeter } from '../apps/web/src/lib/playback-meter.ts';
const target = { from: 100, to: 120, at: 110, rev: 'legacy', origin: 'list', linked: true };
function setup(scene = target) {
  const events = [];
  const meter = new PlaybackMeter('123', (e) => events.push(e));
  if (scene) meter.request(scene.from, scene);
  const point = (pos, wall, play = true) => meter.observe(pos, play, wall * 1000);
  function range(from, to, offset = 0) {
    for (let i = from; i <= to; i++) point(i, i - from + offset);
  }
  return {
    meter,
    events,
    range,
    point,
    starts: () => events.filter((e) => e.kind === 'watch' && e.start).length,
    elapsed: () => events.filter((e) => e.kind === 'watch').reduce((n, e) => n + e.ms, 0),
    checkpoint: () => events.filter((e) => e.kind === 'progress').at(-1),
  };
}
test('10 s, 1 min and 5 min after the highlight require actual additional forward playback', () => {
  const x = setup();
  x.range(100, 120);
  assert.equal(x.checkpoint().complete, true);
  assert.equal(x.checkpoint().after, 0);
  for (let i = 1; i <= 300; i++) {
    x.point(120 + i, 20 + i);
    if ([9, 10, 59, 60, 299, 300].includes(i)) assert.equal(x.checkpoint().after, i * 1000);
  }
  assert.equal(x.starts(), 1);
  assert.equal(x.elapsed(), 320000);
  assert.equal(x.checkpoint().ms, 20000);
  assert.equal(x.events.filter((e) => e.kind === 'watch').at(-1).slot, 1);
});
test('initial UI activity, bad SDK data and stalls do not create a start', () => {
  const x = setup();
  for (const t of [100, 100, NaN, -1, 100, Infinity, 100, 100]) x.point(t, 0);
  x.point(100, 1);
  x.point(100, 5);
  x.point(101, 6, false);
  assert.equal(x.starts(), 0);
  assert.equal(x.elapsed(), 0);
  assert.equal(x.checkpoint(), undefined);
});
test('no extra start before a pending seek is acknowledged and no runaway credit after seeking out', () => {
  const x = setup();
  x.range(2, 6);
  assert.equal(x.starts(), 0);
  assert.equal(x.checkpoint(), undefined);
  x.range(100, 108, 6);
  assert.equal(x.starts(), 1);
  x.range(301, 320, 15);
  assert.equal(x.checkpoint().ms, 8000);
  assert.equal(x.checkpoint().complete, false);
  assert.equal(x.checkpoint().adjust, true);
  assert.equal(x.checkpoint().after, 0);
});
test('a failed seek does not turn into a conversion as the original video reaches it', () => {
  const x = setup();
  x.range(10, 130);
  assert.equal(x.starts(), 1);
  assert.equal(x.elapsed(), 120000);
  assert.equal(x.checkpoint(), undefined);
  x.meter.request(100, target);
  x.range(100, 130, 122);
  assert.equal(x.starts(), 2);
  assert.equal(x.checkpoint().complete, true);
  assert.equal(x.checkpoint().after, 10000);
});
test('an old clock near the requested scene is not a new start while a seek is delayed', () => {
  const x = setup(null);
  x.range(105, 110);
  assert.equal(x.starts(), 1);
  x.meter.request(100, target);
  x.range(110, 113, 6);
  assert.equal(x.starts(), 1);
  assert.equal(x.checkpoint(), undefined);
  x.range(100, 122, 10);
  assert.equal(x.starts(), 2);
  assert.equal(x.checkpoint().adjust, false);
  assert.equal(x.checkpoint().complete, true);
  assert.equal(x.checkpoint().after, 2000);
});
test('an ignored request cannot take credit when normal playback enters the scene a few seconds later', () => {
  const x = setup(null);
  x.range(90, 94);
  x.meter.request(100, target);
  x.range(95, 125, 5);
  assert.equal(x.starts(), 1);
  assert.equal(x.checkpoint(), undefined);
  assert.equal(x.elapsed(), 34000);
});
test('a one-second tick at the instant of a click is not evidence of a seek', () => {
  const x = setup(null);
  x.range(101, 105);
  x.meter.request(100, target);
  x.range(106, 124, 4.05);
  assert.equal(x.starts(), 1);
  assert.equal(x.checkpoint(), undefined);
});
test('a pending shared link survives a long wait without playback', () => {
  const x = setup({ ...target, origin: 'link', linked: false });
  x.range(0, 3);
  x.point(3, 101, false);
  x.range(100, 121, 501);
  assert.equal(x.starts(), 1);
  assert.equal(x.checkpoint().origin, 'link');
  assert.equal(x.checkpoint().after, 1000);
});
test('interruptions freeze measurement and do not credit time in the background', () => {
  const x = setup();
  x.range(100, 107);
  x.point(109, 8, false);
  x.range(107, 116, 68);
  x.point(116, 78);
  x.range(116, 122, 80);
  const before = x.checkpoint();
  assert.equal(before.after, 2000);
  x.meter.interrupt();
  x.range(195, 215, 151);
  assert.equal(x.checkpoint(), before);
  assert.equal(x.checkpoint().adjust, false);
  assert.equal(x.elapsed(), 42000);
});
test('skipping most of a scene, native seek back or choosing a new chapter ends attribution', () => {
  for (const seek of [83, 118]) {
    const x = setup();
    x.range(100, 104);
    x.range(seek, 122, 6);
    assert.equal(x.checkpoint().after, 0);
    assert.equal(x.checkpoint().complete, false);
    assert.equal(x.checkpoint().adjust, true);
  }
  const y = setup();
  y.range(100, 130);
  y.meter.request(400);
  y.range(400, 500, 31);
  assert.equal(y.checkpoint().after, 10000);
  assert.equal(y.starts(), 2);
});
test('one second of clock jitter is not counted twice and partial coverage does not imply completion', () => {
  const x = setup();
  x.range(107, 111);
  x.point(110, 5);
  x.range(111, 120, 6);
  assert.equal(x.checkpoint().ms, 13000);
  assert.equal(x.checkpoint().complete, false);
});
test('double speed cannot exceed wall time and small steps cannot exceed media time', () => {
  const x = setup();
  for (let n = 0; n <= 10; n++) x.point(100 + n * 2, n);
  for (let n = 1; n <= 10; n++) x.point(120 + n / 2, 10 + n);
  assert.equal(x.elapsed(), 15000);
  assert.equal(x.checkpoint().complete, true);
  assert.equal(x.checkpoint().after, 5000);
});
test('Twitch integer clocks observed every 800ms keep a real one-minute continuation', () => {
  for (const phase of [0, 0.3, 0.7, 0.99]) {
    const x = setup();
    for (let n = 0; n <= 108; n++) {
      x.point(100 + Math.floor(n * 0.8 + phase), n * 0.8);
      assert.ok(x.elapsed() <= n * 800 + 1);
    }
    assert.ok(x.elapsed() >= 85000, 'observed ' + x.elapsed());
    assert.ok(x.checkpoint().after >= 64500, 'continuation ' + x.checkpoint().after);
    assert.ok(x.checkpoint().after <= 67000);
    assert.equal(x.checkpoint().complete, true);
    assert.equal(x.starts(), 1);
  }
});
test('a frozen clock, pause and gap cannot fund later fast playback', () => {
  const x = setup();
  x.point(100, 0);
  for (let i = 1; i <= 30; i++) x.point(100, i);
  assert.equal(x.elapsed(), 0);
  x.point(102, 31);
  x.point(104, 32);
  assert.equal(x.elapsed(), 2000);
  x.point(104, 32.8);
  x.point(105, 33, false);
  x.point(105, 43);
  x.point(107, 44);
  assert.equal(x.elapsed(), 3000);
  x.point(107, 44.8);
  x.point(111, 50);
  x.point(113, 51);
  assert.equal(x.elapsed(), 4000);
});
test('shared links and legacy unbounded scenes never invent a completion', () => {
  const x = setup({ ...target, to: null, origin: 'link', linked: false });
  x.range(100, 230);
  assert.equal(x.checkpoint().origin, 'link');
  assert.equal(x.checkpoint().bounded, false);
  assert.equal(x.checkpoint().complete, false);
  assert.equal(x.checkpoint().after, 0);
});
test('live estimates require PLAYING, frames, traffic, nonempty buffer, visibility and bounded wall time', () => {
  const events = [],
    m = new LiveMeter((e) => events.push(e));
  const ok = { fps: 30, playbackRate: 1000, bufferSize: 2 };
  m.observe(1, ok, 0);
  m.observe(1001, ok, 0);
  assert.equal(events.length, 0);
  m.playing();
  for (const field of Object.keys(ok)) m.observe(1000, { ...ok, [field]: 0 }, 0);
  m.observe(2000, undefined, 0);
  m.observe(3000, ok, 0);
  m.interrupt();
  m.observe(4000, ok, 0);
  m.observe(15000, ok, 1);
  assert.equal(events.length, 0);
  m.observe(16000, ok, 1);
  m.paused();
  m.observe(17000, ok, 1);
  m.observe(18000, ok, 1);
  m.playing();
  m.observe(19000, ok, 2);
  m.observe(20000, ok, 2);
  assert.deepEqual(events, [
    { kind: 'watch', media: 'live', ms: 1000, slot: 1, start: true },
    { kind: 'watch', media: 'live', ms: 1000, slot: 2, start: false },
  ]);
});

test('a lost watch packet cannot keep contributing cumulative progress after recovery', () => {
  const x = setup();
  x.range(100, 106);
  const last = x.checkpoint();
  x.meter.abandon();
  x.range(106, 430, 68);
  assert.equal(x.starts(), 1);
  assert.equal(x.checkpoint(), last);
  x.meter.request(100, target);
  x.range(100, 124, 400);
  assert.equal(x.starts(), 2);
  assert.equal(x.checkpoint().n, 2);
  assert.equal(x.checkpoint().after, 4000);
});

test('a returning live viewer starts a fresh measurement without recreating the player', () => {
  const events = [];
  const m = new LiveMeter((e) => events.push(e));
  const stats = { fps: 30, bufferSize: 2, playbackRate: 1000 };
  m.playing();
  m.observe(1000, stats, 0, 'first');
  m.observe(2000, stats, 0, 'first');
  m.observe(3000, stats, 1, 'new');
  m.observe(4000, stats, 1, 'new');
  m.observe(5000, stats, 1, 'new');
  assert.deepEqual(
    events.map((e) => e.start),
    [true, true, false],
  );
  assert.deepEqual(
    events.map((e) => e.slot),
    [0, 1, 1],
  );
  assert.equal(
    events.reduce((t, e) => t + e.ms, 0),
    3000,
  );
});
