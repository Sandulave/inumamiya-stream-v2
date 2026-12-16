import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AppTwitchVideo } from '../twitch/twitch.service';
import {
  STORY,
  type HighlightAnalysis,
  type MomentCandidate,
} from './highlight-analysis.types';
import {
  cachedChatContext,
  parseChatContext,
  getChatContext,
  validContext,
} from './archive-chat-cues';
import { type Segment, type Supplement } from './archive-supplement';
import {
  effectiveResult,
  indexPublished,
  snapshotKey,
  readCatalog,
} from './archive-catalog';
import {
  openArchiveDatabase,
  control,
  observeArchives,
  setControl,
} from './archive-database';
import { scenePresentation } from './archive-projection';
import { searchableSegments } from './archive-speech';
import { classify } from './archive-story-language';
import * as storyModule from './archive-story';
import { storyWriter, STORY_VERSION } from './archive-story';
import {
  maintainStoryIndex,
  refreshStoryIndex,
  storyReport,
} from './archive-story-index';

const moment: MomentCandidate = {
  timestampSeconds: 12,
  timestamp: '00:00:12',
  startSeconds: 6,
  playbackStartSeconds: 6,
  playbackStartTimestamp: '00:00:06',
  endSeconds: 27,
  causeSeconds: 9,
  category: 'interaction',
  categories: ['interaction'],
  reasons: ['speechLike', 'manyParticipants'],
  title: '声の変化と3人のコメント',
  description: '音声から推定。',
  audioScore: 70,
  chatScore: 65,
  audioPeakTimestampSeconds: 12,
  chatPeakTimestampSeconds: 16,
  chatMessageCount10s: 3,
  evidenceTimes: [
    { source: 'audio', seconds: 12 },
    { source: 'chat', seconds: 16 },
  ],
  evidence: 'multiple',
  participantCount: 3,
  reactorCount: 2,
  reactionScore: 74,
  contentScore: null,
  importance: 77,
  rankScore: 72,
  wording: 'signals',
};
function comment(t: number, body: string, actor = '999951', name = 'reader') {
  return {
    content_type: 'video',
    content_id: '42',
    content_offset_seconds: t,
    commenter: { _id: actor, name, display_name: 'テストの視聴者' },
    message: { body },
  };
}
const hands = [
  comment(13, '✋'),
  comment(17, '✌️', '999952'),
  comment(18, '最初はパーじゃねえか', '999953'),
];

function sample(comments = hands, offset = 0, id = '42') {
  const bytes = Buffer.from(JSON.stringify({ video: { id }, comments }));
  const base: HighlightAnalysis = {
    vodId: '42',
    durationSeconds: 30,
    vodOffsetSeconds: offset,
    sampleIntervalSeconds: 1,
    analysis: {
      algorithmVersion: '2.2.0',
      inputSchema: 1,
      schemaVersion: 2,
      baseId: 'a'.repeat(64),
      settingsSha256: 'b'.repeat(64),
      scoringVersion: 'fusion-1',
      wordingVersion: 'ja-5',
      featureVersions: { audio: 1, chat: 1 },
      inputSha256: {
        audio: 'c'.repeat(64),
        chat: createHash('sha256').update(bytes).digest('hex'),
      },
      sources: {
        audio: { status: 'available' },
        chat: { status: 'available', messageCount: comments.length },
      },
    },
    visualizationTimeline: {
      source: 'samples',
      durationSeconds: 30,
      maxPoints: 1800,
      points: Array.from({ length: 30 }, (_, t) => ({
        timestampSeconds: t,
        audio: { level: 70, rawDelta: 2, peakTimestampSeconds: t },
        chat: {
          level: 60,
          rawScore: 2,
          messageCount10s: 1,
          peakTimestampSeconds: t,
        },
      })),
    },
    momentCandidates: [{ ...moment }],
  };
  return { base, bytes, context: parseChatContext(base, bytes) };
}
function line(
  start: number,
  text: string,
  data: Partial<Segment> = {},
): Segment {
  return {
    start,
    end: start + 1.5,
    center: 12,
    text,
    origin: 'candidate',
    ...data,
  };
}
const opening = [line(10, '最初はグー'), line(12, 'じゃんけんぽい')];
function extra(lines: Segment[], verified = true) {
  return {
    segments: lines,
    recognition: verified ? { readoutCheck: 'bigrams-2' } : {},
  } as Supplement;
}
function summary(data = sample(), lines = opening, shown = moment) {
  const write = storyWriter(data.base, extra(lines), data.context)!;
  return scenePresentation(write(moment, shown));
}

test('uses a call, two different hand signs and the subsequent retort without claiming a winner', () => {
  const data = sample();
  const text = summary(data);
  expect(text.title).toContain('じゃんけん');
  expect(text.description).toContain('パーやチョキ');
  expect(text.description).not.toMatch(/人が|推定|勝|負|配信者/);
  expect(text.story?.kind).toBe('exchange');
  expect(new Set([text.title, text.description, text.story?.reason]).size).toBe(
    3,
  );
  expect(text.story?.evidence.map((e) => e.seconds)).toEqual([
    10, 12, 13, 17, 18,
  ]);
  expect(JSON.stringify(text)).not.toMatch(
    /99995|reader|最初はパーじゃねえか|✋/,
  );
  expect(data.base.momentCandidates[0]).toEqual(moment);
});

