import {
  momentCategories,
  STORY,
  type HighlightAnalysis,
  type MomentCandidate,
} from './highlight-analysis.types';

// A missing legacy list, a failed thumbnail step or a malformed extension
// falls back to listing the original prefix. It never supplies a storage path.
export function publishedThumbnails(analysis: HighlightAnalysis) {
  const values = analysis.thumbnailSeconds;
  if (!Array.isArray(values) || values.length > 100) return null;
  const expected = new Set(
    analysis.momentCandidates.map((m) => Math.floor(m.timestampSeconds)),
  );
  if (
    !values.every((t) => Number.isSafeInteger(t) && t >= 0 && expected.has(t))
  )
    return null;
  return new Set(values);
}

export function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

// Missing, present and unrecorded are different for legacy and partial results.
export function inputAvailability(meta: Record<string, unknown>) {
  const sources = record(meta.sources) ? meta.sources : {};
  function available(source: unknown) {
    if (!record(source)) return undefined;
    return source.status === 'available'
      ? true
      : source.status === 'missing'
        ? false
        : undefined;
  }
  return { audio: available(sources.audio), chat: available(sources.chat) };
}

export function baseId(base: HighlightAnalysis) {
  const meta = base.analysis;
  return record(meta) && hash(meta.baseId) ? meta.baseId : undefined;
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function textSafe(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= max &&
    !/[<>{}@\p{Cc}\p{Cf}]|https?:|(?:\d[\s().ー-]*){7}/iu.test(
      value.normalize('NFKC'),
    )
  );
}

const inRange = (v: unknown, low: number, high: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high;

function codes(value: unknown, allowed: readonly string[], min = 0) {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= allowed.length &&
    new Set(value).size === value.length &&
    value.every(
      (item: unknown) => typeof item === 'string' && allowed.includes(item),
    )
  );
}

export const knownReasons = [
  'audioRise',
  'speechLike',
  'pitchChange',
  'manyParticipants',
  'chatActivity',
  'sharedReaction',
  'delayedResponse',
  'coincident',
  'topicInBoth',
  'topicRepeated',
  'laughterLike',
  'shoutLike',
] as const;

