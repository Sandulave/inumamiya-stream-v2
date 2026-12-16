import type { AudienceEvent, Origin, SceneKey } from '@audience/audience-contract';

export type Target = SceneKey & { from: number; to: number | null; origin: Origin; linked: boolean };
type Run = Target & {
  n: number;
  ms: number;
  tail: number;
  crossed: boolean;
  complete: boolean;
  adjust: boolean;
  covered: number;
  last: number;
  elapsed: number;
};
type Emit = (e: AudienceEvent) => void;
type Clock = { at: number; time: number };
function jumped(change: number, dt: number) {
  // A whole-second SDK clock can tick immediately after a UI action.
  return change < -1 || change > Math.max(1, Math.min(4.5, (dt / 1000) * 2.15 + 0.4));
}

// A meter belongs to one page and one currently loaded VOD. No autonomous
// timer or player commands. Sampling is driven by the existing SDK callback.
export class PlaybackMeter {
  private sample?: Clock;
  private departure?: Clock;
  private run?: Run;
  private target?: number;
  private outsideTarget = 0;
  private started = false;
  private remainder = 0;
  private frozen = false;
  private resetBudget() {
    this.remainder = 0;
    this.frozen = false;
  }
  private serial = 0;
  constructor(
    private media: string,
    private emit: Emit,
    private next: () => number = () => ++this.serial,
  ) {}
  interrupt() {
    this.sample = undefined;
    this.resetBudget();
  }
  abandon() {
    this.interrupt();
    this.target = undefined;
    this.departure = undefined;
    this.run = undefined;
  }
  request(from: number, scene?: Target) {
    // A seek back a few seconds can leave the old clock *inside* the
    // target scene while the player is loading. If it was playing away
    // from the requested start, require an actual change of position.
    const old = this.sample ?? this.departure;
    this.departure = old && Math.abs(old.at - from) > 2 ? old : undefined;
    this.interrupt();
    this.target = from;
    this.outsideTarget = 0;
    this.run = scene
      ? {
          ...scene,
          n: this.next(),
          ms: 0,
          tail: 0,
          covered: 0,
          elapsed: 0,
          last: -1,
          crossed: false,
          complete: false,
          adjust: false,
        }
      : undefined;
  }
  private checkpoint(r: Run) {
    this.emit({
      kind: 'progress',
      at: r.at,
      rev: r.rev,
      n: r.n,
      origin: r.origin,
      linked: r.linked,
      ms: Math.max(1, Math.round(r.ms)),
      bounded: r.to !== null,
      complete: r.complete,
      after: Math.floor(r.tail),
      adjust: r.adjust,
    });
  }
  private skip() {
    const r = this.run;
    if (r && r.ms > 0 && !r.crossed && r.elapsed <= 15000) {
      r.adjust = true;
      this.checkpoint(r);
    }
    this.run = undefined;
  }
  observe(at: number, playing: boolean, time: number) {
    const before = this.sample;
    if (!playing || !Number.isFinite(at) || at < 0 || at > 172800 || !Number.isFinite(time)) {
      this.interrupt();
      return;
    }
    this.sample = { at, time };
    if (this.departure) {
      const delta = at - this.departure.at;
      this.departure = jumped(delta, time - this.departure.time) ? undefined : this.sample;
    }
    if (!before) return;
    const dt = time - before.time,
      change = at - before.at;
    if (dt < 100 || dt > 2750) {
      this.resetBudget();
      return;
    }
    if (jumped(change, dt)) {
      this.resetBudget();
      // An SDK can report the old clock until it applies a requested seek.
      if (this.run?.ms) this.skip();
      return;
    }
    // Twitch can expose a clock quantized to whole seconds. The UI samples
    // every 800 ms. Taking min() independently at each poll would discard
    // roughly one fifth of genuine playback. Carry at most one second of
    // unused foreground time across ticks and never emit on a still frame.
    if (change <= 0.02) {
      this.remainder =
        !this.frozen && change >= 0 && dt <= 1250 ? Math.min(1000, this.remainder + dt) : 0;
      this.frozen = true;
      return;
    }
    const budget = dt + this.remainder;
    const ms = Math.min(budget, change * 1000);
    this.remainder = Math.min(1000, budget - ms);
    this.frozen = false;
    const arrived =
      this.target !== undefined &&
      !this.departure &&
      before.at >= this.target - 4 &&
      before.at < Math.min(this.target + 18, this.run?.to ?? Infinity);
    // A rejected seek must not become a conversion when ordinary playback
    // happens to reach the scene later. Spend this allowance only on actual
    // progress elsewhere, never on buffering or a user-paused shared link.
    if (this.target !== undefined && !arrived) {
      this.outsideTarget += ms;
      if (this.outsideTarget >= 8000) {
        this.target = undefined;
        this.departure = undefined;
        this.run = undefined;
      }
    }
    // If Twitch reports a previous position during an explicit seek, wait
    // for the requested range before crediting that operation as a start.
    const start = arrived || (!this.started && this.target === undefined);
    if (arrived) this.target = undefined;
    if (start) this.started = true;
    this.emit({
      kind: 'watch',
      media: this.media,
      start,
      slot: Math.floor(before.at / 300),
      ms: Math.max(1, Math.round(ms)),
    });
    const r = this.run;
    if (!r || this.target !== undefined) return;
    // The last sample survives a pause or visibility change. Reject a jump
    // which took place while we had no observations, without counting the gap.
    if (r.last >= 0 && (before.at < r.last - 1 || before.at > r.last + 2.8)) {
      // No clock samples during the gap, so don't infer an intentional adjustment.
      this.run = undefined;
      return;
    }
    const stop = r.to ?? r.at + 8;
    if (r.last < 0 && before.at >= stop) {
      this.run = undefined;
      return;
    }
    const freshFrom = Math.max(before.at, r.last);
    const overlap = Math.max(0, Math.min(stop, at) - Math.max(r.from, freshFrom));
    if (!r.ms && !overlap) return;
    r.last = Math.max(r.last, at);
    r.elapsed += ms;
    r.ms = Math.min(3600000, r.ms + (ms * overlap) / change);
    // A seek ends attribution. Forward-only coverage cannot be inflated by
    // rewinding or repeated samples of the same cached frame.
    r.covered += overlap;
    if (freshFrom < stop && at >= stop) {
      if (r.to === null) {
        this.checkpoint(r);
        this.run = undefined;
        return;
      }
      const length = stop - r.from;
      r.complete = r.covered >= 0.9 * length;
      r.crossed = r.covered >= Math.min(3, 0.5 * length);
      if (!r.crossed) {
        this.checkpoint(r);
        this.run = undefined;
        return;
      }
    }
    if (r.crossed) {
      r.tail = Math.min(3600000, r.tail + (ms * Math.max(0, at - Math.max(freshFrom, stop))) / change);
    }
    this.checkpoint(r);
    if (r.tail >= 3600000) this.run = undefined;
  }
}

export type LiveStats = { fps?: number; bufferSize?: number; playbackRate?: number };
export class LiveMeter {
  private previous?: number;
  private running = false;
  private view?: string;
  private started = false;
  constructor(private emit: Emit) {}
  playing() {
    this.running = true;
    this.interrupt();
  }
  paused() {
    this.running = false;
    this.interrupt();
  }
  interrupt() {
    this.previous = undefined;
  }
  observe(time: number, stats: LiveStats | undefined, slot: number, view = '') {
    if (view !== this.view) {
      this.view = view;
      this.started = false;
      this.interrupt();
    }
    // The live player has no VOD clock. Require a PLAYING event and
    // successive samples with frames, data flow and a nonempty buffer.
    const before = this.previous;
    if (
      !this.running ||
      !stats ||
      ![stats.fps, stats.bufferSize, stats.playbackRate].every(
        (n) => Number.isFinite(n) && Number(n) > 0,
      )
    ) {
      this.interrupt();
      return;
    }
    this.previous = time;
    if (before === undefined || time - before < 100 || time - before > 3000) return;
    this.emit({
      kind: 'watch',
      media: 'live',
      ms: Math.round(time - before),
      slot,
      start: !this.started,
    });
    this.started = true;
  }
}
