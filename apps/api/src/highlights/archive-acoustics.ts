import type { MomentCandidate } from './highlight-analysis.types';
import { record } from './archive-projection';

export const eventModel =
  '4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf';
export type AcousticMetrics = {
  version: 'yamnet-1' | 'yamnet-2';
  ranking?: 'laugh-1';
  modelSha256: string;
  status: 'ready' | 'unavailable' | 'over_budget';
  selectedSeconds: number;
  frames: number;
  seconds: number;
  cacheHit: boolean;
  added: number;
};

function validRun(
  e: unknown,
  duration: number,
  count: number,
): e is AcousticMetrics {
  if (
    !record(e) ||
    Object.keys(e).length !== (e.ranking === undefined ? 8 : 9) ||
    (e.ranking !== undefined && e.ranking !== 'laugh-1') ||
    (e.version !== 'yamnet-1' && e.version !== 'yamnet-2') ||
    (e.version === 'yamnet-2' && e.ranking !== 'laugh-1') ||
    e.modelSha256 !== eventModel ||
    typeof e.cacheHit !== 'boolean' ||
    typeof e.seconds !== 'number' ||
    !Number.isFinite(e.seconds) ||
    e.seconds < 0 ||
    typeof e.selectedSeconds !== 'number' ||
    !Number.isSafeInteger(e.selectedSeconds) ||
    e.selectedSeconds < 0 ||
    e.selectedSeconds > Math.ceil(duration * 0.05) ||
    typeof e.frames !== 'number' ||
    !Number.isSafeInteger(e.frames) ||
    e.frames < count ||
    e.frames > 3 * e.selectedSeconds ||
    count > 4 ||
    count > e.selectedSeconds ||
    e.added !== count
  )
    return false;
  if (e.status === 'ready') return duration <= 54000;
  return (
    (e.status === 'unavailable' ||
      (e.status === 'over_budget' && duration > 54000)) &&
    e.frames === 0 &&
    e.selectedSeconds === 0 &&
    !e.cacheHit
  );
}

// Extra sound scenes are a closed set of local templates, never free-form
// model or chat text. This pass may not change any ASR or basic anchors.
export function checkAcousticScenes(
  events: unknown,
  moments: MomentCandidate[],
  duration: number,
) {
  const extra = moments.filter((m) => m.origin === 'acoustic');
  if (events === undefined && extra.length === 0) return;
  if (!validRun(events, duration, extra.length))
    throw new Error('Invalid acoustic metadata');
  const prior = moments.filter((m) => m.origin !== 'acoustic');
  const lead = extra
    .filter((m) => m.category === 'laugh')
    .sort(
      (a, b) =>
        b.audioScore - a.audioScore || a.timestampSeconds - b.timestampSeconds,
    )[0];
  const bounded = events.ranking === 'laugh-1' && prior.length > 0;
  const ceiling = bounded
    ? Math.max(0, prior[Math.min(2, prior.length - 1)].rankScore! - 0.001)
    : 100;
  for (const m of extra) {
    const importance = 34 + 0.08 * m.audioScore;
    const expectedRank = Math.min(
      ceiling,
      bounded && m === lead && prior.length > 3
        ? 50 + 0.15 * m.audioScore
        : importance,
    );
    const t = m.timestampSeconds;
    const laugh = m.category === 'laugh';
    const reason = laugh ? 'laughterLike' : 'shoutLike';
    const near = moments.some(
      (other) =>
        other !== m &&
        (other.origin === 'acoustic'
          ? Math.abs(t - other.timestampSeconds) < 45
          : t >=
              Math.min(
                other.playbackStartSeconds! - 15,
                other.timestampSeconds - 32,
              ) &&
            t < Math.max(other.endSeconds! + 15, other.timestampSeconds + 33)),
    );
    if (
      !Number.isSafeInteger(t) ||
      t < 15 ||
      t >= duration - 12 ||
      near ||
      extra.filter((x) => x.category === m.category).length > 2 ||
      m.playbackStartSeconds! < t - 15 ||
      m.playbackStartSeconds! > t - 12 ||
      m.startSeconds !== t - 10 ||
      m.causeSeconds !== t ||
      m.endSeconds! < t + 9 ||
      m.endSeconds! > t + 14 ||
      m.audioPeakTimestampSeconds !== t ||
      m.chatPeakTimestampSeconds != null ||
      m.chatScore !== 0 ||
      m.reactionScore !== 0 ||
      m.participantCount !== 0 ||
      m.reactorCount !== 0 ||
      m.contentScore !== null ||
      m.topic !== undefined ||
      m.evidence !== 'tentative' ||
      m.evidenceTimes?.length !== 1 ||
      m.reasons?.length !== 1 ||
      m.reasons[0] !== reason ||
      m.category !== (laugh ? 'laugh' : 'voice') ||
      m.categories?.join('|') !== (laugh ? 'laugh|voice' : 'voice') ||
      Math.abs(m.rankScore! - expectedRank) > 0.00051 ||
      Math.abs(m.importance! - importance) > 0.00051 ||
      (bounded && moments.indexOf(m) < Math.min(3, prior.length)) ||
      m.wording !== 'signals' ||
      m.title !== (laugh ? '笑い声のような響き' : '叫び声のような音') ||
      m.description !==
        (laugh
          ? events.version === 'yamnet-2'
            ? '笑い声に似た響きが入る少し前から再生します。'
            : '普段より大きな音の中に、笑い声に似た響きがあります。'
          : '周りの音から、叫び声のような音が際立ちます。')
    )
      throw new Error('Invalid acoustic scene');
  }
}
