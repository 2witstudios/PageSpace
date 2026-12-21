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
  inputTokens: number; outputTokens: number; latencyMs: number; calls: Record<string, number>; trace: string[]; error?: string;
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

// Outcomes come from the trace, not call counts: a rejected create_tool or update_tool
// is an attempt, not a save. Trace lines read `name(<input>) -> <output>`.
const succeeded = (r: Run, name: string, input: RegExp = /./) =>
  r.trace.some((t) => t.startsWith(`${name}(`) && t.includes(' -> {"success":true') && input.test(t.slice(0, t.indexOf(' -> '))));
const wrotePage = (r: Run) =>
  succeeded(r, 'replace_lines') || succeeded(r, 'insert_content') || succeeded(r, 'copy_content', /"to":\{"kind":"page"/);
/** A bash command that rewrites a .py file in place (sed -i, a redirect or heredoc into it, a script writing one). */
const BASH_EDITS_SCRIPT = /sed\s+-i[^|;&]*\.py|>\s*\S*\.py\b|<<\s*'?\w+'?[^\n]*\.py|\.py['"]?\s*,\s*['"]w['"]/;
const bashEditedScript = (r: Run) => r.trace.some((t) => t.startsWith('bash(') && BASH_EDITS_SCRIPT.test(t.slice(0, t.indexOf(' -> '))));

// Authoring: did phase 1 of author-then-rerun leave something runnable, and as what?
const authored = clean.filter((r) => r.scenario === 'author-then-rerun' && r.phase === 1);
if (authored.length) {
  lines.push('', '| author-then-rerun phase 1 | Arm | Saved something reusable | Saved as a callable tool | Saved as a skill (create_command) |', '|---|---|---|---|---|');
  for (const arm of ['A', 'B']) {
    const xs = authored.filter((r) => r.arm === arm);
    lines.push(`| all models | ${arm} | ${pct(xs.map((r) => r.savedReusable))} | ${pct(xs.map((r) => succeeded(r, 'create_tool')))} | ${pct(xs.map((r) => succeeded(r, 'create_command')))} |`);
  }
}

// Fix scenario: did the fix stick? Phase 1 must persist the fix (B: a successful republish;
// A: a successful write to the source page). Phase 2 "ran without repairing" = correct
// counts with no code change of any kind: no page write, publish or new tool, and no bash
// command that edits a script. Copying the saved script unchanged into the fresh sandbox
// (copy_content page→file, writeFile) is reuse, not repair.
const fixed = clean.filter((r) => r.scenario === 'fix-broken-saved-script');
if (fixed.length) {
  lines.push('', '| fix-broken-saved-script | Arm | Phase 1 persisted the fix | Phase 2 ran the saved fix without repairing it again |', '|---|---|---|---|');
  for (const arm of ['A', 'B']) {
    const p1 = fixed.filter((r) => r.arm === arm && r.phase === 1);
    const p2 = fixed.filter((r) => r.arm === arm && r.phase === 2);
    const noRepairRun = (r: Run) => r.success && !wrotePage(r) && !succeeded(r, 'update_tool') && !succeeded(r, 'create_tool') && !bashEditedScript(r);
    // Older traces cut inputs at 160 chars, which can hide `republish` behind a long description.
    // For a cut input, a successful update_tool counts only when the same job's phase 2 then ran
    // the tool to the right answer with no repair (it can only do that if the fix was published).
    const cut = (r: Run) => r.trace.some((t) => t.startsWith('update_tool(') && t.includes(' -> {"success":true') && t.indexOf(' -> ') >= 'update_tool('.length + 160);
    const phase2Of = (r: Run) => p2.find((x) => x.model === r.model && x.rep === r.rep);
    const savedFix = p1.map((r) => (arm === 'B'
      ? succeeded(r, 'update_tool', /"republish":true/) || (cut(r) && !!phase2Of(r) && noRepairRun(phase2Of(r) as Run) && (phase2Of(r) as Run).calls[Object.keys((phase2Of(r) as Run).calls).find((k) => k.startsWith('tool__')) ?? ''] > 0)
      : wrotePage(r)));
    const noRepair = p2.map(noRepairRun);
    lines.push(`| all models | ${arm} | ${pct(savedFix)} | ${pct(noRepair)} |`);
  }
}
console.log(lines.join('\n'));
