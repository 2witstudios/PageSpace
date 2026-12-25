import { NextResponse } from 'next/server';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { dmMessageRepository } from '@pagespace/lib/services/dm-message-repository';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { broadcastInboxEvent } from '@/lib/websocket/socket-utils';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * POST /api/messages/[conversationId]/unread - Mark a DM conversation unread for the viewer, from
 * the other person's newest message. 409 when they have sent none, so there is nothing to mark.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ conversationId: string }> }
) {
  const { conversationId } = await context.params;

  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  try {
    const conversation = await dmMessageRepository.findConversationForParticipant(conversationId, userId);
    if (!conversation) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const otherUserId = conversation.participant1Id === userId
      ? conversation.participant2Id
      : conversation.participant1Id;
    const unreadCount = await dmMessageRepository.markLatestMessageUnread({ conversationId, otherUserId });
    if (unreadCount === 0) {
      return NextResponse.json({ error: 'There is nothing to mark as unread' }, { status: 409 });
    }

    await broadcastInboxEvent(userId, {
      operation: 'read_status_changed',
      type: 'dm',
      id: conversationId,
      unreadCount,
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'message', resourceId: conversationId, details: { operation: 'mark_unread' } });

    return NextResponse.json({ success: true, unreadCount });
  } catch (error) {
    loggers.api.error('Error marking conversation as unread:', error as Error);
    return NextResponse.json({ error: 'Failed to mark conversation as unread' }, { status: 500 });
  }
}
