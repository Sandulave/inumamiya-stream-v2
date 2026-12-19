import {
  ArchiveMonitor,
  numericSetting,
  pipelineMetrics,
} from './archive-monitor';
import {
  bindPublication,
  ArchiveIndexFailure,
  failureCode,
  atomic,
  missingPublication,
  parseTwitchDuration,
  observeArchives,
  type WorkOrder,
  control,
  setControl,
} from './archive-database';
import { runAdvanced } from './archive-advanced';
import {
  announceArchivePublication,
  DISCORD_WEBHOOK_SETTING,
} from './archive-discord-announcement';
import { ArchiveInventory } from './archive-inventory';
import { attemptIndex, maintainFts, needsCatalog } from './archive-catalog';
import { cachedChatContext } from './archive-chat-cues';
import { maintainStoryIndex } from './archive-story-index';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { constants, accessSync } from 'fs';
import {
  access,
  mkdir,
  readFile,
  realpath,
  lstat,
  rename,
  utimes,
  stat,
  unlink,
  writeFile,
} from 'fs/promises';
import { basename, dirname, join, relative, resolve } from 'path';
import { AppTwitchVideo, TwitchService } from '../twitch/twitch.service';
import { HighlightWorkerState } from './highlight-worker-state';
import {
  AnalysisRef,
  HighlightStorageService,
  PublicationConflict,
  publicationGuard,
  type PublicationGuard,
} from './highlight-storage.service';
import {
  HighlightAnalysis,
  HighlightChapter,
  VisualizationTimeline,
} from './highlight-analysis.types';
import {
  PipelineFailure,
  PipelinePaths,
  runPipeline,
  type PreparedReceipt,
} from './highlight-pipeline';
import { readLegacyTimeline } from './highlight-legacy-timeline';
import {
  IncompleteAnalysisError,
  validatePreparedAnalysis,
} from './highlight-worker.validation';
import { validateHighlightAnalysis } from './highlight-analysis.validation';
import {
  HighlightChaptersService,
  normalizeChapterNodes,
} from './highlight-chapters.service';

const WORKER_LOGIN = 'inumamiya';
const DEFAULT_LOCK_MAX_AGE_HOURS = 12;
// Twitch's archive duration and the media container can differ slightly.
const DURATION_TOLERANCE_SECONDS = 60;

export type HighlightWorkerMode =
  'server-incremental' | 'local-analyze-missing-all' | 'local-reanalyze-all';

export type WorkerOptions = {
  signal?: AbortSignal;
  vodId?: string;
  previewVodId?: string;
  maxVods?: number;
  dryRun?: boolean;
  mode?: HighlightWorkerMode;
  reanalyzeAll?: boolean;
  scheduled?: boolean;
  advanced?: boolean;
};

export type HighlightWorkerSummary = {
  mode: HighlightWorkerMode;
  waiting?: string;
  twitchArchives: number;
  alreadyAnalyzed: number;
  target: number;
  succeeded: number;
  failed: { vodId: string; reason: string }[];
  skippedLive: number;
  deferred: number;
  cleanupWarnings: { vodId: string; reason: string }[];
  obsoleteAnalysisJson: number;
  obsoleteDeleted: number;
  obsoleteDeleteWarnings: { filePath: string; reason: string }[];
  dryRun: boolean;
};

type AnalysisJson = {
  thumbnailSeconds?: number[];
  vodId?: unknown;
  momentCandidates?: unknown;
  durationSeconds?: unknown;
  visualizationTimeline?: VisualizationTimeline;
  chapters?: HighlightChapter[];
  analysis?: unknown;
};

// Thumbnail generation and transfer are optional. An explicit stop or a
// rejected publication check must still abort publication of the JSON.
class PublicationStopped extends Error {}

type BeforeSaveAnalysis = (analysis: AnalysisJson) => Promise<void>;

type WorkerPaths = PipelinePaths & {
  preview?: boolean;
  guard?: PublicationGuard;
  workspaceRoot: string;
  analyzerOutputDir: string;
};

@Injectable()
export class HighlightWorkerService {
  private monitor?: ArchiveMonitor;
  private scheduled = false;
  private activeLock?: { path: string; state: HighlightWorkerState };

  constructor(
    private readonly configService: ConfigService,
    private readonly twitchService: TwitchService,
    private readonly storageService: HighlightStorageService,
    private readonly chaptersService: HighlightChaptersService,
  ) {}

  async run(options: WorkerOptions = {}): Promise<HighlightWorkerSummary> {
    if (
      options.advanced &&
      (!options.scheduled ||
        options.dryRun ||
        options.previewVodId ||
        this.resolveMode(options) !== 'server-incremental')
    )
      throw new Error('Invalid advanced run');
    if (
      options.vodId !== undefined &&
      (!/^\d+$/.test(options.vodId) ||
        this.resolveMode(options) !== 'local-reanalyze-all' ||
        options.previewVodId !== undefined)
    ) {
      throw new Error('Expected a single VOD id in reanalyze-all mode');
    }
    options.signal?.throwIfAborted();
    const paths = { ...this.resolvePaths(), signal: options.signal };
    await mkdir(paths.tempRoot, { recursive: true });

    const lockPath = join(paths.tempRoot, '.worker.lock');
    const lockAcquired = await this.acquireLock(lockPath);

    if (!lockAcquired) {
      console.warn('[Highlight Worker] 既にworkerが実行中のため終了します。');
      const result = this.summary(options, 0);
      if (options.scheduled) return { ...result, waiting: 'worker_busy' };
      result.failed.push({
        vodId: 'worker-lock',
        reason: 'worker already running',
      });
      return result;
    }

    const heartbeat = this.startLockHeartbeat(lockPath);

    try {
      if (options.previewVodId !== undefined) {
        if (!/^\d+$/.test(options.previewVodId))
          throw new Error('Invalid preview VOD id');
        const output = join(paths.tempRoot, 'preview-v2');
        await ensurePreviewIsolation(
          output,
          paths.analyzerOutputDir,
          options.previewVodId,
        );
        const preview = new HighlightWorkerService(
          this.configService,
          this.twitchService,
          HighlightStorageService.forPreview(output),
          this.chaptersService,
        );
        console.log('[Highlight Worker] Preview only:', output);
        return await preview.runUnlocked(
          { ...paths, analyzerOutputDir: output, preview: true },
          options,
        );
      }
      if (options.dryRun) return await this.runUnlocked(paths, options);
      const state = this.activeLock!.state;
      state.recover();
      this.scheduled = options.scheduled ?? false;
      this.monitor = new ArchiveMonitor(
        state.db,
        paths.tempRoot,
        options.advanced ? 'advanced' : this.scheduled ? 'scheduled' : 'manual',
      );
      let summary: HighlightWorkerSummary | undefined;
      let failure: unknown;
      try {
        if (this.scheduled) {
          let reason = await this.monitor.deferred(
            this.configService,
            options.advanced,
          );
          // An expired cache can itself cause low free space. Allow the
          // bounded, ownership-checked prune under both worker and cache
          // locks before deciding whether transfers are safe.
          if (
            reason === 'capacity' &&
            !options.advanced &&
            (await this.exists(join(paths.tempRoot, 'cache-v2')))
          ) {
            this.monitor.stage('pruning');
            await runPipeline(this.configService, paths, 'prune');
            setControl(state.db, 'prune', '0');
            reason = await this.monitor.deferred(this.configService);
          }
          if (reason) {
            summary = { ...this.summary(options, 0), waiting: reason };
            console.log('[Highlight Worker] Waiting', reason);
            return summary;
          }
        }
        summary = options.advanced
          ? await runAdvanced(
              this.configService,
              paths,
              state.db,
              this.monitor,
              this.storageService,
              this.twitchService,
              this.summary(options, 0),
            )
          : await this.runUnlocked(paths, options);
        return summary;
      } catch (error) {
        // A detached decoder may still hold the OS lock after its Node
        // parent was killed. Idle maintenance can safely wait for the next tick.
        if (this.scheduled && failureCode(error) === 'cache_busy') {
          summary = { ...this.summary(options, 0), waiting: 'cache_busy' };
          return summary;
        }
        failure = error;
        throw error;
      } finally {
        await this.monitor.finish(summary, failure);
      }
    } finally {
      this.monitor = undefined;
      this.scheduled = false;
      clearInterval(heartbeat);
      await this.releaseLock(lockPath);
    }
  }