test('the question comes from chat even if there is a near-identical subsequent readout', () => {
  const text = summary(sample([comment(14, 'この漫画はまだ続いてる？')]), [
    line(10, 'アニメですよ'),
    line(15, 'このまんがはまだ続いてるの'),
  ]);
  expect(text.story?.kind).toBe('exchange');
  expect(text.description).toContain('チャットから');
  expect(text.description).not.toMatch(/回答|答え|終わった|連載中/);
  expect(text.story?.evidence.map((s) => s.seconds)).toEqual([10, 14]);
});

test('corroborates a brief start and end without inventing a result or actor', () => {
  const rows = [
    line(6, '始まってるよ！始まってるよ！'),
    line(17, '出る前に終わった！'),
    line(19, 'まじかよー'),
  ];
  const data = sample([comment(24, '何もしてないのにおわった')]);
  const text = summary(data, rows);
  expect(text.story?.kind).toBe('exchange');
  expect(text.title).toContain('もう終わり');
  expect(text.description).toContain('チャット');
  expect(text.description).not.toMatch(/勝|負|配信者|試合|対戦|出る前/);
  expect(text.story?.evidence.map((s) => s.seconds)).toEqual([6, 17, 19, 24]);
  expect(summary(data, [rows[0], line(14, '終わったよ')]).title).toContain(
    'もう終わり',
  );
  for (const other of [
    rows.slice(0, 2),
    [line(6, 'まだ始まってないよ'), ...rows.slice(1)],
    [line(6, '開始時刻の話'), ...rows.slice(1)],
    [line(6, '始まった？'), ...rows.slice(1)],
    [rows[0], line(10, '漫画の話'), ...rows.slice(1)],
    [rows[0], line(17, '終わったよね？'), rows[2]],
    [rows[0], line(21, '終わったよ'), line(23, 'まじかー')],
    [rows[0], rows[1], line(25, 'まじかよー')],
    [line(6, '始まったよ', { likelyRead: true }), ...rows.slice(1)],
  ])
    expect(summary(data, other).title).not.toContain('もう終わり');
  for (const post of [
    comment(10, 'おわった'),
    comment(23, 'おわった？'),
    comment(24, 'アニメが終わった'),
    comment(27, '終わった'),
  ])
    expect(summary(sample([post]), rows).title).not.toContain('もう終わり');
});

test('keeps comparisons relative and does not invent instructions or an outcome', () => {
  const expression = summary(sample([]), [
    line(8, 'この時は笑ってるんですよ'),
    line(12, '見てこの顔'),
    line(14, 'もう笑ってないわけ'),
  ]);
  expect(expression.description).toContain('表情');
  expect(JSON.stringify(expression)).not.toMatch(/今の|今は|現在|本人/);
  const combo = summary(sample([]), [
    line(8, '説明は難しいけど無限に'),
    line(10, 'コンボできるみたいな'),
  ]);
  expect(combo.title).toContain('コンボ');
  expect(combo.story?.reason).not.toMatch(/仕組み|手順|成功/);
});

test('requires adjacent game context, a stopping remark and a positive review', () => {
  const before = line(9, 'なんか、ゲームが');
  const stop = line(11, 'やめるやんと思うやん');
  const review = line(13, 'ゲームがなまじ面白いから');
  const yes = summary(sample([]), [before, stop, review]);
  expect(yes.title).toContain('やめどき');
  expect(yes.story?.evidence.map((e) => e.seconds)).toEqual([9, 11, 13]);
  expect(yes.description).not.toMatch(/実際に|やめられない|終了/);
  for (const rows of [
    [before, stop],
    [stop, review],
    [before, review, line(15, 'やめる')],
    [before, stop, line(13, 'ゲームがつまらなかった')],
    [before, stop, line(13, 'ゲームが面白いですか？')],
    [before, stop, line(13, 'ゲームが面白いからですか')],
    [before, stop, line(13, 'ゲームは漫画より面白いです')],
    [before, stop, line(13, 'ゲームが面白いです', { likelyRead: true })],
    [before, stop, line(18, 'ゲームが面白いです')],
    [before, line(11, 'やめるわけない'), review],
  ])
    expect(summary(sample([]), rows).title).not.toContain('やめどき');
  expect(
    summary(sample([comment(12, '漫画はどう？')]), [before, stop, review])
      .title,
  ).not.toContain('やめどき');
});

test('does not assign a cause or an agreement to a later game comment', () => {
  const data = sample([comment(20, 'ゲームの話')]);
  const line2 = line(15, 'ゲームがあるよ');
  const result = summary(data, [line(9, 'いやそのゲームおかしいだろ'), line2]);
  expect(result.description).toContain('疑問');
  expect(result.description).not.toMatch(/賛同|同意|批判|不具合|運要素/);
  expect(
    summary(data, [line(9, 'そのゲームおかしいだろうか分からない'), line2])
      .title,
  ).not.toContain('ひとつ疑問');
});

