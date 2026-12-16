import { placement } from './archive-story-frames';
import { record } from './archive-projection';
import { lexicon, type Act } from './archive-story-language';
import { draft, type Scene, type Draft } from './archive-story-scene';

// A comment about a mechanic is evidence of a comment, not of a win,
// a loss or a reply by the broadcaster. Keep the subject explicit.
function question(scene: Scene) {
  const { posts, at, probe } = scene;
  for (const row of posts) {
    if (
      Math.min(Math.abs(row.t - at), Math.abs(row.t - probe)) > 13 ||
      row.k.length !== 1
    )
      continue;
    const topic = row.k[0];
    if (
      [
        'duration',
        'game',
        'work',
        'price',
        'voice',
        'sleep',
        'transit',
        'weather',
        'purchase',
        'noise',
        'stream',
        'reading',
        'chat',
        'position',
        'console',
        'eating',
        'cooking',
        'release',
        'meter',
        'notice',
        'multiplayer',
        'store',
        'meal',
        'schedule',
        'rank',
        'miss',
        'footage',
        'character',
      ].includes(topic)
    )
      continue;
    const name = lexicon[topic][0];
    if (
      row.a.includes('ask') &&
      !row.a.includes('surprise') &&
      !row.a.includes('retort') &&
      !row.a.includes('puzzled') &&
      !row.a.includes('contrast')
    ) {
      const label = topic === 'chat' ? '書き込み' : name;
      return draft(
        'chat',
        label + 'についての質問',
        row.a.includes('why')
          ? 'チャットで、' + label + 'について理由を尋ねる人がいます。'
          : 'チャットに、' + label + 'について尋ねるコメントが届きます。',
        placement(scene, row, true),
        [row],
        topic,
      );
    }
  }
}

