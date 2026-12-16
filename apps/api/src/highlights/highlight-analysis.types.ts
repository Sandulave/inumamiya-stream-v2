export type NumericStatistics = Record<string, number>;

export type ScoreStatistics = {
  audio?: NumericStatistics;
  chat?: NumericStatistics;
  [key: string]: NumericStatistics | undefined;
};

export type RawScoreStatistics = {
  audioDelta?: NumericStatistics;
  eventChatScore?: NumericStatistics;
  [key: string]: NumericStatistics | undefined;
};

export const momentCategories = [
  'laugh',
  'surprise',
  'excitement',
  'interaction',
  'voice',
  'talk',
  'other',
] as const;
export type MomentCategory = (typeof momentCategories)[number];
export type MomentEvidence = {
  source: 'audio' | 'chat' | 'chapter' | 'transcript' | 'chatTopic';
  seconds: number;
};
// The symbol cannot be supplied via an old/public JSON file. Presentation
// is computed after validation, never embedded in a published snapshot.
export const STORY = Symbol('scene story');
export type SceneStory = {
  version: string;
  kind: 'exchange' | 'speech' | 'chat' | 'reaction' | 'sound';
  reason: string;
  evidence: { source: 'speech' | 'chat'; seconds: number; label?: string }[];
  titleEdited?: true;
  descriptionEdited?: true;
};
export type MomentCandidate = {
  [STORY]?: SceneStory;
  title?: string | null;
  description?: string | null;
  category?: MomentCategory;
  categories?: MomentCategory[];
  reasons?: string[];
  evidence?: 'multiple' | 'single' | 'tentative';
  evidenceTimes?: MomentEvidence[];
  wording?: 'signals' | 'transcript' | 'editor';
  origin?: 'conversation' | 'acoustic';
  topic?: string;
  importance?: number;
  rankScore?: number;
  participantCount?: number;
  reactorCount?: number;
  reactionScore?: number;
  contentScore?: number | null;
  startSeconds?: number;
  causeSeconds?: number;
  recognitionAnchorSeconds?: number;
  endSeconds?: number;
  timestampSeconds: number;
  timestamp: string;
  playbackStartSeconds?: number;
  playbackStartTimestamp?: string;
  audioScore: number;
  audioRawScore?: number;
  chatScore: number;
  chatRawScore?: number;
  audioPeakTimestampSeconds?: number | null;
  audioPeakTimestamp?: string | null;
  chatPeakTimestampSeconds?: number | null;
  chatPeakTimestamp?: string | null;
  chatMessageCount10s?: number;
  chatMessageCount30s?: number;
  [key: string]: unknown;
};

export type VisualizationTimelinePoint = {
  timestampSeconds: number;
  audio: {
    level: number;
    rawDelta: number;
    peakTimestampSeconds: number;
  };
  chat: {
    level: number;
    messageCount10s: number;
    rawScore: number;
    peakTimestampSeconds: number;
  };
};

export type VisualizationTimeline = {
  durationSeconds: number;
  maxPoints: number;
  source: 'timeline.csv' | 'samples';
  points: VisualizationTimelinePoint[];
};

export type HighlightChapter = {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  categoryName: string;
  gameName?: string;
  gameId?: string;
  type?: string;
  title?: string;
  thumbnailUrl?: string;
};

export type HighlightAnalysis = {
  thumbnailSeconds?: number[];
  source?: string;
  durationSeconds?: number;
  sampleIntervalSeconds?: number;
  chatJsonSource?: string;
  vodOffsetSeconds?: number;
  scoreStatistics?: ScoreStatistics;
  rawScoreStatistics?: RawScoreStatistics;
  visualizationTimeline?: VisualizationTimeline;
  chapters?: HighlightChapter[];
  momentCandidates: MomentCandidate[];
  vodId: string;
  [key: string]: unknown;
};
