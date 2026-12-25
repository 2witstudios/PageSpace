/** Asks the realtime server to check who may stay in a drive's open page rooms (apps/realtime/src/drive-recheck.ts). */
import { createSignedBroadcastHeaders } from '../auth/broadcast-auth';
import { loggers } from '../logging/logger-config';

export const DRIVE_RECHECK_PATH = '/api/recheck-drive';

/**
 * Call once a change that can end someone's access to pages of the drive has committed: people leave the page and
 * conversation rooms they can no longer view, and everyone who has the drive open reloads its page tree. Resolves when
 * that is done. Never throws: the change stands without it.
 */
export async function recheckDriveRooms(driveId: string): Promise<void> {
  const realtimeUrl = process.env.INTERNAL_REALTIME_URL;
  if (!realtimeUrl) return;
  try {
    const body = JSON.stringify({ driveId });
    const response = await fetch(`${realtimeUrl}${DRIVE_RECHECK_PATH}`, {
      method: 'POST',
      headers: createSignedBroadcastHeaders(body),
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Recheck HTTP ${response.status}`);
  } catch (error) {
    loggers.realtime.error('Could not have the open rooms of a drive checked', error instanceof Error ? error : undefined, { driveId });
  }
}
