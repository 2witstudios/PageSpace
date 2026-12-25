/**
 * AI Undo Service
 *
 * Handles undoing AI conversation changes in PageSpace.
 * Supports two modes:
 * 1. messages_only - Just soft-delete messages from a point forward
 * 2. messages_and_changes - Soft-delete messages AND rollback all tool call changes
 */

import { db } from '@pagespace/db/db'
import { isRollbackBusy, withRollbackSlot } from '@/services/api/rollback-slots';
import { loggedRollbackError, shownRollbackError } from '@/services/api/rollback/shown-error';
import { eq, and, gte, lt, ne, desc } from '@pagespace/db/operators'
import { activityLogs } from '@pagespace/db/schema/monitoring'
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  logConversationUndo,
  getActorInfo,
} from '@pagespace/lib/monitoring/activity-logger';
import {
  executeRollback,
  previewRollback,
  type RollbackContext,
} from './rollback-service';
import { mapActivityRow } from './rollback/activity-mapping';
import { checkRollbackAccess } from './rollback/rollback-access';
import { withoutShortLivedRoles } from './rollback/short-lived-roles';
import type { ActivityActionPreview } from '@/types/activity-actions';
import { messageRepository } from '@/lib/repositories/message-repository';
import type { BumpedConversationRow } from '@/lib/repositories/conversation-rev';
import { dropUndoneFromSummary } from '@/lib/ai/core/compaction/compaction-repository';
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';
import type { ConversationAccessRow } from '@pagespace/lib/permissions/conversation-access';
import { lockOrgsOfDrivesForShare } from '@pagespace/lib/organizations/policy-reader';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Preview of what will be undone
 */
export interface AiUndoPreview {
  messageId: string;
  conversationId: string;
  pageId: string | null;
  /**
   * The conversation's own facts — owner, shared flag, type and page — so the
   * route can run `canAccessConversation` on a DESTRUCTIVE conversation-scoped
   * verb rather than gating on page permission alone (review finding). Null
   * when the message has no conversation row, which the gate denies.
   */
  conversationAccess: (ConversationAccessRow & { isActive: boolean }) | null;
  driveId: string | null;
  source: MessageSource;
  createdAt: Date; // Message creation timestamp for undo cutoff
  messagesAffected: number;
  activitiesAffected: {
    id: string;
    operation: string;
    resourceType: string;
    resourceId: string;
    resourceTitle: string | null;
    pageId?: string | null;
    driveId?: string | null;
    metadata?: Record<string, unknown> | null;
    preview: ActivityActionPreview;
  }[];
  warnings: string[];
}

/**
 * Undo mode - messages only or messages + all tool changes
 */
export type UndoMode = 'messages_only' | 'messages_and_changes';

/**
 * Result of executing an undo operation
 */
export interface AiUndoResult {
  success: boolean;
  messagesDeleted: number;
  activitiesRolledBack: number;
  errors: string[];
  /**
   * The conversation row as it stood AFTER the write transaction bumped its
   * rev — the post-write rev the undo's own event must carry (spec §3 clause
   * 2). Absent when nothing was written (a failed or idempotent no-op undo),
   * which is also the caller's signal that there is nothing to announce.
   *
   * Handed to the caller rather than emitted here because the emission needs
   * request-scoped facts this layer does not have (the acting browser session,
   * the legacy broadcast channel). The caller's only job is to pass it to
   * `messageRepository.emitUndoApplied` — it must never bump a rev itself.
   */
  bumpedConversation?: BumpedConversationRow | null;
}

/**
 * Source table for the message
 */
export type MessageSource = 'page_chat' | 'global_chat';

/**
 * Normalized message object for undo operations
 */
interface AiMessage {
  id: string;
  conversationId: string;
  pageId: string | null;
  createdAt: Date;
  isActive: boolean;
  source: MessageSource;
  /** The conversation's own facts, for the route's access decision. Null when the row has no conversation. */
  conversationAccess: (ConversationAccessRow & { isActive: boolean }) | null;
}