const exchanges: [Act, Act, string, string, string][] = [
  [
    'nervous',
    'relieved',
    '気をもんだあとに、ほっとひと言',
    'チャットに心配そうな言葉が出たあと、ほっとした様子のコメントが続きます。',
    '短いあいだに、チャットの反応が切り替わります。',
  ],
  [
    'whoop',
    'laugh',
    '歓声に続く笑い',
    '歓声のような書き込みに続いて、チャットに笑いが広がります。',
    '短い間に、違った反応が並びます。',
  ],
  [
    'amused',
    'laugh',
    '面白い、のあとに笑い',
    '面白いというひと言のすぐあとに、笑いを表す書き込みが続きます。',
    '似た反応が言葉や記号で届くところです。',
  ],
  [
    'surprise',
    'laugh',
    '驚きから笑いに変わるチャット',
    '驚いた様子のコメントが出たあとに、笑いを表す書き込みが続きます。',
    '短い間に、コメントの調子が変わります。',
  ],
  [
    'cheer',
    'congrats',
    '応援のあとにお祝いの言葉',
    '応援するコメントに続いて、おめでとうの言葉が届きます。',
    '声援からお祝いまで、チャットの流れを追えます。',
  ],
  [
    'ask',
    'what',
    'チャットに続く「何が？」',
    '疑問を投げかけるコメントのあと、状況を尋ねる声がチャットに上がります。',
    'コメント欄にも戸惑いが広がるところです。',
  ],
  [
    'what',
    'surprise',
    '状況を尋ねる声と驚き',
    '何が起きたのかを尋ねるコメントに続き、驚いた様子の書き込みも届きます。',
    '反応が続く少し前から見られます。',
  ],
  [
    'puzzled',
    'laugh',
    '疑問符のあとに笑い',
    'チャットに疑問符が浮かんだあと、笑いを表すコメントが出ます。',
    '前後で違う反応が見える区間です。',
  ],
  [
    'retort',
    'laugh',
    'ツッコミのあとに笑い',
    'チャットにツッコミが入り、少しして笑いを表す書き込みも届きます。',
    'ツッコミの前後で、チャットの様子が変わります。',
  ],
  [
    'cheer',
    'praise',
    '応援に続く、称賛の声',
    '応援する書き込みのあとに、褒めるコメントが見られます。',
    '声援が届く前から、ひと続きで見られます。',
  ],
  [
    'laugh',
    'retort',
    '笑いに続くツッコミ',
    '笑いを表す書き込みがあり、続いてチャットにツッコミが入ります。',
    '続けて届く二つの反応を見比べられます。',
  ],
  [
    'congrats',
    'thanks',
    'お祝いとお礼の言葉',
    'お祝いのコメントのあと、チャットには感謝の言葉も届きます。',
    '言葉の行き交うところを前後から追えます。',
  ],
  [
    'laugh',
    'surprise',
    '笑いのあとに驚くチャット',
    '笑いを表す書き込みのあと、今度は驚いた様子のコメントが出ます。',
    '近い時間に違う反応が並びます。',
  ],
  [
    'surprise',
    'what',
    '驚きと、状況を尋ねる声',
    '驚きのコメントに続いて、チャットに何が起きたのかを尋ねる書き込みが出ます。',
    '反応が変わるところを続けて見られます。',
  ],
  [
    'surprise',
    'retort',
    '驚きのあとにツッコミ',
    '驚いた様子の書き込みに続いて、チャットからツッコミが入ります。',
    '驚きがツッコミに変わる間も含めて見られます。',
  ],
  [
    'end',
    'laugh',
    '終わった、のあとに笑い',
    '終わったというコメントが出て、少しあとに笑いを表す書き込みも届きます。',
    'ひと言のあと、反応が変わるところです。',
  ],
];
// One post and a group call for different Japanese predicates. The noun
// used as the heading is never concatenated with a second abstract noun.
const reactions: [Act, string, string][] = [
  ['whoop', 'チャットからの歓声', '歓声のような書き込み'],
  ['relieved', 'ほっとするひと言', 'ほっとした様子のコメント'],
  ['amused', '面白い、という反応', '面白いという声'],
  ['nervous', '先を気にするチャット', '展開を気にするコメント'],
  ['congrats', 'お祝いの言葉', 'お祝いのコメント'],
  ['what', '何が起きたのか、チャットの疑問', '状況を尋ねるコメント'],
  ['thanks', 'チャットからのお礼', '感謝の言葉'],
  ['laugh', '声と重なるチャットの笑い', '笑いを表すコメント'],
  ['cheer', 'チャットからの応援', '応援の言葉'],
  ['retort', 'チャットのツッコミ', 'ツッコミ'],
  ['surprise', 'チャットに驚きの声', '驚きのコメント'],
  ['praise', 'チャットからの称賛', '褒める言葉'],
  ['close', 'あと一歩、という声', '惜しむ声'],
  ['puzzled', 'チャットに浮かぶ疑問符', '疑問符'],
  ['fear', '怖い、という声', '怖がる様子のコメント'],
  ['worried', '気遣うコメント', '気遣う言葉'],
  ['agree', 'チャットに同意の声', '同意のコメント'],
  ['greet', 'チャットのあいさつ', 'あいさつ'],
  ['bye', '別れのあいさつ', '別れのあいさつ'],
  ['caution', 'チャットに心配そうなひと言', '心配そうなコメント'],
  ['punctuation', 'チャットに並ぶ疑問符', '疑問符のついたコメント'],
];
function responses(scene: Scene) {
  const { at, raw, posts } = scene;
  const peak = raw.chatPeakTimestampSeconds ?? at;
  const replies = posts.filter(
    (p) => Math.abs(p.t - peak) <= 10 && p.t >= at - 8,
  );
  for (const [a, b, title, description, reason] of exchanges) {
    // Each pointer only advances. The second reaction must be strictly later.
    let next = 0;
    for (const one of replies) {
      if (!one.a.includes(a)) continue;
      while (
        next < replies.length &&
        (replies[next].t <= one.t || !replies[next].a.includes(b))
      )
        next++;
      const two = replies[next];
      if (!two) break;
      if (two.t <= one.t + 9)
        return draft('reaction', title, description, reason, [one, two]);
    }
  }
  const audio = raw.audioPeakTimestampSeconds;
  const voice =
    audio != null &&
    audio >= scene.start &&
    audio < scene.stop &&
    raw.reasons?.includes('speechLike') &&
    !(typeof raw.nonSpeechRisk === 'number' && raw.nonSpeechRisk >= 45);
  const matching = reactions
    .flatMap(([act, title, noun]) => {
      const group = replies.filter((p) => p.a.includes(act));
      if (!group.length) return [];
      const seconds = new Set(group.map((x) => x.t));
      const repeated = group.some((x) =>
        x.p?.some(([k, t]) => k === act && seconds.has(t)),
      );
      if (act === 'punctuation' && !repeated) return [];
      return [{ act, group, repeated, title, noun }];
    })
    .sort(
      (a, b) =>
        Number(b.repeated) - Number(a.repeated) ||
        b.group.length - a.group.length,
    );
  const match = matching[0];
  if (!match) return;
  const { act, title, noun, group, repeated } = match;
  const first = group[0];
  const later = voice && first.t >= audio + 2 && first.t - audio <= 14;
  const distant = voice && first.t >= audio + 6 && first.t <= audio + 14;
  const pitch = voice && raw.reasons?.includes('pitchChange');
  const gap =
    voice &&
    raw.playbackStartSeconds === scene.shown.playbackStartSeconds &&
    record(raw.speechContext) &&
    raw.speechContext.precedingPause === true;
  if (repeated && act === 'punctuation') {
    const quick = group.at(-1)!.t - first.t <= 2;
    return draft(
      'reaction',
      quick
        ? '同じころに並ぶ「？」'
        : distant
          ? 'ひと声のあとに並ぶ「？」'
          : 'チャットに続く疑問符',
      later
        ? (distant ? '声が響いてしばらくしてから、' : '声が強くなったあと、') +
            'チャットに疑問符のついたコメントが続きます。'
        : '同じ時間帯に、何人かが疑問符を添えて書き込んでいます。',
      quick
        ? '別々の人がほぼ同時に反応しています。'
        : later
          ? '話し声が変わってから、書き込みが続くまでの間も見られます。'
          : '少しずつ間を置いて、似た反応が届きます。',
      group,
    );
  }
  if (repeated) {
    return draft(
      'reaction',
      noun + 'が続く',
      later
        ? '声が響いたあと、チャットに' + noun + 'が続きます。'
        : 'チャットに' + noun + 'が重なります。',
      later
        ? '声が変わってから、反応がそろうまでに少し間があります。'
        : '同じような反応が短い間に重なっています。',
      group,
    );
  }
  if (later || (voice && Math.abs(first.t - audio) <= 2)) {
    return draft(
      'reaction',
      later && act === 'laugh'
        ? gap
          ? '間を置いた声と、チャットの笑い'
          : pitch
            ? '高い声に続くチャットの笑い'
            : 'ひと声のあと、チャットに笑い'
        : title,
      later
        ? (distant
            ? '少し間を置いて、チャットに'
            : pitch
              ? '声が高くなったあと、チャットに'
              : 'ひと声のあと、チャットに') +
            noun +
            'が届きます。'
        : '声が強くなる頃、チャットには' + noun + 'が見えます。',
      later
        ? gap
          ? '話し声が途切れたところから、反応が届くまでを追えます。'
          : distant
            ? '声の調子が変わってから、チャットが反応するまでに間があります。'
            : pitch
              ? '声の高さが変わると、すぐにチャットも動きます。'
              : '声が響くところから、すぐあとの反応まで続けて見られます。'
        : '声と文字の反応が重なるところです。',
      [first],
    );
  }
}

