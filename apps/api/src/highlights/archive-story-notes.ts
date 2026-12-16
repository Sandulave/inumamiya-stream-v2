import { lexicon, type Act } from './archive-story-language';
import type { Draft, Turn } from './archive-story-scene';

// These captions annotate already-selected evidence, not all typed chat.
// Read the role in the exchange rather than exposing an ASR or chat token.
const actions: Partial<Record<Act, string>> = {
  opening: '最初の掛け声',
  call: 'じゃんけんの掛け声',
  handCorrection: '最初の手にツッコミ',
  rock: 'グー',
  scissors: 'チョキ',
  paper: 'パー',
  correction: '言い直し',
  first: '一発クリアの話',
  authoring: '投稿の文面を考える',
  congrats: 'お祝いの言葉',
  thanks: 'お礼',
  viewAdvice: '見てみたら、という提案',
  usedToLaugh: '笑っていたときの話',
  noLaugh: '笑っていない、という話',
  expression: '表情の話',
  what: '状況についての疑問',
  wait: '待って、のひと言',
  noHit: '外しすぎ、のひと言',
  ask: '質問',
  retort: 'ツッコミ',
  laugh: '笑いを表す書き込み',
  puzzled: '疑問符',
  surprise: '驚き',
  agree: '同意',
  praise: '称賛',
  cheer: '応援',
  whoop: '歓声のような書き込み',
  fear: '怖い、という声',
  worried: '気遣い',
  relieved: 'ほっとした様子',
  nervous: '先を気にする声',
  amused: '面白い、という声',
  punctuation: '疑問符',
  greet: 'あいさつ',
  bye: '別れのあいさつ',
  caution: '心配そうな声',
  close: '惜しむ声',
  review: '感想',
  start: '始まりのひと言',
  end: '終わりのひと言',
  repeat: 'もう一度、のひと言',
};
const order = Object.keys(actions) as Act[];

function step(copy: Draft, row: Turn): string | undefined {
  const topic = copy.theme;
  const about = topic && row.k.includes(topic);
  const chat = row.source === 'chat';
  if (topic === 'janken') {
    const act = order
      .filter((a) =>
        [
          'opening',
          'call',
          'handCorrection',
          'rock',
          'scissors',
          'paper',
        ].includes(a),
      )
      .find((a) => row.a.includes(a));
    return act && actions[act];
  }
  if (chat && row.a.includes('thanks') && row.a.includes('notReceived'))
    return 'お礼と、受け取っていないとの声';
  if (topic === 'subscription' && about) return 'サブスクの話';
  if (chat && row.a.includes('why') && row.a.includes('ask') && !about)
    return row.a.includes('surprise')
      ? '驚いて理由を尋ねる声'
      : '理由についての質問';
  if (topic === 'manga' && row.k.includes('anime') && !chat)
    return 'アニメの話';
  if (topic === 'duration' && chat && row.k.includes('stream'))
    return '配信時間の質問';
  if (topic === 'duration' && !chat && row.a.includes('remaining'))
    return '待ち時間の話';
  if (topic === 'purchase' && row.a.includes('suggesting'))
    return '買ってみたら、という提案';
  if (topic === 'video' && row.a.includes('shortEdit'))
    return 'ショート動画のリクエスト';
  if (topic === 'stream' && row.a.includes('startsAt')) return '配信の開始時刻';
  if (topic === 'stream' && row.a.includes('endsAt')) return '配信の終了時刻';
  if (topic === 'purchase' && row.a.includes('shouldBuy'))
    return '買っておくかどうか';
  if (topic === 'purchase' && row.a.includes('sold'))
    return '売っているかどうか';
  if (topic === 'clear' && row.a.includes('correction')) return '言い直し';
  if (topic === 'game') {
    if (row.nuance === 'stopPlaying') return 'やめどきの話';
    if (row.nuance === 'enjoying') return 'ゲームの面白さ';
    if (row.nuance === 'objection') return 'ゲームをめぐる疑問';
  }
  if (about) {
    const word = lexicon[topic][0];
    if (row.a.includes('ask')) return word + 'についての質問';
    if (row.a.includes('review')) return word + 'の感想';
    if (row.a.includes('first')) return '一発クリアの話';
    return word + 'の話';
  }
  if (copy.kind === 'reaction' && row.a.includes('puzzled')) return '疑問符';
  if (
    copy.kind === 'reaction' &&
    row.a.includes('punctuation') &&
    row.a.includes('ask') &&
    !row.a.includes('what') &&
    !row.a.includes('surprise')
  )
    return '疑問符のついたコメント';
  const act = order.find((a) => row.a.includes(a));
  return act && actions[act];
}

export function evidenceFor(copy: Draft, manual: boolean) {
  const out: { source: Turn['source']; seconds: number; label?: string }[] = [];
  const seen = new Set<string>();
  for (const row of copy.support) {
    const label = manual ? undefined : step(copy, row);
    const key = row.source + '/' + Math.floor(row.t) + '/' + (label ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      source: row.source,
      seconds: row.t,
      ...(label ? { label } : {}),
    });
  }
  // Include the conclusion even when chat was particularly busy.
  return out.length > 6 ? [...out.slice(0, 5), out[out.length - 1]] : out;
}
