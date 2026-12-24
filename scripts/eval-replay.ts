#!/usr/bin/env bun
/**
 * Replay A/B: real failing turns, replayed from the same context with the same
 * model against several git refs or build configs, scored with the agent
 * quality metrics plus per-behaviour assertions. See apps/web/ai-evals/README.md.
 *
 *   # 1. pick cases (no user text in the output; ids only)
 *   bun scripts/eval-replay.ts cases --convos <audit>/convos --per-type 8 --seed 1 --out <dir>/cases.json
 *   # 2. snapshot the agents' stored prompt/tools/model (pagespace CLI, logged in)
 *   bun scripts/eval-replay.ts agents --cases <dir>/cases.json --out <dir>/agents.json
 *   # 3. replay and score
 *   bun scripts/eval-replay.ts run --cases <dir>/cases.json --convos <audit>/convos --agents <dir>/agents.json \
 *     --variant pre3138=2d80ede22^1 --variant master=origin/master --variant branch=HEAD \
 *     --baseline pre3138 --runs 3 --out <dir>/run [--env-file .env] [--max-steps N (default: production AGENT_MAX_STEPS)] [--concurrency 4]
 *     [--providers glm,openai]  [--model-override provider:model]
 *   # 4. re-render a report from saved results
 *   bun scripts/eval-replay.ts report --out <dir>/run --baseline pre3138
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromAuditFile } from './lib/agent-quality-metrics/load';
import type { Transcript } from './lib/agent-quality-metrics/metrics';
import { candidateCases, selectCases, type ReplayCase } from './lib/eval-harness/cases';
import { materializeRef, resolveCommit } from './lib/eval-harness/refs';
import { buildJobs, jobProvider, parseJobId, parseVariant, pendingJobs, type AgentSnapshot, type VariantSpec } from './lib/eval-harness/replay-jobs';
import { renderReplayReport } from './lib/eval-harness/replay-report';
import { compareVariants, scoreRun, summarizeCase, summarizeVariant, type CaseSummary, type ReplayRun, type ScoredRun } from './lib/eval-harness/score';
import { splitAtTurn } from './lib/eval-harness/turns';
import { assertSameStepCap, resolveMaxSteps, type VariantRunMeta } from './lib/eval-harness/max-steps';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const KEY_NAMES = ['OPENROUTER_DEFAULT_API_KEY', 'OPENROUTER_BASE_URL', 'GLM_CODER_DEFAULT_API_KEY', 'ANTHROPIC_DEFAULT_API_KEY'];

type Flags = Map<string, string[]>;

function parseFlags(argv: string[]): Flags {
  const flags: Flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[(i += 1)] : 'true';
    flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), value]);
  }
  return flags;
}
const one = (flags: Flags, name: string, fallback?: string): string => {
  const v = flags.get(name)?.[0] ?? fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
};

async function loadTranscripts(dir: string): Promise<Map<string, Transcript>> {
  const out = new Map<string, Transcript>();
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json'))) {
    const t = fromAuditFile(basename(file, '.json'), JSON.parse(await readFile(join(dir, file), 'utf8')));
    if (t) out.set(t.id, t);
  }
  return out;
}

async function readEnvFile(path: string): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const line of (await readFile(path, 'utf8')).split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && KEY_NAMES.includes(m[1])) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

// ---------------------------------------------------------------------------

async function cmdCases(flags: Flags): Promise<void> {
  const transcripts = [...(await loadTranscripts(one(flags, 'convos'))).values()];
  const candidates = candidateCases(transcripts);
  const cases = selectCases(candidates, { perType: Number(one(flags, 'per-type', '8')), seed: Number(one(flags, 'seed', '1')) });
  const out = one(flags, 'out');
  await writeFile(out, `${JSON.stringify({ seed: Number(one(flags, 'seed', '1')), candidates: candidates.length, cases }, null, 2)}\n`);
  const byType = new Map<string, number>();
  for (const c of cases) for (const t of c.failureTypes) byType.set(t, (byType.get(t) ?? 0) + 1);
  console.log(`${candidates.length} failing turns found; ${cases.length} selected → ${out}`);
  for (const [t, n] of byType) console.log(`  ${t}: ${n}`);
}

/** `pagespace pages read-details <id> --json`, stdin closed (the CLI reads a piped stdin) and time-boxed. */
function readDetails(id: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn('pagespace', ['pages', 'read-details', id, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) done(out);
      else fail(new Error(err.trim().split('\n')[0] || `exit ${code}`));
    });
  });
}

