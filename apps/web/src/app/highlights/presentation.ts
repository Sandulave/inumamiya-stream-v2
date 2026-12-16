import type { AnalysisStatus, HighlightMoment } from './types';

export function hasTopic(moment: HighlightMoment) {
  if (moment.story)
    return (
      ['exchange', 'speech', 'chat'].includes(moment.story.kind) ||
      !!moment.story.titleEdited ||
      !!moment.story.descriptionEdited
    );
  return !!moment.topic || (moment.wording === 'editor' && !!moment.description);
}

// An optional reading order, independent of the analyzer's ranking.
// Keep the original ranking within every group, then the original time.
export function storyPriority(m: HighlightMoment) {
  if (!hasTopic(m)) return 0;
  if (m.story?.titleEdited || m.story?.descriptionEdited || m.story?.kind === 'exchange') return 3;
  if (m.story?.kind === 'speech' || m.wording === 'transcript') return 2;
  return 1;
}
export function byStory(a: HighlightMoment, b: HighlightMoment) {
  const score = (m: HighlightMoment) => m.rankScore ?? Math.max(m.audioScore, m.chatScore);
  return (
    storyPriority(b) - storyPriority(a) || score(b) - score(a) || a.timestampSeconds - b.timestampSeconds
  );
}

export function clockTime(seconds: number) {
  const t = Math.max(0, Math.floor(seconds));
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

export function playbackStart(m: HighlightMoment) {
  // Legacy shared links used a five-second lead on this page.
  const at = m.timestampSeconds;
  const suggested = m.endSeconds != null || m.wording === 'editor' ? m.playbackStartSeconds : undefined;
  return Math.max(
    0,
    Math.floor(
      suggested != null && Number.isFinite(suggested) && suggested >= 0 && suggested <= at
        ? suggested
        : at - 5,
    ),
  );
}

// Identical rules on the server (initial panel) and client (chronological log).
// Editorial wording can deliberately omit a detail. Never reintroduce it here.
export function archiveTurns(m: HighlightMoment) {
  if (!m.story || m.story.titleEdited || m.story.descriptionEdited) return [];
  const turns = m.story.evidence.filter(
    (e) => e.label && e.seconds >= playbackStart(m) && e.seconds < (m.endSeconds ?? Infinity),
  );
  return turns.some((e) => e.source === 'chat') ? turns : [];
}

export function statusLabel(status?: AnalysisStatus | null) {
  if (!status) return '';
  const basic = {
    unknown: '',
    waiting: '解析待ち',
    analyzing: '基本解析中',
    complete: '基本解析済み',
    partial: '一部のみ解析済み',
    expired: 'アーカイブの公開終了',
    unavailable: '解析できませんでした',
  }[status.state];
  const extra = {
    none: '',
    pending: '会話の解析待ち',
    running: '会話を解析中',
    complete: status.speechSeconds ? '音声認識 ' + status.speechSeconds + '秒分' : '会話も解析済み',
    unavailable: '会話の解析なし',
  }[status.advanced];
  return [basic, extra].filter(Boolean).join(' ・ ');
}
