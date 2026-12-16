/**
 * Score replayed turns and compare variants.
 *
 * A replayed turn is measured with the SAME turn-level metrics that selected
 * it (`turns.ts`), so "the failure is gone" means exactly "the detector that
 * flagged the original no longer fires".
 *
 * Per-behaviour assertions, per run:
 *   - fixed:<type>   for each failure type the case was selected for, the
 *                    replay no longer shows it.
 *   - engaged        the replay answered: no model error, and it ended with
 *                    text (or paused on ask_user). Without this a replay that
 *                    does nothing would "fix" every failure.
 * A run PASSES when it is engaged and every fixed:<type> holds.
 *
 * Variants are compared per case (paired): the case is the unit, its runs are
 * averaged first, and confidence intervals bootstrap over cases.
 */
import type { Transcript, TranscriptMessage, TranscriptPart } from '../agent-quality-metrics/metrics';
import type { ReplayCase } from './cases';
import { FAILURE_SIGNALS, FAILURE_TYPES, failureTypesOf, turnMetrics, type FailureType, type TurnMetrics } from './turns';
import { bootstrap, mean, type Interval } from './stats';

export interface ReplayUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface ReplayRun {
  caseId: string;
  variant: string;
  run: number;
  model: string;
  parts: TranscriptPart[];
  usage: ReplayUsage;
  latencyMs: number;
  steps: number;
  finishReason: string;
  error?: string;
  /** How the hermetic executor answered tool calls. */
  executor: { exact: number; similar: number; stub: number };
}

export interface ScoredRun {
  caseId: string;
  variant: string;
  run: number;
  metrics: TurnMetrics;
  failureTypes: FailureType[];
  fixed: Partial<Record<FailureType, boolean>>;
  engaged: boolean;
  passed: boolean;
  usage: ReplayUsage;
  latencyMs: number;
  error?: string;
  stubbedCalls: number;
  toolCalls: number;
}

const ASK_USER = 'tool-ask_user';

export function isEngaged(run: Pick<ReplayRun, 'parts' | 'error'>): boolean {
  if (run.error) return false;
  const last = run.parts.at(-1);
  if (last?.type === ASK_USER) return true;
  return run.parts.some((p) => p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0);
}

