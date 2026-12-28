/**
 * Stuck-page reconciler — pure core (#2159).
 *
 * pages.processingStatus and pg-boss job state have no invariant tying them
 * together: the post-upload enqueue is fire-and-forget, so a dropped enqueue
 * leaves a page claiming 'pending' forever with no job behind it (proven in
 * production between the direct-to-S3 cutover and the UPLOAD_SCOPES fix,
 * repaired by hand with scripts/reenqueue-unprocessed-uploads.ts). This core
 * is the decision half of the reconciler that makes that repair automatic:
 * given the evidence gathered about one stuck page, decide whether to leave
 * it alone, re-enqueue the verified pull pipeline, or mark it 'failed' so the
 * gap is visible and retryable via the reprocess route.
 */

export type StuckPageStatus = 'pending' | 'processing';

/** Everything the shell learned about one candidate page. */
export interface StalePageEvidence {
  pageId: string;
  processingStatus: StuckPageStatus;
  /** ms since the page row last moved (GREATEST(createdAt, updatedAt)). */
  statusAgeMs: number;
  /** A pull-verify/ingest-file job in created/retry/active references this page. */
  hasLiveJob: boolean;
  /** Highest reconcileAttempt tag on any pull-verify job for this page (0 = none). */
  priorReconcileAttempts: number;
  /** filePath present and shaped like a content hash — re-enqueue is possible. */
  hasValidContentHash: boolean;
}

export interface ReconcilerPolicy {
  staleThresholdMs: number;
  maxReconcileAttempts: number;
  batchLimit: number;
}

export type ReconcileDecision =
  | { action: 'skip'; reason: 'live-job' | 'not-stale' }
  | { action: 'reenqueue'; attempt: number }
  | { action: 'fail'; reason: 'attempts-exhausted' | 'missing-content-hash'; message: string };

export function classifyStalePage(
  evidence: StalePageEvidence,
  policy: ReconcilerPolicy,
): ReconcileDecision {
  // A live job means the queue still owns this page — however stale the row
  // looks, the worker will move it when the job settles.
  if (evidence.hasLiveJob) {
    return { action: 'skip', reason: 'live-job' };
  }

  if (evidence.statusAgeMs < policy.staleThresholdMs) {
    return { action: 'skip', reason: 'not-stale' };
  }

  // No hash → no bytes to pull; re-enqueueing can never succeed, so surface
  // the page as failed instead of leaving it invisibly pending forever.
  if (!evidence.hasValidContentHash) {
    return {
      action: 'fail',
      reason: 'missing-content-hash',
      message:
        'File processing never completed and the page has no valid content hash to re-enqueue. Re-upload the file.',
    };
  }

  if (evidence.priorReconcileAttempts >= policy.maxReconcileAttempts) {
    return {
      action: 'fail',
      reason: 'attempts-exhausted',
      message: `File processing did not complete after ${evidence.priorReconcileAttempts} automatic re-enqueue attempts. Use reprocess to retry.`,
    };
  }

  return { action: 'reenqueue', attempt: evidence.priorReconcileAttempts + 1 };
}

/** The most recent owning job for a page, as pg-boss recorded it. */
export interface LastJob {
  name: string;
  state: string;
  started: boolean;
  /** What the handler returned or threw, or what pg-boss wrote for it. */
  output: unknown;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** A short identifier, or null: error names and codes are fixed words, never file data. */
const identifier = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : null;

/**
 * Why a page's last ingestion attempt left it without a final status, in words
 * safe to log. An error is given by name and code only: its message can quote
 * the file's name or contents.
 */
export function describeLastAttempt(job: LastJob | null): string {
  if (!job) return 'no job on record';
  const { name, state } = job;
  if (!job.started) return `${name} never started (${state})`;
  // The handler returned, so it believed it was finished: a code path that
  // writes no status, or a page put back to pending after it ran.
  if (state === 'completed') return `${name} completed without recording a final status`;
  if (state !== 'failed') return `${name} is ${state}`;

  const output = asRecord(job.output);
  if (output.value === 'pg-boss shut down while active') return `${name} was cut off by a processor shutdown`;
  if (asRecord(output.value).message === 'job failed by timeout in active state') {
    return `${name} expired while active (worker died or overran its time limit)`;
  }
  if (typeof output.message === 'string' && /^handler execution exceeded \d+ms$/.test(output.message)) {
    return `${name} overran its time limit`;
  }
  const code = identifier(output.code);
  return `${name} threw ${identifier(output.name) ?? 'an unnamed error'}${code ? ` (code ${code})` : ''}`;
}

/** A declared MIME type if it is shaped like one, else 'unknown'. */
export function loggableMimeType(value: unknown): string {
  return typeof value === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,80}$/i.test(value) ? value : 'unknown';
}

export const DEFAULT_STALE_THRESHOLD_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_RECONCILE_ATTEMPTS = 3;
export const DEFAULT_BATCH_LIMIT = 50;

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveReconcilerPolicy(
  env: Record<string, string | undefined>,
): ReconcilerPolicy {
  return {
    staleThresholdMs:
      positiveInt(env.RECONCILER_STALE_MINUTES, DEFAULT_STALE_THRESHOLD_MS / (60 * 1000)) *
      60 *
      1000,
    maxReconcileAttempts: positiveInt(
      env.RECONCILER_MAX_ATTEMPTS,
      DEFAULT_MAX_RECONCILE_ATTEMPTS,
    ),
    batchLimit: positiveInt(env.RECONCILER_BATCH_LIMIT, DEFAULT_BATCH_LIMIT),
  };
}