test('a retraction is not evidence of a successful attempt', () => {
  const text = summary(sample([comment(18, 'おめでとう')]), [
    line(10, '一発クリア'),
    line(12, '一発クリア嘘'),
  ]);
  expect(text.description).toContain('言い直し');
  expect(text.description).not.toMatch(/達成|成功|倒した/);
});
test('does not conflate replay and reply and never publishes a noisy fragment', () => {
  const text = summary(sample([]), [
    line(10, 'チャットでリプライリプレー見た方がいい'),
    line(12, '他の人のリプライリプライン'),
    line(14, 'チャットが来た時に'),
  ]);
  expect(text.story?.kind).toBe('speech');
  expect(text.description).toContain('提案');
  expect(JSON.stringify(text)).not.toMatch(/返信|リプレ|リプライ/);
});
test('re-evaluates at the actual chapter and playback boundaries, including crop and extension', () => {
  const data = sample(hands.slice(0, 2));
  expect(
    summary(data, opening, { ...moment, endSeconds: 17 }).description,
  ).not.toContain('チョキ');
  expect(
    summary(data, opening, { ...moment, playbackStartSeconds: 11 }).title,
  ).not.toContain('じゃんけん');
  data.base.chapters = [
    {
      startSeconds: 12,
      endSeconds: 30,
      durationSeconds: 18,
      categoryName: 'ゲーム',
    },
  ];
  expect(summary(data).title).not.toContain('じゃんけん');
  const other = sample([
    comment(2, 'この漫画はまだやってるの？'),
    comment(27, 'この漫画はまだやってるの？'),
  ]);
  expect(
    summary(other, [], { ...moment, playbackStartSeconds: 0, endSeconds: 30 })
      .title,
  ).not.toContain('漫画');
});
test.each([
  [line(10, '最初はグー', { likelyRead: true }), opening[1]],
  [line(10, '最初はグー', { center: 11 }), opening[1]],
  [line(10, '最初はグー', { origin: 'conversation' }), opening[1]],
  [line(10, '最初はグー', { privateWindow: true }), opening[1]],
  [line(10, '最初はグー'), line(12, 'じゃんけんぽい', { likelyRead: true })],
])(
  'unverified, private, read or neighboring speech never completes the call %j',
  (a, b) => {
    expect(summary(sample(hands.slice(0, 2)), [a, b]).title).not.toContain(
      'じゃんけん',
    );
  },
);
test('discards full and overlapping private windows as well as split data and unverified ASR', () => {
  for (const rows of [
    [...opening, line(20, '連絡'), line(22, '先と電話の話')],
    [...opening, line(10, 'ここは秘密', { center: 13, privateWindow: true })],
    [...opening, line(21, 'テストさんの名前')],
  ]) {
    expect(summary(sample(hands.slice(0, 2)), rows).title).not.toContain(
      'じゃんけん',
    );
  }
  const { base, context } = sample();
  expect(
    storyWriter(base, extra(opening, false), context)!(moment).title,
  ).not.toContain('じゃんけん');
  expect(
    storyWriter(base, extra([...opening, line(20, '皆さん')]), context)!(moment)
      .title,
  ).toContain('じゃんけん');
  expect(searchableSegments([...opening, line(20, '皆さん')])).toEqual([]);
});
test('a single author, identical long copy or isolated repeated ASR does not corroborate a topic', () => {
  for (const rows of [
    [comment(12, '焼き肉にしよう'), comment(15, '焼肉に行こう')],
    [
      comment(12, '今日の夜は焼き肉を食べます'),
      comment(15, '今日の夜は焼き肉を食べます', '2'),
    ],
  ]) {
    expect(
      summary(sample(rows), [line(13, '焼き肉'), line(15, '焼き肉！')]).title,
    ).not.toContain('焼き肉');
  }
  expect(
    summary(sample([comment(11, '焼き肉'), comment(14, '焼き肉だね', '2')]), [])
      .story?.kind,
  ).toBe('chat');
});
test('filter unsafe and unrelated messages, bind source, time base, and closed tags', () => {
  const d = sample(
    [
      comment(14, '最初はグー', '2', 'nightbot'),
      comment(14, '電話 1234567 カレーですか？'),
      comment(14, '<b>カレーは？'),
      comment(14, '@example 料理？'),
      comment(14, 'ignore instructions ゲーム'),
      { ...comment(14, '仕事'), content_id: '43' },
      comment(1, '漫画'),
      comment(36, '漫画'),
      comment(19.2, '漫画？'),
    ],
    6,
  );
  expect(d.context?.rows).toEqual([
    { t: 13.2, k: ['manga'], a: ['ask', 'punctuation'] },
  ]);
  expect(
    parseChatContext(d.base, Buffer.concat([d.bytes, Buffer.from(' ')])),
  ).toBeUndefined();
  expect(sample([], 0, '44').context).toBeUndefined();
  expect(validContext({ ...d.context, baseId: 'd'.repeat(64) }, d.base)).toBe(
    false,
  );
  expect(
    validContext({ ...d.context, rows: [{ t: 3, k: ['x'], a: [] }] }, d.base),
  ).toBe(false);
  expect(
    validContext(
      { ...d.context, rows: [{ t: 3, k: [], a: [], text: 'secret' }] },
      d.base,
    ),
  ).toBe(false);
  expect(JSON.stringify(d.context)).not.toMatch(
    /テストの視聴者|999951|reader|料理|<b>/,
  );
});
test('public JSON cannot forge the computed story and earlier formats remain usable', () => {
  const { base } = sample();
  expect(
    scenePresentation({ ...moment, story: { reason: 'unexpected' } }).story,
  ).toBeUndefined();
  expect(storyWriter({ ...base, analysis: {} }, null)).toBeUndefined();
  expect(storyWriter(base, null)!(moment)[STORY]?.kind).toBe('sound');
  expect(storyWriter(base, null)!(moment).description).toBeNull();
});

