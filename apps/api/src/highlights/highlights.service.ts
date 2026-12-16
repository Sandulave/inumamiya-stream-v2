import {
  BadRequestException,
  Injectable,
  Optional,
  NotFoundException,
} from '@nestjs/common';
import { HighlightAnalysisLoader } from './highlight-analysis.loader';
import { scoreToStars } from './highlight-stars';
import {
  findClipsForMoment,
  isClipForVod,
  MomentClip,
  mapClipForMoment,
} from './highlight-clips';
import {
  AppTwitchClip,
  type ArchiveClipBatch,
  TwitchService,
} from '../twitch/twitch.service';
import {
  HighlightChapter,
  MomentCandidate,
  SceneStory,
  VisualizationTimeline,
} from './highlight-analysis.types';
import { ArchiveLibrary, type PublicStatus } from './archive-library.service';
import { presentedScene, scoreOf } from './archive-catalog';
import { momentCategories } from './highlight-analysis.types';
import { publishedThumbnails } from './archive-projection';
import { HighlightStorageService } from './highlight-storage.service';

const DEFAULT_HIGHLIGHT_BROADCASTER_LOGIN = 'inumamiya';

export type HighlightMomentSort =
  'timestamp' | 'audio' | 'chat' | 'clips' | 'recommended';

export type HighlightMomentQuery = {
  sort: HighlightMomentSort;
  minAudioStars?: number;
  minChatStars?: number;
  hasClips?: boolean;
  deferClips?: boolean;
};

export type HighlightMomentResponse = Pick<
  MomentCandidate,
  | 'title'
  | 'description'
  | 'category'
  | 'categories'
  | 'wording'
  | 'origin'
  | 'topic'
  | 'participantCount'
  | 'importance'
  | 'rankScore'
  | 'evidence'
  | 'evidenceTimes'
  | 'reasons'
  | 'startSeconds'
  | 'endSeconds'
  | 'causeSeconds'
> & {
  story?: SceneStory;
  sceneVersion?: string;
  voiceWindow?: { window: number; nearby: number };
  timestampSeconds: number;
  timestamp: string;
  playbackStartSeconds?: number;
  playbackStartTimestamp?: string;
  audioScore: number;
  audioRawScore?: number;
  audioStars: number;
  chatScore: number;
  chatRawScore?: number;
  chatStars: number;
  audioPeakTimestampSeconds?: number | null;
  audioPeakTimestamp?: string | null;
  chatPeakTimestampSeconds?: number | null;
  chatPeakTimestamp?: string | null;
  chatMessageCount10s?: number;
  chatMessageCount30s?: number;
  thumbnailUrl?: string | null;
  clipCount: number;
  clips: MomentClip[];
};

type ClipStatus = 'ready' | 'pending' | 'partial' | 'unavailable';

export type HighlightMomentsResponse = {
  vodId: string;
  momentCount: number;
  moments: HighlightMomentResponse[];
  status?: PublicStatus;
  communityClips?: MomentClip[];
  clipStatus?: ClipStatus;
};

export type HighlightTimelineResponse = {
  vodId: string;
  durationSeconds: number;
  points: VisualizationTimeline['points'];
};

export type HighlightChaptersResponse = {
  vodId: string;
  durationSeconds: number;
  chapters: HighlightChapter[];
};

@Injectable()
export class HighlightsService {
  constructor(
    private readonly analysisLoader: HighlightAnalysisLoader,
    private readonly twitchService: TwitchService,
    private readonly storageService: HighlightStorageService,
    @Optional() private readonly library?: ArchiveLibrary,
  ) {}