function sounds({
  raw,
  shown,
  start,
  stop,
  at,
  duration,
  chapter,
}: Scene): Draft {
  const facts = raw.reasons ?? [];
  const speech = record(raw.speechContext) ? raw.speechContext : {};
  const peak = raw.chatPeakTimestampSeconds;
  const changed =
    raw.playbackStartSeconds !== shown.playbackStartSeconds ||
    raw.endSeconds !== shown.endSeconds;
  const chat =
    peak != null &&
    peak >= start &&
    peak < stop &&
    (raw.chatMessageCount10s ?? 0) > 1;
  // A window is only valid at its original cut. Detect pauses in voice,
  // not silence: game audio and music can still be audible in that gap.
  const voice =
    facts.includes('speechLike') &&
    !(typeof raw.nonSpeechRisk === 'number' && raw.nonSpeechRisk >= 45);
  const high = facts.includes('pitchChange');
  const n = (key: string) =>
    !changed && typeof speech[key] === 'number' && Number.isFinite(speech[key])
      ? speech[key]
      : -1;
  const before = n('before'),
    after = n('after'),
    strong = n('strongSeconds'),
    bursts = n('bursts');
  const gap = speech.precedingPause === true && !changed;
  const sudden = n('onset') >= 80;
  const several = bursts >= 2;
  const flowing = before >= 3 && after >= 3;
  const stops = after === 0 && n('window') - n('beforeWindow') >= 4;
  const builds = after >= 4 && before >= 0 && before <= 1;
  const sound = (title: string, why: string) =>
    draft('sound', title, undefined, why, []);
  // Locate uncertain audio without attaching a game, speaker or event.
  const position =
    chapter && chapter.startSeconds > 0 && at - chapter.startSeconds < 40
      ? '章の始まり、'
      : chapter && chapter.endSeconds < duration && chapter.endSeconds - at < 40
        ? '次の章の手前、'
        : duration > 0 && at < duration * 0.15
          ? '配信序盤、'
          : duration > 0 && at > duration * 0.85
            ? '配信終盤、'
            : '';
  if (position && raw.origin === 'acoustic' && facts.includes('laughterLike'))
    return sound(
      position + '笑い声のような響き',
      '短く区切れた音がリズムよく続きます。',
    );
  if (position && raw.origin === 'acoustic' && facts.includes('shoutLike'))
    return sound(
      position + '叫び声のように響く音',
      '周りの音よりも、高い音が強く響きます。',
    );
  if (raw.origin === 'acoustic' && facts.includes('laughterLike'))
    return sound('笑い声のような響き', '短く区切れた音がリズムよく続きます。');
  if (raw.origin === 'acoustic' && facts.includes('shoutLike'))
    return sound(
      '叫び声のように響く音',
      '周りの音よりも、高い音が強く響きます。',
    );
  if (raw.origin === 'conversation')
    return sound(
      '話し声の続くところ',
      '言葉が続くところを、少し前の話から聞けます。',
    );
  if (!voice)
    return chat
      ? sound('続けて届くコメント', '短いあいだにチャットの動きが増えます。')
      : sound('ひときわ目立つ音', '前後に比べて音が強くなっています。');
  const far = chat && peak - at >= 6;
  const slow = chat && peak - at >= 3;
  const why =
    gap && after >= 3
      ? '話し声がいったん途切れたあと、また言葉が続きます。'
      : gap
        ? '少し間が空いて、次のひと声がよく聞こえます。'
        : stops && before >= 3
          ? '話の終わり際に声が強まり、そのあとに間が空きます。'
          : stops
            ? '短く声が響いたところで、話し声が途切れます。'
            : builds
              ? 'ひと声を境に、話し声が続くようになります。'
              : bursts >= 3
                ? '短いあいだに何度も、声が強まったり弱まったりします。'
                : strong >= 4
                  ? '声が強く響くところが、数秒にわたって続きます。'
                  : flowing && several
                    ? '話が続く中で、何度か声が大きくなります。'
                    : flowing && high
                      ? '話が続く中で、声の高さが変わります。'
                      : flowing
                        ? '話の途中のひと言が、前後よりも強く聞こえます。'
                        : several
                          ? '短い間に何度か、声が強く響きます。'
                          : sudden && high
                            ? '声量と声の高さが一緒に変わります。'
                            : high
                              ? '前後に比べて、声の高さが変わるところです。'
                              : strong >= 2
                                ? '強く響く声が少し続きます。'
                                : '前後の声と比べて、短いひと言が際立ちます。';
  if (chat) {
    if (!slow)
      return sound(
        gap
          ? '間を置いた声とチャット'
          : high
            ? '高い声に重なるコメント'
            : several
              ? '声の強弱とチャットの動き'
              : '声とチャットが重なるところ',
        '声が変わるのと近いタイミングで、コメントが集まります。',
      );
    // Distinguish an isolated burst, several emphases in a continuing
    // conversation, and a gap between the sounds and the response.
    const late = peak - at >= 10;
    const busy = (raw.chatMessageCount10s ?? 0) >= 5;
    const title = (() => {
      if (gap) {
        if (stops) return '短い声と、そのあとのチャット';
        if (builds) return '話が再開してからのコメント';
        if (several) return '間を置いて弾む声とチャット';
        if (high) return '間を置いた高い声に続くコメント';
        return 'ひと息置いた声に続くチャット';
      }
      if (stops) return '声が途切れたあとのチャット';
      if (builds) return '話し始めに集まるコメント';
      if (strong >= 4) return '長く響く声と、続くコメント';
      if (bursts >= 3)
        return high ? '何度も弾む高い声とチャット' : '弾む声とチャットの反応';
      if (flowing) {
        if (late) return '話し声から少し遅れて届く反応';
        if (busy) return '話の途中で相次ぐ書き込み';
        if (several)
          return high ? '声が弾んだあとのチャット' : '話の中で何度か強まる声';
        if (high) return '話の途中で声が高くなるところ';
        if (strong === 1) return '短く強く響いたあとの反応';
        return '話が続く中、動き出すチャット';
      }
      if (several)
        return high
          ? '声の調子が変わったあとの反応'
          : '声に強弱がついたあとのコメント';
      if (high) return '声が高くなったあとのチャット';
      return sudden ? '急に響く声に続くコメント' : 'ひと声のあとのチャット';
    })();
    const tail = late
      ? '少し遅れて、チャットの書き込みが増えます。'
      : busy
        ? 'そのあと、短い間にコメントが相次ぎます。'
        : far
          ? '少し間を置いて、コメントが集まります。'
          : 'そのあと、チャットにコメントが続きます。';
    return sound(title, why + tail);
  }
  if (gap)
    return sound(
      several
        ? 'ひと息置いて何度か弾む声'
        : stops
          ? '間に挟まれたひと声'
          : builds
            ? 'ひと息置いて話し始めるところ'
            : high
              ? '間を置いて響く高い声'
              : 'ひと息置いたあとの声',
      why,
    );
  if (stops)
    return sound(
      before >= 3
        ? '話し終わりのひと言'
        : high
          ? '短く響く高い声'
          : '声のあとの間',
      why,
    );
  if (builds)
    return sound(sudden ? '声が強まる話し始め' : 'ひと声から続く話', why);
  if (strong >= 4) return sound(high ? '高く伸びる声' : '長く響く声', why);
  if (bursts >= 3) return sound('何度も弾む話し声', why);
  if (flowing)
    return sound(
      several
        ? '強弱をつけながら続く話'
        : high
          ? '話の途中で高くなる声'
          : '話の途中に響くひと言',
      why,
    );
  if (several)
    return sound(
      high
        ? strong === 1
          ? '短く弾む高い声'
          : '高さを変えながら弾む声'
        : sudden
          ? '急に強まる声が何度か'
          : '強弱のつく話し声',
      why,
    );
  if (after >= 3)
    return sound(high ? '高い声のあとに続く話' : 'ひと声のあとも続く話', why);
  if (before >= 3)
    return sound(
      high ? '話しながら変わる声の高さ' : '話の途中で強くなる声',
      why,
    );
  return sound(
    high
      ? sudden
        ? 'ふと高くなる声'
        : '声の高さが変わるところ'
      : sudden
        ? '急に強く響く声'
        : strong >= 2
          ? '少し長めのひと声'
          : '短く際立つ声',
    why,
  );
}

