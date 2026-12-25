/**
 * Rollback Permission Checks
 *
 * Determines whether a user can rollback (restore) a specific activity log entry.
 * Follows RBAC principle: if you can edit something, you can rollback changes to it.
 */

import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { conversationPageId } from '../conversations/conversation-page';
import { checkDriveAccess } from '../services/drive-member-service';
import { canAccessConversation } from './conversation-access';
import { loadDriveLeadAuthority, type DriveLeadAction } from './drive-relationship-loader';
import { canUserDeletePage, canUserEditPage, canUserSharePage, canUserViewPage, isDriveOwnerOrAdmin } from './permissions';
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

/** The fields this rollback sets on the page, drive or message it changes; empty for the other types. */
export type RollbackWrites = Record<string, unknown>;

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
  /** For a rollback of a rollback: the operation that was undone. */
  rollbackSourceOperation: string | null;
  /** Says whether a message lives in a channel or in an AI chat. */
  metadata: unknown;
  writes: RollbackWrites;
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
 * In every context the person must also hold, today, the access the same change needs when it is made directly
 * (holdsPresentAccess): having made it once is not enough. `audit` is for the check that goes with the write itself:
 * org Owner/Admin power used on a drive is then recorded, as the direct change records it.
 */
export async function canUserRollback(
  actor: AccessActor,
  activity: ActivityForPermissionCheck,
  context: RollbackContext,
  options: { audit: boolean } = { audit: false }
): Promise<RollbackPermissionResult> {
  const permission = await checkRollbackContext(actor, activity, context);
  if (!permission.canRollback || (await holdsPresentAccess(actor, activity, options))) return permission;
  return { canRollback: false, reason: 'You do not have the access this change needs' };
}

/**
 * The access this rollback needs today, chosen by what it touches and what it writes (`activity.writes`): share on the
 * page for a sharing change, owner or admin for members, roles and drive settings, and mayWritePage, mayWriteDrive and
 * mayWriteMessage for the rest. A page change whose page is gone falls back to its drive. No other type can be rolled back.
 */
async function holdsPresentAccess(actor: AccessActor, activity: ActivityForPermissionCheck, options: { audit: boolean }): Promise<boolean> {
  const { resourceType, pageId, driveId } = activity;
  const administersDrive = async () => driveId !== null && isDriveOwnerOrAdmin(actor, driveId);
  switch (resourceType) {
    case 'permission':
      return pageId ? canUserSharePage(actor, pageId) : administersDrive();
    case 'page':
    case 'agent':
      return pageId ? mayWritePage(actor, activity, pageId) : administersDrive();
    case 'message':
      return mayWriteMessage(actor, activity);
    case 'drive':
      return driveId !== null && (await administersDrive()) && mayWriteDrive(actor, activity.writes, driveId, options);
    case 'member':
    case 'role':
      return administersDrive();
    default:
      return false;
  }
}

/**
 * Edit on the page, and on top of it: share to change who can see it (isPrivate), the drive's owner to change an agent's
 * userScopedAccess, delete to put it in the trash or take it out. A person may always undo creating a page, see mayUndoOwnCreate.
 */
async function mayWritePage(actor: AccessActor, activity: ActivityForPermissionCheck, pageId: string): Promise<boolean> {
  const [page] = await db
    .select({
      driveId: pages.driveId,
      parentId: pages.parentId,
      isPrivate: pages.isPrivate,
      isTrashed: pages.isTrashed,
      userScopedAccess: pages.userScopedAccess,
    })
    .from(pages)
    .where(eq(pages.id, pageId))
    .limit(1);
  if (!page) return false;

  const { writes } = activity;
  const changes = (field: 'isPrivate' | 'isTrashed' | 'userScopedAccess') => field in writes && writes[field] !== page[field];
  if (changes('isPrivate') && !(await canUserSharePage(actor, pageId))) return false;
  if (changes('userScopedAccess') && !(await checkDriveAccess(page.driveId, actor)).isOwner) return false;

  const canEdit = await canUserEditPage(actor, pageId);
  if (canEdit && (!changes('isTrashed') || (await canUserDeletePage(actor, pageId)))) return true;
  return mayUndoOwnCreate(actor, activity, pageId, page.parentId ?? page.driveId, canEdit);
}

