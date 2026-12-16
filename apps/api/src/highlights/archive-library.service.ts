import {
  BadRequestException,
  GoneException,
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { control, openArchiveDatabase, workerRoot } from './archive-database';
import { FRESH_MS, effectiveResult, readCatalog } from './archive-catalog';
import { getSupplement } from './archive-supplement';
import { parseSearch, searchArchives } from './archive-search';
import { ArchiveSearchReader } from './archive-search-reader';
import { inputAvailability, record } from './archive-projection';
import type { HighlightAnalysis } from './highlight-analysis.types';

export type PublicStatus = {
  vodId: string;
  state:
    | 'unknown'
    | 'waiting'
    | 'analyzing'
    | 'complete'
    | 'partial'
    | 'unavailable'
    | 'expired';
  advanced: 'none' | 'pending' | 'running' | 'complete' | 'unavailable';
  availability: 'available' | 'unknown' | 'expired';
  audio?: boolean;
  chat?: boolean;
  version?: string;
  speechSeconds?: number;
  revision?: string;
  archive?: { title: string; createdAt: string; durationSeconds: number };
};
export function publicId(id: string) {
  if (typeof id !== 'string' || !/^\d{1,20}$/.test(id))
    throw new BadRequestException('配信IDを確認してください。');
  return id;
}

function unavailable(): never {
  throw new ServiceUnavailableException('現在の公開状態を確認できません。');
}

@Injectable()
export class ArchiveLibrary implements OnModuleDestroy {
  private connection?: DatabaseSync;
  private reader?: ArchiveSearchReader;
  constructor(private readonly config: ConfigService) {}
  get db() {
    if (!this.connection) {
      const file = join(workerRoot(this.config), 'worker-v2.sqlite');
      this.connection = openArchiveDatabase(file);
      this.reader = new ArchiveSearchReader(file);
      this.connection.exec('PRAGMA busy_timeout=250');
    }
    return this.connection;
  }
  async onModuleDestroy() {
    const reader = this.reader;
    this.reader = undefined;
    this.connection?.close();
    this.connection = undefined;
    await reader?.close();
  }
  async search(query: Record<string, unknown>) {
    const params = parseSearch(query);
    try {
      // Initialize the schema through the normal read/write connection first.
      const db = this.db;
      const allowSpeech =
        this.config.get<string>('HIGHLIGHT_SPEECH_SEARCH') === 'true';
      if (this.config.get<string>('HIGHLIGHT_SEARCH_INLINE') === 'true')
        return searchArchives(db, params, allowSpeech);
      if (!this.reader) return unavailable();
      return await this.reader.read({ params, allowSpeech, now: Date.now() });
    } catch {
      throw new ServiceUnavailableException('いまは検索を利用できません。');
    }
  }
  knownDate(id: string) {
    try {
      const row = this.db
        .prepare('SELECT createdAt FROM archives WHERE vodId=? AND available=1')
        .get(id);
      return typeof row?.createdAt === 'string' ? row.createdAt : undefined;
    } catch {
      return undefined;
    }
  }
  status(id: string, base?: HighlightAnalysis): PublicStatus {
    publicId(id);
    const meta = record(base?.analysis) ? base.analysis : {};
    const { audio, chat } = inputAvailability(meta);
    const basic: PublicStatus = {
      vodId: id,
      state: base
        ? audio === false || chat === false
          ? 'partial'
          : 'complete'
        : 'unknown',
      audio,
      chat,
      advanced: 'none',
      availability: 'unknown',
      version:
        typeof meta.algorithmVersion === 'string'
          ? meta.algorithmVersion
          : undefined,
    };
    try {
      const row = this.db
        .prepare(
          `SELECT a.title,a.createdAt,a.durationSeconds,a.available,a.live,a.seenAt,a.completedAt,a.partial,a.advanced,a.version,
         j.stage,e.baseId,e.updatedAt,c.snapshot,c.indexedAt,
         (SELECT MAX(r.id) FROM revisions r WHERE r.vodId=a.vodId) edit
         FROM archives a LEFT JOIN jobs j ON j.vodId=a.vodId
         LEFT JOIN enhancements e ON a.vodId=e.vodId
         LEFT JOIN catalog c ON a.vodId=c.vodId WHERE a.vodId=?`,
        )
        .get(id);
      if (!row && control(this.db, 'expired:' + id) !== '1') return basic;
      if (!row?.available)
        return {
          vodId: id,
          state: 'expired',
          advanced: 'none',
          availability: 'expired',
        };
      const availability =
        Number(row.seenAt) >= Date.now() - FRESH_MS && !row.live
          ? 'available'
          : 'unknown';
      const enabled =
        this.config.get<string>('HIGHLIGHT_ADVANCED_ALLOWED') === 'true' &&
        control(this.db, 'advanced') === '1';
      // Both polling and the scene response must agree if supplemental
      // data is missing, corrupt, or belongs to a previous publication.
      let current = false;
      if (row.advanced === 'complete' && row.completedAt && row.updatedAt) {
        let candidate = base;
        if (!candidate) {
          try {
            candidate = readCatalog(this.db, id) ?? undefined;
          } catch {
            // A damaged comparison snapshot must not hide the basic result.
          }
        }
        current = Boolean(candidate && getSupplement(this.db, candidate));
      }
      const advanced: PublicStatus['advanced'] =
        !row.completedAt || row.live
          ? 'none'
          : row.advanced === 'running'
            ? 'running'
            : row.advanced === 'complete'
              ? current
                ? 'complete'
                : 'unavailable'
              : ['failed', 'blocked', 'skipped', 'no_speech'].includes(
                    String(row.advanced),
                  )
                ? 'unavailable'
                : enabled &&
                    row.completedAt &&
                    String(row.version).startsWith('2.1.')
                  ? 'pending'
                  : 'none';
      const active = row.stage === 'preparing' || row.stage === 'finalizing';
      const state: PublicStatus['state'] = active
        ? 'analyzing'
        : base
          ? basic.state
          : row.completedAt
            ? row.partial
              ? 'partial'
              : 'complete'
            : row.stage === 'blocked'
              ? 'unavailable'
              : 'waiting';
      return {
        ...basic,
        // Do not expose the edit counter or refresh the player for every
        // inventory heartbeat. Basic and enhanced responses share this token.
        revision: row.completedAt
          ? createHash('sha256')
              .update(
                JSON.stringify([
                  id,
                  row.title,
                  row.completedAt,
                  row.snapshot,
                  row.indexedAt,
                  row.updatedAt,
                  row.edit,
                ]),
              )
              .digest('hex')
              .slice(0, 24)
          : undefined,
        state,
        advanced,
        availability,
        archive:
          availability === 'available'
            ? {
                title: String(row.title),
                createdAt: String(row.createdAt),
                durationSeconds: Number(row.durationSeconds),
              }
            : undefined,
        version:
          basic.version ??
          (typeof row.version === 'string' ? row.version : undefined),
      };
    } catch {
      return unavailable();
    }
  }
  assertListed(id: string, base?: HighlightAnalysis) {
    publicId(id);
    try {
      const row = this.db
        .prepare(
          `SELECT a.available,a.live,a.durationSeconds,a.completedAt,c.duration
          FROM archives a LEFT JOIN catalog c ON c.vodId=a.vodId WHERE a.vodId=?`,
        )
        .get(id);
      if (!row) {
        // Preserve access to legacy publications that predate the inventory.
        if (control(this.db, 'expired:' + id) !== '1') return;
      } else if (row.available) {
        if (
          row.live ||
          (!row.completedAt &&
            ((row.duration != null && row.duration !== row.durationSeconds) ||
              control(this.db, 'indexError:' + id)))
        )
          unavailable();
        const length =
          base?.durationSeconds ?? base?.visualizationTimeline?.durationSeconds;
        // Old formats may round the Twitch duration to a whole minute.
        const meta = record(base?.analysis) ? base.analysis : {};
        const legacy =
          meta.schemaVersion === undefined &&
          !String(meta.algorithmVersion).startsWith('2.');
        const tolerance = row.completedAt && legacy ? 60 : 0;
        if (
          length !== undefined &&
          Math.abs(length - Number(row.durationSeconds)) > tolerance
        )
          unavailable();
        return;
      }
    } catch {
      return unavailable();
    }
    throw new GoneException('アーカイブの公開が終了しました。');
  }
  effective(base: HighlightAnalysis) {
    this.assertListed(base.vodId, base);
    const status = this.status(base.vodId, base);
    if (status.state === 'expired')
      throw new GoneException('アーカイブの公開が終了しました。');
    try {
      const { moments, supplement } = effectiveResult(this.db, base);
      if (supplement)
        status.speechSeconds = supplement.recognition.selectedSeconds;
      if (!supplement && status.advanced === 'complete')
        status.advanced = 'unavailable';
      return { moments, status };
    } catch {
      // A database failure is not proof that there are no editor changes.
      return unavailable();
    }
  }
}
