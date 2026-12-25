import 'server-only';

import { loggers } from '@pagespace/lib/logging/logger-config';
import { planDriveDisposition } from '@pagespace/lib/compliance/erasure/drive-disposition';
import { accountRepository } from '@pagespace/lib/repositories/account-repository';
import { dataSubjectRequestRepository } from '@pagespace/lib/repositories/data-subject-request-repository';
import { purgeDriveSites } from '@/lib/drives/drive-trash-sites';

export interface ErasureSitesOutcome {
  status: 'ok' | 'skipped' | 'failed';
  detail: string;
}

/**
 * Take the published sites off the web of the drives that an account erasure deletes. The erasure worker runs in the
 * processor, which has no access to the publish bucket: it refuses to delete a drive that still has published pages
 * and tries again later. The sites are cleared here instead, when the request is lodged, and again by the scheduled
 * job for whatever was published, created or left behind since.
 *
 * Clears nothing for an erasure that would be refused: an organization's Owner, or drives with other members and no
 * force-delete. Never throws.
 */
export async function clearSitesForErasure(userId: string, options: { forceDelete: boolean }): Promise<ErasureSitesOutcome> {
  try {
    if ((await accountRepository.getOwnedOrganizationNames(userId)).length > 0) return { status: 'skipped', detail: 'owns organizations' };
    const owned = await accountRepository.getOwnedDrives(userId);
    const counted = [];
    for (const drive of owned) counted.push({ ...drive, memberCount: await accountRepository.getDriveMemberCount(drive.id) });
    const plan = planDriveDisposition(counted, options);
    if (plan.blocked) return { status: 'skipped', detail: 'drives with other members' };

    let failed = 0;
    for (const driveId of plan.drivesToDelete) {
      try {
        await purgeDriveSites(driveId);
      } catch (error) {
        failed += 1;
        loggers.api.error('Could not clear the published site of a drive being erased; the scheduled job tries again', error as Error, { driveId });
      }
    }
    const cleared = plan.drivesToDelete.length - failed;
    return { status: failed > 0 ? 'failed' : 'ok', detail: `cleared=${cleared} failed=${failed}` };
  } catch (error) {
    loggers.api.error('Could not clear the published sites for an erasure; the scheduled job tries again', error as Error);
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** `clearSitesForErasure`, recorded as a step on the request. Never throws: the erasure is lodged either way. */
export async function clearSitesAtLodging(requestId: string, userId: string, options: { forceDelete: boolean }): Promise<void> {
  const outcome = await clearSitesForErasure(userId, options);
  await dataSubjectRequestRepository
    .appendStepResult(requestId, { step: 'published-sites', ...outcome, at: new Date().toISOString() })
    .catch((error: unknown) => {
      loggers.api.error('Could not record the published-sites step of an erasure', error as Error);
    });
}

/**
 * The scheduled half: clear the sites of every erasure under way. `failed` counts those with something left, `givenUp`
 * the erasures that failed and are not retried any more: their sites are left alone.
 */
export async function clearSitesOfErasuresUnderWay(): Promise<{ erasures: number; failed: number; givenUp: number }> {
  const requests = await dataSubjectRequestRepository.listErasuresUnderWay();
  let failed = 0;
  for (const { userId, forceDelete } of requests) {
    if ((await clearSitesForErasure(userId, { forceDelete })).status === 'failed') failed += 1;
  }
  return { erasures: requests.length, failed, givenUp: await dataSubjectRequestRepository.countGivenUpErasures() };
}
