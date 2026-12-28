import { REFUSAL_RETRY_WINDOW_MS } from './refusal-retry';

/** What a due-date trigger stores when its task has no due date any more. */
export const DUE_DATE_CLEARED = 'Due date cleared';

/** Whether a trigger's moment is more than 24 hours ago: starting an agent for it now would surprise people. Pure. */
export const isTooLateToRun = (at: Date, now: Date): boolean => now.getTime() - at.getTime() > REFUSAL_RETRY_WINDOW_MS;

/** How old a claim must be before it counts as left behind. Matches the sweep that ends a run nobody finished. */
export const INTERRUPTED_AFTER_MS = 10 * 60 * 1000;

/** The run's start is the database's clock and the claim is the app's, so they may disagree a little. */
const CLOCK_SKEW_MS = 60 * 1000;

export interface TriggerRun {
  status: 'running' | 'success' | 'error' | 'cancelled';
  startedAt: Date;
  error: string | null;
}

export type InterruptedClaim = { act: 'retry' } | { act: 'wait' } | { act: 'close'; error: string | null };

/**
 * What to do with a trigger that was claimed and never settled, because the server stopped in between. With no run on
 * record nothing was started or spent, so it is tried again. A run that did start may have acted already: it is never
 * repeated, and the trigger ends as that run did. Pure.
 */
export function interruptedClaim(claimedAt: Date, runs: readonly TriggerRun[]): InterruptedClaim {
  const [run] = runs
    .filter(({ startedAt }) => startedAt.getTime() >= claimedAt.getTime() - CLOCK_SKEW_MS)
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  if (!run) return { act: 'retry' };
  return run.status === 'running' ? { act: 'wait' } : { act: 'close', error: run.error };
}
