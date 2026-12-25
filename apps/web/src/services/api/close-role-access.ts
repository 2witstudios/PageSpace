import { recheckDriveRooms } from '@pagespace/lib/realtime/recheck-client';
import { waitBriefly } from './wait-briefly';

/**
 * Change who can view pages of the drive with `write`, then have people leave the rooms of the pages they can no longer
 * view. Only `write` can throw.
 */
export async function closingLostPages<T>(driveId: string, write: () => Promise<T>): Promise<T> {
  const result = await write();
  await waitBriefly(recheckDriveRooms(driveId));
  return result;
}
