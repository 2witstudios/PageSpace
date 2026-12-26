import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, canPrincipalEditPage } from '@/lib/auth';
import { checkChatPageScope } from '@/lib/auth/chat-page-scope';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskIdentifier } from '@/lib/logging/mask';
import { getActorInfo, logMessageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { resolveTriggeredBy } from '@/lib/websocket/broadcast-triggered-by';
import {
  messageRepository,
  processMessageContentUpdate,
} from '@/lib/repositories/message-repository';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { conversationAccessRefusal } from '@/lib/auth/conversation-access-gate';
import { conversationRepository } from '@/lib/repositories/conversation-repository';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * PATCH - Edit a page agent conversation message's content
 * Updates the message text and sets editedAt timestamp
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ agentId: string; conversationId: string; messageId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent_message', resourceId: 'edit', details: { reason: 'auth_failed', method: 'PATCH', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const actor = actorFromAuth(auth);
    const userId = auth.userId;

    const { agentId, conversationId, messageId } = await context.params;
    const { content } = await request.json();

    // Validate content
    if (!content || typeof content !== 'string') {
      return NextResponse.json(
        { error: 'Content is required and must be a string' },
        { status: 400 }
      );
    }

    // Check MCP page scope
    const scopeError = await checkChatPageScope(auth, agentId);
    if (scopeError) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'mcp_page_scope_denied', agentId, conversationId, method: 'PATCH' }, riskScore: 0.5 });
      return scopeError;
    }

    // Check if user can edit the page (agent) this message belongs to
    const canEdit = await canPrincipalEditPage(auth, agentId);
    if (!canEdit) {
      loggers.api.warn('Edit agent message permission denied', {
        userId: maskIdentifier(userId),
        messageId: maskIdentifier(messageId),
        agentId: maskIdentifier(agentId),
      });
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'no_edit_permission', agentId, conversationId, method: 'PATCH' }, riskScore: 0.5 });
      return deniedResponse(actor, agentId, NextResponse.json(
        { error: 'You do not have permission to edit messages in this chat' },
        { status: 403 }
      ));
    }

    // Get the message to verify it exists, is active, and belongs to this conversation
    // Reads the UNIFIED `messages` table since the message-table merge (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6); `pageId` is
    // derived from the conversation, so the binding check just below still
    // rejects a message that belongs to another agent — or to the global
    // assistant, whose rows derive `pageId: null` and can never equal agentId.
    const message = await messageRepository.getMessageById(messageId);
    if (!message || !message.isActive) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // Verify message belongs to this agent and conversation
    if (message.pageId !== agentId || message.conversationId !== conversationId) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const refusal = await conversationAccessRefusal(
      auth,
      await conversationRepository.getConversation(conversationId),
      NextResponse.json({ error: 'Message not found' }, { status: 404 }),
    );
    if (refusal) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'conversation_not_accessible', agentId, conversationId, method: 'PATCH' }, riskScore: 0.5 });
      return refusal;
    }

    // A 'streaming' row is mid-flight: the generation is about to overwrite its content, so an edit now would be lost.
    if (message.status === 'streaming') {
      return NextResponse.json(
        { error: 'This message is still generating and cannot be edited yet' },
        { status: 409 }
      );
    }

    // Store original content for activity logging
    const originalContent = message.content;

    // Process content, preserving structured format if present
    const updatedContent = processMessageContentUpdate(message.content, content);

    // Update the message content via the repository choke point: one
    // transaction with the rev bump, then the legacy chat:message_edited
    // broadcast + authoritative conversation:message_updated event — both
    // emitted from the repository, not this route (Agent-Session SSoT §3).
    await messageRepository.editPageMessage({
      messageId,
      pageId: agentId,
      conversationId,
      updatedContent,
      legacyTriggeredBy: await resolveTriggeredBy(userId, request),
    });

    // Log activity for audit trail
    try {
      const actorInfo = await getActorInfo(userId);
      logMessageActivity(userId, 'message_update', {
        id: messageId,
        pageId: agentId,
        driveId: null,
        conversationType: 'ai_chat',
      }, actorInfo, {
        previousContent: originalContent,
        newContent: updatedContent,
        aiConversationId: conversationId,
      });
    } catch (loggingError) {
      loggers.api.error('Failed to log agent message update activity', loggingError as Error, {
        messageId: maskIdentifier(messageId),
        agentId: maskIdentifier(agentId),
      });
    }

    loggers.api.info('Agent message edited successfully', {
      userId: maskIdentifier(userId),
      messageId: maskIdentifier(messageId),
      agentId: maskIdentifier(agentId),
      conversationId: maskIdentifier(conversationId),
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'page_agent_message', resourceId: messageId, details: {
      action: 'edit_message',
      agentId,
      conversationId,
    } });

    return NextResponse.json({
      success: true,
      message: 'Message updated successfully',
    });
  } catch (error) {
    loggers.api.error('Error editing agent message', error as Error);
    return NextResponse.json(
      { error: 'Failed to edit message' },
      { status: 500 }
    );
  }
}

