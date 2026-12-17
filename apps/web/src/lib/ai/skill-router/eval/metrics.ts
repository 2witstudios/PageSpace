/**
 * Router eval metrics (plan §4): set precision/recall/F1 on injected skills,
 * top-1, abstention precision/recall on no-skill turns, calibration (ECE and a
 * reliability table), conversation-level bootstrap CIs, and the threshold fit
 * that targets ≥90% precision on injected skills.
 *
 * Pure. Input is a turn already scored offline by stage A + stage B: every
 * shortlisted candidate with its cosine and decision probability.
 */

import { gateDecisions, MAX_INJECTED_SKILLS, type ScoredCandidate, type Thresholds } from '../gate';

export interface ScoredTurn {
  readonly id: string;
  readonly conversationId: string;
  /** Gold skill triggers; [] = a turn that needs no skill. */
  readonly gold: readonly string[];
  readonly candidates: readonly ScoredCandidate[];
}

export interface RouterMetrics {
  readonly turns: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  /** Of turns with a gold skill: the first injected skill is one of them. */
  readonly top1: number;
  /** Of turns where the router injected nothing: the turn truly needed nothing. */
  readonly abstentionPrecision: number;
  /** Of turns that needed nothing: the router injected nothing. */
  readonly abstentionRecall: number;
  /** Of no-skill turns: the router injected something anyway. */
  readonly fireRateOnNoSkill: number;
}

const ratio = (num: number, den: number): number => (den === 0 ? 0 : num / den);

export function evaluate(
  turns: readonly ScoredTurn[],
  thresholds: Thresholds,
  max: number = MAX_INJECTED_SKILLS,
): RouterMetrics {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let labelled = 0;
  let top1Hits = 0;
  let abstained = 0;
  let abstainedCorrect = 0;
  let noSkill = 0;
  let noSkillFired = 0;

  for (const turn of turns) {
    const predicted = gateDecisions(turn.candidates, thresholds, max);
    const gold = new Set(turn.gold);
    const hits = predicted.filter((t) => gold.has(t)).length;
    tp += hits;
    fp += predicted.length - hits;
    fn += gold.size - hits;
    if (gold.size > 0) {
      labelled += 1;
      if (predicted.length > 0 && gold.has(predicted[0])) top1Hits += 1;
    } else {
      noSkill += 1;
      if (predicted.length > 0) noSkillFired += 1;
    }
    if (predicted.length === 0) {
      abstained += 1;
      if (gold.size === 0) abstainedCorrect += 1;
    }
  }

  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    turns: turns.length,
    precision,
    recall,
    f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall),
    top1: ratio(top1Hits, labelled),
    abstentionPrecision: ratio(abstainedCorrect, abstained),
    abstentionRecall: ratio(noSkill - noSkillFired, noSkill),
    fireRateOnNoSkill: ratio(noSkillFired, noSkill),
  };
}

/** Every (p, correct) pair: one per shortlisted candidate. Calibration is judged on these. */
function candidateOutcomes(turns: readonly ScoredTurn[]): { p: number; correct: boolean }[] {
  return turns.flatMap((turn) => {
    const gold = new Set(turn.gold);
    return turn.candidates.map((c) => ({ p: c.p, correct: gold.has(c.trigger) }));
  });
}

export interface ReliabilityBin {
  readonly lower: number;
  readonly upper: number;
  readonly count: number;
  readonly confidence: number;
  readonly accuracy: number;
}

export function reliabilityBins(turns: readonly ScoredTurn[], bins = 10): ReliabilityBin[] {
  const outcomes = candidateOutcomes(turns);
  return Array.from({ length: bins }, (_, i) => {
    const lower = i / bins;
    const upper = (i + 1) / bins;
    const inBin = outcomes.filter((o) => (i === bins - 1 ? o.p >= lower : o.p >= lower && o.p < upper));
    const count = inBin.length;
    return {
      lower: Math.round(lower * 1e6) / 1e6,
      upper: Math.round(upper * 1e6) / 1e6,
      count,
      confidence: ratio(inBin.reduce((s, o) => s + o.p, 0), count),
      accuracy: ratio(inBin.filter((o) => o.correct).length, count),
    };
  });
}

export function expectedCalibrationError(turns: readonly ScoredTurn[], bins = 10): number {
  const total = candidateOutcomes(turns).length;
  if (total === 0) return 0;
  return reliabilityBins(turns, bins).reduce(
    (sum, bin) => sum + (bin.count / total) * Math.abs(bin.confidence - bin.accuracy),
    0,
  );
}

