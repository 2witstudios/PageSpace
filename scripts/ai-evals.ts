#!/usr/bin/env bun
/**
 * Run `.sudo` scenario evals against the REAL PageSpace agent turn and judge
 * them riteway-style. See apps/web/ai-evals/README.md for the format.
 *
 *   bun scripts/ai-evals.ts                                  # every apps/web/ai-evals/**\/*.sudo
 *   bun scripts/ai-evals.ts 'apps/web/ai-evals/sandbox-*\/*.sudo' --runs 4 --threshold 75
 *   bun scripts/ai-evals.ts --ref origin/master              # measure another git ref
 *   bun scripts/ai-evals.ts 'apps/web/ai-evals/x/*.sudo' --scenarios pu/x --ref origin/master
 *                                   # a branch's scenarios, run against master (the A/B baseline)
 *   --model glm:glm-5.3              # pin every run's model (provider:model), overriding the scenarios'
 *   --preload-skills tool-calling    # inject skills as if the user invoked /tool-calling (skill value apart from pickup)
 *
 * Needs OPENROUTER_DEFAULT_API_KEY (judge + OpenRouter-served models; or
 * `--judge glm:glm-5.3` / `google:<model>` / `claude:<model>` (local claude CLI) to judge elsewhere) and
 * GLM_CODER_DEFAULT_API_KEY for glm scenarios; `--env-file` reads them from a
 * file. Exits 1 when any assertion is below threshold or a key is missing.
 */
import { spawn } from 'node:child_process';
import { globSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { materializeRef } from './lib/eval-harness/refs';
import { parseSudo, scenarioJobs, type SudoScenario } from './lib/eval-harness/sudo';
import { aggregateAssertion, buildJudgePrompt, failedTurnJudgment, usageSummary, parseJudgment, renderTap, renderTurn, type AssertionResult, type Judgment } from './lib/eval-harness/judge';
import { complete, ENDPOINT_KEY_NAMES, mapLimit, mergeKeys, parseEnvKeys, resolveEndpoint } from './lib/eval-harness/openrouter';
import type { TranscriptPart } from './lib/agent-quality-metrics/metrics';
import { DEFAULT_EVAL_MAX_STEPS, resolveMaxSteps } from './lib/eval-harness/max-steps';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_GLOB = 'apps/web/ai-evals/**/*.sudo';
const KEY_NAMES = [...ENDPOINT_KEY_NAMES, 'ANTHROPIC_DEFAULT_API_KEY'];

interface Args {
  globs: string[];
  ref: string | null;
  /** Read scenario files (and their context imports) from this ref instead of the working tree. */
  scenarios: string | null;
  /** provider:model for every run, overriding the scenarios' own. */
  model: { provider: string; model: string } | null;
  /** Built-in skills injected into every run as if invoked with /<trigger> (value apart from pickup). */
  preloadSkills: string[];
  runs: number;
  threshold: number;
  judge: string;
  concurrency: number;
  maxSteps: number;
  out: string;
  envFile: string | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    globs: [],
    ref: null,
    scenarios: null,
    model: null,
    preloadSkills: [],
    runs: 4,
    threshold: 75,
    judge: 'anthropic/claude-sonnet-5.5',
    concurrency: 4,
    maxSteps: DEFAULT_EVAL_MAX_STEPS,
    out: join(REPO_ROOT, 'apps/web/ai-evals/.results'),
    envFile: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[(i += 1)];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--ref') args.ref = next();
    else if (a === '--scenarios') args.scenarios = next();
    else if (a === '--preload-skills') args.preloadSkills = next().split(',').filter(Boolean);
    else if (a === '--model') {
      const v = next();
      const at = v.indexOf(':');
      if (at <= 0) throw new Error('--model takes provider:model, e.g. glm:glm-5.3');
      args.model = { provider: v.slice(0, at), model: v.slice(at + 1) };
    }
    else if (a === '--runs') args.runs = Number(next());
    else if (a === '--threshold') args.threshold = Number(next());
    else if (a === '--judge') args.judge = next();
    else if (a === '--concurrency') args.concurrency = Number(next());
    else if (a === '--max-steps') args.maxSteps = resolveMaxSteps(next());
    else if (a === '--out') args.out = resolve(next());
    else if (a === '--env-file') args.envFile = next();
    else if (a.startsWith('--')) throw new Error(`Unknown flag ${a}`);
    else args.globs.push(a);
  }
  if (args.globs.length === 0) args.globs.push(DEFAULT_GLOB);
  return args;
}

async function loadKeys(envFile: string | null): Promise<Record<string, string>> {
  return mergeKeys(process.env, envFile ? parseEnvKeys(await readFile(envFile, 'utf8'), KEY_NAMES) : {}, KEY_NAMES);
}

function runWorker(webDir: string, jobs: string, out: string, env: Record<string, string>, concurrency: number): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(
      'bun',
      ['--tsconfig-override', 'ai-evals/harness/tsconfig.json', 'ai-evals/harness/worker.ts', '--jobs', jobs, '--out', out, '--concurrency', String(concurrency)],
      { cwd: webDir, env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'pipe'] },
    );
    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) if (line.trim() && !line.includes('directory mismatch')) console.error(line);
    });
    child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`worker exited with ${code}`))));
  });
}

interface WorkerResultLine {
  id: string;
  provider: string;
  model: string;
  /** PageSpace credits the run would have been charged. */
  credits?: number;
  result: { parts: TranscriptPart[]; error?: string; usage: { inputTokens: number; outputTokens: number }; latencyMs: number };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const keys = await loadKeys(args.envFile);
  const judge = resolveEndpoint(args.judge, keys);
  if (!judge) {
    console.error(
      `No key for the judge ${args.judge}. An OpenRouter judge needs OPENROUTER_DEFAULT_API_KEY, a glm: judge GLM_CODER_DEFAULT_API_KEY, a google: judge GOOGLE_AI_DEFAULT_API_KEY.\n` +
        'Locally: --env-file <path to .env>. In CI: add the OPENROUTER_API_KEY repository secret.',
    );
    process.exit(1);
  }