/**
 * Get a message by ID with its conversation info.
 *
 * ONE lookup against the UNIFIED `messages` table since the message-table
 * merge (epic "Agent-Session Single Source of Truth", Phase 4 / D6). The
 * "try page chat, then try global" two-table probe is exactly the duplication
 * the merge removes: `source` is now derived from the conversation's own type
 * — `type='global'` is a global thread, anything else is a page/client thread
 * — rather than inferred from which table happened to answer first.
 *
 * That also fixes the old probe's ordering bug in passing: an id present in
 * both tables (the dual-write window makes that the NORMAL state for a page
 * row) was always reported as `page_chat`, which happens to be right, but only
 * by accident of statement order.
 */
async function getMessage(messageId: string): Promise<AiMessage | null> {
  loggers.api.debug('[AiUndo:Preview] Looking up message', { messageId });

  const row = await db.query.messages.findFirst({
    where: eq(messages.id, messageId),
    // The conversation carries what this lookup exists to derive: which KIND
    // of thread it is, which page it names, and — since undo is a DESTRUCTIVE
    // conversation-scoped verb — the facts its access decision needs.
    with: {
      conversation: {
        columns: { type: true, contextId: true, agentPageId: true, userId: true, isShared: true, isActive: true },
      },
    },
  });

  if (!row) {
    loggers.api.debug('[AiUndo:Preview] Message not found', { messageId });
    return null;
  }

  const conversation = row.conversation;
  const conversationType = conversation?.type;
  const source: MessageSource = conversationType === 'global' ? 'global_chat' : 'page_chat';
  // THE shared derivation, not a local one. This used to read
  // `type === 'page' ? contextId : agentPageId`, which mapped `type='drive'`
  // onto `agentPageId` where `derivedPageId()` yields NULL — a third answer to
  // a question the epic had already given one owner (review finding).
  const pageId = conversationPageId(conversation);

  loggers.api.debug('[AiUndo:Preview] Message found', {
    messageId,
    conversationId: row.conversationId,
    pageId,
    source,
    isActive: row.isActive,
  });

  return {
    id: row.id,
    conversationId: row.conversationId,
    pageId,
    createdAt: row.createdAt,
    isActive: row.isActive,
    source,
    // Carried out so the ROUTE can run the one conversation-access decision.
    // Absent only when the row has no conversation, which the gate treats as
    // "not accessible" — no row is not shared, so it denies every non-owner.
    conversationAccess: conversation
      ? {
          userId: conversation.userId,
          isShared: conversation.isShared === true,
          type: conversation.type,
          contextId: conversation.contextId,
          isActive: conversation.isActive,
        }
      : null,
  };
}

/**
 * Get page info for a message to determine driveId
 */
async function getPageDriveId(pageId: string): Promise<string | null> {
  const page = await db.query.pages.findFirst({
    where: (pages, { eq }) => eq(pages.id, pageId),
    columns: { driveId: true },
  });
  return page?.driveId ?? null;
}

/**
 * Preview what will be undone if we undo from a specific message
 */
