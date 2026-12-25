import type { DataSubjectRequestStepResult } from '@pagespace/db/schema/data-subject-requests';

/**
 * Which drives' public sites an erasure has cleared, as recorded in the request's step results.
 *
 * The web app clears them and the worker deletes the drives; a deleted drive no longer says where its files were, so
 * the worker waits for the record. A record counts for one run only. A run is a time in which nothing can be published
 * in those drives (`isDriveClosing`); a new one starts when the request comes back after a time in which something could
 * be: an admin queues it again, or a job claims a request that was not under way (`erasureUnderWay`).
 */
export const PUBLISHED_SITES_STEP = 'published-sites';

type Steps = readonly DataSubjectRequestStepResult[] | null | undefined;

/** The step result that starts a new run. */
export const newSitesRun = (now: Date): DataSubjectRequestStepResult => ({
  step: PUBLISHED_SITES_STEP, status: 'skipped', detail: 'to be cleared again', startsRun: true, at: now.toISOString(),
});

export const currentSitesRun = (steps: Steps): number => (steps ?? []).filter((step) => step.startsRun).length;

/** The drives cleared in the current run. Each is recorded only once its own site is cleared, whatever the step's status. */
export function drivesClearedInRun(steps: Steps): Set<string> {
  const run = currentSitesRun(steps);
  return new Set((steps ?? []).flatMap((step) => (step.step === PUBLISHED_SITES_STEP && step.run === run ? step.clearedDrives ?? [] : [])));
}