  const files = new Set<string>();
  const cache = join(REPO_ROOT, '.eval-harness-cache');
  const scenarioRoot = args.scenarios ? materializeRef(REPO_ROOT, args.scenarios, cache).dir : REPO_ROOT;
  for (const pattern of args.globs) for (const f of globSync(pattern, { cwd: scenarioRoot })) files.add(f);
  if (files.size === 0) throw new Error(`No .sudo files match ${args.globs.join(' ')}${args.scenarios ? ` on ${args.scenarios}` : ''}`);
  const scenarios = new Map<string, SudoScenario>();
  for (const file of [...files].sort()) {
    const scenario = parseSudo(file, await readFile(join(scenarioRoot, file), 'utf8'));
    // The real sandbox is macOS sandbox-exec: elsewhere (CI) the scenario cannot say anything.
    if (scenario.realSandbox && process.platform !== 'darwin') console.log(`SKIP ${file} (realSandbox needs macOS)`);
    else scenarios.set(file, scenario);
  }
  if (scenarios.size === 0) return;

  await mkdir(args.out, { recursive: true });
  const now = Date.now();
  const jobs = [...scenarios].flatMap(([file, s]) => scenarioJobs(file, s, { runs: args.runs, maxSteps: args.maxSteps, now, ...(args.model && { modelOverride: args.model }), preloadSkills: args.preloadSkills }));
  const jobsPath = join(args.out, 'jobs.jsonl');
  const resultsPath = join(args.out, 'results.jsonl');
  await writeFile(jobsPath, `${jobs.map((j) => JSON.stringify(j)).join('\n')}\n`);
  // The worker appends (so a replay run can resume); a scenario run always starts clean.
  await writeFile(resultsPath, '');

  const tree = args.ref ? materializeRef(REPO_ROOT, args.ref, cache).dir : REPO_ROOT;
  console.error(`${scenarios.size} scenario files${args.scenarios ? ` from ${args.scenarios}` : ''} × ${args.runs} runs → agent turns on ${args.ref ?? 'the working tree'}`);
  await runWorker(join(tree, 'apps/web'), jobsPath, resultsPath, keys, args.concurrency);

  const results = (await readFile(resultsPath, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkerResultLine);
  const contexts = new Map<string, string>();
  for (const [file, s] of scenarios) {
    const parts = await Promise.all(s.contextImports.map(async (p) => `# ${p}\n${await readFile(join(scenarioRoot, p), 'utf8')}`));
    contexts.set(file, parts.join('\n\n'));
  }

  type JudgeTask = { file: string; run: number; assertion: number; prompt: string; turnError?: string };
  const tasks: JudgeTask[] = [];
  const turns = new Map<string, string[]>();
  for (const r of results) {
    const at = r.id.lastIndexOf('::');
    const file = r.id.slice(0, at);
    const run = Number(r.id.slice(at + 2));
    const s = scenarios.get(file);
    if (!s) continue;
    const turn = r.result.error ? `(the agent turn failed: ${r.result.error})` : renderTurn(r.result.parts);
    turns.set(file, [...(turns.get(file) ?? []), `### Run ${run + 1} (${r.provider}/${r.model})\n\n${turn}`]);
    s.assertions.forEach((requirement, assertion) =>
      tasks.push({
        file,
        run,
        assertion,
        prompt: buildJudgePrompt({ userPrompt: s.userPrompt, context: contexts.get(file) ?? '', turn, requirement }),
        ...(r.result.error && { turnError: r.result.error }),
      }),
    );
  }
  const judgments = await mapLimit(tasks, args.concurrency * 2, async (t): Promise<Judgment> => {
    if (t.turnError) return failedTurnJudgment(t.turnError);
    try {
      const { text } = await complete(judge, [{ role: 'user', content: t.prompt }]);
      return parseJudgment(text);
    } catch (error) {
      return { passed: false, actual: '', expected: '', score: 0, parseError: `judge call failed: ${error instanceof Error ? error.message : error}` };
    }
  });

  let failed = 0;
  const summary: string[] = [];
  for (const [file, s] of scenarios) {
    const perAssertion: AssertionResult[] = s.assertions.map((requirement, i) =>
      aggregateAssertion(requirement, judgments.filter((_, k) => tasks[k].file === file && tasks[k].assertion === i), args.threshold),
    );
    const tap = renderTap(file, perAssertion);
    const ok = perAssertion.every((a) => a.passed);
    if (!ok) failed += 1;
    const cost = usageSummary(results.filter((r) => r.id.slice(0, r.id.lastIndexOf('::')) === file).map((r) => ({ ...r.result, credits: r.credits })));
    summary.push(`${ok ? 'PASS' : 'FAIL'} ${file} (${perAssertion.filter((a) => a.passed).length}/${perAssertion.length} assertions; ${cost})`);
    const base = join(args.out, relative('apps/web/ai-evals', file).replace(/[\\/]/g, '__').replace(/\.sudo$/, ''));
    await writeFile(`${base}.tap.md`, `${tap}\n# ${cost}\n`);
    await writeFile(`${base}.responses.md`, `# ${file}\n\n${(turns.get(file) ?? []).join('\n\n')}\n`);
    console.log(tap);
  }
  console.log(`\n${summary.join('\n')}\n${scenarios.size - failed}/${scenarios.size} scenario files passed (threshold ${args.threshold}%, ${args.runs} runs, judge ${args.judge}).`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
