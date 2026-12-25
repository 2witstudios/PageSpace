/** The roles a restore removes because the backup doesn't have them, and who holds them. */
import type { db } from '@pagespace/db/db';
import { and, asc, eq, notInArray } from '@pagespace/db/operators';
import { driveRoles } from '@pagespace/db/schema/members';
import { driveBackupRoles } from '@pagespace/db/schema/versioning';
import { countRoleHolders } from '@pagespace/lib/permissions/role-holders';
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
  const query = executor.select({ id: driveRoles.id, name: driveRoles.name, position: driveRoles.position }).from(driveRoles)
    .where(and(
      eq(driveRoles.driveId, driveId),
      notInArray(driveRoles.id, executor.select({ id: driveBackupRoles.roleId }).from(driveBackupRoles).where(eq(driveBackupRoles.backupId, backupId))),
    ))
    // The order in which every role write locks them, so two at once wait for each other instead of deadlocking.
    .orderBy(asc(driveRoles.id));
  const removed = lock ? await query.for('update') : await query;
  const held: HeldRole[] = [];
  for (const { id, name } of [...removed].sort((a, b) => a.position - b.position)) {
    const holders = await countRoleHolders(executor, id);
    if (describeRoleHolders(holders)) held.push({ name, holders });
  }
  return held;
}