/**
 * Creating a page takes edit where it is put, and gives no more than view on the page itself. So the person who created
 * it may undo that (and undo the undo) with edit on the page, or with view on it and edit where it sits now.
 */
async function mayUndoOwnCreate(
  actor: AccessActor,
  activity: ActivityForPermissionCheck,
  pageId: string,
  placeId: string,
  canEdit: boolean
): Promise<boolean> {
  const undone = activity.operation === 'rollback' ? activity.rollbackSourceOperation : activity.operation;
  if (activity.resourceType !== 'page' || undone !== 'create' || activity.userId !== actor.userId) return false;
  if (activity.operation === 'rollback') {
    const [created] = await db
      .select({ id: activityLogs.id })
      .from(activityLogs)
      .where(and(eq(activityLogs.pageId, pageId), eq(activityLogs.resourceType, 'page'), eq(activityLogs.operation, 'create'), eq(activityLogs.userId, actor.userId)))
      .limit(1);
    if (!created) return false;
  }
  return canEdit || ((await canUserViewPage(actor, pageId)) && canUserEditPage(actor, placeId));
}

/** Handing the drive to another owner, and taking it out of the trash, need the authority those actions need directly. */
async function mayWriteDrive(actor: AccessActor, writes: RollbackWrites, driveId: string, options: { audit: boolean }): Promise<boolean> {
  const [drive] = await db.select().from(drives).where(eq(drives.id, driveId)).limit(1);
  if (!drive) return false;
  const holdsLeadAuthority = async (action: DriveLeadAction) => (await loadDriveLeadAuthority(actor, drive, action, options)).allowed;
  if ('ownerId' in writes && writes.ownerId !== drive.ownerId && !(await holdsLeadAuthority('change_lead'))) return false;
  if (writes.isTrashed === false && drive.isTrashed && !(await holdsLeadAuthority('restore'))) return false;
  return true;
}

/**
 * The rules of the message routes. A channel message: edit on the channel, and only the person's own; one sent by an AI
 * keeps its text. An AI chat message: access to its conversation, and edit on the page the conversation belongs to. In a
 * deleted conversation only its owner has access.
 */
async function mayWriteMessage(actor: AccessActor, activity: ActivityForPermissionCheck): Promise<boolean> {
  const { resourceId, metadata, writes } = activity;
  // The same test the rollback picks its table by (pickConversationTable), so the row checked is the row written.
  if (typeof metadata === 'object' && metadata !== null && 'conversationType' in metadata && metadata.conversationType === 'channel') {
    const [message] = await db
      .select({ userId: channelMessages.userId, pageId: channelMessages.pageId, aiMeta: channelMessages.aiMeta })
      .from(channelMessages)
      .where(eq(channelMessages.id, resourceId))
      .limit(1);
    if (!message || message.userId !== actor.userId || (message.aiMeta && 'content' in writes)) return false;
    return canUserEditPage(actor, message.pageId);
  }

  const [conversation] = await db
    .select({
      userId: conversations.userId,
      isShared: conversations.isShared,
      isActive: conversations.isActive,
      type: conversations.type,
      contextId: conversations.contextId,
      agentPageId: conversations.agentPageId,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(eq(messages.id, resourceId))
    .limit(1);
  if (!conversation || (!conversation.isActive && conversation.userId !== actor.userId)) return false;
  if (!(await canAccessConversation(actor, conversation))) return false;
  const pageId = conversationPageId(conversation);
  return pageId === null || canUserEditPage(actor, pageId);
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