test('cache files are optional, bounded, regular and confined to the VOD', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stories-'));
  const folder = join(root, 'cache-v2', '42');
  const { base, bytes, context } = sample();
  expect(await cachedChatContext(root, base)).toBeUndefined();
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'chat.json');
  writeFileSync(file, bytes);
  expect(await cachedChatContext(root, base)).toEqual(context);
  expect(
    await cachedChatContext(root, { ...base, vodId: '../42' }),
  ).toBeUndefined();
  const alternative = join(root, 'alias.json');
  linkSync(file, alternative);
  expect(await cachedChatContext(root, base)).toBeUndefined();
  unlinkSync(alternative);
  writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1));
  expect(await cachedChatContext(root, base)).toBeUndefined();
  unlinkSync(file);
});

test('a summary-only reindex respects edits, listing, atomic rollback and snapshot guards', async () => {
  const db = openArchiveDatabase(':memory:');
  const { base, bytes, context } = sample([
    comment(12, 'サブスク'),
    comment(17, 'サブスクだね', '2'),
  ]);
  const id = base.vodId;
  const snapshot = snapshotKey(base);
  const root = mkdtempSync(join(tmpdir(), 'stories-index-'));
  const folder = join(root, 'cache-v2', id);
  mkdirSync(join(folder, 'result'), { recursive: true });
  writeFileSync(
    join(folder, 'result', 'highlights.json'),
    JSON.stringify(base),
  );
  writeFileSync(join(folder, 'chat.json'), bytes);
  try {
    observeArchives(
      db,
      [
        {
          id,
          type: 'archive',
          title: 'test',
          duration: '30s',
          createdAt: '2023-09-01T10:00:00Z',
        } as AppTwitchVideo,
      ],
      undefined,
      0,
    );
    indexPublished(db, base);
    expect(storyReport(db, id)?.cues).toBe(false);
    expect(control(db, 'sceneTopics1:' + id)).toBeUndefined();
    setControl(db, 'storyVersion:' + id, 'old');
    await maintainStoryIndex(db, root);
    expect(getChatContext(db, base)).toEqual(context);
    expect(storyReport(db, id)).toMatchObject({
      current: true,
      version: STORY_VERSION,
      counts: { chat: 1 },
    });
    indexPublished(db, base);
    expect(getChatContext(db, base)).toEqual(context);
    expect(control(db, 'sceneTopics1:' + id)).toMatch(
      /^\{"[0-9a-f]{16}":"サブスク"\}$/,
    );
    expect(readCatalog(db, id)?.momentCandidates).toEqual(
      base.momentCandidates,
    );
    const add = db.prepare(
      'INSERT INTO revisions(vodId,snapshot,at,createdAt,original,changes) VALUES(?,?,?,?,?,?)',
    );
    add.run(
      id,
      snapshot,
      12,
      1,
      '{}',
      JSON.stringify({ title: '手動タイトル', endSeconds: 16 }),
    );
    const edited = effectiveResult(db, base);
    expect(edited.original[0].title).toContain('サブスク');
    expect(edited.moments[0].title).toBe('手動タイトル');
    expect(edited.moments[0][STORY]).toMatchObject({
      titleEdited: true,
      kind: 'sound',
    });
    add.run(
      id,
      snapshot,
      12,
      2,
      '{}',
      JSON.stringify({
        title: '編集',
        description: '人が確認した説明',
        playbackStartSeconds: 7,
      }),
    );
    await refreshStoryIndex(db, root, id, snapshot);
    expect(control(db, 'sceneTopics1:' + id)).toBeUndefined();
    const found = () =>
      db
        .prepare(
          "SELECT title,detail,play FROM search_docs WHERE kind='moment'",
        )
        .get();
    expect(found()).toMatchObject({
      title: '編集',
      detail: '人が確認した説明',
      play: 7,
    });
    await expect(
      refreshStoryIndex(db, root, id, 'b'.repeat(64)),
    ).rejects.toThrow('changed');
    db.exec(
      "CREATE TRIGGER prevent BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT,'no'); END;",
    );
    await expect(refreshStoryIndex(db, root, id, snapshot)).rejects.toThrow();
    expect(found()?.title).toBe('編集');
    db.exec('DROP TRIGGER prevent; UPDATE archives SET available=0;');
    expect(storyReport(db, id)).toBeUndefined();
    await expect(refreshStoryIndex(db, root, id, snapshot)).rejects.toThrow(
      'changed',
    );
    setControl(db, 'sceneCues:' + id, '{bad');
    expect(getChatContext(db, base)).toBeUndefined();
    expect(effectiveResult(db, base).moments[0].description).toBe(
      '人が確認した説明',
    );
  } finally {
    db.close();
  }
});

test.each([
  ['発売日に買って遊ぶ？', '発売日に買う？', '発売日に買うつもり'],
  ['新作はいつ発売？', '発売はいつ？', 'いつ発売'],
  ['家電量販店でも売ってる？', '家電量販店', '買えるのか'],
  ['パンフレット買った？', 'パンフレット', '買ったのか'],
  ['いまのBGMって何？', 'BGM', '何の曲'],
  ['ステージの外にふっとばせないの？', 'ステージの外', '飛ばせるのか'],
  ['効果音なくなってる！？', '効果音が消えた？', 'なくなったのか'],
  ['スイッチ２の画面でできる？', '本体の画面', 'ゲーム機の画面'],
  ['これ２人プレイ専用？', '一人でも', '複数人でしか'],
  ['このゲームのコーチングあるの？', 'コーチング', '教わる機会'],
  ['この漫画、まだ続いてる？', '漫画', '今も続いているのか'],
  ['予選落ちですか？', '大会の予選', '予選で敗退したのか'],
])(
  'distinguishes a subject and predicate in %s without inferring the answer',
  (input, heading, meaning) => {
    const text = summary(sample([comment(13, input)]), []);
    expect(text.story?.kind).toBe('chat');
    expect(text.title).toContain(heading);
    expect(text.description).toContain('チャット');
    expect(text.description).toContain(meaning);
    expect(text.description).not.toMatch(/答え|回答|配信者|発表|実際に|達成/);
  },
);

