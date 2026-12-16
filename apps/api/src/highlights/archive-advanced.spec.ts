import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigService } from '@nestjs/config';
import {
  advancedEnabled,
  getSupplement,
  runAdvanced,
  validateSupplement,
} from './archive-advanced';
import {
  openArchiveDatabase,
  observeArchives,
  setControl,
} from './archive-database';
import { ArchiveLibrary } from './archive-library.service';
import { ArchiveMonitor } from './archive-monitor';
import { checkAcousticScenes, eventModel } from './archive-acoustics';
import {
  attemptIndex,
  indexPublished,
  needsCatalog,
  readCatalog,
} from './archive-catalog';
import { searchArchives, parseSearch } from './archive-search';
import { checkMoments, scenePresentation } from './archive-projection';
import { parseWorkerOptions } from './highlight-worker-options';
import * as pipeline from './highlight-pipeline';
import type { HighlightStorageService } from './highlight-storage.service';
import type { HighlightWorkerSummary } from './highlight-worker.service';
import type { TwitchService, AppTwitchVideo } from '../twitch/twitch.service';
import type { HighlightAnalysis } from './highlight-analysis.types';

const model = '1'.repeat(64);
const baseId = 'e'.repeat(64);
const example: HighlightAnalysis = {
  vodId: '285',
  durationSeconds: 4,
  sampleIntervalSeconds: 1,
  analysis: {
    baseId,
    algorithmVersion: '2.1.0',
    schemaVersion: 2,
    inputSchema: 1,
    inputSha256: { audio: '2'.repeat(64), chat: '3'.repeat(64) },
    scoringVersion: 'fusion-1',
    wordingVersion: 'ja-2',
    settingsSha256: '0'.repeat(64),
    featureVersions: { audio: 2, chat: 2 },
    sources: {
      audio: { status: 'available' },
      chat: { status: 'available', messageCount: 3 },
    },
  },
  visualizationTimeline: {
    durationSeconds: 4,
    source: 'samples',
    maxPoints: 1800,
    points: [0, 1, 2, 3].map((t) => ({
      timestampSeconds: t,
      audio: { level: 90, rawDelta: 9, peakTimestampSeconds: t },
      chat: {
        level: 70,
        rawScore: 1,
        messageCount10s: 3,
        peakTimestampSeconds: t,
      },
    })),
  },
  momentCandidates: [
    {
      timestampSeconds: 2,
      timestamp: '00:00:02',
      playbackStartSeconds: 0,
      playbackStartTimestamp: '00:00:00',
      startSeconds: 0,
      causeSeconds: 1,
      endSeconds: 4,
      audioPeakTimestampSeconds: 2,
      chatPeakTimestampSeconds: 3,
      title: 'コメントが続く',
      description: 'チャットに反応',
      categories: ['interaction'],
      category: 'interaction',
      reasons: ['audioRise'],
      evidence: 'multiple',
      wording: 'signals',
      rankScore: 75,
      importance: 74,
      participantCount: 3,
      reactorCount: 2,
      contentScore: null,
      evidenceTimes: [
        { source: 'audio', seconds: 2 },
        { source: 'chat', seconds: 3 },
      ],
      reactionScore: 45,
      audioScore: 90,
      chatScore: 75,
    },
  ],
};
const segment = {
  start: 0.2,
  end: 2.6,
  text: '音楽の話です',
  origin: 'candidate',
  center: 2,
};
const extra = {
  schema: 1,
  vodId: '285',
  durationSeconds: 4,
  baseId,
  recognition: {
    engine: 'whisper-cpp-ja-1',
    language: 'ja',
    modelSha256: model,
    accepted: 1,
    selected: 1,
    completed: 1,
    cacheHits: 0,
    selectedSeconds: 4,
    recognizedSeconds: 4,
    seconds: 0.5,
    failed: 0,
  },
  segments: [segment],
  topics: [],
  version: 'jp-topics-2',
  selectorVersion: 'topic-choice-1',
  moments: example.momentCandidates,
};