export async function previewAiUndo(
  messageId: string,
  actor: AccessActor
): Promise<AiUndoPreview | null> {
  const userId = actor.userId;
  loggers.api.debug('[AiUndo:Preview] Starting preview', { messageId, userId });

  try {
    // Get the message
    const message = await getMessage(messageId);
    if (!message) {
      loggers.api.warn('[AiUndoService] Message not found', { messageId });
      return null;
    }

    const { conversationId, pageId, createdAt, source } = message;
    loggers.api.debug('[AiUndo:Preview] Message context resolved', {
      conversationId,
      pageId,
      source,
      createdAt: createdAt.toISOString(),
    });

    const driveId = pageId ? await getPageDriveId(pageId) : null;
    loggers.api.debug('[AiUndo:Preview] Drive context resolved', { driveId });

    // Count messages that will be affected (from this message forward in the
    // conversation). One table since the merge — the `source` ternary that used
    // to pick between `chat_messages` and `messages` is gone, and with it the
    // question of which table the count and the sweep each looked at. `source`
    // survives because callers still report it.
    //
    // Scoped by conversationId ALONE, as the plan's D6 calls for: a
    // conversation id is a cuid2 and already names one thread.
    //
    // SAFE DEFAULT (undo-vs-in-flight-stream UX still needs a product call — see the PR 2
    // board's "Open decision"): a 'streaming' row is excluded from the sweep entirely, not
    // just skipped in the count. Undo must never soft-delete a row a live generation still
    // owns — its execute-end/onFinish upsert doesn't check isActive, so soft-deleting it here
    // would leave a hidden row that silently reappears with real content once the stream
    // finishes. Everything else in range still gets undone; only the live placeholder is left
    // untouched. See Server Stream Durability epic PR 2.
    const affectedMessages = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          gte(messages.createdAt, createdAt),
          eq(messages.isActive, true),
          ne(messages.status, 'streaming')
        )
      );

    const messagesAffected = affectedMessages.length;
    loggers.api.debug('[AiUndo:Preview] Counted affected messages', {
      messagesAffected,
      conversationId,
    });

    // Find the message immediately preceding this one in the same conversation
    // to include any tool calls that happened before this message was created
    const precedingMessage = await db.query.messages.findFirst({
      where: and(
        eq(messages.conversationId, conversationId),
        lt(messages.createdAt, createdAt),
        eq(messages.isActive, true)
      ),
      orderBy: desc(messages.createdAt),
    });

    // Use preceding message's timestamp (if it exists) to catch all activities in this turn
    // If no preceding message, we still start from createdAt but tool calls might be missed
    // in the first turn, but usually there's a user message first.
    const activityStartTime = precedingMessage ? precedingMessage.createdAt : createdAt;
    loggers.api.debug('[AiUndo:Preview] Activity time window resolved', {
      hasPrecedingMessage: !!precedingMessage,
      activityStartTime: activityStartTime.toISOString(),
    });

    // Get activity logs for AI-generated changes in this conversation from this point forward
    loggers.api.debug('[AiUndo:Preview] Querying AI-generated activities', {
      conversationId,
      fromTimestamp: activityStartTime.toISOString(),
    });
    const activities = await withoutShortLivedRoles(await db
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.aiConversationId, conversationId),
          eq(activityLogs.isAiGenerated, true),
          gte(activityLogs.timestamp, activityStartTime)
        )
      )
      .orderBy(desc(activityLogs.timestamp), desc(activityLogs.chainSeq)));

    loggers.api.debug('[AiUndo:Preview] Found AI activities', {
      activitiesCount: activities.length,
    });

    // Check rollback eligibility for each activity
    const activitiesAffected: AiUndoPreview['activitiesAffected'] = [];
    const warnings: string[] = [];
    const fallbackPreview = (reason: string): ActivityActionPreview => ({
      action: 'rollback',
      canExecute: false,
      reason,
      warnings: [],
      hasConflict: false,
      conflictFields: [],
      requiresForce: false,
      isNoOp: false,
      currentValues: null,
      targetValues: null,
      changes: [],
      affectedResources: [],
    });

    // Collect all activity IDs upfront so we can pass them as the undo group context
    // This allows conflict detection to ignore "internal" conflicts from activities
    // that are part of the same undo operation
    const undoGroupActivityIds = activities.map(a => a.id);

    for (const activity of activities) {
      // Activities are already filtered for isAiGenerated=true by the query above,
      // so we use 'ai_tool' context for pages and 'drive' context for drives
      const context: RollbackContext = activity.resourceType === 'drive' ? 'drive' : 'ai_tool';

      loggers.api.debug('[AiUndo:Preview] Checking activity eligibility', {
        activityId: activity.id,
        operation: activity.operation,
        resourceType: activity.resourceType,
        resourceTitle: activity.resourceTitle,
        context,
      });

      // A change the person may not undo keeps its place, so the undo still stops there, but is not described.
      const permission = await checkRollbackAccess(actor, mapActivityRow(activity), context);
      const resourceTitle = permission.canRollback ? activity.resourceTitle : null;

      let preview: ActivityActionPreview;
      try {
        preview = permission.canRollback
          ? await previewRollback(activity.id, actor, context, { undoGroupActivityIds })
          : fallbackPreview(permission.reason ?? 'Preview failed');
        if (!preview) {
          preview = fallbackPreview('Preview failed');
          warnings.push(`Could not preview undo for activity ${activity.id}`);
        }
      } catch (error) {
        preview = fallbackPreview('Preview failed');
        warnings.push(`Failed to preview ${activity.operation} on ${resourceTitle || activity.resourceType}: ${shownRollbackError(error)}`);
      }

      loggers.api.debug('[AiUndo:Preview] Activity eligibility result', {
        activityId: activity.id,
        canExecute: preview.canExecute,
        isNoOp: preview.isNoOp,
        reason: preview.reason,
        warningsCount: preview.warnings.length,
      });

      // Skip no-op activities (e.g., pages already trashed from previous sessions)
      // These are silently filtered out to show accurate count of real changes
      if (preview.isNoOp) {
        loggers.api.debug('[AiUndo:Preview] Skipping no-op activity', {
          activityId: activity.id,
          operation: activity.operation,
          resourceTitle: activity.resourceTitle,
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
        metadata: permission.canRollback ? activity.metadata as Record<string, unknown> | null : null,
        preview,
      });

      // Collect warnings
      if (!preview.canExecute && preview.reason) {
        warnings.push(`Cannot undo ${activity.operation} on ${resourceTitle || activity.resourceType}: ${preview.reason}`);
      } else if (preview.warnings.length > 0) {
        warnings.push(...preview.warnings);
      }
    }

    loggers.api.debug('[AiUndo:Preview] Preview complete', {
      messagesAffected,
      activitiesTotal: activitiesAffected.length,
      activitiesRollbackable: activitiesAffected.filter(a => a.preview.canExecute).length,
      warningsCount: warnings.length,
    });

    return {
      messageId,
      conversationId,
      pageId,
      conversationAccess: message.conversationAccess,
      driveId,
      source,
      createdAt,
      messagesAffected,
      activitiesAffected,
      warnings,
    };
  } catch (error) {
    loggers.api.error('[AiUndoService] Error previewing undo', {
      messageId,
      error: loggedRollbackError(error),
    });
    return null;
  }
}