  private readonly clipRequests = new Map<string, Promise<ArchiveClipBatch>>();
  // Surface failures that occurred after a short first paint budget on the
  // next check. Without this, a slow failing endpoint looks pending forever.
  private readonly deferredClipErrors = new Map<
    string,
    Promise<ArchiveClipBatch>
  >();
  private async clipsForVod(
    id: string,
    duration?: number,
    defer = false,
  ): Promise<{ clips: AppTwitchClip[]; clipStatus: ClipStatus }> {
    const when = this.library?.knownDate(id);
    const key = when ? id + ':' + when + ':' + duration : 'channel';
    if (this.deferredClipErrors.delete(key))
      return { clips: [], clipStatus: 'unavailable' };
    const retrieve = () => {
      if (when && duration && this.twitchService.getArchiveClips) {
        return this.twitchService.getArchiveClips(
          DEFAULT_HIGHLIGHT_BROADCASTER_LOGIN,
          when,
          duration,
        );
      }
      return this.twitchService
        .getAllClipsByLogin(DEFAULT_HIGHLIGHT_BROADCASTER_LOGIN)
        .then((clips) => ({ clips, partial: clips.length >= 1000 }));
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const task =
        this.clipRequests.get(key) ??
        retrieve().finally(() => this.clipRequests.delete(key));
      this.clipRequests.set(key, task);
      const rows = await Promise.race([
        task,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), defer ? 200 : 2500);
        }),
      ]);
      if (!rows) {
        void task.catch(() => {
          if (this.deferredClipErrors.get(key) === task) return;
          this.deferredClipErrors.set(key, task);
          setTimeout(() => {
            if (this.deferredClipErrors.get(key) === task)
              this.deferredClipErrors.delete(key);
          }, 10_000).unref();
        });
        return { clips: [], clipStatus: 'pending' };
      }
      return {
        clips: rows.clips.filter(
          (clip) =>
            isClipForVod(clip, id) &&
            clip.vodOffset != null &&
            Number.isFinite(clip.vodOffset) &&
            clip.vodOffset >= 0 &&
            clip.vodOffset < (duration ?? Infinity) &&
            Number.isFinite(clip.duration) &&
            clip.duration > 0,
        ),
        clipStatus: rows.partial ? 'partial' : 'ready',
      };
    } catch {
      return { clips: [], clipStatus: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }

  async getVodMoments(
    vodId: string,
    query: HighlightMomentQuery,
  ): Promise<HighlightMomentsResponse> {
    this.library?.assertListed(vodId);
    const analysis = await this.analysisLoader.findByVodId(vodId);
    const [{ clips, clipStatus }, thumbnailTimestamps] = await Promise.all([
      this.clipsForVod(
        analysis.vodId,
        analysis.durationSeconds,
        query.deferClips &&
          !!this.library &&
          query.hasClips === undefined &&
          query.sort !== 'clips',
      ),
      publishedThumbnails(analysis) ??
        this.storageService
          .listThumbnailTimestamps(analysis.vodId)
          .catch(() => {
            console.warn(
              '[Highlights] Thumbnail list unavailable for VOD',
              analysis.vodId,
            );
            return new Set<number>();
          }),
    ]);

    // Availability and editor revisions can change during clip lookup.
    const data = this.library?.effective(analysis);
    const moments = (data?.moments ?? analysis.momentCandidates)
      .map((candidate) =>
        this.createMomentResponse(
          analysis.vodId,
          candidate,
          clips,
          thumbnailTimestamps,
        ),
      )
      .filter((moment) => this.matchesFilters(moment, query));

    this.sortMoments(moments, query.sort);

    return {
      vodId: analysis.vodId,
      momentCount: moments.length,
      ...(data
        ? {
            status: data.status,
            clipStatus,
            communityClips: clips.map(mapClipForMoment),
          }
        : {}),
      moments,
    };
  }

  async getVodThumbnail(
    vodId: string,
    timestampSeconds: string,
  ): Promise<Buffer> {
    this.library?.assertListed(vodId);
    const timestamp = this.parseThumbnailTimestamp(timestampSeconds);
    const thumbnail = await this.storageService.getThumbnail(vodId, timestamp);

    this.library?.assertListed(vodId);
    if (!thumbnail) {
      throw new NotFoundException(
        `Thumbnail for vodId ${vodId} at ${timestamp} was not found`,
      );
    }

    return thumbnail;
  }

  async getVodTimeline(vodId: string): Promise<HighlightTimelineResponse> {
    this.library?.assertListed(vodId);
    const analysis = await this.analysisLoader.findByVodId(vodId);
    this.library?.assertListed(vodId, analysis);
    const timeline = analysis.visualizationTimeline;

    if (!timeline) {
      throw new NotFoundException(`Timeline for vodId ${vodId} was not found`);
    }

    return {
      vodId: analysis.vodId,
      durationSeconds: timeline.durationSeconds,
      points: timeline.points,
    };
  }

  async getVodChapters(vodId: string): Promise<HighlightChaptersResponse> {
    this.library?.assertListed(vodId);
    const analysis = await this.analysisLoader.findByVodId(vodId);
    this.library?.assertListed(vodId, analysis);

    return {
      vodId: analysis.vodId,
      durationSeconds: this.getAnalysisDurationSeconds(analysis),
      chapters: analysis.chapters ?? [],
    };
  }

  parseSort(sort?: string): HighlightMomentSort {
    if (!sort || sort === 'timestamp') {
      return 'timestamp';
    }

    if (
      sort === 'recommended' ||
      sort === 'audio' ||
      sort === 'chat' ||
      sort === 'clips'
    ) {
      return sort;
    }

    throw new BadRequestException(
      'sort must be recommended, timestamp, audio, chat, or clips',
    );
  }

  parseStars(value: string | undefined, fieldName: string): number | undefined {
    if (value === undefined) {
      return undefined;
    }

    const parsed = Number(value);

    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
      throw new BadRequestException(
        `${fieldName} must be an integer from 0 to 5`,
      );
    }

    return parsed;
  }

  parseHasClips(value?: string): boolean | undefined {
    if (value === undefined) {
      return undefined;
    }

    if (value === 'true') {
      return true;
    }

    if (value === 'false') {
      return false;
    }

    throw new BadRequestException('hasClips must be true or false');
  }

  private createMomentResponse(
    vodId: string,
    candidate: MomentCandidate,
    clips: AppTwitchClip[],
    thumbnailTimestamps: Set<number>,
  ): HighlightMomentResponse {
    const matchedClips = findClipsForMoment(candidate, clips);
    const thumbnailTimestamp = this.normalizeMomentTimestamp(
      candidate.timestampSeconds,
    );
    const thumbnailUrl = thumbnailTimestamps.has(thumbnailTimestamp)
      ? this.createThumbnailUrl(vodId, thumbnailTimestamp)
      : null;

    return {
      timestampSeconds: candidate.timestampSeconds,
      ...((candidate.category &&
        momentCategories.includes(candidate.category)) ||
      candidate.wording === 'editor'
        ? {
            ...presentedScene(candidate),
            importance: scoreOf(candidate),
          }
        : {}),
      timestamp: candidate.timestamp,
      playbackStartSeconds: candidate.playbackStartSeconds,
      playbackStartTimestamp: candidate.playbackStartTimestamp,
      audioScore: candidate.audioScore,
      audioRawScore: candidate.audioRawScore,
      audioStars: scoreToStars(candidate.audioScore),
      chatScore: candidate.chatScore,
      chatRawScore: candidate.chatRawScore,
      chatStars: scoreToStars(candidate.chatScore),
      audioPeakTimestampSeconds: candidate.audioPeakTimestampSeconds,
      audioPeakTimestamp: candidate.audioPeakTimestamp,
      chatPeakTimestampSeconds: candidate.chatPeakTimestampSeconds,
      chatPeakTimestamp: candidate.chatPeakTimestamp,
      chatMessageCount10s: candidate.chatMessageCount10s,
      chatMessageCount30s: candidate.chatMessageCount30s,
      thumbnailUrl,
      clipCount: matchedClips.length,
      clips: matchedClips,
    };
  }

  private matchesFilters(
    moment: HighlightMomentResponse,
    query: HighlightMomentQuery,
  ): boolean {
    if (
      query.minAudioStars !== undefined &&
      moment.audioStars < query.minAudioStars
    ) {
      return false;
    }

    if (
      query.minChatStars !== undefined &&
      moment.chatStars < query.minChatStars
    ) {
      return false;
    }

    if (query.hasClips === true && moment.clipCount === 0) {
      return false;
    }

    if (query.hasClips === false && moment.clipCount > 0) {
      return false;
    }

    return true;
  }

  private sortMoments(
    moments: HighlightMomentResponse[],
    sort: HighlightMomentSort,
  ) {
    moments.sort((a, b) => {
      if (sort === 'recommended')
        return (
          (b.rankScore ?? Math.max(b.audioScore, b.chatScore)) -
          (a.rankScore ?? Math.max(a.audioScore, a.chatScore))
        );
      if (sort === 'audio') {
        return (
          b.audioScore - a.audioScore || a.timestampSeconds - b.timestampSeconds
        );
      }

      if (sort === 'chat') {
        return (
          b.chatScore - a.chatScore || a.timestampSeconds - b.timestampSeconds
        );
      }

      if (sort === 'clips') {
        return (
          b.clipCount - a.clipCount || a.timestampSeconds - b.timestampSeconds
        );
      }

      return a.timestampSeconds - b.timestampSeconds;
    });
  }

  private createThumbnailUrl(
    vodId: string,
    timestampSeconds: number,
  ): string | null {
    return `/highlights/vods/${encodeURIComponent(
      vodId,
    )}/thumbnails/${timestampSeconds}`;
  }

  private normalizeMomentTimestamp(timestampSeconds: number): number {
    return Math.max(0, Math.floor(timestampSeconds));
  }

  private parseThumbnailTimestamp(value: string): number {
    if (!/^\d+$/.test(value)) {
      throw new BadRequestException(
        'timestampSeconds must be a non-negative integer',
      );
    }

    return Number(value);
  }

  private getAnalysisDurationSeconds(analysis: {
    durationSeconds?: number;
    visualizationTimeline?: VisualizationTimeline;
  }): number {
    if (
      typeof analysis.durationSeconds === 'number' &&
      Number.isFinite(analysis.durationSeconds)
    ) {
      return analysis.durationSeconds;
    }

    return analysis.visualizationTimeline?.durationSeconds ?? 0;
  }
}