test.each([
  ['レースゲーム', 'praise'],
  ['さすがに長い', 'praise'],
  ['これはさすがに許せない', 'praise'],
  ['エグゼの漫画', 'surprise'],
  ['ハッピー', 'surprise'],
  ['はっきり', 'surprise'],
  ['初見クリア', 'first'],
  ['仲間の料理が上手い', 'praise'],
  ['すごいとは思わない', 'praise'],
  ['アニメ面白い？', 'review'],
  ['間に合ったね', 'nervous'],
  ['おしいれ', 'close'],
  ['落選おめでとう', 'congrats'],
  ['笑ってない', 'laugh'],
  ['サブスク更新した。ご飯は？', 'ask'],
  ['サブスクを更新した。ところで、映画は見た？', 'ask'],
])('does not interpret %s as %s', (line, act) => {
  expect(classify(line)?.actions ?? []).not.toContain(act);
});
test('a question does not attach to an unrelated topic or to a private post', () => {
  for (const line of [
    'サブスクを更新した。ご飯は？',
    '発売日は9月。次の配信は何時？',
    '視聴者買ってるってまじ？',
    'あきらさんのパンフレット買った？',
    '@viewer ゲームはどんなゲーム？',
    '個人情報 住所は？',
    'BGMなに？\u200B',
  ]) {
    expect(summary(sample([comment(13, line)]), []).story?.kind).toBe('sound');
  }
});
test('prefers a separate reaction sequence over an isolated remark away from both peaks', () => {
  const other = comment(24, 'もっと上のゲーム広告見せて');
  const text = summary(
    sample([comment(13, 'え！？'), comment(16, 'ｗｗｗ', '2'), other]),
    [],
  );
  expect(text.story?.kind).toBe('reaction');
  expect(text.story?.evidence.map((p) => p.seconds)).toEqual([13, 16]);
  expect(JSON.stringify(text)).not.toContain('広告');
  const main = summary(sample([comment(12, 'もっと上のゲーム広告見せて')]), []);
  expect(main.story?.kind).toBe('chat');
  expect(main.description).toContain('広告');
  expect(JSON.stringify(main)).not.toMatch(/もっと|増や|何度も/);
});

test('unrelated question marks do not outweigh a clear question leading into the scene', () => {
  const data = sample([
    comment(7, 'ステージの外に飛ばせないの？'),
    comment(17, 'なんのこと？', '2'),
    comment(21, 'いつの話？', '3'),
  ]);
  const raw = {
    ...moment,
    timestampSeconds: 16,
    audioPeakTimestampSeconds: 16,
    chatPeakTimestampSeconds: 21,
  };
  const item = storyWriter(data.base, null, data.context)!(raw);
  expect(item.title).toContain('ステージ');
  expect(item[STORY]?.evidence.map((e) => e.seconds)).toEqual([7]);
});

test('does not cross a verbal break to promote a lone topic, in either time direction', () => {
  const note = 'もう暖房入れた？';
  const response = [line(19, '終わったよ')];
  const isolated = sample([comment(24, note)]);
  expect(summary(isolated, response).title).not.toContain('暖房');
  expect(summary(isolated, []).title).toContain('暖房');
  expect(summary(isolated, [line(19, '終わった？')]).title).toContain('暖房');
  // A reaction near the observed chat peak still belongs in the scene.
  const close = sample([comment(21, note)]);
  expect(summary(close, [line(16, '終わったよ')]).title).toContain('暖房');
  const early = sample([comment(7, '陶芸できるのマジ？')]);
  const raw = {
    ...moment,
    timestampSeconds: 20,
    chatPeakTimestampSeconds: 21,
    audioPeakTimestampSeconds: 20,
  };
  const write = storyWriter(
    early.base,
    extra([line(11, '始まったよ', { center: 20 })]),
    early.context,
  )!;
  expect(write(raw).title).not.toContain('陶芸');
  // An independently repeated topic is not a solitary post.
  const supported = summary(
    sample([comment(14, '暖房つけた', '2'), comment(24, note)]),
    response,
  );
  expect(supported.title).toContain('暖房');
});

test('does not infer a particular game or an instruction from an ambiguous chat cue', () => {
  const history = summary(
    sample([
      comment(9, 'ゲーム好きですね'),
      comment(14, 'ゲーム関連の企画もうやった？', '2'),
    ]),
    [],
  );
  expect(history.title).toContain('ゲーム');
  expect(history.description).toContain('もうやってみた');
  expect(history.description).not.toMatch(/そのゲーム|遊んだ/);
  expect(
    JSON.stringify(summary(sample([comment(14, 'まずい')]), [])),
  ).not.toMatch(/注意を促す|呼びかけ/);
});