// Punctuation alone does not establish a competing topic.
const specificReactions = new Set<Act>(
  reactions
    .map(([act]) => act)
    .filter((act) => act !== 'punctuation' && act !== 'puzzled'),
);

// A single intelligible comment on the edge of the playback window may
// belong to a different conversation. Look for a break or a better-supported
// sequence near the peak. A delayed question alone is not a reason to drop it.
export function withReactionFallback(scene: Scene, story?: Draft): Draft {
  const topic = story ?? question(scene);
  if (!topic) return responses(scene) ?? sounds(scene);
  if (topic.kind !== 'chat' || topic.support.length !== 1) return topic;
  const post = topic.support[0];
  const { at, probe, raw, start, stop } = scene;
  const peak = raw.chatPeakTimestampSeconds;
  const inChat = (t: number) =>
    peak != null && peak >= start && peak < stop && Math.abs(t - peak) <= 5;
  const close = (t: number) =>
    Math.min(Math.abs(t - at), Math.abs(t - probe)) <= 8 || inChat(t);
  if (close(post.t)) return topic;
  const left = Math.min(probe, at),
    right = Math.max(probe, at);
  const interrupted = scene.speech.some(
    (s) =>
      ((post.t < s.t && s.end <= left) || (right <= s.t && s.end < post.t)) &&
      (s.a.includes('start') ||
        s.a.includes('end') ||
        s.a.includes('correction')),
  );
  const reaction = responses(scene);
  const sequence =
    reaction &&
    reaction.support.length >= 2 &&
    reaction.support.every(
      (p) =>
        p !== post &&
        close(p.t) &&
        p.a.some((act) => specificReactions.has(act)),
    );
  return interrupted || sequence ? (reaction ?? sounds(scene)) : topic;
}
