import { and, eq, inArray } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { driveRoles } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { lockDriveRolesInOrder } from '@pagespace/lib/services/drive-role-service';
import type { RollbackDeps } from './deps';
import type { RoleRedoPlan } from './redo-plans';
import type { RoleRollbackPlan } from './rollback-plans';
import type { ActivityLogForRollback } from './types';

/** The default role that the logged change replaced. An undo keeps the first change's metadata inside its own. */
export function replacedDefaultRoleId(activity: { metadata?: unknown }): string | null {
  let metadata = activity.metadata as Record<string, unknown> | null | undefined;
  while (metadata) {
    if (typeof metadata.replacedDefaultRoleId === 'string') return metadata.replacedDefaultRoleId;
    metadata = metadata.sourceMetadata as Record<string, unknown> | null | undefined;
  }
  return null;
}

export const ROLE_GONE_MESSAGE = 'This role no longer exists.';

type Role = { id: string; name: string; isDefault: boolean };

/** What a plan does to the drive's default role: give the flag to this role, or take it from it. */
export function defaultChangeOf(plan: RoleRollbackPlan | RoleRedoPlan): { becomes: string | null; ends: string | null } {
  const [id, isDefault] = plan.op === 'insert-role' ? [plan.values.id, plan.values.isDefault || undefined]
    : plan.op === 'update-role' ? [plan.roleId, plan.set.isDefault]
    : plan.op === 'delete-role' ? [plan.roleId, false] : [null, undefined];
  return { becomes: isDefault === true ? id : null, ends: isDefault === false ? id : null };
}

const isOnlyDefault = (roles: readonly Role[], roleId: string): boolean => {
  const defaults = roles.filter((role) => role.isDefault);
  return defaults.length === 1 && defaults[0].id === roleId;
};

/** Null when the role is not the default now, or the one it replaced is gone or not recorded. */
function roleToRestore(roles: readonly Role[], activity: ActivityLogForRollback, roleId: string): string | null {
  const replaced = replacedDefaultRoleId(activity);
  return replaced !== roleId && isOnlyDefault(roles, roleId) && roles.some((role) => role.id === replaced) ? replaced : null;
}

/** The role to make the drive's default again when this undo or redo takes the flag from `roleId`, or deletes it. Locks the drive's roles. */
export async function findDefaultRoleToRestore(deps: RollbackDeps, activity: ActivityLogForRollback, roleId: string): Promise<string | null> {
  if (!activity.driveId || !replacedDefaultRoleId(activity)) return null;
  return roleToRestore(await lockDriveRolesInOrder(deps.db, activity.driveId), activity, roleId);
}

/**
 * What the person should know about the default role before this undo or redo. Nothing about a role that the same group
 * of undos also changes: it will not be as it is now.
 */
export async function defaultRoleWarnings(
  deps: RollbackDeps,
  activity: ActivityLogForRollback,
  plan: RoleRollbackPlan | RoleRedoPlan,
  undoGroupActivityIds: readonly string[],
): Promise<string[]> {
  const { becomes, ends } = defaultChangeOf(plan);
  if (!activity.driveId || (!becomes && !ends)) return [];
  const roles: Role[] = await deps.db.select({ id: driveRoles.id, name: driveRoles.name, isDefault: driveRoles.isDefault }).from(driveRoles).where(eq(driveRoles.driveId, activity.driveId));
  const others = undoGroupActivityIds.filter((id) => id !== activity.id);
  const alsoUndone = async (roleId: string | null) => roleId !== null && others.length > 0 && (await deps.db
    .select({ id: activityLogs.id }).from(activityLogs)
    .where(and(inArray(activityLogs.id, others), eq(activityLogs.resourceType, 'role'), eq(activityLogs.resourceId, roleId))).limit(1)).length > 0;

  if (becomes) {
    const present = roles.find((role) => role.isDefault && role.id !== becomes);
    return present && !(await alsoUndone(present.id)) ? [`The default role is now “${present.name}”. It will no longer be the default.`] : [];
  }
  if (!ends || !isOnlyDefault(roles, ends) || roleToRestore(roles, activity, ends) || (await alsoUndone(replacedDefaultRoleId(activity)))) return [];
  const [drive] = await deps.db.select({ orgId: drives.orgId, orgVisibility: drives.orgVisibility }).from(drives).where(eq(drives.id, activity.driveId)).limit(1);
  return drive?.orgId && drive.orgVisibility === 'OPEN'
    ? ['The drive will have no default role. Everyone in the organization without a role here can then view every page that is not private.']
    : [];
}
