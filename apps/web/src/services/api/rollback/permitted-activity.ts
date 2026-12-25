/**
 * The access gate in front of every rollback preview and execution.
 *
 * Access is decided from the activity's own row before any value, snapshot or current state is read, and an activity
 * the actor may not roll back is null here exactly like an id that does not exist, so no caller can tell them apart.
 */
import type { RollbackContext } from '@pagespace/lib/permissions/rollback-permissions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { getActivityById } from './activity-repo';
import { checkRollbackAccess } from './rollback-access';
import type { RollbackDeps } from './deps';
import type { ActivityLogForRollback } from './types';

export async function getPermittedActivity(
  deps: RollbackDeps,
  activityId: string,
  actor: AccessActor,
  context: RollbackContext
): Promise<ActivityLogForRollback | null> {
  const activity = await getActivityById(deps, activityId);
  if (!activity) {
    deps.logger.debug('[Rollback:Access] Activity not found', { activityId });
    return null;
  }

  const permission = await checkRollbackAccess(actor, activity, context, { audit: false }, deps.canUserRollback);
  deps.logger.debug('[Rollback:Access] Permission check result', {
    activityId,
    context,
    canRollback: permission.canRollback,
    reason: permission.reason,
  });
  return permission.canRollback ? activity : null;
}
