/**
 * Rollback to Point Service
 *
 * Handles rolling back all changes from a specific activity forward.
 * Similar to AI undo but for any activities, not just AI-generated ones.
 */

import { db } from '@pagespace/db/db'
import { isRollbackBusy, withRollbackSlot } from '@/services/api/rollback-slots';
import { loggedRollbackError, shownRollbackError } from '@/services/api/rollback/shown-error';
import { eq, and, gte, desc } from '@pagespace/db/operators'
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  executeRollback,
  previewRollback,
  getActivityById,
  type RollbackContext,
} from './rollback-service';
import { isSignInOperation } from '@pagespace/lib/permissions/rollback-permissions';
import type { ActivityActionPreview } from '@/types/activity-actions';
import { ACTIVITY_NOT_FOUND } from './rollback/activity-not-found';
import { checkRollbackAccess } from './rollback/rollback-access';
import { formerDefaultNotes, withoutShortLivedRoles } from './rollback/short-lived-roles';
import { lockOrgsOfDrivesForShare } from '@pagespace/lib/organizations/policy-reader';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Context for rollback-to-point operations
 */
export type RollbackToPointContext = 'page' | 'drive' | 'user_dashboard';

/**
 * Preview of what will be rolled back
 */
export interface RollbackToPointPreview {
  activityId: string;
  context: RollbackToPointContext;
  pageId: string | null;
  driveId: string | null;
  timestamp: Date;
  activitiesAffected: {
    id: string;
    operation: string;
    resourceType: string;
    resourceId: string;
    resourceTitle: string | null;
    pageId: string | null;
    driveId: string | null;
    timestamp: Date;
    actorEmail: string | null;
    actorDisplayName: string | null;
    isAiGenerated: boolean;
    preview: ActivityActionPreview;
  }[];
  /** Changes from this point on that the person may not undo. Only their number is told, and any stops the rollback. */
  refusedCount: number;
  warnings: string[];
  /** What this rollback leaves as it is, though the person might expect otherwise. */
  notes?: string[];
}

/**
 * Result of executing a rollback-to-point operation
 */
export interface RollbackToPointResult {
  success: boolean;
  activitiesRolledBack: number;
  errors: string[];
}

const refusedChangesMessage = (count: number) =>
  count === 1 ? 'There is 1 change you cannot undo' : `There are ${count} changes you cannot undo`;

/**
 * Preview what will be rolled back if we rollback from a specific activity
 */
