export type HighlightClip = {
  id: string;
  title: string;
  url: string;
  embedUrl: string;
  thumbnailUrl: string;
  viewCount: number;
  creatorName: string;
  duration: number;
  vodOffset: number;
  createdAt: string;
};

export const highlightKinds = {
  laugh: '笑い',
  surprise: '驚き・ハプニング',
  excitement: '応援・熱戦',
  interaction: 'やり取り',
  voice: '声の変化',
  talk: '雑談・話題',
  other: 'その他',
} as const;

export type HighlightKind = keyof typeof highlightKinds;
export type AnalysisStatus = {
  state: 'unknown' | 'waiting' | 'analyzing' | 'complete' | 'partial' | 'unavailable' | 'expired';
  availability: 'available' | 'unknown' | 'expired';
  advanced: 'none' | 'pending' | 'running' | 'complete' | 'unavailable';
  audio?: boolean;
  chat?: boolean;
  speechSeconds?: number;
  revision?: string;
  version?: string;
  archive?: { title: string; createdAt: string; durationSeconds: number };
};

export type HighlightStory = {
  version: string;
  kind: 'exchange' | 'speech' | 'chat' | 'reaction' | 'sound';
  reason: string;
  evidence: { source: 'speech' | 'chat'; seconds: number; label?: string }[];
  titleEdited?: true;
  descriptionEdited?: true;
};

export type HighlightMoment = {
  sceneVersion?: string;
  story?: HighlightStory;
  voiceWindow?: { window: number; nearby: number };
  title?: string | null;
  description?: string | null;
  category?: HighlightKind;
  categories?: HighlightKind[];
  topic?: string;
  wording?: 'signals' | 'transcript' | 'editor';
  origin?: 'conversation' | 'acoustic';
  importance?: number;
  rankScore?: number;
  reasons?: string[];
  participantCount?: number;
  evidence?: 'multiple' | 'single' | 'tentative';
  evidenceTimes?: {
    source: 'audio' | 'chat' | 'transcript' | 'chapter' | 'chatTopic';
    seconds: number;
  }[];
  startSeconds?: number;
  causeSeconds?: number;
  endSeconds?: number;
  timestampSeconds: number;
  timestamp: string;
  playbackStartSeconds?: number;
  playbackStartTimestamp?: string;
  /** Moment timestamp付近のフレーム画像。再生開始位置ではなく候補時刻そのもののサムネイル想定。 */
  thumbnailUrl?: string | null;
  audioScore: number;
  audioStars: number;
  chatScore: number;
  chatStars: number;
  audioPeakTimestampSeconds?: number | null;
  audioPeakTimestamp?: string | null;
  chatPeakTimestampSeconds?: number | null;
  chatPeakTimestamp?: string | null;
  chatMessageCount10s?: number;
  clipCount: number;
  clips: HighlightClip[];
};

export type HighlightMomentsResponse = {
  status?: AnalysisStatus;
  communityClips?: HighlightClip[];
  clipStatus?: 'ready' | 'partial' | 'pending' | 'unavailable';
  vodId: string;
  momentCount: number;
  moments: HighlightMoment[];
};

export type HighlightTimelinePoint = {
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

export type HighlightTimelineResponse = {
  vodId: string;
  durationSeconds: number;
  points: HighlightTimelinePoint[];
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

export type HighlightChaptersResponse = {
  vodId: string;
  durationSeconds: number;
  chapters: HighlightChapter[];
};

export type HighlightSort = 'timestamp' | 'audio' | 'chat' | 'clips' | 'recommended';

export type HighlightFilters = {
  sort: HighlightSort;
  minAudioStars: number;
  minChatStars: number;
  hasClips?: boolean;
};