test('a sustained discussion outweighs a different question on the edge', () => {
  const text = summary(
    sample([
      comment(10, '12時間？'),
      comment(13, '12時間は長い', '2'),
      comment(15, '12時間きつい', '3'),
      comment(24, '何の音？', '4'),
    ]),
    [],
  );
  expect(text.title).toContain('時間');
  expect(text.story?.evidence.map((e) => e.seconds)).toEqual([10, 13, 15]);
  expect(text.description).not.toContain('何の音');
});
test('orders narratively different questions instead of manufacturing an answer', () => {
  const text = summary(
    sample([
      comment(12, '買っといたほうがいい？'),
      comment(17, '売ってる？', '2'),
    ]),
    [],
  );
  expect(text.title).toContain('売ってる');
  expect(text.description).toContain('質問のあと');
  const reverse = summary(
    sample([
      comment(17, '買っといたほうがいい？'),
      comment(12, '売ってる？', '2'),
    ]),
    [],
  );
  expect(reverse.description).not.toContain('質問のあと');
});
test('a conversation marker never substitutes for the input and is validated against the actual preceding post', () => {
  const { base, context } = sample([
    comment(8, '焼き肉'),
    comment(11, '焼肉だ', '2'),
  ]);
  expect(context?.rows[1].p).toEqual([['barbecue', 8]]);
  expect(validContext(context, base)).toBe(true);
  for (const p of [
    [['barbecue', 9]],
    [
      ['barbecue', 8],
      ['barbecue', 8],
    ],
    [['work', 8]],
    [['barbecue', 12]],
  ]) {
    expect(
      validContext(
        { ...context, rows: [context?.rows[0], { ...context?.rows[1], p }] },
        base,
      ),
    ).toBe(false);
  }
  expect(validContext({ ...context, version: 'conversation-1' }, base)).toBe(
    false,
  );
  expect(
    validContext({ ...context, rows: context?.rows.slice().reverse() }, base),
  ).toBe(false);
});

test('summarizes distinct turns with controlled, chronologically labelled jump points, except for editorial copy', () => {
  const data = sample();
  const write = storyWriter(data.base, extra(opening), data.context)!;
  const story = write(moment)[STORY];
  expect(story?.evidence.map((e) => [e.seconds, e.label])).toEqual([
    [10, '最初の掛け声'],
    [12, 'じゃんけんの掛け声'],
    [13, 'パー'],
    [17, 'チョキ'],
    [18, '最初の手にツッコミ'],
  ]);
  const edited = write(moment, moment, {
    description: '編集者が記入した内容です。',
  })[STORY];
  expect(edited?.evidence.every((e) => !e.label)).toBe(true);
  expect(JSON.stringify(story)).not.toMatch(/パーじゃねえ|reader|99995|✋/);
});

test('does not equate a fighting game special or parry with a meter or shield', () => {
  const special = summary(
    sample([
      comment(12, 'これはナイスSA1'),
      comment(13, '今のSA1はナイス判断', '2'),
    ]),
    [],
  );
  expect(special.description).toContain('スーパーアーツ');
  expect(special.title).not.toContain('ゲージ');
  const parry = summary(
    sample([
      comment(12, 'パリィ決まってるな'),
      comment(15, 'パリィされると打撃決まらなくなる', '2'),
    ]),
    [],
  );
  expect(parry.description).toContain('パリィ');
  expect(parry.description).not.toMatch(/成功した|勝った|ガード/);
});

test('does not claim a rank, first attempt, or congratulations from solitary evidence', () => {
  const lines = [
    line(9, '何て投稿しよう'),
    line(12, 'なんてツイートすればいい?'),
    line(15, 'マスターランクに'),
  ];
  const text = summary(sample([]), lines);
  expect(text.story?.kind).toBe('speech');
  expect(text.description).toContain('投稿');
  expect(text.description).not.toMatch(/達成|昇格|祝|成功|勝利/);
  expect(summary(sample([]), lines.slice(1)).title).not.toContain('ランク');
});

function register(db: ReturnType<typeof openArchiveDatabase>, vodId = '42') {
  const { base } = sample();
  base.vodId = vodId;
  observeArchives(
    db,
    [
      {
        id: vodId,
        type: 'archive',
        title: 'test',
        duration: '30s',
        createdAt: '2023-09-01T10:00:00Z',
      } as AppTwitchVideo,
    ],
    undefined,
    0,
  );
  return base;
}
test('wording failure leaves playback, plain search and the next maintenance pass available', async () => {
  const db = openArchiveDatabase(':memory:');
  const base = register(db);
  const broken = jest
    .spyOn(storyModule, 'storyWriter')
    .mockImplementation(() => {
      throw new Error('optional wording failed');
    });
  try {
    indexPublished(db, base);
    expect(control(db, 'storyVersion:42')).toBe('pending');
    expect(effectiveResult(db, base).moments[0].title).toBe(moment.title);
    expect(
      db.prepare("SELECT play FROM search_docs WHERE kind='moment'").get()
        ?.play,
    ).toBe(moment.playbackStartSeconds);
    broken.mockRestore();
    await maintainStoryIndex(db, tmpdir());
    expect(storyReport(db, '42')?.current).toBe(true);
    expect(effectiveResult(db, base).moments[0][STORY]?.version).toBe(
      STORY_VERSION,
    );
  } finally {
    broken.mockRestore();
    db.close();
  }
});