afterEach(() => jest.restoreAllMocks());

it('rejects stale window results, invalid timestamps, a changed model and unsafe text', () => {
  expect(validateSupplement(extra, example, model)).toEqual(extra);
  for (const item of [
    { baseId: 'a'.repeat(64) },
    { vodId: '293' },
    { moments: [] },
    { topics: [{ seconds: 2, topic: 'no', source: 'transcript' }] },
    ...[
      { endSeconds: 2 },
      { title: '<img>' },
      { rankScore: 90 },
      { participantCount: 5 },
      { chatPeakTimestampSeconds: 2 },
      { recognitionAnchorSeconds: 1 },
      { recognitionAnchorSeconds: 1.5 },
      { recognitionAnchorSeconds: -5 },
      { evidenceTimes: [] },
    ].map((change) => ({
      moments: [{ ...example.momentCandidates[0], ...change }],
    })),
    { recognition: { ...extra.recognition, failed: 1 } },
    { recognition: { ...extra.recognition, readoutCheck: 'untrusted' } },
    { segments: [{ ...segment, likelyRead: true }] },
    { segments: [{ ...segment, privateWindow: 'false' }] },
    { recognition: { ...extra.recognition, selectionVersion: '../x' } },
    ...[
      { start: -1 },
      { end: 5 },
      { text: '<input>' },
      { center: 1 },
      { text: 'name@site.com' },
    ].map((v) => ({ segments: [{ ...segment, ...v }] })),
  ]) {
    expect(() => validateSupplement({ ...extra, ...item }, example)).toThrow();
  }
  expect(() => validateSupplement(extra, example, '0'.repeat(64))).toThrow();
  expect(() => parseWorkerOptions(['--advanced'])).toThrow();
  expect(() =>
    parseWorkerOptions(['--advanced', '--scheduled', '--dry-run']),
  ).toThrow();
  expect(parseWorkerOptions(['--advanced', '--scheduled']).advanced).toBe(true);
});

it('keeps older supplements readable and allows comparable, path-free runtime metadata', () => {
  const runtime = { platform: 'linux', cliSha256: 'd'.repeat(64), threads: 1 };
  const entry = (value: unknown) => ({
    ...extra,
    recognition: { ...extra.recognition, runtime: value },
  });
  expect(
    validateSupplement(extra, example).recognition.runtime,
  ).toBeUndefined();
  expect(
    validateSupplement(entry(runtime), example).recognition.runtime,
  ).toEqual(runtime);
  for (const change of [
    { platform: '../bin' },
    { cliSha256: 'a'.repeat(65) },
    { threads: 0 },
    { threads: 1.1 },
    { threads: 5 },
    { path: '/private' },
  ]) {
    expect(() =>
      validateSupplement(entry({ ...runtime, ...change }), example),
    ).toThrow();
  }
});

it('requires the full supporting line to stay inside the scene, including the end boundary', () => {
  const base = { ...example, durationSeconds: 5 };
  const moment = example.momentCandidates[0];
  const support = (end: number) => ({
    ...extra,
    durationSeconds: 5,
    segments: [{ ...segment, end }],
    topics: [{ topic: '音楽', seconds: segment.start, source: 'transcript' }],
    moments: [
      {
        ...moment,
        topic: '音楽',
        wording: 'transcript',
        contentScore: 60,
        evidenceTimes: [
          ...moment.evidenceTimes!,
          { source: 'transcript', seconds: segment.start },
        ],
      },
    ],
  });
  expect(validateSupplement(support(4), base)).toEqual(support(4));
  expect(() => validateSupplement(support(4.01), base)).toThrow(
    'Missing topic evidence',
  );
});

