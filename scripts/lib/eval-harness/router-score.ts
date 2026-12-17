/**
 * Score a skill router against the adjudicated label set.
 *
 * Predictions are what the router would emit per turn: a probability for each
 * candidate skill it considered. A threshold `tau` turns those into the
 * injected set; an empty set is an abstention. Metrics (plan §1, §4):
 *
 *   - abstention precision / recall, treating "abstain" as the positive class
 *     and gold `none` as truth (most turns need no skill);
 *   - injected precision — of every skill injected, how many were right (the
 *     plan's ≥90% gate) — and injected recall;
 *   - top-1 accuracy on turns that need a skill (highest-probability
 *     candidate ∈ gold, regardless of tau);
 *   - set F1, mean over all turns (abstain on a none-turn scores 1);
 *   - calibration (ECE + reliability bins) over every (turn, candidate) pair;
 *   - each split by skill kind (built-in vs user skills).
 * Every rate carries a 95% bootstrap CI over turns. `fitTau` picks the lowest
 * threshold whose injected precision reaches a target.
 */
import { bootstrap, calibration, mean, setF1, type Interval, type ReliabilityBin } from './stats';
import { NONE, type SkillKind } from './router-taxonomy';

export interface RouterPrediction {
  /** Turn id, as in the label set. */
  id: string;
  candidates: Array<{ skill: string; p: number }>;
}

export interface GoldTurn {
  id: string;
  gold: string[];
}

interface TurnScore {
  id: string;
  goldNone: boolean;
  gold: Set<string>;
  injected: Set<string>;
  abstained: boolean;
  top1: string | null;
  candidates: Array<{ skill: string; p: number }>;
}

export interface RouterMetrics {
  turns: number;
  tau: number;
  abstentionPrecision: Interval;
  abstentionRecall: Interval;
  injectedPrecision: Interval;
  injectedRecall: Interval;
  top1Accuracy: Interval;
  setF1: Interval;
  ece: number | null;
  reliability: ReliabilityBin[];
  byKind: Record<SkillKind, { injectedPrecision: Interval; injectedRecall: Interval; goldTurns: number }>;
  missingPredictions: number;
}

const goldSet = (gold: readonly string[]) => new Set(gold.filter((g) => g !== NONE));

function scoreTurns(predictions: readonly RouterPrediction[], labels: readonly GoldTurn[], tau: number): { turns: TurnScore[]; missing: number } {
  const byId = new Map(predictions.map((p) => [p.id, p]));
  let missing = 0;
  const turns = labels.map((label) => {
    const prediction = byId.get(label.id);
    if (!prediction) missing += 1;
    const candidates = (prediction?.candidates ?? []).filter((c) => c.skill !== NONE).sort((a, b) => b.p - a.p);
    const injected = new Set(candidates.filter((c) => c.p >= tau).map((c) => c.skill));
    const gold = goldSet(label.gold);
    return { id: label.id, goldNone: gold.size === 0, gold, injected, abstained: injected.size === 0, top1: candidates[0]?.skill ?? null, candidates };
  });
  return { turns, missing };
}

/** Ratio of sums over a sample (micro-average), null when the denominator is 0. */
const ratioOf = <T>(num: (t: T) => number, den: (t: T) => number) => (sample: readonly T[]) => {
  const d = sample.reduce((s, t) => s + den(t), 0);
  return d === 0 ? null : sample.reduce((s, t) => s + num(t), 0) / d;
};

const injectedCorrect = (t: TurnScore, keep: (skill: string) => boolean) => [...t.injected].filter((s) => keep(s) && t.gold.has(s)).length;
const injectedCount = (t: TurnScore, keep: (skill: string) => boolean) => [...t.injected].filter(keep).length;
const goldCount = (t: TurnScore, keep: (skill: string) => boolean) => [...t.gold].filter(keep).length;