export async function previewRollbackToPoint(
  activityId: string,
  actor: AccessActor,
  context: RollbackToPointContext
): Promise<RollbackToPointPreview | null> {
  const userId = actor.userId;
  loggers.api.debug('[RollbackToPoint:Preview] Starting preview', {
    activityId,
    userId,
    context,
  });

  try {
    // Get the starting activity
    const startActivity = await getActivityById(activityId);
    if (!startActivity) {
      loggers.api.warn('[RollbackToPoint] Activity not found', { activityId });
      return null;
    }

    // Access is decided before anything else is read. Without it the answer is the one an unknown id gets.
    if (!(await checkRollbackAccess(actor, startActivity, context)).canRollback) {
      loggers.api.warn('[RollbackToPoint] Activity not available', { activityId, context });
      return null;
    }

    const { timestamp, pageId, driveId } = startActivity;
    loggers.api.debug('[RollbackToPoint:Preview] Start activity resolved', {
      timestamp: timestamp.toISOString(),
      pageId,
      driveId,
    });

    // Validate that the activity has the required scope ID for the context
    if (context === 'page' && !pageId) {
      loggers.api.warn('[RollbackToPoint] Page context requested but activity has no pageId', {
        activityId,
        context,
      });
      throw new Error('Cannot rollback to this point: activity is not associated with a page');
    }
    if (context === 'drive' && !driveId) {
      loggers.api.warn('[RollbackToPoint] Drive context requested but activity has no driveId', {
        activityId,
        context,
      });
      throw new Error('Cannot rollback to this point: activity is not associated with a drive');
    }

    // Build query conditions based on context
    const conditions = [gte(activityLogs.timestamp, timestamp)];

    if (context === 'page') {
      // Page context: only activities for this page
      conditions.push(eq(activityLogs.pageId, pageId!));
    } else if (context === 'drive') {
      // Drive context: all activities in this drive
      conditions.push(eq(activityLogs.driveId, driveId!));
    } else if (context === 'user_dashboard') {
      // User dashboard: all activities by this user
      conditions.push(eq(activityLogs.userId, userId));
    }

    // Get all activities from this point forward
    const logged = await db
      .select()
      .from(activityLogs)
      .where(and(...conditions))
      .orderBy(desc(activityLogs.timestamp), desc(activityLogs.chainSeq));

    // Signing in or out leaves nothing to undo. Every other row stays: one that is refused stops the whole rollback.
    const changes = logged.filter((activity) => !isSignInOperation(activity.operation));
    const activities = await withoutShortLivedRoles(changes);

    loggers.api.debug('[RollbackToPoint:Preview] Found activities', {
      activitiesCount: activities.length,
    });

    // Collect all activity IDs for undo group logic (skip conflict/no-op detection within group)
    const undoGroupActivityIds = activities.map(a => a.id);

    // Check rollback eligibility for each activity
    const activitiesAffected: RollbackToPointPreview['activitiesAffected'] = [];
    let refusedCount = 0;
    const warnings: string[] = [];

    for (const activity of activities) {
      // Map context for previewRollback
      const rollbackContext: RollbackContext = activity.isAiGenerated
        ? 'ai_tool'
        : context === 'user_dashboard'
          ? 'user_dashboard'
          : context;

      loggers.api.debug('[RollbackToPoint:Preview] Checking activity eligibility', {
        activityId: activity.id,
        operation: activity.operation,
        resourceType: activity.resourceType,
        rollbackContext,
      });

      // Only a row the person may roll back is listed; any other is counted, and stops the whole rollback.
      let preview: ActivityActionPreview;
      try {
        preview = await previewRollback(activity.id, actor, rollbackContext, { undoGroupActivityIds });
      } catch (error) {
        loggers.api.warn('[RollbackToPoint:Preview] Could not preview a change; it counts as refused', {
          activityId: activity.id,
          error: loggedRollbackError(error),
        });
        refusedCount += 1;
        continue;
      }
      if (preview.reason === ACTIVITY_NOT_FOUND) {
        refusedCount += 1;
        continue;
      }
      const { resourceTitle } = activity;

      loggers.api.debug('[RollbackToPoint:Preview] Activity eligibility result', {
        activityId: activity.id,
        canExecute: preview.canExecute,
        isNoOp: preview.isNoOp,
        reason: preview.reason,
      });

      // Skip no-op activities (e.g., pages already trashed from previous sessions)
      // These are silently filtered out to show accurate count of real changes
      if (preview.isNoOp) {
        loggers.api.debug('[RollbackToPoint:Preview] Skipping no-op activity', {
          activityId: activity.id,
          operation: activity.operation,
          resourceTitle,
        });
        continue;
      }

      activitiesAffected.push({
        id: activity.id,
        operation: activity.operation,
        resourceType: activity.resourceType,
        resourceId: activity.resourceId,
        resourceTitle,
        pageId: activity.pageId,
        driveId: activity.driveId,
        timestamp: activity.timestamp,
        actorEmail: activity.actorEmail,
        actorDisplayName: activity.actorDisplayName,
        isAiGenerated: activity.isAiGenerated,
        preview,
      });

      // Collect warnings
      if (!preview.canExecute && preview.reason) {
        warnings.push(
          `Cannot undo ${activity.operation} on ${resourceTitle || activity.resourceType}: ${preview.reason}`
        );
      } else if (preview.warnings.length > 0) {
        warnings.push(...preview.warnings);
      }
    }

    if (refusedCount > 0) warnings.push(refusedChangesMessage(refusedCount));
    // Only for the drive whose access was checked above: a dashboard rollback spans several
    const notes = context === 'drive' && driveId ? await formerDefaultNotes(driveId, changes.filter((change) => change.resourceType === 'role' && !activities.includes(change))) : [];

    loggers.api.debug('[RollbackToPoint:Preview] Preview complete', {
      activitiesTotal: activitiesAffected.length,
      activitiesRollbackable: activitiesAffected.filter((a) => a.preview.canExecute).length,
      warningsCount: warnings.length,
    });

    return {
      activityId,
      context,
      pageId,
      driveId,
      timestamp,
      activitiesAffected,
      refusedCount,
      warnings,
      notes,
    };
  } catch (error) {
    loggers.api.error('[RollbackToPoint] Error previewing', {
      activityId,
      error: loggedRollbackError(error),
    });
    return null;
  }
}

/**
 * Execute a rollback-to-point operation
 * @param existingPreview - Optional pre-computed preview to avoid redundant database queries
 */