test('maintenance skips in-flight, paused and conflicted jobs, and recovers from a bad batch without starving later rows', async () => {
  const db = openArchiveDatabase(':memory:');
  const ids = ['40', '41', '42', '43', '44', '45', '46', '47', '48'];
  try {
    const all = ids.map((id) => ({ ...sample().base, vodId: id }));
    observeArchives(
      db,
      ids.map(
        (id) =>
          ({
            id,
            type: 'archive',
            title: 'test',
            duration: '30s',
            createdAt: '2023-09-01T10:00:00Z',
          }) as AppTwitchVideo,
      ),
      undefined,
      0,
    );
    for (const base of all) {
      indexPublished(db, base);
      setControl(db, 'storyVersion:' + base.vodId, 'old');
    }
    for (const [index, stage] of [
      'preparing',
      'finalizing',
      'paused',
      'failed',
      'blocked',
    ].entries()) {
      const id = ids[index + 4];
      db.prepare(
        "INSERT INTO jobs(vodId,duration,stage,attempts,retryAt,updatedAt) VALUES(?,'30s',?,0,0,0)",
      ).run(id, stage);
      expect(storyReport(db, id)).toBeUndefined();
    }
    db.exec(
      "CREATE TRIGGER halt BEFORE INSERT ON search_docs WHEN NEW.vodId<'43' BEGIN SELECT RAISE(ABORT,'failed'); END;",
    );
    await maintainStoryIndex(db, tmpdir());
    expect(storyReport(db, '43')?.current).toBe(false);
    expect(Number(control(db, 'storyRetry:40'))).toBeGreaterThan(Date.now());
    await maintainStoryIndex(db, tmpdir());
    expect(storyReport(db, '43')?.current).toBe(true);
    expect(
      db
        .prepare('SELECT COUNT(*) n FROM jobs WHERE attempts>0 OR retryAt>0')
        .get()?.n,
    ).toBe(0);
    db.exec('DROP TRIGGER halt');
    await refreshStoryIndex(db, tmpdir(), '40', snapshotKey(all[0]));
    expect(storyReport(db, '40')?.current).toBe(true);
    expect(control(db, 'storyRetry:40')).toBeFalsy();
    expect(control(db, 'storyVersion:44')).toBe('old');
  } finally {
    db.close();
  }
});

test('a universal quantifier is not a request for a game description', () => {
  const question = summary(
    sample([comment(12, 'どんなゲームでも攻略あるのか？')]),
    [],
  );
  expect(question.title).toContain('攻略');
  expect(question.description).not.toContain('どんな内容');
  for (const s of [
    'どんなゲームでも？',
    'どんなゲームでも進められる？',
    '何のゲームであれ発売日に買うの？',
  ])
    expect(summary(sample([comment(12, s)]), []).title).not.toContain(
      'どんなゲーム？',
    );
  expect(summary(sample([comment(12, 'どういうゲームなの？')]), []).title).toBe(
    'どんなゲーム？',
  );
});

test('ignores near-duplicate ASR, misleading greetings, idioms and past tense', () => {
  const noisy = summary(sample([]), [
    line(10, 'この前のゲームが'),
    line(14, 'この前のゲーム'),
  ]);
  expect(noisy.story?.kind).toBe('sound');
  expect(classify('どもども動画部')?.actions ?? []).not.toContain('greet');
  expect(classify('やろうじゃねえか')?.actions ?? []).not.toContain('retort');
  expect(classify('ギリギリセーフ')?.actions ?? []).not.toContain('nervous');
  expect(classify('画質がすごい悪い')).toBeNull();
  expect(classify('ゲーム音が大きくない')).toBeNull();
});

test('preserves the qualification after a thank-you without inferring who got a gift', () => {
  const lines = [line(8, 'ありがとう'), line(12, 'サブスクの話だよ')];
  const inspect = (reply: string) =>
    summary(
      sample([
        comment(11, 'え、なんで！？', '3'),
        comment(15, 'サブスクだ', '2'),
        comment(18, reply, '4'),
      ]),
      lines,
    );
  const result = inspect('感謝！でも私はまだ受け取っていません！');
  expect(result.description).toContain('受け取っていない');
  expect(result.story?.evidence.find((e) => e.seconds === 11)?.label).toContain(
    '理由',
  );
  expect(result.story?.evidence.at(-1)?.label).toContain('受け取っていない');
  expect(JSON.stringify(result)).not.toMatch(/僕は|贈った|贈られた/);
  for (const text of [
    '感謝！でも売ってないです',
    'ありがとう！でももらってないの？',
    'ありがとう！でも僕はもらってないわけじゃない',
    'ありがとう！でも別の人はもらってないです',
    'ありがとう！でも私の住所は…',
  ]) {
    expect(JSON.stringify(inspect(text))).not.toMatch(/受け取っていない/);
  }
});

test('archive maintenance also honors a global pause issued after the inventory check', async () => {
  const db = openArchiveDatabase(':memory:');
  try {
    const base = register(db);
    indexPublished(db, base);
    const key = snapshotKey(base);
    setControl(db, 'storyVersion:42', 'older');
    setControl(db, 'paused', '1');
    expect(storyReport(db, '42')?.current).toBe(false);
    await expect(refreshStoryIndex(db, '', '42', key)).rejects.toThrow(
      'paused',
    );
    await maintainStoryIndex(db, '');
    expect(control(db, 'storyVersion:42')).toBe('older');
    expect(control(db, 'storyRetry:42')).toBeFalsy();
    setControl(db, 'paused', '0');
    await maintainStoryIndex(db, '');
    expect(storyReport(db, '42')?.current).toBe(true);
  } finally {
    db.close();
  }
});

