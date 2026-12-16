import { searchableSegments } from './archive-speech';
import {
  canonical,
  classify,
  type Theme,
  type Act,
  themes,
} from './archive-story-language';
import type { ChatContext, Cue } from './archive-chat-cues';
import type { Supplement } from './archive-supplement';
import type {
  HighlightAnalysis,
  MomentCandidate,
  SceneStory,
} from './highlight-analysis.types';

export type Turn = Cue & {
  source: 'speech' | 'chat';
  end: number;
  nuance?: 'stopPlaying' | 'enjoying' | 'objection';
};

// Short, self-contained predicates in approved speech only. Keep these
// out of the cached chat vocabulary and never return the recognized text.
function speechNuance(
  text: string,
  topics: Theme[],
  acts: Act[],
): Turn['nuance'] {
  if (acts.includes('ask') || acts.includes('correction')) return;
  if (
    !topics.length &&
    /^(?:もう|そろそろ)?(?:やめ|止め)る(?:か|やん|よ|かな|ぞ|んだ)?(?:と思う(?:やん|よね)?)?[!。…]*$/u.test(
      text,
    )
  )
    return 'stopPlaying';
  if (topics.length !== 1 || topics[0] !== 'game') return;
  if (
    acts.includes('review') &&
    /げーむ(?:が|は|って|、)[^!。?]{0,16}(?:面白い|おもしろい|おもろい)(?:から|んだよね|んだよな|です)[!。…]*$/u.test(
      text,
    )
  )
    return 'enjoying';
  if (
    /げーむ(?:は|が|って|、)?(?:おかしい|変)(?:だろ|でしょ|じゃん)[!。…]*$/u.test(
      text,
    )
  )
    return 'objection';
}
export type Draft = Pick<SceneStory, 'kind' | 'reason'> & {
  title: string;
  description?: string;
  theme?: Theme;
  support: Turn[];
};
export function draft(
  kind: Draft['kind'],
  title: string,
  description: string | undefined,
  reason: string,
  rows: (Turn | undefined)[],
  theme?: Theme,
): Draft {
  return {
    kind,
    title,
    description,
    reason,
    theme,
    support: Array.from(new Set(rows.filter((x): x is Turn => !!x))).sort(
      (a, b) => a.t - b.t,
    ),
  };
}
export function near(a: Turn | undefined, b: Turn | undefined, seconds = 12) {
  return !!a && !!b && Math.max(b.t - a.end, a.t - b.end) <= seconds;
}
export function after(rows: Turn[], before: Turn, act: Act, limit = 12) {
  return rows.find(
    (x) =>
      x.t >= before.t &&
      x !== before &&
      x.t <= before.end + limit &&
      x.a.includes(act),
  );
}
export function has(rows: Turn[], act: Act) {
  return rows.find((x) => x.a.includes(act));
}
export function about(rows: Turn[], topic: Theme) {
  return rows.filter((x) => x.k.includes(topic));
}

// Both the compact chat and the private cue file are time-ordered. Keep
// exact boundary seconds on both sides, including simultaneous comments.
function boundary(rows: Turn[], time: number, exclusive = false) {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].t < time || (exclusive && rows[mid].t === time)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Merge only same-source, contiguous statements about one subject. A single
// earlier post followed by speech is consistent with TTS, not corroboration.
function thread(topic: Theme, voice: Turn[], posts: Turn[], center: number) {
  const said = about(voice, topic),
    written = about(posts, topic);
  // p references an earlier, verified post by another participant. A
  // prefix maximum lets us test for a complete pair in any time interval
  // without rebuilding the chat group once per message during a burst.
  let last = -Infinity;
  const prior = written.map((c) => {
    const t = c.p?.find(([tag]) => tag === topic)?.[1];
    if (t != null) last = Math.max(t, last);
    return last;
  });
  let best:
    { speech: Turn[]; lo: number; hi: number; score: number } | undefined;
  for (const seed of [...said, ...written]) {
    const speech = said.filter((s) => near(seed, s, 9));
    const lo = boundary(written, seed.t - 14);
    const hi = boundary(written, seed.end + 14, true);
    const independent = lo < hi && prior[hi - 1] >= written[lo].t;
    const answer = speech.some((s) => {
      const n = Math.max(lo, boundary(written, s.end));
      return n < hi && written[n].t <= s.end + 12;
    });
    // More than one different utterance, more than one author, or a
    // speech -> matching post sequence. Never infer a reply from timing.
    if (speech.length < 2 && !independent && !answer) continue;
    const score =
      (answer ? 7 : 0) +
      (independent ? 6 : 0) +
      (speech.length >= 2 ? 5 : 0) +
      Math.min(hi - lo + speech.length, 5) +
      (topic === 'game' || topic === 'stream' || topic === 'chat' ? -2 : 0) -
      Math.abs(seed.t - center) * 0.12;
    if (!best || best.score < score) best = { speech, lo, hi, score };
  }
  if (!best) return;
  return {
    topic,
    speech: best.speech,
    chat: written.slice(best.lo, best.hi),
    score: best.score,
  };
}