it('only adds a separate conversation with two distinct, in-scene speech segments', () => {
  const base = { ...example, momentCandidates: [] };
  const speech = {
    ...segment,
    origin: 'conversation',
    start: 1.2,
    end: 1.8,
    text: '音楽の話をするよ',
  };
  const other = { ...speech, start: 2, end: 2.7, text: 'どんな音楽が好き' };
  const row = {
    ...example.momentCandidates[0],
    origin: 'conversation' as const,
    probeCenter: 2,
    timestampSeconds: 1,
    timestamp: '00:00:01',
    audioScore: 0,
    chatScore: 0,
    reactionScore: 0,
    audioPeakTimestampSeconds: null,
    chatPeakTimestampSeconds: null,
    participantCount: 0,
    reactorCount: 0,
    category: 'talk' as const,
    categories: ['talk' as const],
    reasons: ['topicRepeated'],
    evidence: 'tentative' as const,
    topic: '音楽',
    title: '音楽の話',
    description: '音声認識から、音楽の話題と推定。',
    wording: 'transcript' as const,
    contentScore: 60,
    rankScore: 37.4,
    importance: 36,
    evidenceTimes: [{ source: 'transcript' as const, seconds: speech.start }],
  };
  const supplement = {
    ...extra,
    recognition: { ...extra.recognition, accepted: 2 },
    segments: [speech, other],
    moments: [row],
    topics: [{ topic: row.topic, seconds: speech.start, source: 'transcript' }],
  };
  expect(validateSupplement(supplement, base)).toEqual(supplement);
  expect(scenePresentation(row).origin).toBe('conversation');
  expect(() =>
    checkMoments(
      [
        {
          ...row,
          wording: 'signals',
          contentScore: null,
          evidenceTimes: [{ source: 'chat', seconds: 2 }],
          chatPeakTimestampSeconds: 2,
        },
      ],
      4,
      false,
    ),
  ).toThrow();
  for (const change of [
    { segments: [speech, { ...other, text: speech.text }] },
    {
      segments: [speech, { ...other, end: 3.9 }],
      moments: [{ ...row, endSeconds: 3 }],
    },
    { moments: [{ ...row, participantCount: 1 }] },
    { moments: [{ ...row, probeCenter: 1 }] },
    { moments: [{ ...row, timestampSeconds: 2 }] },
    { moments: [{ ...row, origin: 'unsupported' }] },
  ])
    expect(() =>
      validateSupplement({ ...supplement, ...change }, base),
    ).toThrow();
});

