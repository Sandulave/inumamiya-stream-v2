#!/usr/bin/env node
'use strict';

// Offline. Accept the private preview directory, never a publication DB.
// The only DB is in memory. No text, video ID, user ID or path in reports.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  validateHighlightAnalysis,
} = require('../apps/api/dist/highlights/highlight-analysis.validation');
const { normalizeChapterNodes } = require('../apps/api/dist/highlights/highlight-chapters.service');
const { validateSupplement } = require('../apps/api/dist/highlights/archive-supplement');
const {
  cachedChatContext,
  validContext,
  CUE_VERSION,
} = require('../apps/api/dist/highlights/archive-chat-cues');
const {
  openArchiveDatabase,
  observeArchives,
  atomic,
} = require('../apps/api/dist/highlights/archive-database');
const {
  indexPublished,
  effectiveResult,
  rewriteDocs,
  readCatalog,
} = require('../apps/api/dist/highlights/archive-catalog');
const { searchableSegments } = require('../apps/api/dist/highlights/archive-speech');
const { storyWriter, STORY_VERSION } = require('../apps/api/dist/highlights/archive-story');
const { STORY } = require('../apps/api/dist/highlights/highlight-analysis.types');

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('File');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function maybe(...parts) {
  const file = path.join(...parts);
  return fs.existsSync(file) ? read(file) : undefined;
}
function load(folder, id) {
  const base = validateHighlightAnalysis(
    read(path.join(folder, 'dev', id, 'highlights.json')),
    'local',
    id,
  );
  const chapters = maybe(folder, 'g-work', 'cache-v2', id, 'result', 'chapters.json');
  if (chapters) base.chapters = normalizeChapterNodes(chapters.nodes, base.durationSeconds);
  const extra = maybe(folder, 'g-work', 'base-' + id + '.json');
  const supplement = extra === undefined ? null : validateSupplement(extra, base);
  const cues = maybe(folder, 'context', id + '.json');
  if (cues !== undefined && !validContext(cues, base)) throw new Error('Invalid context');
  return { id, base, supplement, cues, moments: supplement?.moments ?? base.momentCandidates };
}
function setup(db, items) {
  observeArchives(
    db,
    items.map(({ id, base }) => ({
      id,
      title: 'local',
      duration: base.durationSeconds + 's',
      type: 'archive',
      createdAt: '2025-01-01T12:00:00.000Z',
    })),
    undefined,
    0,
  );
  for (const item of items) {
    const { id, base, supplement, cues } = item;
    if (supplement)
      db.prepare('INSERT INTO enhancements VALUES(?,?,?,?)').run(
        id,
        supplement.baseId,
        Date.now(),
        JSON.stringify(supplement),
      );
    indexPublished(db, base, cues);
    item.compact = readCatalog(db, id);
    const current = effectiveResult(db, item.compact);
    if (!item.compact || !!current.supplement !== !!supplement || current.moments.some((m) => !m[STORY]))
      throw new Error('Unsupported sample');
  }
}
const precise = (x) => +x.toFixed(3);
function distribution(samples) {
  const xs = samples.toSorted((a, b) => a - b);
  return {
    min: precise(xs[0]),
    median: precise(xs[Math.floor(xs.length / 2)]),
    max: precise(xs.at(-1)),
  };
}
const modes = {
  signals: [false, false],
  speech: [true, false],
  chat: [false, true],
  combined: [true, true],
};
function generate(item, [useSpeech, useChat], collect) {
  const write = storyWriter(
    item.base,
    useSpeech ? item.supplement : null,
    useChat ? item.cues : undefined,
  );
  for (const moment of item.moments) {
    const result = write(moment);
    if (collect) collect(result);
  }
}
function coverage(items, mode) {
  const kinds = { speech: 0, chat: 0, exchange: 0, reaction: 0, sound: 0 };
  const titles = new Set();
  let summaries = 0,
    namedTopics = 0,
    withTopicAt3 = 0,
    withTopicAnywhere = 0;
  for (const item of items) {
    let rank = 0,
      first = Infinity;
    generate(item, mode, (m) => {
      rank++;
      const kind = m[STORY].kind;
      kinds[kind]++;
      if (m.description) summaries++;
      if (m.topic) namedTopics++;
      if (['speech', 'chat', 'exchange'].includes(kind)) first = Math.min(first, rank);
      titles.add(m.title);
    });
    if (first <= 3) withTopicAt3++;
    if (first < Infinity) withTopicAnywhere++;
  }
  return { kinds, summaries, namedTopics, distinctTitles: titles.size, withTopicAt3, withTopicAnywhere };
}
// Audit the displayed evidence separately from the timed generation.
// Match timestamps to original inputs without persisting their text.
function auditEvidence(items) {
  const totals = { checked: 0, summaries: 0, chat: 0, speech: 0, captions: 0 };
  for (const { base, supplement, cues, moments } of items) {
    const write = storyWriter(base, supplement, cues);
    const posts = new Set(cues?.rows.map((r) => r.t));
    const lines = supplement?.segments ?? [];
    const readouts = lines.filter((s) => s.likelyRead || s.privateWindow);
    for (const raw of moments) {
      const m = write(raw),
        story = m[STORY],
        center = raw.timestampSeconds;
      const probe = raw.origin === 'conversation' ? (raw.probeCenter ?? center) : center;
      const chapter = base.chapters?.find((c) => c.startSeconds <= center && center < c.endSeconds);
      const start = Math.max(
        chapter?.startSeconds ?? 0,
        raw.playbackStartSeconds ?? center,
        Math.min(center, probe) - 22,
      );
      const end = Math.min(
        chapter?.endSeconds ?? Infinity,
        raw.endSeconds ?? center,
        Math.max(center, probe) + 22,
      );
      if (
        story.version !== STORY_VERSION ||
        !m.title ||
        !story.reason ||
        story.evidence.length > 6 ||
        Boolean(m.description) !== Boolean(story.evidence.length) ||
        (story.kind === 'sound') !== !m.description ||
        m.timestampSeconds !== raw.timestampSeconds ||
        m.playbackStartSeconds !== raw.playbackStartSeconds ||
        m.endSeconds !== raw.endSeconds
      )
        throw new Error('Invalid scene');
      totals.checked++;
      if (m.description) totals.summaries++;
      let previous = start;
      for (const e of story.evidence) {
        const at = e.seconds;
        if (!Number.isFinite(at) || at < previous || at >= end)
          throw new Error('Evidence outside scene');
        previous = at;
        if (e.label) totals.captions++;
        if (e.source === 'chat') {
          if (!posts.has(at)) throw new Error('Missing chat evidence');
          totals.chat++;
        } else {
          const valid =
            e.source === 'speech' &&
            raw.origin !== 'acoustic' &&
            supplement?.recognition.readoutCheck === 'bigrams-2' &&
            lines.some(
              (s) =>
                s.start === at &&
                s.end <= end &&
                s.end - s.start <= 12 &&
                s.center === probe &&
                s.origin === (raw.origin === 'conversation' ? 'conversation' : 'candidate') &&
                !readouts.some((r) => r.start < s.end && s.start < r.end),
            );
          if (!valid) throw new Error('Missing speech evidence');
          totals.speech++;
        }
      }
    }
  }
  return totals;
}
async function run() {
  const { values } = parseArgs({
    options: {
      data: { type: 'string' },
      'cache-root': { type: 'string' },
      runs: { type: 'string', default: '7' },
    },
  });
  const runs = Number(values.runs),
    cacheRoot = values['cache-root'];
  if (!values.data || !Number.isInteger(runs) || runs < 1 || runs > 51 || runs % 2 === 0)
    throw new Error('Options');
  const folder = path.resolve(values.data);
  const ids = fs
    .readdirSync(path.join(folder, 'dev'), { withFileTypes: true })
    .filter((x) => x.isDirectory() && /^\d{1,20}$/.test(x.name))
    .map((x) => x.name)
    .sort();
  if (!ids.length) throw new Error('Samples');
  const items = ids.map((id) => load(folder, id));
  const times = {};
  async function measure(name, task, asyncTask = false) {
    const wall = [],
      cpu = [];
    for (let i = 0; i < runs; i++) {
      global.gc?.();
      const usage = process.cpuUsage(),
        start = performance.now();
      for (const item of items) {
        const result = task(item);
        if (asyncTask) await result;
      }
      wall.push(performance.now() - start);
      const delta = process.cpuUsage(usage);
      cpu.push((delta.user + delta.system) / 1000);
    }
    times[name] = { wallMs: distribution(wall), cpuMs: distribution(cpu) };
  }
  if (cacheRoot)
    await measure(
      'verifiedLocalChat',
      async (item) => {
        const cues = await cachedChatContext(cacheRoot, item.base);
        if (!cues) throw new Error('Missing or unverified chat');
        item.cues = cues;
      },
      true,
    );
  const db = openArchiveDatabase(':memory:');
  try {
    setup(db, items);
    const counts = {};
    await measure('filterTranscript', (x) => searchableSegments(x.supplement?.segments ?? []));
    for (const [name, mode] of Object.entries(modes)) {
      counts[name] = coverage(items, mode);
      await measure(name, (x) => generate(x, mode));
    }
    await measure('effective', (x) => effectiveResult(db, x.compact));
    await measure('inMemoryIndex', (x) => atomic(db, () => rewriteDocs(db, x.compact)));
    console.log(
      JSON.stringify(
        {
          platform: process.platform,
          node: process.version,
          story: STORY_VERSION,
          context: CUE_VERSION,
          runs,
          forcedGc: !!global.gc,
          archives: items.length,
          withSpeechArchive: items.filter((x) => x.supplement?.segments.length).length,
          withChatArchive: items.filter((x) => x.cues?.rows.length).length,
          moments: items.reduce((n, x) => n + x.moments.length, 0),
          counts,
          times,
          processPeakMiB: precise(process.resourceUsage().maxRSS / 1024),
          evidence: auditEvidence(items),
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}
run().catch(() => {
  console.error(
    '計測できません。API のビルド、対応するプレビュー用データ、チャットの整合性、引数を確認してください。\nnode --expose-gc scripts/benchmark-archive-stories.cjs --data DIR [--runs 7] [--cache-root DIR]',
  );
  process.exitCode = 1;
});