export function scene(
  base: HighlightAnalysis,
  raw: MomentCandidate,
  shown: MomentCandidate,
  segments: Supplement['segments'],
  cues: Cue[],
) {
  const at = raw.timestampSeconds;
  const probe =
    raw.origin === 'conversation' && typeof raw.probeCenter === 'number'
      ? raw.probeCenter
      : at;
  const chapter = base.chapters?.find(
    (c) => c.startSeconds <= at && at < c.endSeconds,
  );
  // An extension is permission to play more, never to import the
  // neighbour's words. Cropping changes the available evidence immediately.
  const start = Math.max(
    shown.playbackStartSeconds ?? at,
    raw.playbackStartSeconds ?? at,
    chapter?.startSeconds ?? 0,
    Math.min(at, probe) - 22,
  );
  const stop = Math.min(
    shown.endSeconds ?? at,
    raw.endSeconds ?? at,
    chapter?.endSeconds ?? Infinity,
    Math.max(at, probe) + 22,
  );
  const posts: Turn[] = [];
  // Lower bound on the already sorted private cues; avoid rescanning a long VOD.
  let lo = 0,
    hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].t < start) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < cues.length && cues[i].t < stop; i++) {
    const c = cues[i];
    posts.push({
      ...c,
      p: c.p?.filter(([, t]) => t >= start),
      source: 'chat',
      end: c.t,
    });
  }

  let previous = lo;
  while (previous > 0 && cues[previous - 1].t >= start - 15) previous--;
  const local = cues.slice(previous, lo).concat(posts);
  const speech: Turn[] = [];
  const seen = new Set<string>();
  for (const s of segments) {
    if (
      s.center !== probe ||
      s.origin !==
        (raw.origin === 'conversation' ? 'conversation' : 'candidate') ||
      raw.origin === 'acoustic' ||
      s.start < start ||
      s.end > stop ||
      s.end - s.start > 12
    )
      continue;
    const normalized = canonical(s.text);
    const utterance = normalized.replace(/[、。!?…〜ー]/gu, '');
    // ASR sometimes repeats a noun phrase with just a final particle.
    // This does not make a second independent mention. Never strip
    // a negation, question or predicate from the actual classifier input.
    const key =
      utterance.length >= 5
        ? utterance.replace(/(?:です[よね]?|だ[よね]|[がもをはねよ])$/u, '')
        : utterance;
    if (key.length < 2 || seen.has(key)) continue;
    seen.add(key);
    const info = classify(s.text);
    if (!info) continue;
    // Discount a possible paraphrased readout even if the literal bigram
    // comparison passed. Do not discard an unrelated clause or the next turn.
    const earlier = local.filter((c) => c.t <= s.start && s.start - c.t <= 15);
    const k = info.topics.filter((t) => !earlier.some((e) => e.k.includes(t)));
    const a = info.actions.filter((t) => {
      if (earlier.some((e) => e.a.includes(t))) return false;
      // The broader chat cue also matches schedules and negations. Only a
      // positive, completed utterance can anchor the short start/end story.
      if (t === 'start')
        return /(?:始ま|はじま)っ(?:た|て(?:い)?る)(?:よ|ね|ぞ|な|わ)?[!。…]*$/u.test(
          normalized,
        );
      if (t === 'end')
        return /(?:(?:終|お)わった(?:よ|な|ね|わ)?|終了(?:です|だ)?)[!。…]*$/u.test(
          normalized,
        );
      return true;
    });
    const nuance =
      k.length === info.topics.length && a.length === info.actions.length
        ? speechNuance(normalized, k, a)
        : undefined;
    if (k.length || a.length || nuance)
      speech.push({ t: s.start, end: s.end, k, a, source: 'speech', nuance });
  }
  speech.sort((a, b) => a.t - b.t);
  const threads = themes
    .filter(
      (t) =>
        speech.some((s) => s.k.includes(t)) ||
        posts.some((x) => x.k.includes(t)),
    )
    .map((t) => thread(t, speech, posts, probe))
    .filter((x) => x !== undefined)
    .sort((a, b) => b.score - a.score);
  return {
    raw,
    shown,
    duration: base.durationSeconds ?? 0,
    at,
    probe,
    chapter,
    start,
    stop,
    speech,
    posts,
    threads,
  };
}

export type Scene = ReturnType<typeof scene>;
function classifierText(text: string, readout: boolean) {
  // のおじさん etc. are common nouns. A ～しか出さんよ negative
  // construction can be transcribed entirely in kana. Normalize it only in
  // a discarded readout; never use that utterance as a source of a claim.
  const general = text
    .replace(/(?:皆さん|みなさん|お疲れさま|お疲れ様)/gu, '。')
    .replace(/(^|[のは、。])お[じば]さん(?=$|[はがをにのだ、。!?])/gu, '$1。');
  return readout
    ? general.replace(
        /(?:しか|シカ)(?:だ|出|話|返|許|離|直|渡)さん(?=よ|から|ぞ|し)/gu,
        '。',
      )
    : general;
}
export function sceneReader(
  base: HighlightAnalysis,
  extra: Supplement | null | undefined,
  context?: ChatContext,
) {
  const segments =
    extra?.recognition.readoutCheck === 'bigrams-2'
      ? searchableSegments(
          extra.segments.map((s) => ({
            ...s,
            // Safe generic salutations can resemble personal names. Normalize
            // only these idioms in the closed classifier. Never change the
            // separate, deliberately stricter full-text publication filter.
            text: classifierText(s.text, !!s.likelyRead),
          })),
        )
      : [];
  return (raw: MomentCandidate, shown: MomentCandidate) =>
    scene(base, raw, shown, segments, context?.rows ?? []);
}