it('accepts only bounded distant acoustic suggestions with fixed evidence and no transcript text', () => {
  const basic = { ...example, durationSeconds: 160 };
  const at = 80;
  const sound = {
    timestampSeconds: at,
    timestamp: '00:01:20',
    playbackStartSeconds: 68,
    playbackStartTimestamp: '00:01:08',
    startSeconds: 70,
    causeSeconds: at,
    endSeconds: 89,
    audioPeakTimestampSeconds: at,
    chatPeakTimestampSeconds: null,
    audioScore: 75,
    chatScore: 0,
    participantCount: 0,
    reactorCount: 0,
    reactionScore: 0,
    contentScore: null,
    rankScore: 40,
    importance: 40,
    category: 'laugh',
    categories: ['laugh', 'voice'],
    evidence: 'tentative',
    evidenceTimes: [{ source: 'audio', seconds: at }],
    reasons: ['laughterLike'],
    origin: 'acoustic',
    wording: 'signals',
    title: '笑い声のような響き',
    description: '普段より大きな音の中に、笑い声に似た響きがあります。',
  };
  const events = {
    version: 'yamnet-1',
    modelSha256: eventModel,
    status: 'ready',
    seconds: 3,
    selectedSeconds: 8,
    frames: 16,
    cacheHit: false,
    added: 1,
  };
  const data = {
    ...extra,
    durationSeconds: 160,
    moments: [...extra.moments, sound],
    recognition: { ...extra.recognition, events },
  };
  // Older cached scores remain readable. In the new version the highest
  // laugh candidate can rise, but cannot displace the first three scenes.
  const bounded = { ...events, ranking: 'laugh-1' };
  const basis = [80, 70, 54, 48].map((rankScore, i) => ({
    ...extra.moments[0],
    rankScore,
    timestampSeconds: 4 + 6 * i,
  }));
  const result = [
    ...basis.slice(0, 3),
    { ...sound, rankScore: 53.999 },
    basis[3],
  ] as HighlightAnalysis['momentCandidates'];
  expect(() => checkAcousticScenes(bounded, result, 160)).not.toThrow();
  expect(() => checkAcousticScenes(events, result, 160)).toThrow();
  const revised = { ...bounded, version: 'yamnet-2' };
  const burst = result.slice();
  burst[3] = {
    ...result[3],
    description: '笑い声に似た響きが入る少し前から再生します。',
  };
  expect(() => checkAcousticScenes(revised, burst, 160)).not.toThrow();
  expect(() => checkAcousticScenes(revised, result, 160)).toThrow();
  expect(() => checkAcousticScenes(bounded, burst, 160)).toThrow();
  expect(() =>
    checkAcousticScenes({ ...events, version: 'yamnet-2' }, burst, 160),
  ).toThrow();
  for (const change of [
    { rankScore: 54 },
    { rankScore: 61.25 },
    { importance: 53.999 },
  ]) {
    const copy = result.slice();
    copy[3] = { ...copy[3], ...change };
    expect(() => checkAcousticScenes(bounded, copy, 160)).toThrow();
  }
  expect(() =>
    checkAcousticScenes(bounded, [result[3], ...basis], 160),
  ).toThrow();
  const enhanced = validateSupplement(data, basic);
  expect(scenePresentation(enhanced.moments[1])).toMatchObject({
    origin: 'acoustic',
    reasons: ['laughterLike'],
  });
  expect(() => checkMoments([sound], 160, false)).toThrow();
  const broken = (change: object) => ({
    ...data,
    moments: [...extra.moments, { ...sound, ...change }],
  });
  for (const row of [
    ...[
      { rankScore: 45, importance: 45 },
      { title: '本人の声' },
      { description: '本人の声' },
      { reasons: ['shoutLike'] },
      { wording: 'transcript' },
      { evidence: 'multiple' },
      { chatScore: 40 },
      { category: 'excitement' },
      { categories: ['laugh'] },
      { playbackStartSeconds: 10 },
      { causeSeconds: 71 },
      { origin: undefined },
      {
        timestampSeconds: 33,
        playbackStartSeconds: 21,
        startSeconds: 23,
        causeSeconds: 33,
        endSeconds: 42,
        audioPeakTimestampSeconds: 33,
        evidenceTimes: [{ source: 'audio', seconds: 33 }],
      },
    ].map(broken),
    { ...data, recognition: extra.recognition },
    ...[
      { added: 2 },
      { added: '1' },
      { status: 'unavailable' },
      { frames: 0 },
      { selectedSeconds: 9 },
      { modelSha256: model },
      { seconds: -1 },
      { file: 'unexpected' },
      { version: 'custom' },
      { ranking: 'future' },
      { frames: 1000 },
    ].map((change) => ({
      ...data,
      recognition: { ...data.recognition, events: { ...events, ...change } },
    })),
    { ...data, moments: [{ ...extra.moments[0], origin: 'acoustic' }, sound] },
  ])
    expect(() => validateSupplement(row, basic)).toThrow();
  expect(
    validateSupplement(
      {
        ...data,
        moments: extra.moments,
        recognition: {
          ...extra.recognition,
          events: {
            ...events,
            added: 0,
            frames: 0,
            selectedSeconds: 0,
            status: 'unavailable',
          },
        },
      },
      basic,
    ).moments,
  ).toEqual(extra.moments);
});

