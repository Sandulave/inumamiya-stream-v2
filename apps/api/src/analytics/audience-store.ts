import { createHmac } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { jstDay, type AudienceEvent, type Envelope } from './audience-contract';

import { disputedViews } from './audience-schema';

type Receipt = {
  id: number;
  top: number;
  mask: number;
  day: string;
  page: string;
  vod: string;
};
export type Accepted = 'ok' | 'replay' | 'invalid' | 'limited';

// Compact bounded replay window. A delayed keepalive may arrive before
// seq 0. Old requests outside the window can never become fresh again.
function advance(row: Receipt, seq: number) {
  const shift = seq - row.top;
  if (shift <= -30 || (shift <= 0 && row.mask & (1 << -shift))) return null;
  return shift > 0
    ? [seq, shift >= 30 ? 1 : ((row.mask << shift) | 1) & 0x3fffffff]
    : [row.top, row.mask | (1 << -shift)];
}
export class AudienceStore {
  private statements = new Map<string, StatementSync>();
  constructor(
    private db: DatabaseSync,
    private secret: string,
  ) {}
  private sql(query: string) {
    let stmt = this.statements.get(query);
    if (!stmt) {
      stmt = this.db.prepare(query);
      this.statements.set(query, stmt);
    }
    return stmt;
  }
  private hash(name: string) {
    return createHmac('sha256', this.secret)
      .update(name)
      .digest()
      .subarray(0, 16);
  }
  private limit(key: string, max: number, now: number, cost = 1) {
    const result = this.sql(
      `INSERT INTO rate_limits (key,count,until) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET
     count=CASE WHEN until<=? THEN excluded.count ELSE count+excluded.count END,
     until=CASE WHEN until<=? THEN excluded.until ELSE until END RETURNING count`,
    ).get(key, cost, now + 60000, now, now);
    return Number(result?.count) <= max;
  }
  accept(input: Envelope, now: number): Accepted {
    const { batch, client, device } = input;
    const visitor = this.hash('browser:' + input.visitor);
    const visit = this.hash('visit:' + input.visitor + ':' + batch.visit);
    const token = this.hash(
      'view:' + input.visitor + ':' + batch.visit + ':' + batch.view,
    );
    const user = visitor.toString('hex');
    const watchMs = batch.events.reduce(
      (n, e) => n + (e.kind === 'watch' ? e.ms : 0),
      0,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // The daily network tag is used exclusively for this short rate limit.
      // Never add it to a visit, media or exposure record.
      if (
        !this.limit('traffic:all', 3600, now) ||
        !this.limit('traffic:net:' + client, 240, now) ||
        !this.limit('traffic:browser:' + user, 30, now) ||
        !this.limit('traffic:events:' + user, 240, now, batch.events.length)
      ) {
        this.db.exec('COMMIT');
        return 'limited';
      }
      const day = jstDay(now);
      const row = this.sql(
        'SELECT id,top,mask,day,page,vod FROM audience_views WHERE token=?',
      ).get(token) as Receipt | undefined;
      const receipt = row ?? {
        id: 0,
        day,
        page: batch.page,
        vod: batch.vod,
        top: -1,
        mask: 0,
      };
      if (receipt.page !== batch.page || receipt.vod !== batch.vod) {
        this.db.exec('COMMIT');
        return 'invalid';
      }
      const next = advance(receipt, batch.seq);
      if (!next) {
        this.db.exec('COMMIT');
        return 'replay';
      }
      if (
        watchMs &&
        !this.limit('traffic:time:' + user, 150000, now, watchMs)
      ) {
        this.db.exec('COMMIT');
        return 'limited';
      }
      if (row) {
        this.sql('UPDATE audience_views SET top=?, mask=? WHERE id=?').run(
          next[0],
          next[1],
          row.id,
        );
      } else {
        const created = this.sql(
          `INSERT INTO audience_views(token,top,mask,day,hour,visitor,visit,page,vod,device,source,previous)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          token,
          next[0],
          next[1],
          day,
          new Date(now + 9 * 3600000).getUTCHours(),
          visitor,
          visit,
          batch.page,
          batch.vod,
          device,
          batch.source,
          batch.previous,
        );
        receipt.id = Number(created.lastInsertRowid);
        this.sql(
          "INSERT OR IGNORE INTO metadata(key,value) VALUES('audience_started',?)",
        ).run(String(now));
      }
      for (const e of batch.events) this.apply(receipt, e);
      if (
        receipt.vod &&
        (batch.events.some((e) => e.kind === 'progress') ||
          (watchMs &&
            this.sql('SELECT 1 FROM audience_disputes WHERE view=?').get(
              receipt.id,
            )))
      ) {
        // A later packet can reconcile a view automatically. No raw events
        // or network identifiers are needed for the consistency check.
        if (this.sql(disputedViews(true)).get(receipt.id))
          this.sql('INSERT OR IGNORE INTO audience_disputes VALUES (?)').run(
            receipt.id,
          );
        else
          this.sql('DELETE FROM audience_disputes WHERE view=?').run(
            receipt.id,
          );
      }
      this.db.exec('COMMIT');
      return 'ok';
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private feature(id: number, name: string) {
    this.sql(
      `INSERT INTO audience_features VALUES (?,?,1)
    ON CONFLICT(view,feature) DO UPDATE SET uses=uses+1`,
    ).run(id, name);
  }
  private apply(
    { id, day, vod }: Pick<Receipt, 'id' | 'day' | 'vod'>,
    e: AudienceEvent,
  ) {
    switch (e.kind) {
      case 'open':
        this.sql('UPDATE audience_views SET opened=1 WHERE id=?').run(id);
        return;
      case 'feature':
        this.feature(id, e.name);
        return;
      case 'watch':
      case 'select': {
        const start = Number(e.kind === 'watch' && e.start);
        const ms = e.kind === 'watch' ? e.ms : 0;
        this.sql(
          `INSERT INTO audience_media VALUES(?,?,?,?,?)
        ON CONFLICT(view,media) DO UPDATE SET picks=picks+excluded.picks, starts=starts+excluded.starts, ms=ms+excluded.ms`,
        ).run(id, e.media, Number(e.kind === 'select'), start, ms);
        if (e.kind === 'watch')
          this.sql(
            `INSERT INTO audience_positions VALUES(?,?,?,?,?)
        ON CONFLICT(day,media,slot) DO UPDATE SET ms=ms+excluded.ms,starts=starts+excluded.starts`,
          ).run(day, e.media, e.slot, ms, start);
        return;
      }
    }
    this.sql(
      `INSERT INTO audience_scenes(view,at,rev,rank,sort,image,picks,saves,shares) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(view,at,rev) DO UPDATE SET
       sort=CASE WHEN rank=0 THEN excluded.sort ELSE sort END,
       image=CASE WHEN rank=0 THEN excluded.image ELSE image END,
       rank=CASE WHEN rank=0 THEN excluded.rank ELSE rank END,
       picks=picks+excluded.picks,saves=saves+excluded.saves,shares=shares+excluded.shares`,
    ).run(
      id,
      e.at,
      e.rev,
      e.kind === 'show' ? e.rank : 0,
      e.kind === 'show' ? e.sort : '',
      Number(e.kind === 'show' && e.image),
      Number(e.kind === 'pick'),
      Number(e.kind === 'save'),
      Number(e.kind === 'share'),
    );
    if (e.kind === 'pick') {
      this.apply({ id, day, vod }, { kind: 'select', media: vod });
    }
    if (e.kind === 'share' || e.kind === 'save') this.feature(id, e.kind);
    if (e.kind !== 'progress') return;
    // Newer checkpoints supersede older ones, regardless of network order.
    // Even a retry in a different envelope cannot inflate a confirmed start.
    this.sql(
      `INSERT INTO audience_plays VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(view,at,rev,n) DO UPDATE SET ms=max(ms,excluded.ms), complete=max(complete,excluded.complete),
        tail=max(tail,excluded.tail),adjust=max(adjust,excluded.adjust)
      WHERE origin=excluded.origin AND linked=excluded.linked AND bounded=excluded.bounded`,
    ).run(
      id,
      e.at,
      e.rev,
      e.n,
      e.origin,
      Number(e.linked),
      Number(e.bounded),
      e.ms,
      Number(e.complete),
      e.after,
      Number(e.adjust),
    );
  }
}