/** mulberry32: a tiny seeded PRNG so a reported CI can be reproduced exactly. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ConfidenceInterval {
  readonly low: number;
  readonly high: number;
}

/**
 * Percentile bootstrap (95% by default). Resamples CONVERSATIONS, not turns:
 * turns within a conversation are correlated, and resampling them independently
 * would report intervals that are too narrow.
 */
export function bootstrapCI(
  turns: readonly ScoredTurn[],
  metric: (sample: readonly ScoredTurn[]) => number,
  { iterations = 1000, seed = 1, level = 0.95 }: { iterations?: number; seed?: number; level?: number } = {},
): ConfidenceInterval {
  const byConversation = new Map<string, ScoredTurn[]>();
  for (const turn of turns) {
    const group = byConversation.get(turn.conversationId) ?? [];
    group.push(turn);
    byConversation.set(turn.conversationId, group);
  }
  const groups = [...byConversation.values()];
  if (groups.length === 0) return { low: 0, high: 0 };

  const random = seededRandom(seed);
  const values: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const sample: ScoredTurn[] = [];
    for (let j = 0; j < groups.length; j += 1) {
      sample.push(...groups[Math.floor(random() * groups.length)]);
    }
    values.push(metric(sample));
  }
  values.sort((x, y) => x - y);
  const tail = (1 - level) / 2;
  const at = (q: number) => values[Math.min(values.length - 1, Math.max(0, Math.floor(q * values.length)))];
  return { low: at(tail), high: at(1 - tail) };
}

/**
 * Fit (minCosine, tau) on the DEV split: among all threshold pairs whose
 * injected-skill precision meets the target, take the one with the highest
 * recall (ties: higher precision, then the stricter tau). Candidate thresholds
 * are the observed scores themselves, so the fit is exact, not a grid guess.
 * null ⇒ no pair reaches the target, and the router must not inject at all.
 *
 * Per cosine floor this is one sort and one sweep: the gate keeps the top
 * `max` candidates by p above the floor, then cuts them at tau, so the injected
 * set for every tau is a prefix of those candidates sorted by p.
 */
export function fitThresholds(
  turns: readonly ScoredTurn[],
  { targetPrecision = 0.9, minInjected = 1, max = MAX_INJECTED_SKILLS }: { targetPrecision?: number; minInjected?: number; max?: number } = {},
): Thresholds | null {
  const goldTotal = turns.reduce((n, t) => n + new Set(t.gold).size, 0);
  const floors = [...new Set([0, ...turns.flatMap((t) => t.candidates.map((c) => c.cosine))])];

  // Each turn's candidates in the gate's order, tagged hit/miss once.
  const ranked = turns.map((turn) => {
    const gold = new Set(turn.gold);
    return [...turn.candidates]
      .sort((x, y) => y.p - x.p || x.trigger.localeCompare(y.trigger))
      .map((c) => ({ cosine: c.cosine, p: c.p, hit: gold.has(c.trigger) }));
  });

  let best: { thresholds: Thresholds; recall: number; precision: number } | null = null;
  for (const minCosine of floors) {
    const kept: { p: number; hit: boolean }[] = [];
    for (const candidates of ranked) {
      let taken = 0;
      for (const c of candidates) {
        if (taken === max) break;
        if (c.cosine < minCosine) continue;
        kept.push(c);
        taken += 1;
      }
    }
    kept.sort((x, y) => y.p - x.p);

    let tp = 0;
    for (let i = 0; i < kept.length; i += 1) {
      if (kept[i].hit) tp += 1;
      // A tau admits every candidate with p >= tau: evaluate only at the end of a run of equal p.
      if (i + 1 < kept.length && kept[i + 1].p === kept[i].p) continue;
      const injected = i + 1;
      const precision = tp / injected;
      const recall = goldTotal === 0 ? 0 : tp / goldTotal;
      if (injected < minInjected || precision < targetPrecision) continue;
      const tau = kept[i].p;
      if (
        !best ||
        recall > best.recall ||
        (recall === best.recall && precision > best.precision) ||
        (recall === best.recall && precision === best.precision && tau > best.thresholds.tau)
      ) {
        best = { thresholds: { minCosine, tau }, recall, precision };
      }
    }
  }
  return best?.thresholds ?? null;
}