it('indexes only screened audio windows, leaving private context and original moments intact', () => {
  const db = openArchiveDatabase(':memory:');
  const video = {
    id: '285',
    title: 'sample',
    createdAt: '2026-05-01T12:00:00Z',
    type: 'archive',
    duration: '4s',
  } as AppTwitchVideo;
  const search = () =>
    searchArchives(db, parseSearch({ source: 'speech', q: '音楽' }), true);
  try {
    observeArchives(db, [video], undefined, 0);
    db.prepare('INSERT INTO enhancements VALUES (?,?,?,?)').run(
      '285',
      baseId,
      1,
      JSON.stringify(extra),
    );
    indexPublished(db, example);
    expect(search().total).toBe(0);
    expect(getSupplement(db, example)?.segments).toEqual(extra.segments);
    const checked = {
      ...extra,
      version: 'jp-topics-8',
      recognition: { ...extra.recognition, readoutCheck: 'bigrams-2' },
    };
    const replace = db.prepare('UPDATE enhancements SET payload=?');
    // Do not restore access to earlier redacted windows from a legacy
    // supplement or trust the other text in the same window as a name.
    for (const previous of [
      {
        ...extra,
        recognition: { ...extra.recognition, readoutCheck: 'bigrams-1' },
      },
      { ...checked, segments: [{ ...segment, privateWindow: true }] },
    ]) {
      replace.run(JSON.stringify(previous));
      indexPublished(db, example);
      expect(search().total).toBe(0);
      expect(getSupplement(db, example)?.segments).toEqual(previous.segments);
    }
    replace.run(
      JSON.stringify({
        ...checked,
        segments: [{ ...segment, likelyRead: true }],
      }),
    );
    indexPublished(db, example);
    expect(search().total).toBe(0);
    replace.run(JSON.stringify(checked));
    indexPublished(db, example);
    expect(search().items[0]).toMatchObject({
      wording: 'transcript',
      excerpt: segment.text,
    });
    db.exec("UPDATE search_docs SET wording='speech-2' WHERE kind='speech'");
    expect(search().total).toBe(0);
    expect(needsCatalog(db, '285')).toBe(true);
    indexPublished(db, example);
    expect(search().total).toBe(1);
    const sensitive = {
      ...checked,
      recognition: { ...checked.recognition, accepted: 2 },
      segments: [
        segment,
        { ...segment, start: 2.7, end: 3.8, text: '架空の山田君' },
      ],
    };
    db.prepare('UPDATE enhancements SET payload=?').run(
      JSON.stringify(sensitive),
    );
    // A failing rebuild cannot keep a stale transcript visible, even if
    // the SQL transaction rolled back to the old, fully populated rows.
    db.exec(
      "CREATE TRIGGER fail_index BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT,'full'); END;",
    );
    attemptIndex(db, example);
    expect(needsCatalog(db, '285')).toBe(true);
    expect(search().total).toBe(0);
    expect(
      db.prepare("SELECT count(*) n FROM search_docs WHERE kind='speech'").get()
        ?.n,
    ).toBe(1);
    db.exec('DROP TRIGGER fail_index');
    indexPublished(db, example);
    expect(search().total).toBe(0);
    expect(
      db.prepare("SELECT count(*) n FROM search_docs WHERE kind='speech'").get()
        ?.n,
    ).toBe(0);
    expect(
      db.prepare("SELECT count(*) n FROM search_docs WHERE kind='moment'").get()
        ?.n,
    ).toBe(1);
    expect(getSupplement(db, example)?.segments).toEqual(sensitive.segments);
    expect(needsCatalog(db, '285')).toBe(false);
  } finally {
    db.close();
  }
});