export function scoreRun(
  replayCase: ReplayCase,
  meta: Omit<Transcript, 'messages'>,
  prefix: readonly TranscriptMessage[],
  run: ReplayRun,
): ScoredRun {
  const response: TranscriptMessage[] = [{ id: `replay-${run.caseId}-${run.run}`, role: 'assistant', parts: run.parts }];
  const metrics = turnMetrics(meta, prefix, response);
  const failureTypes = failureTypesOf(metrics);
  const fixed: Partial<Record<FailureType, boolean>> = {};
  for (const type of replayCase.failureTypes) fixed[type] = !failureTypes.includes(type);
  const engaged = isEngaged(run);
  return {
    caseId: run.caseId,
    variant: run.variant,
    run: run.run,
    metrics,
    failureTypes,
    fixed,
    engaged,
    passed: engaged && Object.values(fixed).every(Boolean),
    usage: run.usage,
    latencyMs: run.latencyMs,
    ...(run.error !== undefined && { error: run.error }),
    stubbedCalls: run.executor.stub,
    toolCalls: run.executor.exact + run.executor.similar + run.executor.stub,
  };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export interface CaseSummary {
  caseId: string;
  failureTypes: FailureType[];
  runs: number;
  passRate: number;
  engagedRate: number;
  fixedRate: Partial<Record<FailureType, number>>;
  /** Mean per-turn failure signal counts across runs (lower is better). */
  meanSignals: Record<FailureType, number>;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  errorRate: number;
}

export interface VariantSummary {
  variant: string;
  cases: number;
  runs: number;
  passRate: Interval;
  engagedRate: Interval;
  byType: Record<FailureType, { cases: number; fixedRate: Interval; passRate: Interval }>;
  inputTokens: Interval;
  outputTokens: Interval;
  latencyMs: Interval;
  errorRate: number | null;
  stubShare: number | null;
}

export interface VariantComparison {
  variant: string;
  baseline: string;
  pairedCases: number;
  passRateDelta: Interval;
  byType: Record<FailureType, Interval>;
  inputTokensDelta: Interval;
  outputTokensDelta: Interval;
  latencyMsDelta: Interval;
}

const avg = (values: number[]): number => mean(values) ?? 0;

function signalSum(metrics: TurnMetrics, type: FailureType): number {
  return FAILURE_SIGNALS[type].reduce((sum, key) => sum + metrics[key], 0);
}

export function summarizeCase(replayCase: ReplayCase, runs: readonly ScoredRun[]): CaseSummary {
  const fixedRate: Partial<Record<FailureType, number>> = {};
  for (const type of replayCase.failureTypes) fixedRate[type] = avg(runs.map((r) => (r.fixed[type] ? 1 : 0)));
  const meanSignals = {} as Record<FailureType, number>;
  for (const type of FAILURE_TYPES) meanSignals[type] = avg(runs.map((r) => signalSum(r.metrics, type)));
  return {
    caseId: replayCase.id,
    failureTypes: replayCase.failureTypes,
    runs: runs.length,
    passRate: avg(runs.map((r) => (r.passed ? 1 : 0))),
    engagedRate: avg(runs.map((r) => (r.engaged ? 1 : 0))),
    fixedRate,
    meanSignals,
    inputTokens: avg(runs.map((r) => r.usage.inputTokens)),
    outputTokens: avg(runs.map((r) => r.usage.outputTokens)),
    latencyMs: avg(runs.map((r) => r.latencyMs)),
    errorRate: avg(runs.map((r) => (r.error ? 1 : 0))),
  };
}

const meanOf = <T>(pick: (item: T) => number) => (sample: readonly T[]) => mean(sample.map(pick));

export function summarizeVariant(
  variant: string,
  cases: readonly CaseSummary[],
  runs: readonly ScoredRun[],
  options: { seed?: number; iterations?: number } = {},
): VariantSummary {
  const boot = <T>(units: readonly T[], pick: (u: T) => number) => bootstrap(units, meanOf(pick), options);
  const byType = {} as VariantSummary['byType'];
  for (const type of FAILURE_TYPES) {
    const targeted = cases.filter((c) => c.failureTypes.includes(type));
    byType[type] = {
      cases: targeted.length,
      fixedRate: boot(targeted, (c) => c.fixedRate[type] ?? 0),
      passRate: boot(targeted, (c) => c.passRate),
    };
  }
  const toolCalls = runs.reduce((s, r) => s + r.toolCalls, 0);
  return {
    variant,
    cases: cases.length,
    runs: runs.length,
    passRate: boot(cases, (c) => c.passRate),
    engagedRate: boot(cases, (c) => c.engagedRate),
    byType,
    inputTokens: boot(cases, (c) => c.inputTokens),
    outputTokens: boot(cases, (c) => c.outputTokens),
    latencyMs: boot(cases, (c) => c.latencyMs),
    errorRate: mean(runs.map((r) => (r.error ? 1 : 0))),
    stubShare: toolCalls === 0 ? null : runs.reduce((s, r) => s + r.stubbedCalls, 0) / toolCalls,
  };
}

/** variant − baseline, paired by case. Positive passRateDelta = the variant fixes more. */
export function compareVariants(
  variant: string,
  baseline: string,
  variantCases: readonly CaseSummary[],
  baselineCases: readonly CaseSummary[],
  options: { seed?: number; iterations?: number } = {},
): VariantComparison {
  const base = new Map(baselineCases.map((c) => [c.caseId, c]));
  const pairs = variantCases.flatMap((v) => {
    const b = base.get(v.caseId);
    return b ? [{ v, b }] : [];
  });
  type Pair = (typeof pairs)[number];
  const diff = (units: readonly Pair[], pick: (c: CaseSummary) => number) =>
    bootstrap(units, meanOf((p: Pair) => pick(p.v) - pick(p.b)), options);
  const byType = {} as Record<FailureType, Interval>;
  for (const type of FAILURE_TYPES) {
    byType[type] = diff(
      pairs.filter((p) => p.v.failureTypes.includes(type)),
      (c) => c.fixedRate[type] ?? 0,
    );
  }
  return {
    variant,
    baseline,
    pairedCases: pairs.length,
    passRateDelta: diff(pairs, (c) => c.passRate),
    byType,
    inputTokensDelta: diff(pairs, (c) => c.inputTokens),
    outputTokensDelta: diff(pairs, (c) => c.outputTokens),
    latencyMsDelta: diff(pairs, (c) => c.latencyMs),
  };
}
