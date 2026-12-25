import { publishingDrives } from '../repositories/still-published';

export const DRIVE_SITE_REMOVAL_PATH = '/api/internal/published-files/drive';

/** Clearing a site lists and deletes every object under each of its addresses. */
const TIMEOUT_MS = 120_000;

/**
 * Remove the public files of a drive that is about to be deleted for good, from the admin app, which has no access to
 * the publish bucket: the web app does it (`WEB_APP_INTERNAL_URL` + `SERVICE_API_SECRET`, as for a content takedown).
 * The erasure worker does not use this: it waits until the web app has cleared the sites on its own.
 *
 * Call it BEFORE the drive's rows go, since they name the files. Throws when the files may still be there, so the
 * caller leaves the drive in place and can try again. Without the two settings only a drive with nothing published
 * passes.
 */
export async function removeDriveSitesViaWeb(driveId: string, actingAdminId: string): Promise<void> {
  const webUrl = process.env.WEB_APP_INTERNAL_URL ?? process.env.NEXT_PUBLIC_WEB_APP_URL;
  const secret = process.env.SERVICE_API_SECRET;
  if (!webUrl || !secret) {
    if ((await publishingDrives([driveId])).length === 0) return;
    throw new Error('Cannot remove the published files of a drive: WEB_APP_INTERNAL_URL or SERVICE_API_SECRET is not set');
  }

  const response = await fetch(new URL(DRIVE_SITE_REMOVAL_PATH, webUrl).toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-service-secret': secret, 'x-service-user-id': actingAdminId },
    body: JSON.stringify({ driveId }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Could not remove the published files of drive ${driveId}: the web app answered ${response.status}`);
}
