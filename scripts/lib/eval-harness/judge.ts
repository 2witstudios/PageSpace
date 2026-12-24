/**
 * Judge a scenario run against its assertions, riteway-style: one judge call
 * per assertion per run, answering in a TAP YAML block
 * (`passed` / `actual` / `expected` / `score`), aggregated into a pass rate per
 * assertion and compared with a threshold.
 *
 * The difference from `riteway ai`: the RESULT being judged is the PageSpace
 * agent's whole turn — every tool call it made, with arguments and results,
 * then its reply — not a generic model's prose. So "should call tool_search
 * before create_calendar_event" is judged on what the agent DID.
 */
import type { TranscriptPart } from '../agent-quality-metrics/metrics';

const MAX_IO_CHARS = 1500;

const clip = (value: unknown): string => {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined';
  return s.length > MAX_IO_CHARS ? `${s.slice(0, MAX_IO_CHARS)}… [${s.length - MAX_IO_CHARS} more chars]` : s;
};

/** The agent's turn as the judge reads it: numbered tool calls in order, then text. */
export function renderTurn(parts: readonly TranscriptPart[]): string {
  const lines: string[] = [];
  let n = 0;
  for (const part of parts) {
    if (part.type === 'text' && part.text?.trim()) {
      lines.push(`ASSISTANT SAID:\n${part.text.trim()}`);
    } else if (part.type === 'user-text' && part.text) {
      // A scripted reply in a multi-turn scenario (ai-evals/harness/replay-conversation.ts).
      lines.push(`THE USER THEN SAID:\n${part.text}`);
    } else if (part.type.startsWith('tool-')) {
      n += 1;
      const name = part.toolName ?? part.type.slice('tool-'.length);
      lines.push(`TOOL CALL #${n}: ${name} ${clip(part.input)}`);
      if (part.state === 'output-error') lines.push(`  → ERROR: ${clip(part.errorText)}`);
      else if (part.state === 'output-available') lines.push(`  → RESULT: ${clip(part.output)}`);
      else lines.push('  → (no result: the turn paused or ended here)');
    }
  }
  return lines.length > 0 ? lines.join('\n') : '(the agent produced nothing)';
}

export function buildJudgePrompt(input: { userPrompt: string; context: string; turn: string; requirement: string }): string {
  const contextSection = input.context.trim() ? `CONTEXT (specification the scenario is checked against):\n${input.context.trim()}\n\n` : '';
  return `You are an AI judge. Evaluate whether a PageSpace AI agent's turn satisfies ONE specific requirement.

${contextSection}USER MESSAGE TO THE AGENT:
${input.userPrompt}

WHAT THE AGENT DID (its tool calls in order, with arguments and results, and what it said):
${input.turn}

REQUIREMENT:
${input.requirement}

INSTRUCTIONS:
1. Judge only what the agent actually did and said above — tool calls count as actions, text counts as claims.
2. Determine whether it satisfies the requirement.
3. Summarize what was actually produced (actual) vs what was expected (expected).
4. Assign a quality score from 0 (completely fails) to 100 (perfectly satisfies).

Return your judgment as a TAP YAML diagnostic block:
---
passed: true
actual: "summary of what was produced"
expected: "what was expected"
score: 85
---

CRITICAL: Return ONLY the TAP YAML block. Start with --- on its own line,
end with --- on its own line. No markdown fences, no explanation outside the block.`;
}

export interface Judgment {
  passed: boolean;
  actual: string;
  expected: string;
  score: number;
  /** Set when the judge's answer could not be read; counts as a failure. */
  parseError?: string;
}

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');

/**
 * An agent turn that errored (no key, provider down) is a failed run for every
 * assertion, decided without the judge: an empty turn would otherwise pass
 * every "should not" check.
 */
export const failedTurnJudgment = (error: string): Judgment => ({
  passed: false,
  actual: `the agent turn failed: ${error}`,
  expected: 'a completed agent turn',
  score: 0,
});