async function cmdAgents(flags: Flags): Promise<void> {
  const { cases } = JSON.parse(await readFile(one(flags, 'cases'), 'utf8')) as { cases: ReplayCase[] };
  const ids = [...new Set(cases.map((c) => c.agentId).filter((id): id is string => Boolean(id)))];
  // Resumable: agents already in --out are kept and not fetched again.
  const out = one(flags, 'out');
  const agents: Record<string, AgentSnapshot> = existsSync(out) ? (JSON.parse(await readFile(out, 'utf8')) as Record<string, AgentSnapshot>) : {};
  for (const id of ids.filter((i) => !agents[i])) {
    try {
      const stdout = await readDetails(id);
      const page = JSON.parse(stdout) as AgentSnapshot;
      agents[id] = { id, title: page.title, systemPrompt: page.systemPrompt, enabledTools: page.enabledTools, aiProvider: page.aiProvider, aiModel: page.aiModel };
    } catch (error) {
      console.warn(`warning: could not read agent ${id}: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
    }
  }
  await writeFile(out, `${JSON.stringify(agents, null, 2)}\n`);
  console.log(`${ids.filter((i) => agents[i]).length}/${ids.length} agents snapshotted → ${out}`);
}

function runWorker(dir: string, jobs: string, out: string, env: Record<string, string>, concurrency: number, label: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      'bun',
      ['--tsconfig-override', 'ai-evals/harness/tsconfig.json', 'ai-evals/harness/worker.ts', '--jobs', jobs, '--out', out, '--concurrency', String(concurrency)],
      { cwd: join(dir, 'apps/web'), env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'pipe'] },
    );
    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim() && !line.includes('directory mismatch')) console.error(`[${label}] ${line}`);
      }
    });
    child.on('exit', (code) => (code === 0 ? resolvePromise() : reject(new Error(`${label} worker exited with ${code}`))));
  });
}

interface VariantRecord {
  spec: VariantSpec;
  commit: string;
  overlaid: string[];
}

async function cmdRun(flags: Flags): Promise<void> {
  const outDir = resolve(one(flags, 'out'));
  await mkdir(outDir, { recursive: true });
  const { cases } = JSON.parse(await readFile(one(flags, 'cases'), 'utf8')) as { cases: ReplayCase[] };
  const transcripts = await loadTranscripts(one(flags, 'convos'));
  const agents = flags.has('agents') ? (JSON.parse(await readFile(one(flags, 'agents'), 'utf8')) as Record<string, AgentSnapshot>) : {};
  const keys = flags.has('env-file') ? await readEnvFile(one(flags, 'env-file')) : {};
  const runs = Number(one(flags, 'runs', '3'));
  const maxSteps = resolveMaxSteps(flags.get('max-steps')?.[0]);
  const concurrency = Number(one(flags, 'concurrency', '4'));
  const override = flags.get('model-override')?.[0];
  const modelOverride = override ? { provider: override.split(':')[0], model: override.split(':').slice(1).join(':') } : undefined;
  const variants = (flags.get('variant') ?? []).map(parseVariant);
  if (variants.length === 0) throw new Error('At least one --variant name=ref is required');
  const cacheDir = resolve(one(flags, 'cache', join(REPO_ROOT, '.eval-harness-cache')));
  // --providers glm,openai: replay only cases whose model runs on these providers (the keys at hand).
  const providers = flags.get('providers')?.[0]?.split(',');

  // Variants run one after another (one worker at a time), and a rerun with the
  // same --out resumes: jobs that already have a result are skipped.
  const records: VariantRecord[] = [];
  // Every ref is resolved to a commit NOW: a variant that starts hours later
  // (they run one after another) must not pick up a branch that moved meanwhile.
  const pinned = variants.map((spec) => ({ spec, commit: resolveCommit(REPO_ROOT, spec.ref) }));
  for (const { spec, commit } of pinned) console.error(`[${spec.name}] ${spec.ref} = ${commit.slice(0, 9)}`);
  // A resume appends to each variant's results, so its step cap must match the recorded one.
  // Checked for every variant up front, before any job runs.
  const metaPath = (name: string) => join(outDir, name, 'run-meta.json');
  for (const { spec } of pinned) {
    const stored = existsSync(metaPath(spec.name)) ? (JSON.parse(await readFile(metaPath(spec.name), 'utf8')) as VariantRunMeta) : undefined;
    assertSameStepCap(join(outDir, spec.name), stored, maxSteps);
  }
  for (const { spec, commit } of pinned) {
    const ref = { ...materializeRef(REPO_ROOT, commit, cacheDir), ref: spec.ref };
    records.push({ spec, commit: ref.commit, overlaid: ref.overlaid });
    const vdir = join(outDir, spec.name);
    await mkdir(vdir, { recursive: true });
    // Recorded only for a fresh directory: rows from before this record existed have an unknown cap.
    if (!existsSync(metaPath(spec.name)) && !existsSync(join(vdir, 'results.jsonl'))) await writeFile(metaPath(spec.name), `${JSON.stringify({ maxSteps } satisfies VariantRunMeta)}\n`);
    const codeExecutionEnabled = (spec.env.CODE_EXECUTION_ENABLED ?? 'true') === 'true';
    const all = cases.flatMap((c) => {
      const t = transcripts.get(c.conversationId);
      if (!t) return [];
      return buildJobs(c, t, c.agentId ? agents[c.agentId] : undefined, { runs, maxSteps, codeExecutionEnabled, modelOverride }).filter(
        (j) => !providers || providers.includes(jobProvider(j) ?? 'default'),
      );
    });
    const resultsPath = join(vdir, 'results.jsonl');
    const todo = pendingJobs(all, existsSync(resultsPath) ? await readFile(resultsPath, 'utf8') : '');
    console.error(`[${spec.name}] ${spec.ref} @ ${ref.commit.slice(0, 9)}: ${all.length} jobs, ${todo.length} to run${ref.overlaid.length ? ' (harness overlaid)' : ''}`);
    if (todo.length === 0) continue;
    const jobsPath = join(vdir, 'jobs.jsonl');
    await writeFile(jobsPath, `${todo.map((j) => JSON.stringify(j)).join('\n')}\n`);
    await runWorker(ref.dir, jobsPath, resultsPath, { ...keys, ...spec.env }, concurrency, spec.name);
  }
  await writeFile(join(outDir, 'run.json'), `${JSON.stringify({ cases: one(flags, 'cases'), runs, maxSteps, variants: records }, null, 2)}\n`);
  await cmdReport(flags);
}

interface WorkerResultLine {
  id: string;
  provider: string;
  model: string;
  executor: ReplayRun['executor'];
  result: Omit<ReplayRun, 'caseId' | 'variant' | 'run' | 'model' | 'executor'>;
}

async function cmdReport(flags: Flags): Promise<void> {
  const outDir = resolve(one(flags, 'out'));
  const run = JSON.parse(await readFile(join(outDir, 'run.json'), 'utf8')) as { cases: string; runs: number; variants: VariantRecord[] };
  const { cases } = JSON.parse(await readFile(flags.get('cases')?.[0] ?? run.cases, 'utf8')) as { cases: ReplayCase[] };
  const transcripts = await loadTranscripts(one(flags, 'convos'));
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const baseline = flags.get('baseline')?.[0];

  const scored = new Map<string, ScoredRun[]>();
  const summaries = new Map<string, CaseSummary[]>();
  const models: Record<string, number> = {};
  for (const { spec } of run.variants) {
    const path = join(outDir, spec.name, 'results.jsonl');
    if (!existsSync(path)) continue;
    const results = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkerResultLine);
    const runs: ScoredRun[] = [];
    for (const r of results) {
      const { caseId, run: index } = parseJobId(r.id);
      const c = caseById.get(caseId);
      const t = c && transcripts.get(c.conversationId);
      if (!c || !t) continue;
      const { messages, ...meta } = t;
      const { prefix } = splitAtTurn(messages, c.turn);
      runs.push(scoreRun(c, meta, prefix, { ...r.result, caseId, variant: spec.name, run: index, model: r.model, executor: r.executor }));
      if (index === 0 && spec.name === run.variants[0].spec.name) models[`${r.provider}/${r.model}`] = (models[`${r.provider}/${r.model}`] ?? 0) + 1;
    }
    scored.set(spec.name, runs);
    summaries.set(
      spec.name,
      cases.flatMap((c) => {
        const mine = runs.filter((r) => r.caseId === c.id);
        return mine.length > 0 ? [summarizeCase(c, mine)] : [];
      }),
    );
  }

  const variants = run.variants
    .filter(({ spec }) => summaries.has(spec.name))
    .map(({ spec, commit, overlaid }) => ({
      ...summarizeVariant(spec.name, summaries.get(spec.name) ?? [], scored.get(spec.name) ?? []),
      ref: spec.ref,
      commit,
      overlaid,
      env: spec.env,
    }));
  const comparisons =
    baseline && summaries.has(baseline)
      ? variants.filter((v) => v.variant !== baseline).map((v) => compareVariants(v.variant, baseline, summaries.get(v.variant) ?? [], summaries.get(baseline) ?? []))
      : [];
  const report = {
    generatedAt: new Date().toISOString(),
    cases: cases.length,
    runsPerCase: run.runs,
    variants,
    comparisons,
    models,
    notes: [
      'Not reproduced (database state at turn time; identical across variants): personalization, agent memory, page tree, drive prompt, active plan, user command catalog, location and environment prompts.',
      'Agent prompt/tools/model are today\'s stored config (pagespace pages read-details); exposure mode, sandbox switch and web-search toggle are inferred from the original conversation\'s tool use.',
    ],
  };
  await writeFile(join(outDir, 'report.json'), `${JSON.stringify({ ...report, perCase: Object.fromEntries(summaries) }, null, 2)}\n`);
  await writeFile(join(outDir, 'report.md'), renderReplayReport(report));
  console.log(`→ ${join(outDir, 'report.md')}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (command === 'cases') return cmdCases(flags);
  if (command === 'agents') return cmdAgents(flags);
  if (command === 'run') return cmdRun(flags);
  if (command === 'report') return cmdReport(flags);
  console.log('usage: bun scripts/eval-replay.ts <cases|agents|run|report> [flags] — see the header of this file');
  process.exit(command ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
