/**
 * Rollback Permission Checks
 *
 * Determines whether a user can rollback (restore) a specific activity log entry.
 * Follows RBAC principle: if you can edit something, you can rollback changes to it.
 */

import { canUserEditPage, canUserSharePage, isDriveOwnerOrAdmin } from './permissions';
import type { ActivityResourceType } from '../monitoring/activity-logger';
import { browserLoggers } from '../logging/logger-browser';
import type { AccessActor } from './access-actor';

/**
 * Context in which the rollback is being requested.
 * This affects which permission rules apply.
 */
export type RollbackContext =
  | 'page'           // Viewing a specific page's version history
  | 'drive'          // Drive admin viewing drive-wide activity
  | 'ai_tool'        // Rolling back AI-generated changes from chat
  | 'user_dashboard'; // User viewing their own activity across all drives

/**
 * Activity log data needed for permission checks
 */
export interface ActivityForPermissionCheck {
  id: string;
  userId: string | null;
  resourceType: ActivityResourceType;
  resourceId: string;
  driveId: string | null;
  pageId: string | null;
  isAiGenerated: boolean;
  operation: string;
}

/**
 * Result of a rollback permission check
 */
export interface RollbackPermissionResult {
  canRollback: boolean;
  reason?: string;
}

/**
 * Check if a user can rollback a specific activity log entry.
 *
 * Permission rules by context:
 * - page: Anyone with edit permission can rollback changes to that page
 * - drive: Drive owner/admin can rollback anyone's changes in the drive
 * - ai_tool: Only the user's own AI-generated changes
 * - user_dashboard: User can rollback all their own changes
 *
 * In every context the change also needs present access to what it touches (holdsPresentAccess): having made it once is
 * not enough.
 */
export async function canUserRollback(
  actor: AccessActor,
  activity: ActivityForPermissionCheck,
  context: RollbackContext
): Promise<RollbackPermissionResult> {
  const permission = await checkRollbackContext(actor, activity, context);
  if (!permission.canRollback || (await holdsPresentAccess(actor, activity))) return permission;
  return { canRollback: false, reason: 'You no longer have the access this change needs' };
}

/**
 * The access a rollback of this resource needs today: share on the page for a sharing change, edit on the page for
 * anything else on a page, and owner or admin for the drive, its members and its roles. A page change whose page is
 * gone falls back to its drive. A global assistant message has neither, and stays with the context's own rule.
 */
async function holdsPresentAccess(actor: AccessActor, activity: ActivityForPermissionCheck): Promise<boolean> {
  const { resourceType, pageId, driveId } = activity;
  const administersDrive = async () => driveId !== null && isDriveOwnerOrAdmin(actor, driveId);
  switch (resourceType) {
    case 'permission':
      return pageId ? canUserSharePage(actor, pageId) : administersDrive();
    case 'page':
    case 'agent':
      return pageId ? canUserEditPage(actor, pageId) : administersDrive();
    case 'message':
      if (pageId) return canUserEditPage(actor, pageId);
      return driveId === null || administersDrive();
    case 'drive':
    case 'member':
    case 'role':
      return administersDrive();
    default:
      return true;
  }
}

