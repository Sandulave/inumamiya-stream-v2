import { createHash } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { AppTwitchVideo } from '../twitch/twitch.service';
import { control, setControl, type WorkOrder } from './archive-database';
import { needsCatalog } from './archive-catalog';
import { numericSetting } from './archive-monitor';
import type { HighlightWorkerState } from './highlight-worker-state';
import type { AnalysisRef } from './highlight-storage.service';

const KEY = 'r2Inventory';

// A lease on the last fully observed, idle inventory. Never use it to
// authorize a write. A new, changed or requested VOD forces a real listing.
export class ArchiveInventory {
  private readonly scope: string;
  private constructor(
    config: ConfigService,
    private readonly state: HighlightWorkerState,
    private readonly videos: AppTwitchVideo[],
    private readonly ttl: number,
  ) {
    this.scope = createHash('sha256')
      .update(
        JSON.stringify([
          config.get<string>('R2_ENDPOINT'),
          config.get<string>('R2_BUCKET'),
          config.get<string>('R2_ACCESS_KEY_ID'),
          'highlights/',
        ]),
      )
      .digest('hex');
  }

  static forScheduledR2(
    config: ConfigService,
    state: HighlightWorkerState,
    videos: AppTwitchVideo[],
  ) {
    const interval = numericSetting(
      config,
      'R2_INVENTORY_SECONDS',
      600,
      600,
      3600,
    );
    if (interval <= 600 || !videos.length) return null;
    return new ArchiveInventory(config, state, videos, interval * 1000);
  }

  private signature(etag: (video: AppTwitchVideo) => string | undefined) {
    const hash = createHash('sha256').update(this.scope);
    for (const video of this.videos) {
      const tag = etag(video);
      if (!tag) return null;
      hash.update(
        JSON.stringify([
          video.id,
          video.duration,
          video.title,
          video.createdAt,
          tag,
        ]),
      );
    }
    return hash.digest('hex');
  }

  reusable(orders: Map<string, WorkOrder>, now = Date.now()) {
    const value = control(this.state.db, KEY);
    if (!value) return false;
    const [at, signature] = value.split(':');
    const age = now - Number(at);
    if (!Number.isFinite(age) || age < 0 || age >= this.ttl) return false;
    const actual = this.signature((v) => {
      const order = orders.get(v.id);
      if (!order?.ready || order.request || !order.completedAt) return;
      const job = this.state.get(v.id, v.duration);
      if (job?.stage === 'verified' && job.etag) return job.etag;
    });
    return (
      actual === signature &&
      this.videos.every((v) => !needsCatalog(this.state.db, v.id))
    );
  }

  static invalidate(state: HighlightWorkerState) {
    state.db.prepare('DELETE FROM controls WHERE name=?').run(KEY);
  }

  remember(refs: Map<string, AnalysisRef>, now = Date.now()) {
    const signature = this.signature((v) => refs.get(v.id)?.etag);
    if (signature) setControl(this.state.db, KEY, now + ':' + signature);
  }
}
