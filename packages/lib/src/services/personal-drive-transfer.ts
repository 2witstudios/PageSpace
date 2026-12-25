/**
 * Hand a personal drive to another person: the one write behind the direct transfer (account/handle-drive) and behind
 * undoing or redoing one (`undoing`), so both keep the same rules.
 */
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { isDriveLead, mayGetPersonalDriveBack, mayReceivePersonalDrive } from '../permissions/drive-relationship';
import { loadUserDriveRelationships } from '../permissions/drive-relationship-loader';
import { transferDriveOwnership } from './drive-service';
import { reattributeDriveOwnerStorageInTx } from './storage-limits';
import type { DrizzleTx } from './storage-repository';

export type PersonalDriveTransferResult = { ok: true } | { ok: false; code: 'DRIVE_CHANGED' | 'NOT_A_DRIVE_ADMIN' };

/**
 * The drive row is LOCKED and re-read (D-OW-64): a concurrent move into an org, or another hand-over, would otherwise
 * move an org drive's bytes onto a person or hand over a drive `fromUserId` no longer leads. A personal drive's stored
 * bytes bill its owner (WAL-9), so they move to the new owner's quota with drives.ownerId. transferDriveOwnership
 * keeps a Home drive with its owner. A refusal writes nothing.
 */
export async function transferPersonalDriveInTx(
  tx: DrizzleTx,
  input: { driveId: string; fromUserId: string; toUserId: string; undoing?: boolean },
): Promise<PersonalDriveTransferResult> {
  const { driveId, fromUserId, toUserId, undoing = false } = input;
  const [locked] = await tx.select().from(drives).where(eq(drives.id, driveId)).for('update');
  if (!locked || locked.orgId !== null || !isDriveLead(fromUserId, locked)) return { ok: false, code: 'DRIVE_CHANGED' };
  // A membership fact about the new owner, who is not the caller: no credential of theirs is involved.
  const newOwner = (await loadUserDriveRelationships(toUserId, [locked], { audit: false, executor: tx })).get(driveId);
  if (!(undoing ? mayGetPersonalDriveBack : mayReceivePersonalDrive)(newOwner)) return { ok: false, code: 'NOT_A_DRIVE_ADMIN' };
  await transferDriveOwnership(driveId, fromUserId, toUserId, tx);
  await reattributeDriveOwnerStorageInTx(tx, { driveId, fromUserId, toUserId });
  return { ok: true };
}
