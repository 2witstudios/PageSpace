/** The roles a restore removes because the backup doesn't have them, and who holds them. */
import type { db } from '@pagespace/db/db';
import { and, asc, eq, notInArray } from '@pagespace/db/operators';
import { driveRoles } from '@pagespace/db/schema/members';
import { driveBackupRoles } from '@pagespace/db/schema/versioning';
import { countRoleHolders } from '@pagespace/lib/permissions/role-holders';
import { lockDriveRolesInOrder } from '@pagespace/lib/services/drive-role-service';
import { describeRoleHolders, removedRolesMessage, type HeldRole } from '@pagespace/lib/permissions/role-holders-core';

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export class RemovedRolesInUseError extends Error {
  constructor(readonly roles: HeldRole[]) {
    super(removedRolesMessage(roles));
    this.name = 'RemovedRolesInUseError';
  }
}

/** Only roles that someone holds. With `lock`, nobody can be given one of the removed roles until the transaction ends. */
export async function findRemovedRolesInUse(executor: Executor, driveId: string, backupId: string, { lock = false } = {}): Promise<HeldRole[]> {
  // All of the drive's roles, in the order every role write locks them: the restore goes on to write the others too.
  if (lock) await lockDriveRolesInOrder(executor, driveId);
  const removed = await executor.select({ id: driveRoles.id, name: driveRoles.name }).from(driveRoles)
    .where(and(
      eq(driveRoles.driveId, driveId),
      notInArray(driveRoles.id, executor.select({ id: driveBackupRoles.roleId }).from(driveBackupRoles).where(eq(driveBackupRoles.backupId, backupId))),
    ))
    .orderBy(asc(driveRoles.position), asc(driveRoles.id));
  const held: HeldRole[] = [];
  for (const { id, name } of removed) {
    const holders = await countRoleHolders(executor, id);
    if (describeRoleHolders(holders)) held.push({ name, holders });
  }
  return held;
}
