/**
 * Markdown for a replay A/B: one table per question a reviewer asks —
 * did it fix more failures (overall and per type), at what token and latency
 * cost, and how much of the replay ran on recorded tool results vs stubs.
 * Pure.
 */
import { FAILURE_TYPES } from './turns';
import type { VariantComparison, VariantSummary } from './score';
import type { Interval } from './stats';

export interface ReplayReportInput {
  generatedAt: string;
  cases: number;
  runsPerCase: number;
  variants: Array<VariantSummary & { ref: string; commit: string; overlaid: string[]; env: Record<string, string> }>;
  comparisons: VariantComparison[];
  models: Record<string, number>;
  notes: string[];
}

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(0)}%`);
const num = (v: number | null, digits = 0) => (v === null ? '—' : v.toFixed(digits));
const ci = (i: Interval, fmt: (v: number | null) => string) =>
  i.estimate === null ? '—' : `${fmt(i.estimate)} [${fmt(i.low)}, ${fmt(i.high)}]`;
const signedPct = (v: number | null) => (v === null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}pp`);
const signedNum = (v: number | null) => (v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(0)}`);

/** Verdict on a delta interval: it helps only when the whole interval clears zero. */
export function verdict(i: Interval, higherIsBetter: boolean): string {
  if (i.low === null || i.high === null) return 'no data';
  if (i.low > 0) return higherIsBetter ? 'better' : 'worse';
  if (i.high < 0) return higherIsBetter ? 'worse' : 'better';
  return 'no significant change';
}

export function renderReplayReport(input: ReplayReportInput): string {
  const lines: string[] = [];
  lines.push('# Replay A/B report', '');
  lines.push(`Generated ${input.generatedAt}. ${input.cases} real failing turns × ${input.runsPerCase} runs per variant.`);
  lines.push(`Models replayed: ${Object.entries(input.models).map(([m, n]) => `${m} (${n} cases)`).join(', ') || '—'}.`, '');

  lines.push('## Variants', '', '| Variant | Ref | Commit | Build config | Harness overlaid |', '|---|---|---|---|---|');
  for (const v of input.variants) {
    const env = Object.entries(v.env).map(([k, val]) => `${k}=${val}`).join(', ') || 'default';
    lines.push(`| ${v.variant} | \`${v.ref}\` | \`${v.commit.slice(0, 9)}\` | ${env} | ${v.overlaid.length > 0 ? 'yes' : 'no (ref has its own)'} |`);
  }
  lines.push('');

  lines.push('## Outcome per variant', '', 'Pass = engaged (answered, no model error) AND every failure the turn was selected for is gone. 95% bootstrap CIs over cases.', '');
  lines.push('| Variant | Pass rate | Engaged | Input tokens / turn | Output tokens / turn | Latency ms / turn | Model errors | Stubbed tool results |', '|---|---|---|---|---|---|---|---|');
  for (const v of input.variants) {
    lines.push(
      `| ${v.variant} | ${ci(v.passRate, pct)} | ${ci(v.engagedRate, pct)} | ${ci(v.inputTokens, (x) => num(x))} | ${ci(v.outputTokens, (x) => num(x))} | ${ci(v.latencyMs, (x) => num(x))} | ${pct(v.errorRate)} | ${pct(v.stubShare)} |`,
    );
  }
  lines.push('');

  lines.push('## Failure fixed rate per type', '', '| Failure type | Cases | ' + input.variants.map((v) => v.variant).join(' | ') + ' |', '|---|---|' + input.variants.map(() => '---|').join(''));
  for (const type of FAILURE_TYPES) {
    const cases = input.variants[0]?.byType[type].cases ?? 0;
    lines.push(`| ${type} | ${cases} | ${input.variants.map((v) => ci(v.byType[type].fixedRate, pct)).join(' | ')} |`);
  }
  lines.push('');

  if (input.comparisons.length > 0) {
    lines.push('## Deltas (variant − baseline, paired by case)', '');
    lines.push('| Comparison | Pass rate | Input tokens | Output tokens | Latency ms | Verdict (quality) | Verdict (cost) |', '|---|---|---|---|---|---|---|');
    for (const c of input.comparisons) {
      lines.push(
        `| ${c.variant} vs ${c.baseline} (${c.pairedCases} cases) | ${ci(c.passRateDelta, signedPct)} | ${ci(c.inputTokensDelta, signedNum)} | ${ci(c.outputTokensDelta, signedNum)} | ${ci(c.latencyMsDelta, signedNum)} | ${verdict(c.passRateDelta, true)} | ${verdict(c.inputTokensDelta, false)} |`,
      );
    }
    lines.push('');
    lines.push('| Failure type | ' + input.comparisons.map((c) => `${c.variant} vs ${c.baseline}`).join(' | ') + ' |', '|---|' + input.comparisons.map(() => '---|').join(''));
    for (const type of FAILURE_TYPES) lines.push(`| ${type} | ${input.comparisons.map((c) => ci(c.byType[type], signedPct)).join(' | ')} |`);
    lines.push('');
  }

  lines.push('## How to read this', '');
  lines.push('- A case is a real user turn from the audit where the original response showed the failure type (detectors: `scripts/lib/agent-quality-metrics/metrics.ts`, turn attribution: `scripts/lib/eval-harness/turns.ts`).');
  lines.push('- Each variant rebuilds that turn with its OWN prompt assembly, tool registry and skills (`apps/web/src/lib/ai/evals/replay-surface.ts` run inside a `git archive` of the ref) and the same model as the original agent.');
  lines.push('- Tools never run: results come from what the original conversation recorded (exact call, then same target), else `{ success: true }` — the stubbed share above.');
  lines.push('- "better"/"worse" only when the whole 95% interval is on one side of zero.');
  for (const note of input.notes) lines.push(`- ${note}`);
  lines.push('');
  return lines.join('\n');
}
