#!/usr/bin/env bun
/**
 * Run `.sudo` scenario evals against the REAL PageSpace agent turn and judge
 * them riteway-style. See apps/web/ai-evals/README.md for the format.
 *
 *   bun scripts/ai-evals.ts                                  # every apps/web/ai-evals/**\/*.sudo
 *   bun scripts/ai-evals.ts 'apps/web/ai-evals/sandbox-*\/*.sudo' --runs 4 --threshold 75
 *   bun scripts/ai-evals.ts --ref origin/master              # measure another git ref
 *
 * Needs OPENROUTER_DEFAULT_API_KEY (judge + OpenRouter-served models; or
 * `--judge glm:glm-5.3` to judge with GLM) and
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
import { aggregateAssertion, buildJudgePrompt, parseJudgment, renderTap, renderTurn, type AssertionResult, type Judgment } from './lib/eval-harness/judge';
import { chat, mapLimit } from './lib/eval-harness/openrouter';
import type { TranscriptPart } from './lib/agent-quality-metrics/metrics';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_GLOB = 'apps/web/ai-evals/**/*.sudo';
const KEY_NAMES = ['OPENROUTER_DEFAULT_API_KEY', 'OPENROUTER_BASE_URL', 'GLM_CODER_DEFAULT_API_KEY', 'ANTHROPIC_DEFAULT_API_KEY'];

interface Args {
  globs: string[];
  ref: string | null;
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
    runs: 4,
    threshold: 75,
    judge: 'anthropic/claude-sonnet-5.5',
    concurrency: 4,
    maxSteps: 12,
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
    else if (a === '--runs') args.runs = Number(next());
    else if (a === '--threshold') args.threshold = Number(next());
    else if (a === '--judge') args.judge = next();
    else if (a === '--concurrency') args.concurrency = Number(next());
    else if (a === '--max-steps') args.maxSteps = Number(next());
    else if (a === '--out') args.out = resolve(next());
    else if (a === '--env-file') args.envFile = next();
    else if (a.startsWith('--')) throw new Error(`Unknown flag ${a}`);
    else args.globs.push(a);
  }
  if (args.globs.length === 0) args.globs.push(DEFAULT_GLOB);
  return args;
}

async function loadKeys(envFile: string | null): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const k of KEY_NAMES) if (process.env[k]) env[k] = process.env[k] as string;
  if (envFile) {
    for (const line of (await readFile(envFile, 'utf8')).split('\n')) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && KEY_NAMES.includes(m[1]) && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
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

/**
 * `--judge model` is an OpenRouter model; `--judge glm:glm-5.3` uses the GLM
 * coding endpoint (OpenAI-compatible) with the GLM key.
 */
function judgeEndpoint(spec: string, keys: Record<string, string>): { model: string; apiKey: string; baseUrl?: string } | null {
  if (spec.startsWith('glm:')) {
    return keys.GLM_CODER_DEFAULT_API_KEY ? { model: spec.slice(4), apiKey: keys.GLM_CODER_DEFAULT_API_KEY, baseUrl: 'https://api.z.ai/api/coding/paas/v4' } : null;
  }
  return keys.OPENROUTER_DEFAULT_API_KEY ? { model: spec, apiKey: keys.OPENROUTER_DEFAULT_API_KEY, baseUrl: keys.OPENROUTER_BASE_URL } : null;
}

interface WorkerResultLine {
  id: string;
  provider: string;
  model: string;
  result: { parts: TranscriptPart[]; error?: string; usage: { inputTokens: number; outputTokens: number }; latencyMs: number };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const keys = await loadKeys(args.envFile);
  const judge = judgeEndpoint(args.judge, keys);
  if (!judge) {
    console.error(
      `No key for the judge ${args.judge}. An OpenRouter judge needs OPENROUTER_DEFAULT_API_KEY, a glm: judge GLM_CODER_DEFAULT_API_KEY.\n` +
        'Locally: --env-file <path to .env>. In CI: add the OPENROUTER_API_KEY repository secret.',
    );
    process.exit(1);
  }

  const files = new Set<string>();
  for (const pattern of args.globs) for (const f of globSync(pattern, { cwd: REPO_ROOT })) files.add(f);
  if (files.size === 0) throw new Error(`No .sudo files match ${args.globs.join(' ')}`);
  const scenarios = new Map<string, SudoScenario>();
  for (const file of [...files].sort()) scenarios.set(file, parseSudo(file, await readFile(join(REPO_ROOT, file), 'utf8')));

  await mkdir(args.out, { recursive: true });
  const now = Date.now();
  const jobs = [...scenarios].flatMap(([file, s]) => scenarioJobs(file, s, { runs: args.runs, maxSteps: args.maxSteps, now }));
  const jobsPath = join(args.out, 'jobs.jsonl');
  const resultsPath = join(args.out, 'results.jsonl');
  await writeFile(jobsPath, `${jobs.map((j) => JSON.stringify(j)).join('\n')}\n`);

  const tree = args.ref ? materializeRef(REPO_ROOT, args.ref, join(REPO_ROOT, '.eval-harness-cache')).dir : REPO_ROOT;
  console.error(`${scenarios.size} scenario files × ${args.runs} runs → agent turns on ${args.ref ?? 'the working tree'}`);
  await runWorker(join(tree, 'apps/web'), jobsPath, resultsPath, keys, args.concurrency);

  const results = (await readFile(resultsPath, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkerResultLine);
  const contexts = new Map<string, string>();
  for (const [file, s] of scenarios) {
    const parts = await Promise.all(s.contextImports.map(async (p) => `# ${p}\n${await readFile(join(REPO_ROOT, p), 'utf8')}`));
    contexts.set(file, parts.join('\n\n'));
  }

  type JudgeTask = { file: string; run: number; assertion: number; prompt: string };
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
      tasks.push({ file, run, assertion, prompt: buildJudgePrompt({ userPrompt: s.userPrompt, context: contexts.get(file) ?? '', turn, requirement }) }),
    );
  }
  const judgments = await mapLimit(tasks, args.concurrency * 2, async (t): Promise<Judgment> => {
    try {
      const { text } = await chat(judge.model, [{ role: 'user', content: t.prompt }], { apiKey: judge.apiKey, baseUrl: judge.baseUrl });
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
    summary.push(`${ok ? 'PASS' : 'FAIL'} ${file} (${perAssertion.filter((a) => a.passed).length}/${perAssertion.length} assertions)`);
    const base = join(args.out, relative('apps/web/ai-evals', file).replace(/[\\/]/g, '__').replace(/\.sudo$/, ''));
    await writeFile(`${base}.tap.md`, `${tap}\n`);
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