  private summary(
    options: WorkerOptions,
    count: number,
  ): HighlightWorkerSummary {
    return {
      mode: this.resolveMode(options),
      twitchArchives: count,
      alreadyAnalyzed: 0,
      target: 0,
      succeeded: 0,
      failed: [],
      skippedLive: 0,
      deferred: 0,
      cleanupWarnings: [],
      obsoleteAnalysisJson: 0,
      obsoleteDeleted: 0,
      obsoleteDeleteWarnings: [],
      dryRun: Boolean(options.dryRun),
    };
  }

  private async runUnlocked(
    paths: WorkerPaths,
    options: WorkerOptions,
  ): Promise<HighlightWorkerSummary> {
    const mode = this.resolveMode(options);
    const isLocalReanalyzeAll = mode === 'local-reanalyze-all';
    const isLocalAnalyzeMissingAll = mode === 'local-analyze-missing-all';
    const maxVods =
      isLocalReanalyzeAll || isLocalAnalyzeMissingAll ? options.maxVods : 1;

    console.log('[Highlight Worker]');
    console.log(`Mode: ${mode}`);
    console.log('Twitch上のarchiveを取得しています...');
    const [videos, stream] = await Promise.all([
      this.twitchService.getAllArchiveVideosByLogin(WORKER_LOGIN),
      this.twitchService.getStreamByLogin(WORKER_LOGIN),
    ]);
    options.signal?.throwIfAborted();

    if (
      !Array.isArray(videos) ||
      videos.some(
        (v) =>
          !v ||
          typeof v.id !== 'string' ||
          !/^\d{1,20}$/.test(v.id) ||
          v.type !== 'archive' ||
          !parseTwitchDuration(v.duration) ||
          !Number.isFinite(Date.parse(v.createdAt)),
      )
    )
      throw new Error('Invalid Twitch archive metadata');
    const summary = this.summary(options, videos.length);
    const archiveIds = new Set(videos.map((video) => video.id));
    const selectedId = options.previewVodId ?? options.vodId;
    const state = this.activeLock?.state;
    const refs = new Map<string, AnalysisRef>();
    if (state && !options.dryRun) {
      const settle = this.scheduled
        ? numericSetting(this.configService, 'SETTLE_SECONDS', 240, 30, 86400)
        : 0;
      observeArchives(state.db, videos, stream?.id, settle);
      maintainFts(state.db);
      if (this.scheduled && !stream && !selectedId)
        await maintainStoryIndex(state.db, paths.tempRoot);
      if (this.scheduled && control(state.db, 'prune') === '1') {
        await runPipeline(this.configService, paths, 'prune');
        setControl(state.db, 'prune', '0');
      }
    }
    const orders = state?.orders() ?? new Map<string, WorkOrder>();
    this.monitor?.stage('listing');
    const inventory =
      state &&
      this.scheduled &&
      !options.dryRun &&
      !stream &&
      !selectedId &&
      this.storageService.isR2Enabled()
        ? ArchiveInventory.forScheduledR2(this.configService, state, videos)
        : null;
    const idle = inventory?.reusable(orders) ?? false;
    if (idle)
      console.log('[Highlight Worker] Verified idle R2 inventory reused');
    if (selectedId) {
      if (!archiveIds.has(selectedId)) {
        throw new Error('Requested VOD is not in the current archive list');
      }
    } else if (!idle) {
      // Do not reuse an old inventory after a failed refresh.
      if (state && !options.dryRun) ArchiveInventory.invalidate(state);
      const syncResult = await this.syncObsoleteAnalysisJson(
        archiveIds,
        paths.analyzerOutputDir,
        Boolean(options.dryRun) ||
          this.scheduled ||
          this.configService.get<string>('HIGHLIGHT_DELETE_OBSOLETE') !==
            'true',
      );
      summary.obsoleteAnalysisJson = syncResult.obsolete.length;
      summary.obsoleteDeleted = syncResult.deleted.length;
      summary.obsoleteDeleteWarnings = syncResult.warnings;
      for (const ref of syncResult.references) refs.set(ref.vodId, ref);
      if (state && !options.dryRun) {
        // Some legacy files predate the first successful Twitch sync. Remember
        // only explicitly observed storage ids, never infer expiry from no DB row.
        atomic(state.db, () => {
          for (const id of refs.keys())
            if (
              !archiveIds.has(id) &&
              control(state.db, 'expired:' + id) !== '1'
            )
              setControl(state.db, 'expired:' + id, '1');
        });
        if (this.storageService.isR2Enabled()) {
          for (const [id, order] of orders)
            if (order.completedAt && !refs.has(id))
              missingPublication(state.db, id);
          inventory?.remember(refs);
        }
      }
      if (!options.dryRun && archiveIds.size && !this.scheduled)
        state?.retain(archiveIds);
    }
    const targetVideos: AppTwitchVideo[] = [];
    const retries = new Set<string>();
    const completedRequests = new Set<string>();
    const seen = new Set<string>();

    for (const video of videos) {
      options.signal?.throwIfAborted();
      if (selectedId && video.id !== selectedId) continue;
      if (seen.has(video.id)) continue;
      seen.add(video.id);
      if (idle) {
        summary.alreadyAnalyzed++;
        continue;
      }
      if (this.isCurrentLiveVod(video, stream?.id)) {
        summary.skippedLive += 1;
        console.warn(
          `[Highlight Worker] 配信中のstreamに対応する可能性があるためskipします: ${video.id}`,
        );
        continue;
      }

      if (selectedId) {
        if (options.vodId) {
          // A targeted rerun bypasses the storage listing. Check the object
          // before spending bandwidth or replacing an unreadable result.
          const remote = this.storageService.isR2Enabled();
          const revision = remote
            ? await this.storageService.getR2Revision(video.id)
            : null;
          if (revision)
            refs.set(video.id, {
              vodId: video.id,
              ref: this.storageService.getAnalysisObjectKey(video.id),
              etag: revision.etag,
            });
          const previous = remote
            ? revision?.analysis
            : await this.storageService.getAnalysis(
                video.id,
                paths.analyzerOutputDir,
              );
          if (previous) validateStoredResult(previous);
          else if (state && !options.dryRun)
            missingPublication(state.db, video.id);
        }
        targetVideos.push(video);
        continue;
      }

      const order = orders.get(video.id);
      if (options.scheduled && !order?.ready) {
        summary.deferred++;
        continue;
      }
      const request = this.scheduled ? order?.request : null;
      if (request === 'preview') {
        targetVideos.push(video);
        continue;
      }
      const ref = refs.get(video.id);
      const job = state?.get(video.id, video.duration);
      const expected = parseTwitchDuration(video.duration);
      const conflict =
        order?.failure === 'publication_conflict' && request !== 'retry';
      const held =
        mode === 'server-incremental' &&
        (conflict ||
          job?.stage === 'blocked' ||
          (job?.stage === 'failed' && job.retryAt > Date.now()));
      let verificationAttempt = 0;
      if (held) {
        // A hold forbids writing. It need not prevent a read-only recovery
        // when an external publisher restores a result or the admin asks.
        const refresh = state?.pendingVerification(video.id);
        const replacement =
          ref?.etag &&
          ref.etag !== job?.etag &&
          (conflict || job?.stage === 'blocked' || !order?.completedAt);
        if (!ref || (refresh == null && !replacement)) {
          summary.deferred++;
          continue;
        }
        verificationAttempt = replacement ? 0 : (refresh ?? 0);
      }
      // Reuse only validated objects from this exact archive version. A changed
      // ETag, changed Twitch duration, or missing ETag requires fresh validation.
      const verified = Boolean(
        ref?.etag &&
        job?.stage === 'verified' &&
        job.etag === ref.etag &&
        (!state || options.dryRun || !needsCatalog(state.db, video.id)),
      );
      let isComplete = verified;
      if (!verified && (ref || !this.storageService.isR2Enabled())) {
        try {
          isComplete =
            ref?.localCoverage &&
            expected &&
            (!this.monitor || !state || !order)
              ? coversDurations(
                  ref.localCoverage.durationSeconds,
                  ref.localCoverage.timelineSeconds,
                  expected,
                )
              : await this.isAnalysisComplete(
                  video.id,
                  paths.analyzerOutputDir,
                  expected,
                );
          if (this.monitor && state && !options.dryRun && order) {
            if (isComplete && control(state.db, 'indexError:' + video.id))
              throw new ArchiveIndexFailure('Archive index unavailable');
            if (!isComplete && order.completedAt)
              missingPublication(state.db, video.id);
            if (held && !isComplete)
              setControl(state.db, 'indexError:' + video.id, '1');
          }
        } catch (error) {
          if (!options.dryRun && state && order?.completedAt)
            setControl(state.db, 'indexError:' + video.id, '1');
          if (!options.dryRun && !held)
            state?.record(
              video.id,
              video.duration,
              'failed',
              ref?.etag ?? null,
              error instanceof IncompleteAnalysisError
                ? 'integrity'
                : error instanceof ArchiveIndexFailure
                  ? 'index_failed'
                  : 'storage',
            );
          if (held && !options.dryRun && job?.stage === 'blocked')
            state?.failedVerification(
              video.id,
              ref?.etag ?? null,
              verificationAttempt,
            );
          // A failed read is not proof the object is missing. Preserve it and
          // let other VODs proceed instead of blocking every future run.
          summary.failed.push({
            vodId: video.id,
            reason: this.scheduled
              ? failureCode(error)
              : formatErrorReason(error),
          });
          continue;
        }
      }
      if (held) {
        if (isComplete) summary.alreadyAnalyzed++;
        else summary.deferred++;
        if (!options.dryRun && state && job?.stage === 'blocked') {
          if (isComplete && !conflict)
            state.record(
              video.id,
              video.duration,
              'verified',
              ref?.etag ?? null,
            );
          else
            state.record(
              video.id,
              video.duration,
              'blocked',
              ref?.etag ?? null,
              order?.failure ?? null,
            );
        } else if (
          isComplete &&
          !options.dryRun &&
          state &&
          !conflict &&
          !request
        ) {
          state.record(video.id, video.duration, 'verified', ref?.etag ?? null);
        }
        continue;
      }
      if (isComplete) {
        summary.alreadyAnalyzed += 1;
        if (request) completedRequests.add(video.id);
        if (!options.dryRun && !verified && !request && ref?.etag) {
          state?.record(video.id, video.duration, 'verified', ref.etag);
        }
        if (!options.dryRun && state && !order?.completedAt)
          state.db
            .prepare(
              "UPDATE archives SET completedAt=?,version=COALESCE(version,'legacy') WHERE vodId=?",
            )
            .run(Date.now(), video.id);
        if (
          !isLocalReanalyzeAll &&
          request !== 'reanalyze' &&
          request !== 'retry'
        ) {
          if (request === 'analyze') state?.acknowledge(video.id, order);
          continue;
        }
      }

      if (mode === 'server-incremental' && job?.stage === 'failed')
        retries.add(video.id);
      targetVideos.push(video);
    }

    // Prefer a recent VOD, but regularly rescue the oldest still available
    // backlog entry first. Retention varies, so never invent an expiry date.
    const turn = state ? Number(control(state.db, 'basicTurn') ?? 0) % 4 : 0;
    const oldestFirst = this.scheduled && turn === 3;
    const sortedTargets = targetVideos.sort(
      (a, b) =>
        (this.scheduled
          ? Number(Boolean(orders.get(b.id)?.request)) -
              Number(Boolean(orders.get(a.id)?.request)) ||
            (orders.get(b.id)?.priority ?? 0) -
              (orders.get(a.id)?.priority ?? 0)
          : 0) ||
        Number(retries.has(a.id)) - Number(retries.has(b.id)) ||
        (oldestFirst ? -1 : 1) *
          (new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    );
    const limitedTargets =
      maxVods === undefined ? sortedTargets : sortedTargets.slice(0, maxVods);

    summary.target = limitedTargets.length;

    console.log(`Twitch archives: ${summary.twitchArchives}`);
    if (selectedId) {
      console.log(
        options.previewVodId ? 'Preview VOD' : 'Reanalysis VOD',
        selectedId,
      );
    } else {
      console.log(`Already analyzed: ${summary.alreadyAnalyzed}`);
      console.log(
        isLocalReanalyzeAll
          ? `Reanalysis target: ${sortedTargets.length}`
          : `Unanalyzed: ${sortedTargets.length}`,
      );
      if (maxVods !== undefined && sortedTargets.length > maxVods) {
        console.log(`Limited to ${summary.target} archive(s) this run`);
      }
    }

    if (limitedTargets.length === 0) {
      // prepare already prunes under the cache lock. Idle runs still enforce TTL.
      if (
        !options.dryRun &&
        !selectedId &&
        (await this.exists(join(paths.tempRoot, 'cache-v2')))
      ) {
        await runPipeline(this.configService, paths, 'prune');
      }
      if (selectedId || isLocalReanalyzeAll) {
        console.log('解析対象のアーカイブはありません。');
      } else {
        console.log('New unanalyzed archive: 0');
        console.log('No analysis required.');
      }
      this.printSummary(summary, options);
      return summary;
    }

    if (options.dryRun) {
      this.printDryRunTargets(limitedTargets);
      this.printSummary(summary, options);
      return summary;
    }

    for (const [index, video] of limitedTargets.entries()) {
      options.signal?.throwIfAborted();
      console.log('');
      console.log(`[${index + 1}/${limitedTargets.length}]`);
      const order = this.scheduled ? orders.get(video.id) : undefined;
      if (this.scheduled && this.monitor?.paused()) {
        summary.waiting = 'paused';
        break;
      }
      if (order?.request === 'preview' && state) {
        this.monitor?.stage('preview', video.id);
        state.db
          .prepare("UPDATE archives SET previewError='running' WHERE vodId=?")
          .run(video.id);
        const previewStarted = Date.now();
        try {
          const output = join(paths.tempRoot, 'preview-v2');
          await ensurePreviewIsolation(
            output,
            paths.analyzerOutputDir,
            video.id,
          );
          const service = new HighlightWorkerService(
            this.configService,
            this.twitchService,
            HighlightStorageService.forPreview(output),
            this.chaptersService,
          );
          const preview = await service.processVod(video, {
            ...paths,
            preview: true,
            analyzerOutputDir: output,
          });
          atomic(state.db, () => {
            state.db
              .prepare(
                'UPDATE archives SET previewAt=?,previewError=NULL WHERE vodId=?',
              )
              .run(previewStarted, video.id);
            setControl(
              state.db,
              'previewHash:' + video.id,
              preview.previewHash ?? '',
            );
          });
          summary.succeeded++;
        } catch (error) {
          if (failureCode(error) === 'cache_busy') {
            summary.waiting = 'cache_busy';
            state.db
              .prepare('UPDATE archives SET previewError=NULL WHERE vodId=?')
              .run(video.id);
            break;
          }
          state.db
            .prepare('UPDATE archives SET previewError=? WHERE vodId=?')
            .run(failureCode(error), video.id);
          summary.failed.push({ vodId: video.id, reason: failureCode(error) });
          options.signal?.throwIfAborted();
        } finally {
          if (summary.waiting !== 'cache_busy')
            state.acknowledge(video.id, order);
        }
        continue;
      }
      try {
        this.monitor?.stage('preparing', video.id);
        if (
          this.scheduled &&
          state &&
          (!order?.request || order.request === 'analyze')
        ) {
          // Idle ticks, previews and the independent advanced timer do not
          // count as progress through the basic backlog.
          setControl(state.db, 'basicTurn', String((turn + 1) % 4));
        }
        const ref = refs.get(video.id);
        const guard = this.storageService.isR2Enabled()
          ? publicationGuard(ref)
          : undefined;
        if (
          guard &&
          state &&
          order &&
          (order.request === 'retry' || order.request === 'reanalyze') &&
          !bindPublication(
            state.db,
            video.id,
            order.requestedAt,
            order.durationSeconds,
            guard.expectedEtag,
            completedRequests.has(video.id),
          )
        ) {
          throw new PublicationConflict();
        }
        state?.record(video.id, video.duration, 'preparing', ref?.etag ?? null);
        const guarded = guard ? { ...paths, guard } : paths;
        const result = await this.processVod(video, guarded);
        state?.record(video.id, video.duration, 'published');
        state?.acknowledge(video.id, order);
        summary.succeeded += 1;

        if (this.scheduled && state && !ref && !order?.completedAt) {
          await announceArchivePublication(
            state.db,
            this.configService.get<string>(DISCORD_WEBHOOK_SETTING),
            video,
          );
        }
        if (result.cleanupWarning) {
          summary.cleanupWarnings.push({
            vodId: video.id,
            reason: result.cleanupWarning,
          });
        }
      } catch (error) {
        if (error instanceof PublicationConflict) {
          state?.publicationConflict(video.id, video.duration);
          summary.failed.push({
            vodId: video.id,
            reason: 'publication_conflict',
          });
          continue;
        }
        options.signal?.throwIfAborted();
        if (
          this.scheduled &&
          (this.monitor?.paused() || failureCode(error) === 'cache_busy')
        ) {
          state?.record(video.id, video.duration, 'paused');
          summary.waiting = this.monitor?.paused() ? 'paused' : 'cache_busy';
          break;
        }
        state?.record(
          video.id,
          video.duration,
          'failed',
          refs.get(video.id)?.etag ?? null,
          failureCode(error),
        );
        if (this.scheduled && failureCode(error) === 'rate_limited')
          throw error;
        summary.failed.push({
          vodId: video.id,
          reason: this.scheduled
            ? failureCode(error)
            : formatErrorReason(error),
        });
        console.error(
          `[Highlight Worker] VOD ${video.id} failed: ${failureCode(error)}`,
        );
      }
    }

    this.printSummary(summary, options);
    return summary;
  }

  async processVod(
    video: AppTwitchVideo,
    paths: WorkerPaths,
  ): Promise<{ cleanupWarning?: string; previewHash?: string }> {
    const duration = parseTwitchDuration(video.duration);
    if (!/^\d+$/.test(video.id) || !duration || video.type !== 'archive') {
      throw new Error('Invalid archive metadata');
    }
    const directory = join(paths.tempRoot, 'cache-v2', video.id);
    const source = join(directory, paths.preview ? 'result-preview' : 'result');
    const runId = randomBytes(16).toString('hex');
    const args = [
      '--vod-id',
      video.id,
      '--duration-seconds',
      String(duration),
      '--run-id',
      runId,
    ];
    const start = performance.now();
    console.log('[Highlight Worker] VOD', video.id, video.createdAt);
    const receipt = await runPipeline(this.configService, paths, 'prepare', [
      ...args,
      ...(paths.preview ? ['--preview'] : []),
      ...(this.scheduled &&
      (this.activeLock?.state.get(video.id, video.duration)?.attempts ?? 0) >= 2
        ? ['--allow-missing-chat']
        : []),
      '--created-at',
      video.createdAt,
      ...(video.streamId ? ['--stream-id', video.streamId] : []),
    ]);
    paths.signal?.throwIfAborted();
    if (!receipt) throw new PipelineFailure('prepare', 30);
    this.monitor?.stage('finalizing', video.id);
    this.activeLock?.state.record(video.id, video.duration, 'finalizing');
    const prepared = performance.now();
    let thumbnailsMs = 0;
    const confirm = paths.preview
      ? undefined
      : async () => {
          this.monitor?.stage('confirming', video.id);
          this.checkStop(paths);
          if (!(await this.twitchService.confirmArchive(video)))
            throw new Error('Twitch archive metadata changed');
          this.checkStop(paths);
          this.monitor?.stage('publishing', video.id);
        };
    let previewHash: string | undefined;
    const finalPath = await this.finalizeAnalysisResult(
      video.id,
      paths.analyzerOutputDir,
      async (analysis) => {
        const before = performance.now();
        try {
          await this.storeThumbnails(video.id, paths, args, analysis, confirm);
        } finally {
          if (paths.preview)
            previewHash = createHash('sha256')
              .update(JSON.stringify(analysis))
              .digest('hex');
          thumbnailsMs = performance.now() - before;
        }
      },
      duration,
      source,
      paths.signal,
      confirm,
      paths.guard,
      receipt,
    );
    const finished = performance.now();
    const times = {
      prepareMs: Math.round(prepared - start),
      thumbnailsMs: Math.round(thumbnailsMs),
      finalizeMs: Math.round(finished - prepared - thumbnailsMs),
      totalMs: Math.round(finished - start),
    };
    console.log('[Highlight Worker] completed', finalPath, times);
    if (this.activeLock) {
      const report = await pipelineMetrics(
        directory,
        runId,
        times,
        receipt.progress,
      );
      // indexPublished already binds (or invalidates) the supplement for
      // this exact snapshot. Rewriting basic timings must not send a valid
      // transcript back to the queue or undo an operator's retry request.
      const db = this.activeLock.state.db;
      atomic(db, () => {
        db.prepare(
          'UPDATE archives SET completedAt=?,version=?,partial=?,metrics=? WHERE vodId=?',
        ).run(
          Date.now(),
          report.version,
          Number(report.partial),
          report.metrics,
          video.id,
        );
        // A fresh preparation can supply a previously missing local input.
        // Hide unrelated metrics if the new index could not yet be bound.
        db.prepare(
          `UPDATE archives SET advanced=NULL,advancedAttempts=0,advancedRetryAt=0,
          advancedError=NULL,advancedMetrics=NULL WHERE vodId=? AND
          (advanced='skipped' OR EXISTS(SELECT 1 FROM controls WHERE name='indexError:'||archives.vodId))`,
        ).run(video.id);
      });
    }
    return previewHash ? { previewHash } : {};
  }

  private checkStop(paths: WorkerPaths) {
    paths.signal?.throwIfAborted();
    if (this.scheduled && this.monitor?.paused())
      throw new PublicationStopped('Worker interrupted by pause');
  }

  async isAnalysisComplete(
    vodId: string,
    analyzerOutputDir = this.resolvePaths().analyzerOutputDir,
    expectedDurationSeconds?: number,
  ): Promise<boolean> {
    if (expectedDurationSeconds === undefined) {
      return this.storageService.hasAnalysis(vodId, analyzerOutputDir);
    }

    const analysis = await this.storageService.getAnalysis(
      vodId,
      analyzerOutputDir,
    );
    if (!analysis) {
      if (this.monitor && this.activeLock)
        missingPublication(this.activeLock.state.db, vodId);
      return false;
    }
    if (
      validateStoredResult(analysis) &&
      analysis.durationSeconds !== expectedDurationSeconds
    )
      return false;

    if (!coversArchiveDuration(analysis, expectedDurationSeconds)) {
      console.warn(
        `[Highlight Worker] 解析時間が不足しているため再解析します: ${vodId} ` +
          `(analysis=${String(analysis.durationSeconds)}s, archive=${expectedDurationSeconds}s)`,
      );
      return false;
    }
    if (this.monitor && this.activeLock)
      attemptIndex(
        this.activeLock.state.db,
        analysis,
        await cachedChatContext(this.resolvePaths().tempRoot, analysis),
      );
    return true;
  }

  async finalizeAnalysisResult(
    vodId: string,
    analyzerOutputDir = this.resolvePaths().analyzerOutputDir,
    beforeSave?: BeforeSaveAnalysis,
    expectedDurationSeconds?: number,
    sourceDirectory = analyzerOutputDir,
    signal?: AbortSignal,
    beforePublish?: () => Promise<void>,
    guard?: PublicationGuard,
    receipt?: PreparedReceipt,
  ): Promise<string> {
    const prepared = sourceDirectory !== analyzerOutputDir;
    if (prepared && !receipt) throw new PipelineFailure('prepare', 30);
    const highlightsPath = join(sourceDirectory, 'highlights.json');
    const parsed = await this.readJsonIfValid(
      highlightsPath,
      receipt?.highlightsSha256,
    );

    if (!parsed) {
      throw new Error(
        '[finalize] highlights.jsonが生成されていないか、JSONとして不正です。',
      );
    }

    if (parsed.vodId !== vodId) {
      throw new Error(
        `[finalize] highlights.jsonのvodIdが一致しません: expected=${vodId}`,
      );
    }

    if (!Array.isArray(parsed.momentCandidates)) {
      throw new Error(
        '[finalize] highlights.jsonにmomentCandidates配列がありません。',
      );
    }

    if (
      expectedDurationSeconds !== undefined &&
      !coversArchiveDuration(parsed, expectedDurationSeconds)
    ) {
      throw new IncompleteAnalysisError(
        `[finalize] 解析時間がアーカイブ全編に達していません: ${vodId} ` +
          `(analysis=${String(parsed.durationSeconds)}s, archive=${expectedDurationSeconds}s)`,
      );
    }

    const validated = validateHighlightAnalysis(parsed, highlightsPath, vodId);
    if (prepared && this.storageService.isR2Enabled() && !guard)
      throw new Error('Refusing an unguarded R2 publication');
    // If-None-Match protects absence even if a different writer publishes
    // after LIST. A missing object needs no separate chapter/signal read.
    let previous: HighlightAnalysis | null | undefined =
      guard?.expectedEtag === null ? null : undefined;
    if (prepared) {
      // The analyzer cannot vouch for storage. Only include keys observed
      // in the destination or written successfully during this publication.
      delete parsed.thumbnailSeconds;
      const missing = validatePreparedAnalysis(
        validated,
        expectedDurationSeconds,
      );
      if (missing.length && previous === undefined) {
        // Never replace a richer existing result with a single-signal run.
        previous = await this.storageService.getAnalysis(
          vodId,
          analyzerOutputDir,
        );
        if (previous) {
          const prior = isRecord(previous.analysis)
            ? previous.analysis.sources
            : undefined;
          for (const signal of missing) {
            const old = isRecord(prior) ? prior[signal] : undefined;
            if (!isRecord(old) || old.status !== 'missing') {
              throw new IncompleteAnalysisError(
                'Will not overwrite existing signals with a partial result',
              );
            }
          }
        }
      }
    } else if (!parsed.visualizationTimeline) {
      parsed.visualizationTimeline = await readLegacyTimeline(
        sourceDirectory,
        parsed.durationSeconds,
      );
    }
    parsed.chapters = await this.getOptionalChapters(
      vodId,
      parsed,
      sourceDirectory,
      receipt?.chaptersSha256,
    );
    if (prepared && !parsed.chapters?.length) {
      if (previous === undefined) {
        previous = await this.storageService.getAnalysis(
          vodId,
          analyzerOutputDir,
        );
      }
      if (
        previous?.chapters?.length &&
        typeof previous.durationSeconds === 'number' &&
        expectedDurationSeconds !== undefined &&
        Math.abs(previous.durationSeconds - expectedDurationSeconds) <= 1 &&
        previous.chapters.every(
          (chapter) => chapter.endSeconds <= expectedDurationSeconds + 1,
        )
      ) {
        parsed.chapters = previous.chapters;
      }
    }
    signal?.throwIfAborted();
    if (beforeSave) {
      try {
        await beforeSave(parsed);
      } catch (error) {
        signal?.throwIfAborted();
        if (failureCode(error) === 'cache_busy') throw error;
        if (error instanceof PublicationStopped)
          throw error.cause instanceof Error ? error.cause : error;
        console.warn(
          '[Highlight Worker] Optional thumbnails unavailable:',
          failureCode(error),
        );
      }
    }

    signal?.throwIfAborted();
    await mkdir(analyzerOutputDir, { recursive: true });
    const context =
      prepared && this.monitor && this.activeLock
        ? await cachedChatContext(this.resolvePaths().tempRoot, validated)
        : undefined;
    signal?.throwIfAborted();
    const finalPath = join(analyzerOutputDir, vodId + '.json');
    const pending = finalPath + '.tmp';
    const raw = JSON.stringify(parsed);
    try {
      await writeFile(pending, raw);
      signal?.throwIfAborted();
      const confirm = async () => {
        signal?.throwIfAborted();
        await beforePublish?.();
        signal?.throwIfAborted();
      };
      let ref = finalPath;
      if (this.storageService.isR2Enabled()) {
        ref = await this.storageService.putAnalysisJson(
          vodId,
          raw,
          analyzerOutputDir,
          guard,
          confirm,
        );
      } else {
        await confirm();
      }
      await rename(pending, finalPath);
      if (prepared && this.monitor && this.activeLock) {
        attemptIndex(
          this.activeLock.state.db,
          {
            ...validated,
            chapters: parsed.chapters,
            thumbnailSeconds: parsed.thumbnailSeconds,
          },
          context,
        );
      }
      return ref;
    } finally {
      await unlink(pending).catch(() => undefined);
    }
  }

  async syncObsoleteAnalysisJson(
    archiveIds: Set<string>,
    analyzerOutputDir = this.resolvePaths().analyzerOutputDir,
    dryRun = true,
  ): Promise<{
    references: AnalysisRef[];
    local: string[];
    obsolete: string[];
    deleted: string[];
    warnings: { filePath: string; reason: string }[];
  }> {
    if (
      [...archiveIds].some(
        (id) => typeof id !== 'string' || !/^\d{1,20}$/.test(id),
      )
    )
      throw new Error('Invalid Twitch archive identities');
    const analysisRefs =
      await this.storageService.listAnalysisRefs(analyzerOutputDir);
    const obsolete = analysisRefs.filter(
      (analysis) => !archiveIds.has(analysis.vodId),
    );
    const deleted: string[] = [];
    const warnings: { filePath: string; reason: string }[] = [];
    console.log(
      '[Highlight Worker] Storage records',
      analysisRefs.length,
      'outside archive list',
      obsolete.length,
    );
    if (archiveIds.size === 0 && analysisRefs.length > 0) {
      const reason = 'Twitch archive が空のため解析結果を保持します。';
      console.warn('[Highlight Worker]', reason);
      warnings.push({ filePath: analyzerOutputDir, reason });
    } else if (!dryRun) {
      for (const analysis of obsolete) {
        try {
          const deletedRefs = await this.storageService.deleteAnalysis(
            analysis.vodId,
            analyzerOutputDir,
          );
          deleted.push(...deletedRefs);
        } catch (error) {
          const reason = formatErrorReason(error);
          warnings.push({ filePath: analysis.ref, reason });
          console.warn(
            '[Highlight Worker] Obsolete delete failed',
            analysis.ref,
            failureCode(error),
          );
        }
      }
    }
    return {
      references: analysisRefs,
      local: analysisRefs.map((analysis) => analysis.ref),
      obsolete: obsolete.map((analysis) => analysis.ref),
      deleted,
      warnings,
    };
  }

  async acquireLock(lockPath: string): Promise<boolean> {
    if (this.activeLock) return false;
    await mkdir(dirname(lockPath), { recursive: true });
    const state = HighlightWorkerState.tryOpen(
      join(dirname(lockPath), 'worker-v2.sqlite'),
    );
    if (!state) return false;
    try {
      if (await this.isStaleLock(lockPath)) {
        console.warn('[Highlight Worker] stale lockを回収します。');
        await unlink(lockPath);
      }
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          boot: await bootId(),
          startedAt: new Date().toISOString(),
          mode: 'highlight-worker',
        }),
        { flag: 'wx' },
      );
      this.activeLock = { path: lockPath, state };
      return true;
    } catch (error) {
      state.close();
      if (isNodeError(error) && error.code === 'EEXIST') return false;
      throw error;
    }
  }

  async releaseLock(lockPath: string): Promise<void> {
    const lock = this.activeLock;
    if (!lock || lock.path !== lockPath) return;
    try {
      await unlink(lockPath);
    } finally {
      lock.state.close();
      this.activeLock = undefined;
    }
  }

  isCurrentLiveVod(video: AppTwitchVideo, liveStreamId?: string): boolean {
    return Boolean(
      liveStreamId && (!video.streamId || video.streamId === liveStreamId),
    );
  }

  resolvePaths(): WorkerPaths {
    const workspaceRoot = this.findWorkspaceRoot(process.cwd());
    const analyzerDir = join(workspaceRoot, 'tools', 'highlight-analyzer');
    const analyzerOutputDir = resolve(
      this.configService.get<string>('HIGHLIGHT_ANALYSIS_DIR') ??
        join(analyzerDir, 'output'),
    );
    const tempRoot = resolve(
      this.configService.get<string>('HIGHLIGHT_WORKER_TEMP_DIR') ??
        join(workspaceRoot, 'tools', 'highlight-worker-temp'),
    );

    return {
      workspaceRoot,
      analyzerDir,
      analyzerOutputDir,
      tempRoot,
    };
  }

  private async storeThumbnails(
    vodId: string,
    paths: WorkerPaths,
    args: string[],
    analysis: AnalysisJson,
    beforeUpload?: () => Promise<void>,
  ): Promise<void> {
    const timestamps = this.extractDistinctMomentTimestamps(analysis);
    if (
      !timestamps.length ||
      this.configService.get<string>('HIGHLIGHT_THUMBNAILS') === 'false'
    )
      return;
    const existing = await this.storageService.listThumbnailTimestamps(
      vodId,
      paths.analyzerOutputDir,
    );
    const missing = timestamps.filter((t) => !existing.has(t));
    if (!missing.length) {
      analysis.thumbnailSeconds = timestamps;
      return;
    }

    await runPipeline(this.configService, paths, 'thumbnails', [
      ...args,
      '--timestamps',
      ...missing.map(String),
    ]);
    let confirmed = false;
    for (const timestamp of missing) {
      this.checkStop(paths);
      try {
        const file = join(
          paths.tempRoot,
          'cache-v2',
          vodId,
          'thumbnails',
          String(timestamp) + '.webp',
        );
        const data = await readFile(file);
        if (
          data.toString('ascii', 0, 4) !== 'RIFF' ||
          data.toString('ascii', 8, 12) !== 'WEBP' ||
          data.readUInt32LE(4) + 8 !== data.length
        )
          throw new Error('Invalid WebP');
        if (!confirmed && beforeUpload) {
          try {
            await beforeUpload();
            confirmed = true;
          } catch (cause) {
            throw new PublicationStopped('Publication stopped', { cause });
          }
        }
        this.checkStop(paths);
        await this.storageService.putThumbnail(
          vodId,
          timestamp,
          data,
          paths.analyzerOutputDir,
        );
        existing.add(timestamp);
      } catch (error) {
        if (error instanceof PublicationStopped) throw error;
        console.warn(
          '[Highlight Worker] Thumbnail skipped',
          vodId,
          timestamp,
          failureCode(error),
        );
      }
    }
    analysis.thumbnailSeconds = timestamps.filter((t) => existing.has(t));
  }

  private async getOptionalChapters(
    vodId: string,
    analysis: AnalysisJson,
    directory: string,
    expectedHash?: string,
  ): Promise<AnalysisJson['chapters']> {
    // Failure of a remote fallback is optional. A mismatched local file
    // means this is no longer the completed invocation we validated.
    const metadata: unknown = await this.readJsonIfValid(
      join(directory, 'chapters.json'),
      expectedHash,
    );
    try {
      if (isRecord(metadata) && Array.isArray(metadata.nodes)) {
        const chapters = normalizeChapterNodes(
          metadata.nodes.filter(isRecord),
          typeof analysis.durationSeconds === 'number'
            ? analysis.durationSeconds
            : undefined,
        );
        if (chapters.length) return chapters;
      }
      return await this.chaptersService.getChapters(
        vodId,
        typeof analysis.durationSeconds === 'number'
          ? analysis.durationSeconds
          : undefined,
      );
    } catch (error) {
      console.warn(
        `[Highlight Worker] Chapter metadata fetch failed for ${vodId}: ${failureCode(error)}`,
      );

      return [];
    }
  }

  private extractDistinctMomentTimestamps(analysis: AnalysisJson): number[] {
    if (!Array.isArray(analysis.momentCandidates)) {
      return [];
    }

    const timestamps = new Set<number>();

    for (const candidate of analysis.momentCandidates) {
      if (!isRecord(candidate)) {
        continue;
      }

      const timestampSeconds = candidate.timestampSeconds;

      if (
        typeof timestampSeconds === 'number' &&
        Number.isFinite(timestampSeconds)
      ) {
        timestamps.add(Math.max(0, Math.floor(timestampSeconds)));
      }
    }

    return [...timestamps].sort((a, b) => a - b);
  }

  private getLockMaxAgeHours(): number {
    const value = this.configService.get<string>(
      'HIGHLIGHT_WORKER_LOCK_MAX_AGE_HOURS',
    );
    const parsed = Number(value ?? DEFAULT_LOCK_MAX_AGE_HOURS);

    if (!Number.isFinite(parsed) || parsed <= 0) {
      return DEFAULT_LOCK_MAX_AGE_HOURS;
    }

    return parsed;
  }

  private async isStaleLock(lockPath: string): Promise<boolean> {
    try {
      const lock = await this.readLock(lockPath);

      if (lock?.pid && Number.isSafeInteger(lock.pid) && lock.pid > 0) {
        if (lock.boot && lock.boot !== (await bootId())) return true;
        return !this.isProcessAlive(lock.pid);
      }

      const lockStat = await stat(lockPath);
      const maxAgeMs = this.getLockMaxAgeHours() * 60 * 60 * 1000;

      return Date.now() - lockStat.mtimeMs > maxAgeMs;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return false;
      }

      throw error;
    }
  }

  private async readJsonIfValid(
    filePath: string,
    expectedHash?: string,
  ): Promise<AnalysisJson | null> {
    try {
      if (expectedHash !== undefined) {
        const stat = await lstat(filePath);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
          throw new PipelineFailure('prepare', 30);
      }
      const bytes = await readFile(filePath);
      if (
        expectedHash !== undefined &&
        createHash('sha256').update(bytes).digest('hex') !== expectedHash
      )
        throw new PipelineFailure('prepare', 30);
      // Decode the exact buffer we verified, without opening the path again.
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ) as AnalysisJson;
    } catch {
      if (expectedHash !== undefined) throw new PipelineFailure('prepare', 30);
      return null;
    }
  }

  private async readLock(
    lockPath: string,
  ): Promise<{ pid?: number; boot?: string } | null> {
    try {
      const raw = await readFile(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown; boot?: unknown };

      return typeof parsed.pid === 'number'
        ? {
            pid: parsed.pid,
            boot: typeof parsed.boot === 'string' ? parsed.boot : undefined,
          }
        : null;
    } catch {
      return null;
    }
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !isNodeError(error) || error.code !== 'ESRCH';
    }
  }

  private startLockHeartbeat(lockPath: string): NodeJS.Timeout {
    return setInterval(() => {
      const now = new Date();
      void utimes(lockPath, now, now).catch(() => undefined);
    }, 60_000);
  }

  private printDryRunTargets(targets: AppTwitchVideo[]): void {
    console.log('');
    console.log(targets.length === 1 ? 'Next target:' : '処理予定:');

    for (const [index, video] of targets.entries()) {
      console.log(
        targets.length === 1 ? video.id : `${index + 1}. ${video.id}`,
      );
      console.log(`   ${video.createdAt}`);
      console.log(
        '   ' +
          String(video.title)
            .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
            .slice(0, 500),
      );
    }
  }

  private resolveMode(options: WorkerOptions): HighlightWorkerMode {
    if (options.mode) {
      return options.mode;
    }

    return options.reanalyzeAll ? 'local-reanalyze-all' : 'server-incremental';
  }

  private printSummary(
    summary: HighlightWorkerSummary,
    options: WorkerOptions,
  ): void {
    console.log('');
    console.log('========================================');
    console.log('Highlight Worker completed');
    console.log('');
    console.log(`Mode            : ${summary.mode}`);
    console.log(`Twitch archives : ${summary.twitchArchives}`);
    console.log('Deferred after failure', summary.deferred);
    if (options.previewVodId) {
      console.log('Preview only    :', options.previewVodId);
      console.log(`Target          : ${summary.target}`);
    } else if (summary.mode === 'local-reanalyze-all') {
      console.log(`Reanalysis target: ${summary.target}`);
    } else {
      console.log(`Already analyzed: ${summary.alreadyAnalyzed}`);
      console.log(`Target          : ${summary.target}`);
    }
    console.log(`Succeeded       : ${summary.succeeded}`);
    console.log(`Failed          : ${summary.failed.length}`);
    console.log(`Skipped live    : ${summary.skippedLive}`);
    console.log(`Obsolete deleted: ${summary.obsoleteDeleted}`);

    if (summary.dryRun) {
      console.log('Mode            : dry-run');
    }

    if (summary.failed.length > 0) {
      console.log('');
      console.log('Failed VOD:');
      for (const failure of summary.failed) {
        console.log(`- ${failure.vodId}`);
        // Manual callers retain diagnostic details in the return value.
        // Do not echo paths, signed URLs or tool stderr into service logs.
        console.log(
          '  ' +
            (this.scheduled
              ? failure.reason
              : failureCode(new Error(failure.reason))),
        );
      }
    }

    if (summary.cleanupWarnings.length > 0) {
      console.log('');
      console.log('Cleanup warning:');
      for (const warning of summary.cleanupWarnings) {
        console.log(`- ${warning.vodId}`);
        console.log('  ' + failureCode(new Error(warning.reason)));
      }
    }

    if (summary.obsoleteDeleteWarnings.length > 0) {
      console.log('');
      console.log('Obsolete cleanup warning:');
      for (const warning of summary.obsoleteDeleteWarnings) {
        console.log(`- ${warning.filePath}`);
        console.log('  ' + failureCode(new Error(warning.reason)));
      }
    }

    console.log('');
    console.log('========================================');
  }

  private async exists(filePath: string): Promise<boolean> {
    try {
      await access(filePath, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  private findWorkspaceRoot(startDirectory: string): string {
    let current = resolve(startDirectory);

    for (let depth = 0; depth < 8; depth += 1) {
      if (this.existsSync(join(current, 'pnpm-workspace.yaml'))) {
        return current;
      }

      const parent = dirname(current);

      if (parent === current) {
        break;
      }

      current = parent;
    }

    return resolve(startDirectory);
  }

  private existsSync(filePath: string): boolean {
    try {
      accessSync(filePath, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
}

// realpath also resolves a linked parent when the output has not been created yet.
async function canonicalDirectory(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if (
      !isNodeError(error) ||
      error.code !== 'ENOENT' ||
      dirname(directory) === directory
    )
      throw error;
    return join(
      await canonicalDirectory(dirname(directory)),
      basename(directory),
    );
  }
}

async function ensurePreviewIsolation(
  output: string,
  published: string,
  id: string,
): Promise<void> {
  if (
    relative(
      await canonicalDirectory(output),
      await canonicalDirectory(published),
    ) === ''
  ) {
    throw new Error('Preview directory must differ from published output');
  }
  for (const directory of [
    output,
    join(output, id),
    join(output, id, 'thumbnails'),
  ]) {
    try {
      if ((await lstat(directory)).isSymbolicLink())
        throw new Error('Refusing a linked preview directory');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
  }
}

async function bootId() {
  return process.platform === 'linux'
    ? (
        await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(
          () => undefined,
        )
      )?.trim()
    : undefined;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

function coversArchiveDuration(
  analysis: AnalysisJson,
  expectedDurationSeconds: number,
): boolean {
  return coversDurations(
    analysis.durationSeconds,
    analysis.visualizationTimeline
      ? (analysis.visualizationTimeline.durationSeconds ?? null)
      : undefined,
    expectedDurationSeconds,
  );
}

function validateStoredResult(analysis: HighlightAnalysis) {
  const info = isRecord(analysis.analysis) ? analysis.analysis : {};
  if (
    info.schemaVersion === undefined &&
    !String(info.algorithmVersion).startsWith('2.')
  )
    return false;
  // Validate a stale result against its own duration before deciding to replace it.
  validatePreparedAnalysis(analysis, analysis.durationSeconds);
  return true;
}

function coversDurations(
  duration: unknown,
  timeline: unknown,
  expected: number,
): boolean {
  const durations = [duration ?? timeline];
  if (timeline !== undefined) durations.push(timeline);
  return durations.every(
    (value) =>
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0 &&
      Math.abs(value - expected) <= DURATION_TOLERANCE_SECONDS,
  );
}

function formatErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