// Legacy files predate V2's stricter publisher. Project optional fields at
// the API boundary so a malformed extension cannot become an object in JSX.
export function finite(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function voiceWindow(input: unknown) {
  if (!record(input)) return;
  const window = finite(input.window),
    nearby = finite(input.nearby);
  if (
    window === undefined ||
    nearby === undefined ||
    !Number.isInteger(window) ||
    !Number.isInteger(nearby) ||
    window < 1 ||
    window > 60 ||
    nearby < 1 ||
    nearby > window
  )
    return;
  return { window, nearby };
}

export function scenePresentation(m: MomentCandidate) {
  return {
    story: m[STORY],
    voiceWindow: voiceWindow(m.speechContext),
    title: textSafe(m.title, 80) ? m.title : null,
    description: textSafe(m.description, 200) ? m.description : null,
    category:
      m.category && momentCategories.includes(m.category)
        ? m.category
        : undefined,
    categories: Array.isArray(m.categories)
      ? m.categories
          .filter((c) => momentCategories.includes(c))
          .slice(0, momentCategories.length)
      : [],
    origin:
      m.origin === 'conversation' || m.origin === 'acoustic'
        ? m.origin
        : undefined,
    startSeconds: finite(m.startSeconds),
    endSeconds: finite(m.endSeconds),
    causeSeconds: finite(m.causeSeconds),
    topic: textSafe(m.topic, 32) ? m.topic : undefined,
    evidence:
      m.evidence && ['multiple', 'single', 'tentative'].includes(m.evidence)
        ? m.evidence
        : undefined,
    wording:
      m.wording && ['editor', 'signals', 'transcript'].includes(m.wording)
        ? m.wording
        : undefined,
    reasons: Array.isArray(m.reasons)
      ? m.reasons
          .filter((r) => (knownReasons as readonly string[]).includes(r))
          .slice(0, knownReasons.length)
      : [],
    evidenceTimes: Array.isArray(m.evidenceTimes)
      ? m.evidenceTimes
          .filter(
            (t) =>
              t &&
              Number.isFinite(t.seconds) &&
              t.seconds >= 0 &&
              ['audio', 'chat', 'chatTopic', 'transcript', 'chapter'].includes(
                t.source,
              ),
          )
          .slice(0, 5)
          .map(({ source, seconds }) => ({ source, seconds }))
      : [],
    rankScore: finite(m.rankScore),
    participantCount: finite(m.participantCount),
  };
}

export function validateProjectionMetadata(
  base: HighlightAnalysis,
  missing: string[],
) {
  const meta = base.analysis;
  if (
    !record(meta) ||
    (meta.schemaVersion === undefined &&
      !/^2\.(?!0\.)/.test(String(meta.algorithmVersion)))
  )
    return;
  if (
    meta.schemaVersion !== 2 ||
    !baseId(base) ||
    meta.inputSchema !== 1 ||
    !record(meta.inputSha256) ||
    !textSafe(meta.scoringVersion, 64) ||
    !textSafe(meta.wordingVersion, 64)
  )
    throw new Error('Invalid projection version');
  for (const key of ['audio', 'chat']) {
    if (
      missing.includes(key)
        ? meta.inputSha256[key] != null
        : !hash(meta.inputSha256[key])
    )
      throw new Error('Invalid source hash');
  }
  checkMoments(base.momentCandidates, Number(base.durationSeconds), false);
  for (const m of base.momentCandidates) {
    if (
      (missing.includes('audio') && m.audioPeakTimestampSeconds != null) ||
      (missing.includes('chat') && m.chatPeakTimestampSeconds != null)
    )
      throw new Error('Invalid missing source evidence');
  }
}

// Publication validation is intentionally stricter than the legacy reader.
export function checkMoments(
  rows: unknown,
  duration: number,
  enhanced: boolean,
): asserts rows is MomentCandidate[] {
  if (!Array.isArray(rows) || rows.length > (enhanced ? 96 : 72))
    throw new Error('Invalid moment count');
  let rank = 100;
  for (const item of rows as unknown[]) {
    if (!record(item)) throw new Error('Invalid moment');
    const {
      playbackStartSeconds: play,
      startSeconds: start,
      causeSeconds: cause,
      timestampSeconds: at,
      endSeconds: end,
      rankScore,
    } = item;
    if (
      !inRange(play, 0, duration) ||
      !inRange(start, play, duration) ||
      !inRange(cause, start, duration) ||
      !inRange(at, cause, duration) ||
      (item.recognitionAnchorSeconds !== undefined &&
        (!inRange(item.recognitionAnchorSeconds, 0, enhanced ? at : start) ||
          !Number.isSafeInteger(item.recognitionAnchorSeconds) ||
          (!enhanced && Math.abs(item.recognitionAnchorSeconds - play) > 3))) ||
      !inRange(end, at, duration) ||
      end <= at ||
      !inRange(rankScore, 0, rank) ||
      !textSafe(item.timestamp, 20) ||
      !textSafe(item.playbackStartTimestamp, 20) ||
      (item.title !== null && !textSafe(item.title, 80)) ||
      (item.description !== null && !textSafe(item.description, 200)) ||
      !codes(item.categories, momentCategories, 1) ||
      (item.categories as unknown[])[0] !== item.category ||
      !codes(item.reasons, knownReasons, 1) ||
      !['multiple', 'single', 'tentative'].includes(String(item.evidence)) ||
      (item.origin !== undefined &&
        (!enhanced ||
          (item.origin !== 'conversation' && item.origin !== 'acoustic'))) ||
      (item.origin !== 'acoustic' &&
        (item.reasons as string[]).some(
          (r) => r === 'laughterLike' || r === 'shoutLike',
        )) ||
      (item.wording !== 'signals' &&
        !(enhanced && item.wording === 'transcript')) ||
      !Array.isArray(item.evidenceTimes) ||
      !item.evidenceTimes.length ||
      item.evidenceTimes.length > 5 ||
      !['audioScore', 'chatScore', 'importance', 'reactionScore'].every((k) =>
        inRange(item[k], 0, 100),
      ) ||
      !(
        item.contentScore === null ||
        (enhanced && inRange(item.contentScore, 0, 100))
      ) ||
      !inRange(item.participantCount, 0, 1_000_000) ||
      !inRange(item.reactorCount, 0, item.participantCount) ||
      !Number.isSafeInteger(item.participantCount) ||
      !Number.isSafeInteger(item.reactorCount)
    )
      throw new Error('Invalid V2 scene');
    rank = rankScore;
    const sources = new Map<string, number>();
    for (const stamp of item.evidenceTimes as unknown[]) {
      if (
        !record(stamp) ||
        typeof stamp.source !== 'string' ||
        sources.has(stamp.source) ||
        ![
          'audio',
          'chat',
          ...(enhanced ? ['chapter', 'transcript', 'chatTopic'] : []),
        ].includes(stamp.source) ||
        !inRange(stamp.seconds, play, end) ||
        stamp.seconds >= end
      )
        throw new Error('Invalid evidence time');
      sources.set(stamp.source, stamp.seconds);
    }
    if (
      (item.audioPeakTimestampSeconds ?? undefined) !== sources.get('audio') ||
      (item.chatPeakTimestampSeconds ?? undefined) !== sources.get('chat') ||
      (item.wording === 'transcript') !== sources.has('transcript') ||
      (item.wording === 'transcript' && !textSafe(item.topic, 32)) ||
      (item.origin !== 'conversation' &&
        (item.audioPeakTimestampSeconds ?? item.chatPeakTimestampSeconds) !==
          at)
    )
      throw new Error('Invalid evidence source');
  }
  let stop = 0;
  for (const row of [...(rows as MomentCandidate[])].sort(
    (a, b) => a.timestampSeconds - b.timestampSeconds,
  )) {
    if (
      row.playbackStartSeconds! < stop ||
      (!enhanced &&
        row.recognitionAnchorSeconds !== undefined &&
        row.recognitionAnchorSeconds < stop)
    )
      throw new Error('Overlapping scenes');
    stop = row.endSeconds!;
  }
}
