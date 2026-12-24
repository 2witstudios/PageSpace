/**
 * Small, dependency-free statistics for the eval harness. Pure and seeded:
 * the same inputs and seed always give the same interval, so a report can be
 * regenerated and diffed.
 */

/** mulberry32: a tiny seeded PRNG, uniform on [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stable 32-bit hash of a string (FNV-1a), for deterministic sampling. */
export function hashString(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;

export interface Interval {
  estimate: number | null;
  low: number | null;
  high: number | null;
  n: number;
}

function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Percentile bootstrap over UNITS (e.g. cases): each resample draws units
 * with replacement and recomputes `statistic` on them. Units, not individual
 * runs, are resampled so repeated runs of one case are never treated as
 * independent evidence.
 */
export function bootstrap<T>(
  units: readonly T[],
  statistic: (sample: readonly T[]) => number | null,
  { iterations = 2000, seed = 1, level = 0.95 }: { iterations?: number; seed?: number; level?: number } = {},
): Interval {
  const estimate = statistic(units);
  if (units.length === 0 || estimate === null) return { estimate, low: null, high: null, n: units.length };
  const random = seededRandom(seed);
  const stats: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const sample: T[] = [];
    for (let j = 0; j < units.length; j += 1) sample.push(units[Math.floor(random() * units.length)]);
    const value = statistic(sample);
    if (value !== null) stats.push(value);
  }
  stats.sort((a, b) => a - b);
  const alpha = (1 - level) / 2;
  return { estimate, low: quantile(stats, alpha), high: quantile(stats, 1 - alpha), n: units.length };
}

export interface ReliabilityBin {
  low: number;
  high: number;
  count: number;
  meanConfidence: number | null;
  accuracy: number | null;
}

/**
 * Expected calibration error over equal-width confidence bins: the
 * count-weighted gap between how confident predictions were and how often
 * they were right. Returns the bins too, for a reliability table.
 */
export function calibration(
  predictions: ReadonlyArray<{ confidence: number; correct: boolean }>,
  binCount = 10,
): { ece: number | null; bins: ReliabilityBin[] } {
  const bins: ReliabilityBin[] = Array.from({ length: binCount }, (_, i) => ({
    low: i / binCount,
    high: (i + 1) / binCount,
    count: 0,
    meanConfidence: null,
    accuracy: null,
  }));
  if (predictions.length === 0) return { ece: null, bins };
  const sums = bins.map(() => ({ confidence: 0, correct: 0 }));
  for (const p of predictions) {
    const c = Math.min(Math.max(p.confidence, 0), 1);
    const i = Math.min(Math.floor(c * binCount), binCount - 1);
    bins[i].count += 1;
    sums[i].confidence += c;
    sums[i].correct += p.correct ? 1 : 0;
  }
  let ece = 0;
  bins.forEach((bin, i) => {
    if (bin.count === 0) return;
    bin.meanConfidence = sums[i].confidence / bin.count;
    bin.accuracy = sums[i].correct / bin.count;
    ece += (bin.count / predictions.length) * Math.abs(bin.accuracy - bin.meanConfidence);
  });
  return { ece, bins };
}

/** F1 of a predicted set against a gold set; both empty is a perfect 1. */
export function setF1(predicted: ReadonlySet<string>, gold: ReadonlySet<string>): number {
  if (predicted.size === 0 && gold.size === 0) return 1;
  let overlap = 0;
  for (const label of predicted) if (gold.has(label)) overlap += 1;
  if (overlap === 0) return 0;
  const precision = overlap / predicted.size;
  const recall = overlap / gold.size;
  return (2 * precision * recall) / (precision + recall);
}

/** Cohen's kappa for two raters' categorical labels on the same items. */
export function cohensKappa(a: readonly string[], b: readonly string[]): number | null {
  if (a.length !== b.length || a.length === 0) return null;
  const n = a.length;
  let agree = 0;
  const countA = new Map<string, number>();
  const countB = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    if (a[i] === b[i]) agree += 1;
    countA.set(a[i], (countA.get(a[i]) ?? 0) + 1);
    countB.set(b[i], (countB.get(b[i]) ?? 0) + 1);
  }
  const observed = agree / n;
  let expected = 0;
  for (const [label, ca] of countA) expected += (ca / n) * ((countB.get(label) ?? 0) / n);
  return expected === 1 ? 1 : (observed - expected) / (1 - expected);
}
