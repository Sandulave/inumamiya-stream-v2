import { checkAcousticScenes, type AcousticMetrics } from './archive-acoustics';
import type { DatabaseSync } from 'node:sqlite';
import type {
  HighlightAnalysis,
  MomentCandidate,
} from './highlight-analysis.types';
import {
  baseId,
  checkMoments,
  inputAvailability,
  record,
  textSafe,
} from './archive-projection';
export type Segment = {
  start: number;
  end: number;
  text: string;
  likelyRead?: true;
  privateWindow?: true;
  center: number;
  origin: 'candidate' | 'conversation';
};
export type RecognitionRuntime = {
  platform: 'linux' | 'windows' | 'macos' | 'other';
  cliSha256: string;
  threads: number;
};

function validRuntime(runtime: unknown): runtime is RecognitionRuntime {
  // Accept only the fields safe to include in a private comparison export.
  return (
    record(runtime) &&
    Object.keys(runtime).length === 3 &&
    typeof runtime.platform === 'string' &&
    ['linux', 'windows', 'macos', 'other'].includes(runtime.platform) &&
    typeof runtime.cliSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(runtime.cliSha256) &&
    typeof runtime.threads === 'number' &&
    Number.isInteger(runtime.threads) &&
    runtime.threads >= 1 &&
    runtime.threads <= 4
  );
}

export type Supplement = {
  schema: 1;
  vodId: string;
  durationSeconds: number;
  baseId: string;
  recognition: {
    language: string;
    readoutCheck?: 'bigrams-1' | 'bigrams-2';
    engine: string;
    selectionVersion?: string;
    runtime?: RecognitionRuntime;
    events?: AcousticMetrics;
    modelSha256: string;
    accepted: number;
    selected: number;
    completed: number;
    cacheHits: number;
    selectedSeconds: number;
    recognizedSeconds: number;
    seconds: number;
    failed: number;
  };
  segments: Segment[];
  moments: MomentCandidate[];
  version: string;
  selectorVersion: string;
  topics: { seconds: number; source: 'transcript'; topic: string }[];
};

function supportsConversation(m: MomentCandidate, segments: Segment[]) {
  // A probe has no measured signal peak. Only distinct speech inside this
  // scene can support it, never a pair of duplicates or a candidate window.
  const words = new Set(
    segments
      .filter(
        (s) =>
          s.origin === 'conversation' &&
          s.center === m.probeCenter &&
          s.start >= m.playbackStartSeconds! &&
          s.end <= m.endSeconds!,
      )
      .map((s) => s.text.normalize('NFKC').toLowerCase().trim()),
  );
  return words.size >= 2;
}

