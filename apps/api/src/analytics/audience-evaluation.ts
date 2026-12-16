import type { Exposure, SceneMetrics, Signal } from './audience-model';

// 95% Wilson intervals are a descriptive uncertainty cue. Repeat page
// visits are correlated, and neither exposure nor position is randomized.
export function interval(
  success: number,
  total: number,
): [number, number] | null {
  if (total < 1 || success < 0 || success > total) return null;
  const z = 1.96,
    p = success / total,
    q = (z * z) / total;
  const center = (p + q / 2) / (1 + q);
  const margin = (z * Math.sqrt((p * (1 - p) + q / 4) / total)) / (1 + q);
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}
const stratum = (s: SceneMetrics, e: Exposure) =>
  [s.vod, e.band, e.sort, e.image].join(':');

// One impression outside this stratum accounts for at most one distinct
// browser. The bound is enough for single-placement and low-repeat scenes.
export function guaranteedAudience(s: SceneMetrics, e: Exposure) {
  return s.exposed - (s.shown - e.shown) >= 10;
}

export function evaluate(
  scenes: SceneMetrics[],
  verified = new Set<Exposure>(),
) {
  const eligible = (s: SceneMetrics, e: Exposure) =>
    guaranteedAudience(s, e) || verified.has(e);
  const groups = new Map<
    string,
    { shown: number; converted: number; scenes: number }
  >();
  for (const s of scenes) {
    if (s.status !== 'match' || s.exposed < 10) continue;
    for (const e of s.strata) {
      if (!eligible(s, e)) continue;
      const key = stratum(s, e);
      const pool = groups.get(key) ?? { shown: 0, converted: 0, scenes: 0 };
      pool.shown += e.shown;
      pool.converted += e.converted;
      pool.scenes++;
      groups.set(key, pool);
    }
  }
  for (const s of scenes) {
    if (s.status !== 'match') continue;
    const flags: Signal[] = [];
    // Compare only with other scenes in this same archive and presentation
    // context. Exclude self and require support for the observed mix.
    let covered = 0,
      expected = 0,
      matchedStarts = 0,
      peers = 0;
    for (const e of s.strata) {
      const pool = groups.get(stratum(s, e));
      if (!pool || s.exposed < 10 || !eligible(s, e)) continue;
      const other = pool.shown - e.shown;
      if (other < 30 || pool.scenes < 3) continue;
      e.compared = true;
      expected += (e.shown * (pool.converted - e.converted)) / other;
      peers += other;
      covered += e.shown;
      matchedStarts += e.converted;
    }
    if (s.shown >= 30 && s.exposed >= 10) {
      s.range = interval(s.converted, s.shown);
      // The unpaired tail of the distribution may have a very different
      // click rate. Ask for the same direction in the comparable subset
      // and in the full sample, each with its own denominator.
      const matched = interval(matchedStarts, covered);
      if (matched && covered >= 30 && covered >= s.shown * 0.8) {
        s.expected = expected / covered;
        s.peers = peers;
        if (s.range && s.range[1] < s.expected && matched[1] < s.expected) {
          flags.push('copy');
          if (s.lower !== null && s.lower >= 2 / 3) flags.push('over');
        }
        if (
          s.range &&
          s.range[0] > s.expected &&
          matched[0] > s.expected &&
          // Direct links and plays from unpaired placements cannot
          // supply the ten browsers required for a low-score flag.
          s.linkedViewers - (s.converted - matchedStarts) >= 10 &&
          s.lower !== null &&
          s.lower <= 1 / 3
        )
          flags.push('under');
      }
      if (s.savers >= 3 && s.savedViews >= 5 && s.savedViews / s.shown >= 0.1)
        flags.push('save');
    }
    if (s.bounded >= 10 && s.boundedViewers >= 5) {
      if (s.completers >= 3 && s.completed / s.bounded >= 0.8)
        flags.push('complete');
      if (s.continuers >= 3 && s.minute / s.bounded >= 0.4) flags.push('carry');
    }
    if (
      s.starts >= 10 &&
      s.viewers >= 5 &&
      s.adjusters >= 3 &&
      s.adjusted >= 3 &&
      s.adjusted / s.starts >= 0.25
    )
      flags.push('adjust');
    s.signals = flags;
  }
}