async function checkRollbackContext(
  actor: AccessActor,
  activity: ActivityForPermissionCheck,
  context: RollbackContext
): Promise<RollbackPermissionResult> {
  const { userId } = actor;
  browserLoggers.permissions.debug('[Rollback:Permission] Checking rollback permission', {
    userId,
    activityId: activity.id,
    context,
    operation: activity.operation,
    resourceType: activity.resourceType,
  });

  if (isSignInOperation(activity.operation)) {
    browserLoggers.permissions.debug('[Rollback:Permission] Operation not rollbackable', {
      operation: activity.operation,
    });
    return {
      canRollback: false,
      reason: `Cannot rollback '${activity.operation}' operations`,
    };
  }

  switch (context) {
    case 'ai_tool': {
      browserLoggers.permissions.debug('[Rollback:Permission] AI tool context check', {
        isOwnActivity: activity.userId === userId,
        isAiGenerated: activity.isAiGenerated,
      });
      // Only user's own AI-generated changes
      if (activity.userId !== userId) {
        return {
          canRollback: false,
          reason: 'Can only rollback your own changes in AI chat context',
        };
      }
      if (!activity.isAiGenerated) {
        return {
          canRollback: false,
          reason: 'Only AI-generated changes can be rolled back in this context',
        };
      }
      browserLoggers.permissions.debug('[Rollback:Permission] AI tool check passed');
      return { canRollback: true };
    }

    case 'drive': {
      browserLoggers.permissions.debug('[Rollback:Permission] Drive context check', {
        driveId: activity.driveId,
      });
      // Drive admin can rollback anyone's changes in the drive
      if (!activity.driveId) {
        return {
          canRollback: false,
          reason: 'Activity is not associated with a drive',
        };
      }
      const isDriveAdmin = await isDriveOwnerOrAdmin(actor, activity.driveId);
      browserLoggers.permissions.debug('[Rollback:Permission] Drive admin check result', {
        isDriveAdmin,
      });
      if (!isDriveAdmin) {
        return {
          canRollback: false,
          reason: 'Only drive owners and admins can rollback changes in drive context',
        };
      }
      return { canRollback: true };
    }

    case 'user_dashboard': {
      browserLoggers.permissions.debug('[Rollback:Permission] User dashboard context check', {
        isOwnActivity: activity.userId === userId,
      });
      // User can rollback all their own changes
      if (activity.userId !== userId) {
        return {
          canRollback: false,
          reason: 'Can only rollback your own changes from the dashboard',
        };
      }
      return { canRollback: true };
    }

    case 'page': {
      browserLoggers.permissions.debug('[Rollback:Permission] Page context check', {
        pageId: activity.pageId,
      });
      // Anyone with edit permission can rollback changes to that page
      if (!activity.pageId) {
        return {
          canRollback: false,
          reason: 'Activity is not associated with a page',
        };
      }
      const canEdit = await canUserEditPage(actor, activity.pageId);
      browserLoggers.permissions.debug('[Rollback:Permission] Page edit check result', {
        canEdit,
      });
      if (!canEdit) {
        return {
          canRollback: false,
          reason: 'You need edit permission to rollback changes to this page',
        };
      }
      return { canRollback: true };
    }

    default: {
      browserLoggers.permissions.debug('[Rollback:Permission] Unknown context', { context });
      return {
        canRollback: false,
        reason: 'Unknown rollback context',
      };
    }
  }
}

/** Signing up, in or out changes nothing a rollback could restore. */
export function isSignInOperation(operation: string): boolean {
  return operation === 'signup' || operation === 'login' || operation === 'logout';
}

/**
 * Check if a resource type supports rollback operations
 */
export function isRollbackableResourceType(resourceType: ActivityResourceType): boolean {
  const rollbackableTypes: ActivityResourceType[] = [
    'page',
    'drive',
    'permission',
    'agent',
    'member',
    'role',
    'message',
  ];
  return rollbackableTypes.includes(resourceType);
}

/**
 * Check if an operation type supports rollback
 */
export function isRollbackableOperation(operation: string): boolean {
  const rollbackableOperations = [
    'create',
    'update',
    'delete',
    'trash',
    'move',
    'reorder',
    'permission_grant',
    'permission_update',
    'permission_revoke',
    'agent_config_update',
    'member_add',
    'member_remove',
    'member_role_change',
    'role_reorder',
    'message_update',
    'message_delete',
    'ownership_transfer',
    'rollback', // Rollback activities can themselves be rolled back (undo the undo)
  ];
  return rollbackableOperations.includes(operation);
}

/**
 * Check if an activity is structurally eligible for rollback.
 * This checks the operation type and whether the activity has data to restore from.
 * Note: This does NOT check user permissions - use canUserRollback() for that.
 */
export function isActivityEligibleForRollback(activity: {
  operation: string;
  previousValues: unknown | null;
  contentSnapshot: string | null;
}): boolean {
  // 'create' operations don't need previousValues - rollback means trash/delete
  if (activity.operation === 'create') {
    return isRollbackableOperation(activity.operation);
  }
  return (
    isRollbackableOperation(activity.operation) &&
    (activity.previousValues !== null || activity.contentSnapshot !== null)
  );
}
