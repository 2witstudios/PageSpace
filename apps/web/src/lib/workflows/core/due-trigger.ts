import { REFUSAL_RETRY_WINDOW_MS } from './refusal-retry';

/** Whether a trigger's moment is more than 24 hours ago: starting an agent for it now would surprise people. Pure. */
export const isTooLateToRun = (at: Date, now: Date): boolean => now.getTime() - at.getTime() > REFUSAL_RETRY_WINDOW_MS;

/** How old a claim must be before it counts as left behind. Matches the sweep that ends a run nobody finished. */
export const INTERRUPTED_AFTER_MS = 10 * 60 * 1000;

/** The least time between two starts of one trigger, however it was armed again. Scheduled workflows run no more often. */
export const MIN_BETWEEN_RUNS_MINUTES = 5;

/** What a person or an agent is told when a due-date trigger was saved but, having started already, was not armed again. */
export const NOT_ARMED_TEXT = 'Saved, but it has already started for this due date. To run it again, give the task a later due date that is still to come, then save this again.';

/** The run's start is the database's clock and the claim is the app's, so they may disagree a little. */
const CLOCK_SKEW_MS = 60 * 1000;

export interface TriggerRun {
  status: 'running' | 'success' | 'error' | 'cancelled';
  startedAt: Date;
  error: string | null;
}

export type InterruptedClaim = { act: 'retry' } | { act: 'wait' } | { act: 'close'; error: string | null };

/** The run a claim led to, if one started. */
function runSince(claimedAt: Date, runs: readonly TriggerRun[]): TriggerRun | undefined {
  const [run] = runs
    .filter(({ startedAt }) => startedAt.getTime() >= claimedAt.getTime() - CLOCK_SKEW_MS)
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  return run;
}

/**
 * Whether saving a due-date trigger lets it start again. An agent can save the trigger that started it, or move its own
 * task's date, so a due date that had its run never gets another: only a later one, still to come, does. A refused run
 * started no agent and does not count. Pure.
 */
export function savingArms(
  trigger: { claimedAt: Date | null; isEnabled: boolean; ranFor: Date | null },
  dueDate: Date | null,
  runs: readonly TriggerRun[],
  now: Date,
): boolean {
  if (!trigger.claimedAt) return true;
  const run = runSince(trigger.claimedAt, runs);
  // Claimed and still on with no run yet: a tick is about to start it.
  if (run ? run.status === 'cancelled' : !trigger.isEnabled) return true;
  return dueDate !== null && dueDate > now && (trigger.ranFor === null || dueDate > trigger.ranFor);
}

/**
 * What to do with a trigger that was claimed and never settled, because the server stopped in between. With no run on
 * record nothing was started or spent, so it is tried again. A run that did start may have acted already: it is never
 * repeated, and the trigger ends as that run did. Pure.
 */
export function interruptedClaim(claimedAt: Date, runs: readonly TriggerRun[]): InterruptedClaim {
  const run = runSince(claimedAt, runs);
  if (!run) return { act: 'retry' };
  return run.status === 'running' ? { act: 'wait' } : { act: 'close', error: run.error };
}
