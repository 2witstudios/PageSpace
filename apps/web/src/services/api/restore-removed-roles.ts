/** The roles a restore removes because the backup doesn't have them, and who holds them. */
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray, isNotNull, notInArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveRoles } from '@pagespace/db/schema/members';
import { driveBackupRoles } from '@pagespace/db/schema/versioning';
import { decryptUserRows } from '@pagespace/lib/auth/user-repository';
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

/** Every member of the organization has at least the default role in such a drive, also without a membership of their own. */
export async function isOpenOrgDrive(driveId: string): Promise<boolean> {
  const open = await db.select({ id: drives.id }).from(drives)
    .where(and(eq(drives.id, driveId), isNotNull(drives.orgId), eq(drives.orgVisibility, 'OPEN'))).limit(1);
  return open.length > 0;
}

/** The names to show for people a restore did not put back. */
export async function namesOf(userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await decryptUserRows(await db.select({ name: users.name, email: users.email }).from(users).where(inArray(users.id, userIds)));
  return rows.map(({ name, email }) => name || email).sort((a, b) => a.localeCompare(b));
}