export function validateSupplement(
  input: unknown,
  base: HighlightAnalysis,
  expectedModel?: string,
): Supplement {
  const duration = base.durationSeconds;
  const recognition = record(input) ? input.recognition : null;
  if (
    !duration ||
    !record(input) ||
    input.schema !== 1 ||
    input.vodId !== base.vodId ||
    input.durationSeconds !== duration ||
    !baseId(base) ||
    input.baseId !== baseId(base) ||
    !record(recognition) ||
    recognition.language !== 'ja' ||
    (recognition.readoutCheck !== undefined &&
      ((recognition.readoutCheck !== 'bigrams-1' &&
        recognition.readoutCheck !== 'bigrams-2') ||
        !record(base.analysis) ||
        inputAvailability(base.analysis).chat !== true)) ||
    typeof recognition.engine !== 'string' ||
    !/^[a-zA-Z0-9._-]{1,60}$/.test(recognition.engine) ||
    (recognition.selectionVersion !== undefined &&
      (typeof recognition.selectionVersion !== 'string' ||
        !/^[a-zA-Z0-9._-]{1,60}$/.test(recognition.selectionVersion))) ||
    (recognition.runtime !== undefined && !validRuntime(recognition.runtime)) ||
    typeof recognition.modelSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(recognition.modelSha256) ||
    (expectedModel && recognition.modelSha256 !== expectedModel) ||
    !Array.isArray(input.segments) ||
    input.segments.length > 2000 ||
    recognition.accepted !== input.segments.length ||
    recognition.completed !== recognition.selected ||
    recognition.failed !== 0 ||
    typeof recognition.seconds !== 'number' ||
    !Number.isFinite(recognition.seconds) ||
    recognition.seconds < 0
  ) {
    throw new Error('Invalid advanced analysis');
  }
  for (const key of [
    'completed',
    'selected',
    'cacheHits',
    'selectedSeconds',
    'recognizedSeconds',
  ]) {
    const value = recognition[key];
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > (key.endsWith('Seconds') ? 1440 : 24)
    )
      throw new Error('Invalid ASR count');
  }
  if (
    Number(recognition.cacheHits) > Number(recognition.selected) ||
    Number(recognition.recognizedSeconds) >
      Number(recognition.selectedSeconds) ||
    (input.segments.length > 0 && recognition.selected === 0)
  )
    throw new Error('Invalid ASR budget');
  let last = -1;
  const anchors = new Set(base.momentCandidates.map((m) => m.timestampSeconds));
  for (const row of input.segments as unknown[]) {
    if (
      !record(row) ||
      typeof row.start !== 'number' ||
      typeof row.end !== 'number' ||
      typeof row.center !== 'number' ||
      ![row.start, row.end, row.center].every(Number.isFinite) ||
      row.start < 0 ||
      row.start < last ||
      row.end <= row.start ||
      row.end > duration ||
      row.center < 0 ||
      row.center >= duration ||
      Math.abs(row.center - row.start) > 60 ||
      (row.origin !== 'conversation' &&
        (row.origin !== 'candidate' || !anchors.has(row.center))) ||
      (row.likelyRead !== undefined &&
        (row.likelyRead !== true || !recognition.readoutCheck)) ||
      (row.privateWindow !== undefined && row.privateWindow !== true) ||
      !textSafe(row.text, 320) ||
      row.text.length > 320 ||
      !row.text.trim() ||
      /[<>{}@\p{Cc}\p{Cf}]|https?:/iu.test(row.text)
    ) {
      throw new Error('Invalid ASR segment');
    }
    last = row.start;
  }
  if (
    !textSafe(input.version, 64) ||
    !textSafe(input.selectorVersion, 64) ||
    !Array.isArray(input.topics) ||
    input.topics.length > 96 ||
    !(input.topics as unknown[]).every(
      (row) =>
        record(row) &&
        row.source === 'transcript' &&
        textSafe(row.topic, 32) &&
        typeof row.seconds === 'number' &&
        row.seconds >= 0 &&
        row.seconds < duration,
    )
  )
    throw new Error('Invalid topic metadata');
  checkMoments(input.moments, duration, true);
  checkAcousticScenes(recognition.events, input.moments, duration);
  const retained = new Map(
    base.momentCandidates.map((m) => [m.timestampSeconds, m]),
  );
  const segments = input.segments as Segment[];
  for (const m of input.moments) {
    const old = retained.get(m.timestampSeconds);
    if (old) {
      if (
        m.origin !== undefined ||
        [
          'recognitionAnchorSeconds',
          'audioPeakTimestampSeconds',
          'chatPeakTimestampSeconds',
          'audioScore',
          'chatScore',
          'participantCount',
          'reactorCount',
          'category',
          'importance',
          'reactionScore',
          'evidence',
        ].some((key) => m[key] !== old[key]) ||
        m.rankScore! < old.rankScore! ||
        m.rankScore! > old.rankScore! + 9.001 ||
        (m.wording === 'signals' &&
          (m.title !== old.title || m.description !== old.description))
      )
        throw new Error('Unexpected base mutation');
      retained.delete(m.timestampSeconds);
    } else if (m.origin === 'acoustic') {
      continue; // Independently validated by checkAcousticScenes.
    } else if (
      m.origin !== 'conversation' ||
      m.category !== 'talk' ||
      m.wording !== 'transcript' ||
      m.audioPeakTimestampSeconds != null ||
      m.chatPeakTimestampSeconds != null ||
      m.audioScore ||
      m.chatScore ||
      m.participantCount !== 0 ||
      m.reactorCount !== 0 ||
      m.reactionScore !== 0 ||
      m.rankScore! > 42 ||
      !supportsConversation(m, segments)
    )
      throw new Error('Unsupported ASR scene');
    if (m.wording === 'transcript') {
      const time = m.evidenceTimes?.find(
        (s) => s.source === 'transcript',
      )?.seconds;
      if (
        !segments.some(
          (s) =>
            s.origin === (old ? 'candidate' : 'conversation') &&
            s.center === (old ? m.timestampSeconds : m.probeCenter) &&
            s.start === time &&
            s.start >= m.playbackStartSeconds! &&
            s.end <= m.endSeconds! &&
            (old !== undefined || Math.floor(s.start) === m.timestampSeconds),
        ) ||
        !input.topics.some(
          (row: unknown) =>
            record(row) && row.seconds === time && row.topic === m.topic,
        )
      )
        throw new Error('Missing topic evidence');
    }
  }
  if (
    retained.size ||
    input.topics.length !==
      input.moments.filter((m) => m.wording === 'transcript').length
  )
    throw new Error('Incomplete context');
  return input as Supplement;
}

export function supplementStatus(data: Supplement) {
  return data.segments.length || data.recognition.events?.added
    ? 'complete'
    : 'no_speech';
}

export function getSupplement(
  db: DatabaseSync,
  base: HighlightAnalysis,
): Supplement | null {
  const id = baseId(base);
  if (!id) return null;
  try {
    const row = db
      .prepare('SELECT payload FROM enhancements WHERE vodId=? AND baseId=?')
      .get(base.vodId, id);
    if (row && typeof row.payload === 'string')
      return validateSupplement(JSON.parse(row.payload), base);
  } catch {
    // An unreadable supplement is never a reason to hide the base result.
  }
  return null;
}
