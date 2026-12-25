import { eq, inArray } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { driveRoles } from '@pagespace/db/schema/members';
import { replacedDefaultRoleId } from './default-role';

/**
 * A group of changes to undo, without those of a role that the group itself created and that is gone again. The drive
 * is already as it was before that role: undoing the deletion would bring back a role nobody had before.
 */
export async function withoutShortLivedRoles<T extends { resourceType: string; operation: string; resourceId: string }>(changes: T[]): Promise<T[]> {
  const created = changes.filter((change) => change.resourceType === 'role' && change.operation === 'create').map((change) => change.resourceId);
  if (created.length === 0) return changes;
  const present = new Set((await db.select({ id: driveRoles.id }).from(driveRoles).where(inArray(driveRoles.id, created))).map((role) => role.id));
  const gone = new Set(created.filter((id) => !present.has(id)));
  return changes.filter((change) => change.resourceType !== 'role' || !gone.has(change.resourceId));
}

/**
 * What to say when one of the changes left out above, newest first, took the default from a role that is still there:
 * nothing sets that role as the default again.
 */
export async function formerDefaultNotes(driveId: string, leftOut: { metadata: unknown }[]): Promise<string[]> {
  const former = leftOut.map(replacedDefaultRoleId).filter(Boolean).at(-1);
  if (!former) return [];
  const roles = await db.select({ id: driveRoles.id, name: driveRoles.name, isDefault: driveRoles.isDefault }).from(driveRoles).where(eq(driveRoles.driveId, driveId));
  const role = roles.find(({ id }) => id === former);
  return role && !roles.some(({ isDefault }) => isDefault)
    ? [`“${role.name}” was the default role before. It is not set as the default again: you can do that in the drive's role settings.`]
    : [];
}