/**
 * Execute an undo operation
 * @param existingPreview - Optional pre-computed preview to avoid redundant database queries
 */
export async function executeAiUndo(
  messageId: string,
  actor: AccessActor,
  mode: UndoMode,
  existingPreview?: AiUndoPreview,
  options?: { force?: boolean }
): Promise<AiUndoResult> {
  const userId = actor.userId;
  loggers.api.debug('[AiUndo:Execute] Starting execution', {
    messageId,
    userId,
    mode,
    hasExistingPreview: !!existingPreview,
  });

  const force = options?.force ?? false;
  const errors: string[] = [];
  let activitiesRolledBack = 0;
  let messagesDeleted = 0;

  try {
    let message: AiMessage | null;
    try {
      message = await getMessage(messageId);
    } catch (error) {
      loggers.api.error('[AiUndoService] Error fetching message', {
        messageId,
        error: loggedRollbackError(error),
      });
      return {
        success: false,
        messagesDeleted: 0,
        activitiesRolledBack: 0,
        errors: ['Message not found or preview failed'],
      };
    }

    /**
     * Idempotency contract: an inactive message represents an already-achieved
     * end-state. Returning success with zero counts lets callers (route handlers,
     * retries, double-click guards) treat repeated calls as no-ops rather than
     * errors — matching standard HTTP idempotency semantics.
     */
    if (!message) {
      loggers.api.debug('[AiUndo:Execute] Aborting - message not found');
      return {
        success: false,
        messagesDeleted: 0,
        activitiesRolledBack: 0,
        errors: ['Message not found or preview failed'],
      };
    }

    if (!message.isActive) {
      loggers.api.debug('[AiUndo:Execute] Idempotent return - message already inactive', {
        messageId,
      });
      return {
        success: true,
        messagesDeleted: 0,
        activitiesRolledBack: 0,
        errors: [],
      };
    }

    // Use existing preview if provided, otherwise compute it
    const preview = existingPreview ?? await previewAiUndo(messageId, actor);
    if (!preview) {
      loggers.api.debug('[AiUndo:Execute] Aborting - preview not available');
      return {
        success: false,
        messagesDeleted: 0,
        activitiesRolledBack: 0,
        errors: ['Message not found or preview failed'],
      };
    }

    const { conversationId, pageId, driveId, createdAt } = preview;
    const rolledBackActivityIds: string[] = [];

    loggers.api.debug('[AiUndo:Execute] Preview resolved', {
      conversationId,
      messagesAffected: preview.messagesAffected,
      activitiesAffected: preview.activitiesAffected.length,
      source: preview.source,
    });

    // Execute all operations in a single transaction for atomicity
    // All-or-nothing: if any rollback fails, entire transaction is aborted
    loggers.api.debug('[AiUndo:Execute] Starting transaction');

    const deferredTriggers: Array<() => void> = [];
    let bumpedConversation: BumpedConversationRow | null = null;

    await withRollbackSlot(userId, () => db.transaction(async (tx) => {
      // Take the conversation row lock FIRST, before any rollback touches a
      // table. `softDeleteUndoRange` below needs it (it recomputes
      // `lastMessageAt` from the surviving messages and must not race a
      // concurrent send), and every other writer in this codebase — the
      // chat-turn's user-message save, softDeleteConversation, the other two
      // delete paths — locks `conversations` before `messages`.
      //
      // It has to be acquired here rather than inside the repository call: an
      // activity rollback can itself write `messages` (a message activity
      // routes through `pickConversationTable`), so acquiring it further down
      // would put this transaction in messages -> conversations order while
      // everyone else runs conversations -> messages, which is a deadlock
      // waiting for two users to undo and send at the same time.
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for('update');
      // POL-2 (re-verify N6): the org rows of every drive these activities touch are share-locked BEFORE any of
      // them writes, so a re-entering grant's policy check cannot deadlock with a concurrent policy change.
      await lockOrgsOfDrivesForShare(tx, {
        driveIds: preview.activitiesAffected.map((a) => a.driveId),
        pageIds: preview.activitiesAffected.map((a) => a.pageId),
      });

      // If mode includes changes, rollback activities in reverse chronological order
      if (mode === 'messages_and_changes') {
        // Collect all activity IDs for undo group context - allows conflict detection
        // to ignore "internal" conflicts from other activities in the same undo batch
        const undoGroupActivityIds = preview.activitiesAffected.map(a => a.id);

        loggers.api.debug('[AiUndo:Execute] Rolling back activities', {
          activitiesToRollback: preview.activitiesAffected.length,
        });

        for (const activity of preview.activitiesAffected) {
          const activityPreview = activity.preview;
          if (!activityPreview.canExecute) {
            loggers.api.debug('[AiUndo:Execute] Activity not rollbackable - aborting', {
              activityId: activity.id,
              reason: activityPreview.reason,
            });
            const canForceOverride = force && activityPreview.requiresForce;
            if (!canForceOverride) {
              throw new Error(`Cannot undo ${activity.operation} on ${activity.resourceTitle || activity.resourceType}: ${activityPreview.reason}`);
            }
          }

          // Determine context based on resource type
          // Note: All activities here are AI-generated (filtered by query), so we use
          // 'ai_tool' context for pages to match preview logic and permission checks
          let context: RollbackContext = 'ai_tool';
          if (activity.resourceType === 'drive') {
            context = 'drive';
          }

          loggers.api.debug('[AiUndo:Execute] Rolling back activity', {
            activityId: activity.id,
            operation: activity.operation,
            resourceType: activity.resourceType,
            context,
          });

          // Pass transaction to executeRollback for atomicity
          // Any failure aborts entire transaction
          const result = await executeRollback(activity.id, actor, context, { tx, force, undoGroupActivityIds });
          if (!result.success) {
            loggers.api.debug('[AiUndo:Execute] Activity rollback failed - aborting', {
              activityId: activity.id,
              message: result.message,
            });
            throw new Error(`Failed to undo ${activity.operation} on ${activity.resourceTitle || activity.resourceType}: ${result.message}`);
          }

          if (result.deferredWorkflowTrigger) {
            deferredTriggers.push(result.deferredWorkflowTrigger);
          }

          loggers.api.debug('[AiUndo:Execute] Activity rollback succeeded', {
            activityId: activity.id,
          });

          activitiesRolledBack++;
          rolledBackActivityIds.push(activity.id);
        }
      }

      // Only reached if all rollbacks succeed: soft-delete the undone range
      // in the same transaction.
      loggers.api.debug('[AiUndo:Execute] Soft-deleting messages', {
        source: preview.source,
        conversationId,
        fromTimestamp: createdAt.toISOString(),
      });

      // Through the repository choke point, on THIS transaction: the
      // soft-delete and `conversations.rev = rev + 1` are one atomic pair, so
      // a rollback above takes the bump with it and a commit here can never
      // leave the counter behind (spec §3 clause 2).
      //
      // This was a bare `tx.update(messages)` until the rev-bump audit. The
      // bump then arrived later, post-commit, in its own transaction, from a
      // fire-and-forget block in the route — so any hiccup there committed the
      // deletion with an unmoved rev, and every open pane stayed stale with no
      // way to notice (`syncWatchedConversationRevs` compares revs and nothing
      // else). The emission still happens after commit, below; only the
      // counter moved inside.
      bumpedConversation = await messageRepository.softDeleteUndoRange(tx, {
        conversationId,
        fromCreatedAt: createdAt,
      });

      // The summary goes with the undone messages, in the same commit. The conversation row is locked above, so a
      // first summary still being stored waits for this and then loses.
      await dropUndoneFromSummary(
        tx,
        conversationId,
        preview.source === 'global_chat' ? { source: 'global' } : { source: 'page', pageId },
        createdAt,
      );

      loggers.api.debug('[AiUndo:Execute] Transaction committing');
    }));

    // Fire deferred workflow triggers after transaction commit
    for (const trigger of deferredTriggers) {
      trigger();
    }

    // Get count of deleted messages (Drizzle doesn't return count directly, use preview)
    messagesDeleted = preview.messagesAffected;

    loggers.api.debug('[AiUndo:Execute] Transaction committed successfully', {
      messagesDeleted,
      activitiesRolledBack,
    });

    // Log the undo operation
    const actorInfo = await getActorInfo(userId);
    logConversationUndo(userId, conversationId, messageId, actorInfo, {
      mode,
      messagesDeleted,
      activitiesRolledBack,
      rolledBackActivityIds: rolledBackActivityIds.length > 0 ? rolledBackActivityIds : undefined,
      pageId: pageId ?? undefined,
      driveId: driveId ?? undefined,
    });

    loggers.api.info('[AiUndoService] Undo completed', {
      messageId,
      conversationId,
      mode,
      messagesDeleted,
      activitiesRolledBack,
      errorCount: errors.length,
    });

    return {
      success: errors.length === 0,
      messagesDeleted,
      activitiesRolledBack,
      errors,
      bumpedConversation,
    };
  } catch (error) {
    if (isRollbackBusy(error)) throw error;
    loggers.api.error('[AiUndoService] Error executing undo', {
      messageId,
      mode,
      error: loggedRollbackError(error),
    });

    return {
      success: false,
      messagesDeleted: 0,
      activitiesRolledBack: 0,
      errors: [...errors, shownRollbackError(error)],
    };
  }
}
