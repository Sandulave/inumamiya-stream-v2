import { validateProjectionMetadata } from './archive-projection';
import type { HighlightAnalysis } from './highlight-analysis.types';

export const MAX_TIMELINE_POINTS = 1800;
export class IncompleteAnalysisError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLevel(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

// These checks apply to freshly prepared results only. Older published JSON can
// omit the timeline, source metadata and optional moment fields.
export function validatePreparedAnalysis(
  analysis: HighlightAnalysis,
  duration?: number,
) {
  const { visualizationTimeline: timeline, sampleIntervalSeconds: interval } =
    analysis;
  if (
    !duration ||
    analysis.durationSeconds !== duration ||
    !interval ||
    !Number.isFinite(interval) ||
    interval < 0.001 ||
    interval > 60 ||
    timeline?.durationSeconds !== duration ||
    timeline.source !== 'samples' ||
    timeline.maxPoints !== MAX_TIMELINE_POINTS ||
    !Array.isArray(timeline.points)
  ) {
    throw new IncompleteAnalysisError('Invalid V2 timeline metadata');
  }

  const details = analysis.analysis;
  const sources = isRecord(details) ? details.sources : undefined;
  const versions = isRecord(details) ? details.featureVersions : undefined;
  if (
    !isRecord(details) ||
    typeof details.algorithmVersion !== 'string' ||
    !details.algorithmVersion.trim() ||
    typeof details.settingsSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(details.settingsSha256) ||
    !isRecord(sources) ||
    !isRecord(versions)
  ) {
    throw new IncompleteAnalysisError('Missing V2 analysis metadata');
  }
  const signals = ['audio', 'chat'] as const;
  const missing = signals.filter((signal) => {
    const input = sources[signal];
    const version = versions[signal];
    if (
      !isRecord(input) ||
      (input.status !== 'available' && input.status !== 'missing') ||
      typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1
    ) {
      throw new IncompleteAnalysisError('Invalid V2 source metadata');
    }
    if (
      signal === 'chat' &&
      input.status === 'available' &&
      (typeof input.messageCount !== 'number' ||
        !Number.isSafeInteger(input.messageCount) ||
        input.messageCount < 0)
    ) {
      throw new IncompleteAnalysisError('Invalid V2 chat count');
    }
    return input.status === 'missing';
  });
  if (missing.length === signals.length)
    throw new IncompleteAnalysisError('No V2 input');

  // Match visualization.py's chronological buckets. Checking only the declared
  // duration would allow a truncated graph or a peak in the wrong time range.
  const samples = Math.ceil(duration / interval);
  const step = Math.max(1, Math.ceil(samples / MAX_TIMELINE_POINTS));
  if (timeline.points.length !== Math.ceil(samples / step)) {
    throw new IncompleteAnalysisError('Incomplete V2 timeline');
  }
  const inRange = (value: number) =>
    Number.isFinite(value) && value >= 0 && value < duration;
  for (const [index, point] of timeline.points.entries()) {
    const first = index * step * interval;
    const last = Math.min(samples - 1, (index + 1) * step - 1) * interval;
    // The analyzer emits timestamps to three decimal places.
    const inBucket = (value: number) =>
      inRange(value) && value >= first - 0.00051 && value <= last + 0.00051;
    if (
      !point?.audio ||
      !point.chat ||
      !inRange(point.timestampSeconds) ||
      Math.abs(point.timestampSeconds - (first + last) / 2) > 0.00101 ||
      !isLevel(point.audio.level) ||
      !isLevel(point.chat.level) ||
      !Number.isFinite(point.audio.rawDelta) ||
      !Number.isFinite(point.chat.rawScore) ||
      !Number.isSafeInteger(point.chat.messageCount10s) ||
      point.chat.messageCount10s < 0 ||
      !inBucket(point.audio.peakTimestampSeconds) ||
      !inBucket(point.chat.peakTimestampSeconds)
    ) {
      throw new IncompleteAnalysisError('Invalid V2 timeline point ' + index);
    }
  }
  for (const moment of analysis.momentCandidates) {
    const {
      timestampSeconds,
      playbackStartSeconds,
      audioPeakTimestampSeconds,
      chatPeakTimestampSeconds,
    } = moment;
    if (
      !inRange(timestampSeconds) ||
      !isLevel(moment.audioScore) ||
      !isLevel(moment.chatScore) ||
      typeof moment.timestamp !== 'string' ||
      !moment.timestamp.trim() ||
      (playbackStartSeconds !== undefined &&
        (!inRange(playbackStartSeconds) ||
          playbackStartSeconds > timestampSeconds)) ||
      (audioPeakTimestampSeconds != null &&
        !inRange(audioPeakTimestampSeconds)) ||
      (chatPeakTimestampSeconds != null && !inRange(chatPeakTimestampSeconds))
    ) {
      throw new IncompleteAnalysisError('Invalid V2 moment');
    }
  }
  try {
    validateProjectionMetadata(analysis, missing);
  } catch {
    throw new IncompleteAnalysisError('Invalid V2 scene projection');
  }
  return missing;
}
