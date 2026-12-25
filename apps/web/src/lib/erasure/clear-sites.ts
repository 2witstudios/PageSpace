import 'server-only';

import { loggers } from '@pagespace/lib/logging/logger-config';
import { planDriveDisposition } from '@pagespace/lib/compliance/erasure/drive-disposition';
import { accountRepository } from '@pagespace/lib/repositories/account-repository';
import { PUBLISHED_SITES_STEP } from '@pagespace/lib/compliance/erasure/cleared-sites';
import { dataSubjectRequestRepository, type ErasureUnderWay } from '@pagespace/lib/repositories/data-subject-request-repository';
import { purgeDriveSites } from '@/lib/drives/drive-trash-sites';

export interface ErasureSitesOutcome {
  status: 'ok' | 'skipped' | 'failed';
  detail: string;
  /** The drives whose site is cleared, each on its own. */
  clearedDrives: string[];
}

/**
 * Take the published sites off the web of the drives that an account erasure deletes. The erasure worker runs in the
 * processor, which has no access to the publish bucket: it deletes no drive with an address before its site is recorded
 * as cleared, and tries again later. The sites are cleared here instead, once the request is queued, and again by the
 * scheduled job for whatever was published, created or left behind since.
 *
 * Clears nothing for an erasure that would be refused: an organization's Owner, or drives with other members and no
 * force-delete. Never throws. Where publishing isn't configured there is nothing to clear, which counts as cleared.
 */
export async function clearSitesForErasure(userId: string, options: { forceDelete: boolean }): Promise<ErasureSitesOutcome> {
  const clearedDrives: string[] = [];
  try {
    if ((await accountRepository.getOwnedOrganizationNames(userId)).length > 0) return { status: 'skipped', detail: 'owns organizations', clearedDrives };
    const owned = await accountRepository.getOwnedDrives(userId);
    const counted = [];
    for (const drive of owned) counted.push({ ...drive, memberCount: await accountRepository.getDriveMemberCount(drive.id) });
    const plan = planDriveDisposition(counted, options);
    if (plan.blocked) return { status: 'skipped', detail: 'drives with other members', clearedDrives };

    for (const driveId of plan.drivesToDelete) {
      try {
        await purgeDriveSites(driveId);
        clearedDrives.push(driveId);
      } catch (error) {
        loggers.api.error('Could not clear the published site of a drive being erased; the scheduled job tries again', error as Error, { driveId });
      }
    }
    const failed = plan.drivesToDelete.length - clearedDrives.length;
    return { status: failed > 0 ? 'failed' : 'ok', detail: `cleared=${clearedDrives.length} failed=${failed}`, clearedDrives };
  } catch (error) {
    loggers.api.error('Could not clear the published sites for an erasure; the scheduled job tries again', error as Error);
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error), clearedDrives };
  }
}

/** Clear the sites of an erasure under way and record it for the worker. */
async function clearAndRecord(request: ErasureUnderWay, always: boolean): Promise<ErasureSitesOutcome> {
  const outcome = await clearSitesForErasure(request.userId, request);
  if (always || outcome.clearedDrives.some((driveId) => !request.cleared.has(driveId))) {
    await dataSubjectRequestRepository.appendStepResult(request.id, { step: PUBLISHED_SITES_STEP, ...outcome, run: request.run, at: new Date().toISOString() });
  }
  return outcome;
}

/**
 * Clear the sites of a request that was just queued. Never throws: the request is queued either way, the worker waits
 * for the record, and the scheduled job makes up for one that is missing.
 */
export async function clearSitesOfQueuedErasure(requestId: string): Promise<void> {
  try {
    const request = await dataSubjectRequestRepository.findErasureUnderWay(requestId);
    if (request) await clearAndRecord(request, true);
  } catch (error) {
    loggers.api.error('Could not clear and record the published sites of an erasure; the scheduled job tries again', error as Error);
  }
}

/**
 * The scheduled half: clear the sites of every erasure under way. `failed` counts those with something left, `givenUp`
 * the erasures that failed and are not retried any more: their sites are left alone.
 */
export async function clearSitesOfErasuresUnderWay(): Promise<{ erasures: number; failed: number; givenUp: number }> {
  const requests = await dataSubjectRequestRepository.listErasuresUnderWay();
  let failed = 0;
  for (const request of requests) {
    try {
      if ((await clearAndRecord(request, false)).status === 'failed') failed += 1;
    } catch (error) {
      failed += 1;
      loggers.api.error('Could not record the cleared sites of an erasure; the next run tries again', error as Error);
    }
  }
  return { erasures: requests.length, failed, givenUp: await dataSubjectRequestRepository.countGivenUpErasures() };
}