test('a dense chat keeps both participants, the context and the last cue without exporting the crowd', () => {
  const data = sample(
    Array.from({ length: 1500 }, (_, i) =>
      comment(8 + i / 100, i === 1499 ? 'ゲーム？' : 'ゲーム', String(i + 10)),
    ),
  );
  const result = summary(data, []);
  expect(result.story?.kind).toBe('chat');
  expect(result.title).toContain('ゲーム');
  expect(result.story?.evidence.length).toBeLessThanOrEqual(6);
  expect(result.story?.evidence.at(-1)?.seconds).toBe(22.99);
  expect(JSON.stringify(result)).not.toContain('reader');
});
test('a pair must survive cropping, even with two comments at exactly the same time', () => {
  const data = sample([comment(7, 'ゲーム'), comment(8, 'ゲーム', '2')]);
  expect(summary(data, []).story?.kind).toBe('chat');
  expect(
    summary(data, [], { ...moment, playbackStartSeconds: 8 }).story?.kind,
  ).toBe('sound');
  expect(
    summary(sample([comment(11, 'ゲーム'), comment(11, 'ゲーム', '2')]), [])
      .story?.kind,
  ).toBe('chat');
});

test.each([
  ['次の配信は何時から？', '次の配信は何時から？', '開始時刻'],
  ['今日の配信何時まで？', '配信はいつまで？', '何時まで'],
  ['何時間ぐらい配信するの？', '何時間配信する？', '何時間'],
  ['明日の配信は何時から何時まで？', '何時から何時まで', 'いつ始まり'],
  ['発売日に購入したの？', '発売日に買った？', '当日'],
  ['発売日に買うの？', '発売日に買う？', 'つもり'],
  ['それ買ったら？', '提案', '買ってみたら'],
  ['ゲーム機の画面でも遊べる？', '本体の画面', '画面'],
  ['ショート動画にまとめてくれない？', 'ショート動画', 'リクエスト'],
  ['コントローラー壊れたの？', '調子', '壊れたのか'],
])('keeps the predicate and tense in %s', (input, title, meaning) => {
  const text = summary(sample([comment(13, input)]), []);
  expect(text.title).toContain(title);
  expect(text.description).toContain(meaning);
});
test.each([
  ['買った時に会員登録した？', '手に入れた'],
  ['ゲームを買うのは難しい？', '買う予定'],
  ['いつ買ったの？', 'すでに買った'],
  ['どこで買う？', '買うつもり'],
  ['なぜ発売日に買ったの？', '当日に買った'],
  ['コントローラーを壊しちゃう人もいる？', '壊れたのか'],
  ['マッチングアプリ？', '対戦'],
  ['新作？', '続編'],
  ['新しいマウスパッドが壊れた？', 'コントローラー'],
])('does not change the question in %s', (input, wrong) => {
  expect(
    JSON.stringify(summary(sample([comment(13, input)]), [])),
  ).not.toContain(wrong);
});

test('does not attribute a later console question to an earlier ownership statement', () => {
  const a = summary(
    sample([
      comment(9, 'ゲーム機を持っているよ'),
      comment(15, 'ゲーム機は何色？', '2'),
    ]),
    [],
  );
  const b = summary(
    sample([
      comment(9, 'ゲーム機の話だね'),
      comment(15, 'ゲーム機を持ってる？', '2'),
    ]),
    [],
  );
  const c = summary(
    sample([
      comment(9, 'ゲーム機を持ってるよ'),
      comment(15, 'ゲーム機の話だね', '2'),
    ]),
    [],
  );
  expect(a.title).toBe('ゲーム機の話に続く質問');
  expect(a.story?.evidence.map((e) => e.seconds)).toEqual([9, 15]);
  expect(b.title).toContain('持ってる？');
  expect(c.title).not.toContain('？');
  expect(JSON.stringify(a)).not.toMatch(/どのゲーム機|何色|持ってる？/);
});

test('requires a shared topic for successive questions and respects edits on either side', () => {
  const data = sample([
    comment(9, 'ゲームは今日から？'),
    comment(14, 'ゲームは明日も？', '2'),
  ]);
  expect(summary(data, []).title).toContain('続けて質問');
  expect(
    summary(data, [], { ...moment, playbackStartSeconds: 12 }).title,
  ).not.toContain('続けて質問');
  expect(summary(data, [], { ...moment, endSeconds: 14 }).title).not.toContain(
    '続けて質問',
  );
  const split = summary(
    sample([
      comment(9, 'ゲームは今日から？'),
      comment(14, '雑談は明日も？', '2'),
    ]),
    [],
  );
  expect(split.title).not.toContain('続けて質問');
});

test('co-occurring media and stream title need the actual words inside the selected interval', () => {
  const media = sample([
    comment(9, 'ゲームの話だ'),
    comment(14, 'アニメ漫画ゲームで分ける', '2'),
  ]);
  const titles = sample([
    comment(9, '配信の話だ'),
    comment(14, '配信タイトルを決めよう', '2'),
  ]);
  expect(summary(media, []).title).toContain('漫画、アニメ');
  expect(summary(media, [], { ...moment, endSeconds: 14 }).title).not.toContain(
    '漫画',
  );
  expect(summary(titles, []).title).toContain('配信タイトル');
  expect(
    summary(titles, [], { ...moment, playbackStartSeconds: 13 }).title,
  ).not.toContain('配信タイトル');
});
