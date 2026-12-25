import { lockDriveRolesInOrder } from '@pagespace/lib/services/drive-role-service';
import type { RollbackDeps } from './deps';
import type { ActivityLogForRollback } from './types';

/** The default role that the logged change replaced. An undo keeps the first change's metadata inside its own. */
function replacedDefaultRoleId(activity: ActivityLogForRollback): string | null {
  let metadata = activity.metadata as Record<string, unknown> | null | undefined;
  while (metadata) {
    if (typeof metadata.replacedDefaultRoleId === 'string') return metadata.replacedDefaultRoleId;
    metadata = metadata.sourceMetadata as Record<string, unknown> | null | undefined;
  }
  return null;
}

/**
 * The role to make the drive's default again when this undo or redo takes the flag from `roleId`, or deletes it. Null when
 * the role is not the default now, or the one it replaced is gone or not recorded. Locks the drive's roles.
 */
export async function findDefaultRoleToRestore(deps: RollbackDeps, activity: ActivityLogForRollback, roleId: string): Promise<string | null> {
  const replaced = replacedDefaultRoleId(activity);
  if (!activity.driveId || !replaced || replaced === roleId) return null;
  const roles = await lockDriveRolesInOrder(deps.db, activity.driveId);
  const defaults = roles.filter((role) => role.isDefault).map((role) => role.id);
  return defaults.length === 1 && defaults[0] === roleId && roles.some((role) => role.id === replaced) ? replaced : null;
}
