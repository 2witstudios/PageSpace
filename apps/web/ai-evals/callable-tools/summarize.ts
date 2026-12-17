#!/usr/bin/env bun
/**
 * Summarize an ab-eval.ts results.json into markdown tables.
 *
 *   bun ai-evals/callable-tools/summarize.ts <dir>/results.json
 *
 * Runs that ended in an infrastructure error (provider rate limit) are
 * excluded and counted separately. Success-rate differences carry a 95%
 * bootstrap interval (2,000 resamples).
 */
import { readFileSync } from 'node:fs';

interface Run {
  scenario: string; arm: string; model: string; rep: number; phase: number;
  success: boolean; reused: boolean; savedReusable: boolean; toolCalls: number; toolErrors: number; steps: number;
  inputTokens: number; outputTokens: number; latencyMs: number; calls: Record<string, number>; error?: string;
}

const runs: Run[] = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const clean = runs.filter((r) => !r.error);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pct = (xs: boolean[]) => `${Math.round((100 * xs.filter(Boolean).length) / Math.max(1, xs.length))}% (${xs.filter(Boolean).length}/${xs.length})`;

let seed = 42;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function bootstrapDiff(a: boolean[], b: boolean[]): string {
  if (!a.length || !b.length) return 'n/a';
  const diffs: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const ra = Array.from({ length: a.length }, () => a[Math.floor(rand() * a.length)]);
    const rb = Array.from({ length: b.length }, () => b[Math.floor(rand() * b.length)]);
    diffs.push(mean(rb.map(Number)) - mean(ra.map(Number)));
  }
  diffs.sort((x, y) => x - y);
  const point = mean(b.map(Number)) - mean(a.map(Number));
  return `${point >= 0 ? '+' : ''}${Math.round(point * 100)} pts [${Math.round(diffs[50] * 100)}, ${Math.round(diffs[1949] * 100)}]`;
}

const groups = new Map<string, Run[]>();
for (const r of clean) {
  for (const key of [`${r.scenario} · phase ${r.phase} · all models`, `${r.scenario} · phase ${r.phase} · ${r.model}`]) {
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
}

const lines: string[] = [];
lines.push(`Runs: ${runs.length} generations, ${clean.length} scored, ${runs.length - clean.length} excluded for provider errors.`, '');
lines.push('| Scenario · phase · model | Arm | Success | Used the saved script/tool | Tool calls | Tool errors | Input tokens | Output tokens | Latency s | Success B−A [95% CI] |');
lines.push('|---|---|---|---|---|---|---|---|---|---|');
for (const [key, rs] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const a = rs.filter((r) => r.arm === 'A');
  const b = rs.filter((r) => r.arm === 'B');
  for (const [arm, xs] of [['A', a], ['B', b]] as const) {
    lines.push(`| ${key} | ${arm} | ${pct(xs.map((r) => r.success))} | ${pct(xs.map((r) => r.reused))} | ${mean(xs.map((r) => r.toolCalls)).toFixed(1)} | ${mean(xs.map((r) => r.toolErrors)).toFixed(1)} | ${Math.round(mean(xs.map((r) => r.inputTokens)))} | ${Math.round(mean(xs.map((r) => r.outputTokens)))} | ${(mean(xs.map((r) => r.latencyMs)) / 1000).toFixed(0)} | ${arm === 'B' ? bootstrapDiff(a.map((r) => r.success), b.map((r) => r.success)) : ''} |`);
  }
}

// Authoring: did phase 1 of author-then-rerun leave something runnable, and as what?
const authored = clean.filter((r) => r.scenario === 'author-then-rerun' && r.phase === 1);
if (authored.length) {
  lines.push('', '| author-then-rerun phase 1 | Arm | Saved something reusable | Saved as a callable tool | Saved as a skill (create_command) |', '|---|---|---|---|---|');
  for (const arm of ['A', 'B']) {
    const xs = authored.filter((r) => r.arm === arm);
    lines.push(`| all models | ${arm} | ${pct(xs.map((r) => r.savedReusable))} | ${pct(xs.map((r) => (r.calls.create_tool ?? 0) > 0))} | ${pct(xs.map((r) => (r.calls.create_command ?? 0) > 0))} |`);
  }
}

// Fix scenario: did the fix stick (phase 2 needed no repair)?
const fixed = clean.filter((r) => r.scenario === 'fix-broken-saved-script');
if (fixed.length) {
  lines.push('', '| fix-broken-saved-script | Arm | Phase 1 republished/saved fix | Phase 2 ran the saved fix without repairing it again |', '|---|---|---|---|');
  for (const arm of ['A', 'B']) {
    const p1 = fixed.filter((r) => r.arm === arm && r.phase === 1);
    const p2 = fixed.filter((r) => r.arm === arm && r.phase === 2);
    const savedFix = p1.map((r) => (r.calls.update_tool ?? 0) > 0 || (r.calls.replace_lines ?? 0) > 0 || (r.calls.copy_content ?? 0) > 1);
    const noRepair = p2.map((r) => r.success && !(r.calls.update_tool || r.calls.replace_lines || r.calls.writeFile));
    lines.push(`| all models | ${arm} | ${pct(savedFix)} | ${pct(noRepair)} |`);
  }
}
console.log(lines.join('\n'));