export async function executeRollbackToPoint(
  activityId: string,
  actor: AccessActor,
  context: RollbackToPointContext,
  existingPreview?: RollbackToPointPreview,
  options?: { force?: boolean }
): Promise<RollbackToPointResult> {
  const userId = actor.userId;
  loggers.api.debug('[RollbackToPoint:Execute] Starting execution', {
    activityId,
    userId,
    context,
    hasExistingPreview: !!existingPreview,
  });

  const force = options?.force ?? false;
  const errors: string[] = [];
  let activitiesRolledBack = 0;

  try {
    // Use existing preview if provided, otherwise compute it
    const preview = existingPreview ?? (await previewRollbackToPoint(activityId, actor, context));
    if (!preview) {
      loggers.api.debug('[RollbackToPoint:Execute] Aborting - preview not available');
      return {
        success: false,
        activitiesRolledBack: 0,
        errors: ['Activity not found or preview failed'],
      };
    }

    loggers.api.debug('[RollbackToPoint:Execute] Preview resolved', {
      activitiesAffected: preview.activitiesAffected.length,
    });

    if (preview.refusedCount > 0) {
      return { success: false, activitiesRolledBack: 0, errors: [refusedChangesMessage(preview.refusedCount)] };
    }

    // Collect all activity IDs for undo group logic (skip conflict/no-op detection within group)
    const undoGroupActivityIds = preview.activitiesAffected.map(a => a.id);

    // Execute all rollbacks in a single transaction for atomicity
    loggers.api.debug('[RollbackToPoint:Execute] Starting transaction');

    const deferredTriggers: Array<() => void> = [];

    await withRollbackSlot(userId, () => db.transaction(async (tx) => {
      // POL-2 (re-verify N6): the org rows of every drive these activities touch are share-locked BEFORE any of
      // them writes, so a re-entering grant's policy check cannot deadlock with a concurrent policy change.
      await lockOrgsOfDrivesForShare(tx, {
        driveIds: preview.activitiesAffected.map((a) => a.driveId),
        pageIds: preview.activitiesAffected.map((a) => a.pageId),
      });
      // Rollback activities in reverse chronological order (newest first)
      for (const activity of preview.activitiesAffected) {
        const activityPreview = activity.preview;

        if (!activityPreview.canExecute) {
          if (!force || !activityPreview.requiresForce) {
            loggers.api.debug('[RollbackToPoint:Execute] Activity not rollbackable - aborting', {
              activityId: activity.id,
              reason: activityPreview.reason,
            });
            throw new Error(
              `Cannot undo ${activity.operation} on ${activity.resourceTitle || activity.resourceType}: ${activityPreview.reason}`
            );
          }
        }

        // Determine context based on activity
        const rollbackContext: RollbackContext = activity.isAiGenerated
          ? 'ai_tool'
          : context === 'user_dashboard'
            ? 'user_dashboard'
            : context;

        loggers.api.debug('[RollbackToPoint:Execute] Rolling back activity', {
          activityId: activity.id,
          operation: activity.operation,
          resourceType: activity.resourceType,
          rollbackContext,
        });

        const result = await executeRollback(activity.id, actor, rollbackContext, { tx, force, undoGroupActivityIds });
        if (!result.success) {
          loggers.api.debug('[RollbackToPoint:Execute] Activity rollback failed - aborting', {
            activityId: activity.id,
            message: result.message,
          });
          throw new Error(
            `Failed to undo ${activity.operation} on ${activity.resourceTitle || activity.resourceType}: ${result.message}`
          );
        }

        if (result.deferredWorkflowTrigger) {
          deferredTriggers.push(result.deferredWorkflowTrigger);
        }

        loggers.api.debug('[RollbackToPoint:Execute] Activity rollback succeeded', {
          activityId: activity.id,
        });

        activitiesRolledBack++;
      }

      loggers.api.debug('[RollbackToPoint:Execute] Transaction committing');
    }));

    // Fire deferred workflow triggers after transaction commit
    for (const trigger of deferredTriggers) {
      trigger();
    }

    loggers.api.debug('[RollbackToPoint:Execute] Transaction committed successfully', {
      activitiesRolledBack,
    });

    loggers.api.info('[RollbackToPoint] Completed', {
      activityId,
      context,
      activitiesRolledBack,
      errorCount: errors.length,
    });

    return {
      success: errors.length === 0,
      activitiesRolledBack,
      errors,
    };
  } catch (error) {
    if (isRollbackBusy(error)) throw error;
    loggers.api.error('[RollbackToPoint] Error executing', {
      activityId,
      context,
      error: loggedRollbackError(error),
    });

    return {
      success: false,
      activitiesRolledBack: 0,
      errors: [...errors, shownRollbackError(error)],
    };
  }
}