it('keeps ASR opt-in, preserves the basic publication, retries and joins by exact base identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-advanced-'));
  const db = openArchiveDatabase(join(dir, 'db.sqlite'));
  const paths = {
    tempRoot: dir,
    analyzerDir: dir,
    analyzerOutputDir: join(dir, 'published'),
  };
  const config = new ConfigService({
    HIGHLIGHT_ADVANCED_ALLOWED: 'true',
    HIGHLIGHT_ASR_MODEL_SHA256: model,
    HIGHLIGHT_ASR_CLI: 'configured',
    HIGHLIGHT_ASR_MODEL: 'configured',
  });
  const fake = {
    id: '285',
    title: 'example',
    createdAt: '2025-10-01T00:00:00Z',
    duration: '4s',
    type: 'archive',
  } as AppTwitchVideo;
  const store = {
    getAnalysis: jest.fn().mockResolvedValue(example),
    putAnalysisJson: jest.fn(),
  };
  const twitch = {
    getAllArchiveVideosByLogin: jest.fn().mockResolvedValue([fake]),
    confirmArchive: jest.fn().mockResolvedValue(true),
  };
  const execute = () =>
    runAdvanced(
      config,
      paths,
      db,
      new ArchiveMonitor(db, dir, 'advanced'),
      store as unknown as HighlightStorageService,
      twitch as unknown as TwitchService,
      { failed: [], succeeded: 0 } as unknown as HighlightWorkerSummary,
    );
  try {
    observeArchives(db, [fake], undefined, 0);
    expect((await execute()).waiting).toBe('disabled');
    setControl(db, 'advanced', '1');
    expect(advancedEnabled(db, config)).toBe(true);
    expect((await execute()).waiting).toBe('basic_pending');
    indexPublished(db, example);
    const state = () =>
      db
        .prepare(
          'SELECT advanced,advancedAttempts,advancedRetryAt,advancedError,advancedMetrics FROM archives',
        )
        .get();
    const changed = {
      ...example,
      analysis: { ...(example.analysis as object), baseId: 'f'.repeat(64) },
    };

    const input = join(dir, 'cache-v2', '285');
    mkdirSync(join(input, 'result'), { recursive: true });
    writeFileSync(join(input, 'audio.receipt.json'), '{}');
    const run = jest
      .spyOn(pipeline, 'runPipeline')
      .mockRejectedValueOnce(new Error('pipeline failed'))
      .mockImplementation((_config, _paths, _action, args = []) => {
        const result = join(input, 'result', 'enhancement.json');
        const runId = args[args.indexOf('--run-id') + 1];
        writeFileSync(result, JSON.stringify({ ...extra, runId }));
        utimesSync(result, 1, 1);
        return Promise.resolve();
      });
    store.getAnalysis.mockResolvedValueOnce(changed);
    expect((await execute()).waiting).toBe('publication_changed');
    expect(needsCatalog(db, '285')).toBe(true);
    expect(state()).toMatchObject({ advancedAttempts: 0, advanced: 'pending' });
    expect(run).not.toHaveBeenCalled();
    indexPublished(db, example);
    expect((await execute()).failed).toHaveLength(1);
    expect(getSupplement(db, example)).toBeNull();
    expect(
      db.prepare('SELECT advanced,advancedAttempts FROM archives').get(),
    ).toMatchObject({ advanced: 'failed', advancedAttempts: 1 });
    await execute();
    expect(run).toHaveBeenCalledTimes(1);
    db.exec('UPDATE archives SET advancedRetryAt=0');
    run.mockRejectedValueOnce(new pipeline.PipelineFailure('advanced', 31));
    expect((await execute()).waiting).toBe('cache_busy');
    expect(
      db.prepare('SELECT advanced,advancedAttempts FROM archives').get(),
    ).toMatchObject({ advanced: 'pending', advancedAttempts: 1 });
    twitch.confirmArchive.mockImplementationOnce(() => {
      setControl(db, 'paused', '1');
      return Promise.resolve(true);
    });
    expect((await execute()).waiting).toBe('paused');
    expect(
      db.prepare('SELECT advanced,advancedAttempts FROM archives').get(),
    ).toMatchObject({ advanced: 'pending', advancedAttempts: 1 });
    expect(getSupplement(db, example)).toBeNull();
    setControl(db, 'paused', '0');
    // A previous attempt's valid supplement must not be accepted on retry,
    // even if its mtime is in the future and the base hasn't changed.
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(input, 'result', 'enhancement.json'), future, future);
    run.mockResolvedValueOnce(undefined);
    expect((await execute()).failed).toHaveLength(1);
    expect(getSupplement(db, example)).toBeNull();
    db.exec('UPDATE archives SET advancedRetryAt=0');
    // Another copy of the worker or a manual upload replaced a same-length
    // publication between reading it and finishing speech recognition.
    store.getAnalysis
      .mockResolvedValueOnce(example)
      .mockResolvedValueOnce(changed);
    expect((await execute()).waiting).toBe('publication_changed');
    expect(getSupplement(db, example)).toBeNull();
    expect(needsCatalog(db, '285')).toBe(true);
    const calls = run.mock.calls.length;
    expect((await execute()).succeeded).toBe(0);
    expect(run).toHaveBeenCalledTimes(calls);
    indexPublished(db, changed);
    expect(readCatalog(db, '285')?.analysis).toMatchObject({
      baseId: 'f'.repeat(64),
    });
    expect(state()).toMatchObject({
      advanced: null,
      advancedAttempts: 0,
      advancedRetryAt: 0,
      advancedMetrics: null,
      advancedError: null,
    });
    store.getAnalysis.mockResolvedValueOnce(changed);
    run.mockRejectedValueOnce(new pipeline.PipelineFailure('advanced', 32));
    expect((await execute()).waiting).toBe('stale_base');
    expect(state()).toMatchObject({
      advanced: 'skipped',
      advancedAttempts: 0,
      advancedError: 'stale_base',
    });
    indexPublished(db, example);
    expect((await execute()).succeeded).toBe(1);
    expect(getSupplement(db, example)).not.toHaveProperty('runId');
    expect(run.mock.calls[1][3]).toContain('--offline');
    expect(store.putAnalysisJson).not.toHaveBeenCalled();
    expect(getSupplement(db, example)?.segments).toEqual([segment]);
    expect(
      getSupplement(db, { ...example, analysis: { baseId: 'f'.repeat(64) } }),
    ).toBeNull();
    expect(run.mock.calls.at(-1)?.[3]).toEqual(
      expect.arrayContaining(['--expected-base-id', baseId]),
    );
    expect(state()).toMatchObject({ advanced: 'complete' });
    const callsBeforeRepair = run.mock.calls.length;
    const beforeRepair = state()?.advancedMetrics;
    expect(beforeRepair).toEqual(expect.any(String));
    db.exec('UPDATE archives SET advanced=NULL,advancedMetrics=NULL');
    expect((await execute()).succeeded).toBe(0);
    expect(run).toHaveBeenCalledTimes(callsBeforeRepair);
    expect(state()).toMatchObject({
      advanced: 'complete',
      advancedMetrics: beforeRepair,
    });
    db.exec("UPDATE archives SET advanced='pending',advancedAttempts=0");
    expect((await execute()).succeeded).toBe(1);
    expect(run).toHaveBeenCalledTimes(callsBeforeRepair + 1);
    indexPublished(db, changed);
    expect(state()).toMatchObject({
      advanced: null,
      advancedAttempts: 0,
      advancedRetryAt: 0,
      advancedMetrics: null,
      advancedError: null,
    });
    expect(getSupplement(db, changed)).toBeNull();
    db.exec(
      "UPDATE archives SET advanced='blocked',advancedAttempts=3,advancedError='failed',advancedRetryAt=123",
    );
    indexPublished(db, example);
    expect(state()).toMatchObject({
      advanced: 'complete',
      advancedAttempts: 0,
      advancedRetryAt: 0,
      advancedError: null,
    });
    const lib = new ArchiveLibrary(
      new ConfigService({ HIGHLIGHT_WORKER_TEMP_DIR: dir }),
    );
    jest.spyOn(lib, 'db', 'get').mockReturnValue(db);
    expect(lib.status('285').advanced).toBe('complete');
    db.exec("UPDATE enhancements SET payload='broken'");
    expect(getSupplement(db, example)).toBeNull();
    expect(lib.status('285').advanced).toBe('unavailable');
    expect(lib.effective(example).status.advanced).toBe('unavailable');
    expect(lib.effective(example).moments).toEqual(example.momentCandidates);
  } finally {
    db.close();
  }
});
