import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { authenticateRequestWithOptions, canPrincipalViewPage, isAuthError, type AuthResult } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskIdentifier } from '@/lib/logging/mask';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { getActorInfo, logMessageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { resolveTriggeredBy } from '@/lib/websocket/broadcast-triggered-by';
import {
  messageRepository,
  processMessageContentUpdate,
} from '@/lib/repositories/message-repository';
import { getState, invalidate } from '@/lib/ai/core/compaction/compaction-repository';
import { countRoute } from '@/lib/monitoring/conversation-use';
import { compactionScopeOf } from '@/lib/ai/core/compaction/compaction-scope';
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

/**
 * Where the activity log files the change. A global conversation isn't page-backed: its id belongs to the
 * `conversations` table, so writing it to activity_logs.pageId violates the pages FK. Linkage is carried by
 * aiConversationId + metadata.conversationType. A chat on a page is filed under it, as the page route does,
 * while the person can view that page: a chat outlives its owner's access to the page.
 */
async function activityPlace(auth: AuthResult, pageId: string | null) {
  if (pageId === null) return { pageId, driveId: null, conversationType: 'global' as const };
  if (!(await canPrincipalViewPage(auth, pageId))) return { pageId: null, driveId: null, conversationType: 'ai_chat' as const };
  const page = await db.query.pages.findFirst({ where: eq(pages.id, pageId), columns: { driveId: true } });
  return { pageId, driveId: page?.driveId ?? null, conversationType: 'ai_chat' as const };
}

/**
 * PATCH - Edit message content
 * Updates a conversation message's content and sets editedAt timestamp
 */
async function editMessage(
  request: Request,
  context: { params: Promise<{ id: string; messageId: string }> }
) {
  try {
    // Authenticate
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat_message', resourceId: 'edit', details: { reason: 'auth_failed', method: 'PATCH', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const { id: conversationId, messageId } = await context.params;
    const { content } = await request.json();

    // Validate content
    if (!content || typeof content !== 'string') {
      return NextResponse.json(
        { error: 'Content is required and must be a string' },
        { status: 400 }
      );
    }

    // Verify user owns the conversation
    const conversation = await globalConversationRepository.getConversationById(userId, conversationId);
    if (!conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }

    // Get the message to verify it belongs to this conversation
    const message = await messageRepository.getMessageInConversation(conversationId, messageId);
    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // A 'streaming' row is mid-flight: its content is a placeholder the generation is about
    // to overwrite via the execute-end/onFinish upsert. Editing it now would be silently
    // clobbered the moment that upsert lands. See Server Stream Durability epic PR 2.
    if (message.status === 'streaming') {
      return NextResponse.json(
        { error: 'This message is still generating and cannot be edited yet' },
        { status: 409 }
      );
    }

    // Store original content for activity logging
    const originalContent = message.content;

    // Process content update (preserving structure if needed)
    const updatedContent = processMessageContentUpdate(message.content, content);

    // Update the message content via the repository choke point: one
    // transaction with the rev bump, then the legacy chat:message_edited
    // broadcast + authoritative conversation:message_updated event — both
    // emitted from the repository, not this route (Agent-Session SSoT §3).
    const pageId = conversationPageId(conversation);
    const change = {
      messageId,
      conversationId,
      updatedContent,
      legacyTriggeredBy: await resolveTriggeredBy(userId, request),
    };
    if (pageId === null) await messageRepository.editGlobalMessage({ ...change, ownerUserId: userId });
    else await messageRepository.editPageMessage({ ...change, pageId, alsoGlobalChannelOf: userId });

    // Invalidate compaction when a message in this conversation is edited (stale summary guard).
    // Awaited so the stale summary cannot be read by a concurrent request before we return.
    try {
      const scope = compactionScopeOf(conversation);
      const state = await getState(conversationId, scope);
      // No row: a first compaction may be in flight — write the invalidation
      // tombstone so its pending insert loses. Row present: invalidate only
      // when the touched message is inside the compacted range (later edits
      // leave the still-valid summary in place).
      if (!state || (state.compactedUpToCreatedAt && message.createdAt <= state.compactedUpToCreatedAt)) {
        await invalidate(conversationId, scope);
      }
    } catch (err) {
      loggers.api.error('Failed to invalidate compaction state after global message edit', err as Error);
    }

    // Log activity for audit trail (non-blocking)
    try {
      const actorInfo = await getActorInfo(userId);
      logMessageActivity(userId, 'message_update', {
        id: messageId,
        ...await activityPlace(auth, pageId),
      }, actorInfo, {
        previousContent: originalContent,
        newContent: updatedContent,
        aiConversationId: conversationId,
      });
    } catch (loggingError) {
      loggers.api.error('Failed to log message update activity', loggingError as Error, {
        messageId: maskIdentifier(messageId),
        conversationId: maskIdentifier(conversationId)
      });
    }

    loggers.api.info('Global Assistant message edited successfully', {
      userId: maskIdentifier(userId),
      messageId: maskIdentifier(messageId),
      conversationId: maskIdentifier(conversationId)
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'global_chat_message', resourceId: messageId, details: {
      action: 'edit_message',
      conversationId,
    } });

    return NextResponse.json({
      success: true,
      message: 'Message updated successfully'
    });
  } catch (error) {
    loggers.api.error('Error editing Global Assistant message', error as Error);
    return NextResponse.json(
      { error: 'Failed to edit message' },
      { status: 500 }
    );
  }
}

/**
 * DELETE - Soft delete a message
 * Sets isActive to false to hide the message
 */
async function deleteMessage(
  request: Request,
  context: { params: Promise<{ id: string; messageId: string }> }
) {
  try {
    // Authenticate
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat_message', resourceId: 'delete', details: { reason: 'auth_failed', method: 'DELETE', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const { id: conversationId, messageId } = await context.params;

    // Verify user owns the conversation
    const conversation = await globalConversationRepository.getConversationById(userId, conversationId);
    if (!conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }

    // Get the message to verify it belongs to this conversation
    const message = await messageRepository.getMessageInConversation(conversationId, messageId);
    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // A 'streaming' row is mid-flight: deleting it now would race the execute-end/onFinish
    // upsert, which does not check isActive and would resurrect the row's content into an
    // inactive-but-visible-again state. See Server Stream Durability epic PR 2.
    if (message.status === 'streaming') {
      return NextResponse.json(
        { error: 'This message is still generating and cannot be deleted yet' },
        { status: 409 }
      );
    }

    // Store content for audit trail before deletion
    const deletedContent = message.content;

    // Soft delete via the repository choke point (rev bump + legacy
    // chat:message_deleted + authoritative conversation:message_deleted,
    // with the newest-surviving-message lastMessageAt recompute preserved).
    const pageId = conversationPageId(conversation);
    const change = {
      messageId,
      conversationId,
      legacyTriggeredBy: await resolveTriggeredBy(userId, request),
    };
    if (pageId === null) await messageRepository.softDeleteGlobalMessage({ ...change, ownerUserId: userId });
    else await messageRepository.softDeletePageMessage({ ...change, pageId, alsoGlobalChannelOf: userId });

    // Invalidate compaction when a message in this conversation is deleted (stale summary guard).
    // Awaited so the stale summary cannot be read by a concurrent request before we return.
    try {
      const scope = compactionScopeOf(conversation);
      const state = await getState(conversationId, scope);
      // No row: a first compaction may be in flight — write the invalidation
      // tombstone so its pending insert loses. Row present: invalidate only
      // when the touched message is inside the compacted range (later edits
      // leave the still-valid summary in place).
      if (!state || (state.compactedUpToCreatedAt && message.createdAt <= state.compactedUpToCreatedAt)) {
        await invalidate(conversationId, scope);
      }
    } catch (err) {
      loggers.api.error('Failed to invalidate compaction state after global message delete', err as Error);
    }

    // Log activity for audit trail (non-blocking)
    try {
      const actorInfo = await getActorInfo(userId);
      logMessageActivity(userId, 'message_delete', {
        id: messageId,
        ...await activityPlace(auth, pageId),
      }, actorInfo, {
        previousContent: deletedContent,
        aiConversationId: conversationId,
      });
    } catch (loggingError) {
      loggers.api.error('Failed to log message deletion activity', loggingError as Error, {
        messageId: maskIdentifier(messageId),
        conversationId: maskIdentifier(conversationId)
      });
    }

    loggers.api.info('Global Assistant message deleted successfully', {
      userId: maskIdentifier(userId),
      messageId: maskIdentifier(messageId),
      conversationId: maskIdentifier(conversationId)
    });

    auditRequest(request, { eventType: 'data.delete', userId, resourceType: 'global_chat_message', resourceId: messageId, details: {
      action: 'delete_message',
      conversationId,
    } });

    return NextResponse.json({
      success: true,
      message: 'Message deleted successfully'
    });
  } catch (error) {
    loggers.api.error('Error deleting Global Assistant message', error as Error);
    return NextResponse.json(
      { error: 'Failed to delete message' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string; messageId: string }> }) {
  return countRoute(request, '/api/ai/global/[id]/messages/[messageId]', () => editMessage(request, context));
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string; messageId: string }> }) {
  return countRoute(request, '/api/ai/global/[id]/messages/[messageId]', () => deleteMessage(request, context));
}