export function parseJudgment(raw: string): Judgment {
  const match = /---\s*\n([\s\S]*?)\n\s*---/.exec(raw.replace(/```(?:yaml)?/g, ''));
  if (!match) return { passed: false, actual: '', expected: '', score: 0, parseError: `no TAP YAML block in: ${raw.slice(0, 200)}` };
  const fields = new Map<string, string>();
  for (const line of match[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fields.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  const passed = fields.get('passed');
  if (passed !== 'true' && passed !== 'false') {
    return { passed: false, actual: '', expected: '', score: 0, parseError: `"passed" is not true/false in: ${match[1].slice(0, 200)}` };
  }
  const score = Number(fields.get('score'));
  return {
    passed: passed === 'true',
    actual: unquote(fields.get('actual') ?? ''),
    expected: unquote(fields.get('expected') ?? ''),
    score: Number.isFinite(score) ? score : 0,
  };
}

export interface AssertionResult {
  requirement: string;
  passes: number;
  runs: number;
  passRate: number;
  averageScore: number;
  passed: boolean;
  judgments: Judgment[];
}

/** riteway's rule: an assertion passes when passes/runs × 100 ≥ threshold. */
export function aggregateAssertion(requirement: string, judgments: readonly Judgment[], threshold: number): AssertionResult {
  const passes = judgments.filter((j) => j.passed).length;
  const runs = judgments.length;
  const passRate = runs === 0 ? 0 : passes / runs;
  return {
    requirement,
    passes,
    runs,
    passRate,
    averageScore: runs === 0 ? 0 : judgments.reduce((s, j) => s + j.score, 0) / runs,
    passed: runs > 0 && passRate * 100 >= threshold,
    judgments: [...judgments],
  };
}

/** TAP version 13 for one scenario file. */
export function renderTap(file: string, results: readonly AssertionResult[]): string {
  const lines = ['TAP version 13', `# ${file}`];
  results.forEach((r, i) => {
    lines.push(`${r.passed ? 'ok' : 'not ok'} ${i + 1} - ${r.requirement}`);
    lines.push(`  # pass rate: ${r.passes}/${r.runs}, avg score: ${r.averageScore.toFixed(0)}`);
    const failed = r.judgments.find((j) => !j.passed);
    if (!r.passed && failed) {
      lines.push('  ---', `  actual: ${JSON.stringify(failed.parseError ?? failed.actual)}`, `  expected: ${JSON.stringify(failed.expected)}`, '  ...');
    }
  });
  lines.push(`1..${results.length}`);
  return lines.join('\n');
}

/** One line of cost for a scenario's runs: mean tokens, mean/max latency, errored count. */
export function usageSummary(runs: ReadonlyArray<{ usage: { inputTokens: number; outputTokens: number }; latencyMs: number; error?: string; credits?: number }>): string {
  const done = runs.filter((r) => !r.error);
  const errored = runs.length - done.length;
  const avg = (f: (r: (typeof done)[number]) => number) => (done.length ? done.reduce((s, r) => s + f(r), 0) / done.length : 0);
  const max = done.reduce((m, r) => Math.max(m, r.latencyMs), 0);
  const priced = done.flatMap((r) => (r.credits === undefined ? [] : [r.credits]));
  const credits = priced.length
    ? `, credits ${(priced.reduce((s, c) => s + c, 0) / priced.length).toFixed(2)} mean / ${Math.max(...priced).toFixed(2)} max per run`
    : '';
  return (
    `tokens in ${Math.round(avg((r) => r.usage.inputTokens))} / out ${Math.round(avg((r) => r.usage.outputTokens))} (mean of ${done.length} completed runs), ` +
    `latency ${(avg((r) => r.latencyMs) / 1000).toFixed(1)}s mean / ${(max / 1000).toFixed(1)}s max${credits}${errored ? `, ${errored} errored` : ''}`
  );
}
