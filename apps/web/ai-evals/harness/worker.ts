#!/usr/bin/env bun
/**
 * Replay worker: runs INSIDE a checkout of one git ref, so every turn it
 * replays is assembled by that ref's own code (see
 * `src/lib/ai/evals/replay-surface.ts`).
 *
 *   bun --tsconfig-override ai-evals/harness/tsconfig.json ai-evals/harness/worker.ts \
 *     --jobs jobs.jsonl --out results.jsonl [--concurrency 4]
 *
 * Each input line is a `WorkerJob`; each output line a `WorkerResult`, in
 * completion order. The orchestrator (`scripts/eval-replay.ts`) writes the
 * jobs, starts one worker per variant and scores the results.
 *
 * Nothing here touches a database or a sandbox: the app's modules are imported
 * with placeholder connection settings (a pg Pool is constructed at import but
 * never connects), and every tool runs through the recorded executor.
 */
import { readFile, appendFile } from 'node:fs/promises';
import type { UIMessage } from 'ai';
import type { ReplayAgentConfig } from '../../src/lib/ai/evals/replay-surface';
import type { ExecutorStats } from '../../src/lib/ai/evals/hermetic-executor';
import type { ReplayTurnResult } from './replay-turn';

export interface WorkerJob {
  id: string;
  agent: ReplayAgentConfig;
  history: UIMessage[];
  now: number;
  timezone: string | null;
  codeExecutionEnabled: boolean;
  /** The whole original conversation; its completed tool calls are replayed as results. */
  recordedConversation: Array<{ parts: Array<{ type: string; toolName?: string; input?: unknown; output?: unknown; state?: string; errorText?: string }> }>;
  maxSteps: number;
  /** Replay with a different model than the agent's (e.g. when its own is unavailable). */
  modelOverride?: { provider: string; model: string };
  /**
   * 'fixtures' (.sudo scenarios): partial-argument fixture matching, and an
   * uncovered call fails with a no-fixture error. Absent (replays): recorded
   * results with a stub fallback.
   */
  executor?: 'fixtures';
}

export interface WorkerResult {
  id: string;
  provider: string;
  model: string;
  systemChars: number;
  toolNames: string[];
  executor: ExecutorStats;
  result: ReplayTurnResult;
}

// Placeholders only: the modules read these at import time; nothing connects.
process.env.DATABASE_URL ??= 'postgres://replay:replay@127.0.0.1:1/replay';
process.env.CSRF_SECRET ??= 'replay-csrf-secret-placeholder-0000000000';
process.env.REALTIME_BROADCAST_SECRET ??= 'replay-realtime-secret-placeholder-00000000';
process.env.ENCRYPTION_KEY ??= 'replay-encryption-key-placeholder-000000000000000000000000000000';

const RATE_LIMIT_RETRIES = 6;
const isRateLimited = (error: string | undefined): boolean => Boolean(error && /rate limit|\b429\b|too many requests/i.test(error));

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const jobsPath = arg('--jobs');
  const outPath = arg('--out');
  const concurrency = Number(arg('--concurrency') ?? 4);
  if (!jobsPath || !outPath) throw new Error('usage: worker.ts --jobs <jobs.jsonl> --out <results.jsonl> [--concurrency N]');

  const { renderReplaySurface } = await import('../../src/lib/ai/evals/replay-surface');
  const { createFixtureExecutor, createRecordedExecutor, recordingsFrom } = await import('../../src/lib/ai/evals/hermetic-executor');
  const { runReplayTurn } = await import('./replay-turn');
  const { createReplayModel } = await import('./replay-model');

  const jobs = (await readFile(jobsPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as WorkerJob);

  const runJob = async (job: WorkerJob): Promise<WorkerResult> => {
    const recorded = recordingsFrom(job.recordedConversation);
    const executor = job.executor === 'fixtures' ? createFixtureExecutor(recorded) : createRecordedExecutor(recorded);
    const surface = await renderReplaySurface({
      agent: job.agent,
      history: job.history,
      now: job.now,
      timezone: job.timezone,
      codeExecutionEnabled: job.codeExecutionEnabled,
      execute: executor.execute,
    });
    const provider = job.modelOverride?.provider ?? surface.provider;
    const model = job.modelOverride?.model ?? surface.model;
    // Provider rate limits are waited out, not scored: a 429 says nothing
    // about the agent. Backoff 30s, 60s, ... capped at 5 minutes.
    let result = await runReplayTurn({ surface, model: createReplayModel(provider, model), maxSteps: job.maxSteps });
    for (let attempt = 0; attempt < RATE_LIMIT_RETRIES && isRateLimited(result.error); attempt += 1) {
      const waitMs = Math.min(30_000 * 2 ** attempt, 300_000);
      console.error(`[worker] ${job.id} rate limited; retrying in ${waitMs / 1000}s`);
      await new Promise((r) => setTimeout(r, waitMs));
      result = await runReplayTurn({ surface, model: createReplayModel(provider, model), maxSteps: job.maxSteps });
    }
    return {
      id: job.id,
      provider,
      model,
      systemChars: surface.system.length,
      toolNames: Object.keys(surface.tools),
      executor: executor.stats(),
      result,
    };
  };

  let next = 0;
  let done = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      let out: WorkerResult;
      try {
        out = await runJob(job);
      } catch (error) {
        out = {
          id: job.id,
          provider: job.modelOverride?.provider ?? job.agent.provider ?? 'unknown',
          model: job.modelOverride?.model ?? job.agent.model ?? 'unknown',
          systemChars: 0,
          toolNames: [],
          executor: { exact: 0, similar: 0, stub: 0 },
          result: {
            parts: [],
            usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
            latencyMs: 0,
            steps: 0,
            finishReason: 'error',
            error: error instanceof Error ? error.message : String(error),
          },
        };
      }
      await appendFile(outPath, `${JSON.stringify(out)}\n`);
      done += 1;
      console.error(`[worker] ${done}/${jobs.length} ${job.id} ${out.result.finishReason}${out.result.error ? `: ${out.result.error.slice(0, 160)}` : ''}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, lane));
}

// Explicit exits: the app's modules leave handles open (a pg Pool, timers),
// so the process would otherwise outlive its work.
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  },
);
