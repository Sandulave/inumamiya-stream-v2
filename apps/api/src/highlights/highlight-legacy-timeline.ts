import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { VisualizationTimeline } from './highlight-analysis.types';
import { MAX_TIMELINE_POINTS } from './highlight-worker.validation';

// Optional legacy CSV import. Fresh worker results always embed their own timeline.
type TimelineCsvRow = {
  timestampSeconds: number;
  audioDelta: number;
  eventChatScore: number;
  chatMessageCount10s: number;
};

export async function readLegacyTimeline(
  analyzerOutputDir: string,
  durationSeconds: unknown,
): Promise<VisualizationTimeline | undefined> {
  const csvPath = join(analyzerOutputDir, 'timeline.csv');
  let raw: string;

  try {
    raw = await readFile(csvPath, 'utf8');
  } catch {
    return undefined;
  }

  const rows = parseTimelineCsv(raw);

  if (rows.length === 0) {
    return {
      durationSeconds: getTimelineDuration(durationSeconds, rows),
      maxPoints: MAX_TIMELINE_POINTS,
      source: 'timeline.csv',
      points: [],
    };
  }

  let maxAudioDelta = 0;
  let maxChatCount = 0;
  for (const row of rows) {
    maxAudioDelta = Math.max(maxAudioDelta, row.audioDelta);
    maxChatCount = Math.max(maxChatCount, row.chatMessageCount10s);
  }
  const bucketCount = Math.min(MAX_TIMELINE_POINTS, rows.length);
  const bucketSize = Math.ceil(rows.length / bucketCount);
  const points: VisualizationTimeline['points'] = [];

  for (let start = 0; start < rows.length; start += bucketSize) {
    const bucket = rows.slice(start, start + bucketSize);
    const audioPeak = bucket.reduce((best, row) =>
      row.audioDelta > best.audioDelta ? row : best,
    );
    const chatPeak = bucket.reduce((best, row) =>
      row.chatMessageCount10s > best.chatMessageCount10s ||
      (row.chatMessageCount10s === best.chatMessageCount10s &&
        row.eventChatScore > best.eventChatScore)
        ? row
        : best,
    );
    const first = bucket[0];
    const last = bucket[bucket.length - 1];

    points.push({
      timestampSeconds: roundNumber(
        (first.timestampSeconds + last.timestampSeconds) / 2,
      ),
      audio: {
        level:
          maxAudioDelta > 0
            ? roundNumber(
                (Math.max(0, audioPeak.audioDelta) / maxAudioDelta) * 100,
              )
            : 0,
        rawDelta: roundNumber(audioPeak.audioDelta),
        peakTimestampSeconds: roundNumber(audioPeak.timestampSeconds),
      },
      chat: {
        level:
          maxChatCount > 0
            ? roundNumber(
                (Math.max(0, chatPeak.chatMessageCount10s) / maxChatCount) *
                  100,
              )
            : 0,
        messageCount10s: chatPeak.chatMessageCount10s,
        rawScore: roundNumber(chatPeak.eventChatScore),
        peakTimestampSeconds: roundNumber(chatPeak.timestampSeconds),
      },
    });
  }

  return {
    durationSeconds: getTimelineDuration(durationSeconds, rows),
    maxPoints: MAX_TIMELINE_POINTS,
    source: 'timeline.csv',
    points,
  };
}

function parseTimelineCsv(raw: string): TimelineCsvRow[] {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);

  if (lines.length < 2) {
    return [];
  }

  const headers = parseCsvLine(lines[0]).map((header, index) =>
    index === 0 ? header.replace(/^\uFEFF/, '') : header,
  );
  const rows: TimelineCsvRow[] = [];

  for (const line of lines.slice(1)) {
    const values = parseCsvLine(line);
    const row = new Map<string, string>();

    for (const [index, header] of headers.entries()) {
      row.set(header, values[index] ?? '');
    }

    const timestampSeconds = parseFiniteNumber(row.get('timestamp_seconds'));

    if (timestampSeconds === null) {
      continue;
    }

    rows.push({
      timestampSeconds,
      audioDelta: parseFiniteNumber(row.get('audio_delta')) ?? 0,
      eventChatScore: parseFiniteNumber(row.get('event_chat_score')) ?? 0,
      chatMessageCount10s: Math.max(
        0,
        Math.floor(parseFiniteNumber(row.get('chat_message_count_10s')) ?? 0),
      ),
    });
  }

  return rows;
}

function getTimelineDuration(
  durationSeconds: unknown,
  rows: TimelineCsvRow[],
): number {
  if (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)) {
    return roundNumber(Math.max(0, durationSeconds));
  }

  return roundNumber(rows.at(-1)?.timestampSeconds ?? 0);
}

function parseFiniteNumber(value: string | undefined): number | null {
  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
}

function roundNumber(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseCsvLine(line: string): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];

    if (char === '"' && next === '"') {
      current += '"';
      index += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (char === ',' && !inQuotes) {
      values.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  values.push(current);

  return values;
}
