/**
 * Bake-off plumbing (pure): the dev/test split, the leakage guard, the
 * eval-harness prediction shape, latency percentiles and the report. The CLI
 * (apps/web/scripts/skill-router-bakeoff.ts) does the I/O.
 */

import { createHash } from 'node:crypto';
import { bootstrapCI, evaluate, expectedCalibrationError, fitThresholds, type ScoredTurn } from './metrics';
import type { Thresholds } from '../gate';

export type Split = 'dev' | 'test';

/** 40% of conversations tune thresholds (dev); 60% are held out (test). */
export function splitOf(conversationId: string): Split {
  const bucket = createHash('sha256').update(conversationId).digest()[0] % 10;
  return bucket < 4 ? 'dev' : 'test';
}

/** A turn's published split (eval-harness `router-eval.jsonl`) when it carries one, else the hash split. */
export function splitOfTurn(turn: { readonly conversationId: string; readonly split?: Split }): Split {
  return turn.split ?? splitOf(turn.conversationId);
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Shorter shared text than this is coincidence ("go ahead"), not a leaked example. */
const MIN_LEAK_CHARS = 20;

/**
 * Turns that overlap an indexed example request would be scored against
 * themselves. Drop a turn when it equals an example, contains one, or is
 * quoted inside one (examples are often a verbatim opening sentence), so real
 * phrasing used as an example can never inflate the eval.
 */
export function dropLeakedTurns<T extends { text: string }>(turns: readonly T[], examples: readonly string[]): T[] {
  const indexed = [...new Set(examples.map(normalize))];
  return turns.filter((turn) => {
    const text = normalize(turn.text);
    return !indexed.some(
      (example) =>
        example === text ||
        (example.length >= MIN_LEAK_CHARS && text.includes(example)) ||
        (text.length >= MIN_LEAK_CHARS && example.includes(text)),
    );
  });
}

/** eval-harness `score` input: [{ id, candidates: [{ skill, p }] }], with the stage-A floor applied. */
export function toHarnessPredictions(
  turns: readonly ScoredTurn[],
  minCosine: number,
): { id: string; candidates: { skill: string; p: number }[] }[] {
  return turns.map((turn) => ({
    id: turn.id,
    candidates: turn.candidates.map((c) => ({ skill: c.trigger, p: c.cosine >= minCosine ? c.p : 0 })),
  }));
}

export function latencySummary(latenciesMs: readonly number[]): { p50: number; p95: number; n: number } {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] : 0);
  return { p50: at(0.5), p95: at(0.95), n: sorted.length };
}

export interface BakeoffRun {
  readonly name: string;
  readonly scored: readonly (ScoredTurn & { readonly split?: Split })[];
  readonly latenciesMs: readonly number[];
  /** trigger → 'builtin' | 'user', for the split report. */
  readonly kinds: ReadonlyMap<string, string>;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ci = (turns: readonly ScoredTurn[], f: (ts: readonly ScoredTurn[]) => number) => {
  const { low, high } = bootstrapCI(turns, f, { iterations: 1000, seed: 7 });
  return `${pct(f(turns))} [${pct(low)}–${pct(high)}]`;
};

function onlyKind(turns: readonly ScoredTurn[], kinds: ReadonlyMap<string, string>, kind: string): ScoredTurn[] {
  return turns.map((t) => ({
    ...t,
    gold: t.gold.filter((g) => kinds.get(g) === kind),
    candidates: t.candidates.filter((c) => kinds.get(c.trigger) === kind),
  }));
}

/** Stage A alone: how often the shortlist contains a gold skill, on turns that have one. */
function shortlistRecall(turns: readonly ScoredTurn[]): number {
  const labelled = turns.filter((t) => t.gold.length > 0);
  if (labelled.length === 0) return 0;
  return labelled.filter((t) => t.candidates.some((c) => t.gold.includes(c.trigger))).length / labelled.length;
}

export function renderBakeoffReport(runs: readonly BakeoffRun[], targetPrecision = 0.9): string {
  const lines = [
    `Thresholds (cosine floor, τ) fitted on the dev split for ≥${pct(targetPrecision)} injected precision; metrics on the held-out test split, 95% bootstrap CIs over conversations.`,
    '',
    '| Decider | dev/test turns | cosine floor, τ | Injected precision | Injected recall | Top-1 | Abstain precision | Abstain recall | Fires on no-skill turns | ECE | Shortlist recall | Latency p50/p95 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  const notes: string[] = [];
  for (const run of runs) {
    const dev = run.scored.filter((t) => splitOfTurn(t) === 'dev');
    const test = run.scored.filter((t) => splitOfTurn(t) === 'test');
    const latency = latencySummary(run.latenciesMs);
    const fit: Thresholds | null = fitThresholds(dev, { targetPrecision });
    const ece = expectedCalibrationError(test).toFixed(3);
    const recallAtK = pct(shortlistRecall(test));
    const lat = latency.n ? `${latency.p50}/${latency.p95} ms` : 'n/a';
    if (!fit) {
      lines.push(
        `| ${run.name} | ${dev.length}/${test.length} | no threshold reaches ${pct(targetPrecision)} | – | – | – | – | – | – | ${ece} | ${recallAtK} | ${lat} |`,
      );
      continue;
    }
    const m = (ts: readonly ScoredTurn[]) => evaluate(ts, fit);
    lines.push(
      `| ${run.name} | ${dev.length}/${test.length} | ${fit.minCosine.toFixed(3)}, ${fit.tau.toFixed(3)} | ${ci(test, (ts) => m(ts).precision)} | ${ci(test, (ts) => m(ts).recall)} | ${ci(test, (ts) => m(ts).top1)} | ${ci(test, (ts) => m(ts).abstentionPrecision)} | ${ci(test, (ts) => m(ts).abstentionRecall)} | ${ci(test, (ts) => m(ts).fireRateOnNoSkill)} | ${ece} | ${recallAtK} | ${lat} |`,
    );
    for (const kind of ['builtin', 'user']) {
      const subset = onlyKind(test, run.kinds, kind);
      const labelled = subset.filter((t) => t.gold.length > 0).length;
      if (labelled === 0) continue;
      const k = evaluate(subset, fit);
      notes.push(`- ${run.name}, ${kind} skills (${labelled} labelled test turns): precision ${pct(k.precision)}, recall ${pct(k.recall)}, top-1 ${pct(k.top1)}.`);
    }
  }
  return [...lines, ...(notes.length ? ['', ...notes] : [])].join('\n');
}