export function scoreRouter(
  predictions: readonly RouterPrediction[],
  labels: readonly GoldTurn[],
  options: { tau: number; kindOf?: (skill: string) => SkillKind; seed?: number; iterations?: number },
): RouterMetrics {
  const { turns, missing } = scoreTurns(predictions, labels, options.tau);
  const kindOf = options.kindOf ?? (() => 'builtin' as SkillKind);
  const boot = (stat: (s: readonly TurnScore[]) => number | null) => bootstrap(turns, stat, { seed: options.seed ?? 1, iterations: options.iterations ?? 2000 });
  const all = () => true;

  const pairs = turns.flatMap((t) => t.candidates.map((c) => ({ confidence: c.p, correct: t.gold.has(c.skill) })));
  const { ece, bins } = calibration(pairs);

  const byKind = {} as RouterMetrics['byKind'];
  for (const kind of ['builtin', 'user'] as SkillKind[]) {
    const keep = (s: string) => kindOf(s) === kind;
    byKind[kind] = {
      injectedPrecision: boot(ratioOf((t) => injectedCorrect(t, keep), (t) => injectedCount(t, keep))),
      injectedRecall: boot(ratioOf((t) => injectedCorrect(t, keep), (t) => goldCount(t, keep))),
      goldTurns: turns.filter((t) => goldCount(t, keep) > 0).length,
    };
  }

  return {
    turns: turns.length,
    tau: options.tau,
    abstentionPrecision: boot(ratioOf((t) => (t.abstained && t.goldNone ? 1 : 0), (t) => (t.abstained ? 1 : 0))),
    abstentionRecall: boot(ratioOf((t) => (t.abstained && t.goldNone ? 1 : 0), (t) => (t.goldNone ? 1 : 0))),
    injectedPrecision: boot(ratioOf((t) => injectedCorrect(t, all), (t) => injectedCount(t, all))),
    injectedRecall: boot(ratioOf((t) => injectedCorrect(t, all), (t) => goldCount(t, all))),
    top1Accuracy: boot(ratioOf((t) => (t.top1 !== null && t.gold.has(t.top1) ? 1 : 0), (t) => (t.goldNone ? 0 : 1))),
    setF1: boot((sample) => mean(sample.map((t) => setF1(t.injected, t.gold)))),
    ece,
    reliability: bins,
    byKind,
    missingPredictions: missing,
  };
}

/** The lowest tau (from the candidates' own probabilities) whose injected precision ≥ target; null if none reaches it. */
export function fitTau(predictions: readonly RouterPrediction[], labels: readonly GoldTurn[], target: number): { tau: number; precision: number; recall: number } | null {
  const taus = [...new Set(predictions.flatMap((p) => p.candidates.map((c) => c.p)))].sort((a, b) => a - b);
  for (const tau of taus) {
    const { turns } = scoreTurns(predictions, labels, tau);
    const all = () => true;
    const precision = ratioOf((t: TurnScore) => injectedCorrect(t, all), (t) => injectedCount(t, all))(turns);
    const recall = ratioOf((t: TurnScore) => injectedCorrect(t, all), (t) => goldCount(t, all))(turns);
    if (precision !== null && precision >= target) return { tau, precision, recall: recall ?? 0 };
  }
  return null;
}

export function renderRouterReport(name: string, m: RouterMetrics, extra: string[] = []): string {
  const f = (i: Interval) => (i.estimate === null ? '—' : `${(i.estimate * 100).toFixed(1)}% [${(i.low! * 100).toFixed(1)}, ${(i.high! * 100).toFixed(1)}]`);
  const lines = [
    `## ${name} (tau ${m.tau}, ${m.turns} turns${m.missingPredictions ? `, ${m.missingPredictions} without a prediction` : ''})`,
    '',
    '| Metric | Value [95% CI] |',
    '|---|---|',
    `| Abstention precision | ${f(m.abstentionPrecision)} |`,
    `| Abstention recall | ${f(m.abstentionRecall)} |`,
    `| Injected precision (target ≥ 90%) | ${f(m.injectedPrecision)} |`,
    `| Injected recall | ${f(m.injectedRecall)} |`,
    `| Top-1 accuracy (skill turns) | ${f(m.top1Accuracy)} |`,
    `| Set F1 (all turns) | ${f(m.setF1)} |`,
    `| ECE | ${m.ece === null ? '—' : m.ece.toFixed(3)} |`,
    `| Built-in skills: injected precision / recall | ${f(m.byKind.builtin.injectedPrecision)} / ${f(m.byKind.builtin.injectedRecall)} |`,
    `| User skills: injected precision / recall | ${f(m.byKind.user.injectedPrecision)} / ${f(m.byKind.user.injectedRecall)} |`,
    '',
    ...extra,
  ];
  const used = m.reliability.filter((b) => b.count > 0);
  if (used.length > 0) {
    lines.push('Reliability:', '', '| Confidence bin | Pairs | Mean confidence | Accuracy |', '|---|---|---|---|');
    for (const b of used) lines.push(`| ${b.low.toFixed(1)}–${b.high.toFixed(1)} | ${b.count} | ${b.meanConfidence!.toFixed(2)} | ${b.accuracy!.toFixed(2)} |`);
    lines.push('');
  }
  return lines.join('\n');
}
