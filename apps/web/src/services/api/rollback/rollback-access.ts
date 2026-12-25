/**
 * May this person make this rollback? The one check behind every preview and execution, undo and redo: canUserRollback
 * with the fields the rollback will write, taken from the plans the executors run.
 */
import { canUserRollback, type RollbackContext, type RollbackPermissionResult, type RollbackWrites } from '@pagespace/lib/permissions/rollback-permissions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { AGENT_CONFIG_ROLLBACK_FIELDS } from './operations';
import { planAgentRedo, planDriveRedo, planMessageRedo, planPageRedo } from './redo-plans';
import { planAgentRollback, planDriveRollback, planMessageRollback, planPageRollback } from './rollback-plans';
import { buildActionTargetValues, getEffectiveOperation, isRollingBackRollback } from './target-values';
import type { ActivityLogForRollback } from './types';

const TRASHED: RollbackWrites = { isTrashed: true };

function plannedWrites(activity: ActivityLogForRollback): RollbackWrites {
  const operation = getEffectiveOperation(activity);
  if (!operation) return {};
  const redo = isRollingBackRollback(activity);
  const target = redo ? buildActionTargetValues(activity) : null;
  switch (activity.resourceType) {
    case 'page': {
      if (redo) return planPageRedo(target, operation);
      const plan = planPageRollback(activity, null);
      return plan.kind === 'trash-created' ? TRASHED : plan.kind === 'apply-update' ? plan.updateData : {};
    }
    case 'drive': {
      if (redo) return planDriveRedo(target, operation);
      const plan = planDriveRollback(activity);
      return plan.kind === 'trash-created' ? TRASHED : plan.updateData;
    }
    case 'agent':
      return (redo ? planAgentRedo(activity, target, AGENT_CONFIG_ROLLBACK_FIELDS) : planAgentRollback(activity, AGENT_CONFIG_ROLLBACK_FIELDS)).updateData;
    case 'message':
      return redo ? planMessageRedo(target, operation, false, activity.timestamp) : { ...planMessageRollback(activity, false).set };
    default:
      return {};
  }
}

/** The fields the rollback will set. A plan throws when there is nothing to restore; the executor then writes nothing. */
export function rollbackWrites(activity: ActivityLogForRollback): RollbackWrites {
  try {
    return plannedWrites(activity);
  } catch {
    return {};
  }
}

export function checkRollbackAccess(
  actor: AccessActor,
  activity: ActivityLogForRollback,
  context: RollbackContext,
  options: { audit: boolean } = { audit: false },
  check: typeof canUserRollback = canUserRollback
): Promise<RollbackPermissionResult> {
  return check(actor, { ...activity, writes: rollbackWrites(activity) }, context, options);
}