/**
 * DELETE - Soft delete a page agent conversation message
 * Sets isActive to false to hide the message
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ agentId: string; conversationId: string; messageId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent_message', resourceId: 'delete', details: { reason: 'auth_failed', method: 'DELETE', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const actor = actorFromAuth(auth);
    const userId = auth.userId;

    const { agentId, conversationId, messageId } = await context.params;

    // Check MCP page scope
    const scopeError = await checkChatPageScope(auth, agentId);
    if (scopeError) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'mcp_page_scope_denied', agentId, conversationId, method: 'DELETE' }, riskScore: 0.5 });
      return scopeError;
    }

    // Check if user can edit the page (agent) this message belongs to
    const canEdit = await canPrincipalEditPage(auth, agentId);
    if (!canEdit) {
      loggers.api.warn('Delete agent message permission denied', {
        userId: maskIdentifier(userId),
        messageId: maskIdentifier(messageId),
        agentId: maskIdentifier(agentId),
      });
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'no_edit_permission', agentId, conversationId, method: 'DELETE' }, riskScore: 0.5 });
      return deniedResponse(actor, agentId, NextResponse.json(
        { error: 'You do not have permission to delete messages in this chat' },
        { status: 403 }
      ));
    }

    // Get the message to verify it exists, is active, and belongs to this conversation
    // Reads the UNIFIED `messages` table since the message-table merge (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6); `pageId` is
    // derived from the conversation, so the binding check just below still
    // rejects a message that belongs to another agent — or to the global
    // assistant, whose rows derive `pageId: null` and can never equal agentId.
    const message = await messageRepository.getMessageById(messageId);
    if (!message || !message.isActive) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // Verify message belongs to this agent and conversation
    if (message.pageId !== agentId || message.conversationId !== conversationId) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const refusal = await conversationAccessRefusal(
      auth,
      await conversationRepository.getConversation(conversationId),
      NextResponse.json({ error: 'Message not found' }, { status: 404 }),
    );
    if (refusal) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent_message', resourceId: messageId, details: { reason: 'conversation_not_accessible', agentId, conversationId, method: 'DELETE' }, riskScore: 0.5 });
      return refusal;
    }

    // A 'streaming' row is mid-flight: the generation's last write would put the content back.
    if (message.status === 'streaming') {
      return NextResponse.json(
        { error: 'This message is still generating and cannot be deleted yet' },
        { status: 409 }
      );
    }

    // Store content for audit trail before deletion
    const deletedContent = message.content;

    // Soft delete via the repository choke point (rev bump + legacy
    // chat:message_deleted + authoritative conversation:message_deleted).
    await messageRepository.softDeletePageMessage({
      messageId,
      pageId: agentId,
      conversationId,
      legacyTriggeredBy: await resolveTriggeredBy(userId, request),
    });

    // Log activity for audit trail
    try {
      const actorInfo = await getActorInfo(userId);
      logMessageActivity(userId, 'message_delete', {
        id: messageId,
        pageId: agentId,
        driveId: null,
        conversationType: 'ai_chat',
      }, actorInfo, {
        previousContent: deletedContent,
        aiConversationId: conversationId,
      });
    } catch (loggingError) {
      loggers.api.error('Failed to log agent message deletion activity', loggingError as Error, {
        messageId: maskIdentifier(messageId),
        agentId: maskIdentifier(agentId),
      });
    }

    loggers.api.info('Agent message deleted successfully', {
      userId: maskIdentifier(userId),
      messageId: maskIdentifier(messageId),
      agentId: maskIdentifier(agentId),
      conversationId: maskIdentifier(conversationId),
    });

    auditRequest(request, { eventType: 'data.delete', userId, resourceType: 'page_agent_message', resourceId: messageId, details: {
      action: 'delete_message',
      agentId,
      conversationId,
    } });

    return NextResponse.json({
      success: true,
      message: 'Message deleted successfully',
    });
  } catch (error) {
    loggers.api.error('Error deleting agent message', error as Error);
    return NextResponse.json(
      { error: 'Failed to delete message' },
      { status: 500 }
    );
  }
}
