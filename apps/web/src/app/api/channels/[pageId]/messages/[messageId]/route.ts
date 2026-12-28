import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope, canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { attachQuotedMessages } from '@pagespace/lib/services/quote-enrichment';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

type RouteParams = { params: Promise<{ pageId: string; messageId: string }> };

/**
 * GET /api/channels/[pageId]/messages/[messageId]
 * One message as the list shows it, for a channel or thread that was told it came back or changed.
 */
export async function GET(req: Request, { params }: RouteParams) {
  const { pageId, messageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;

  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  if (!(await canPrincipalViewPage(auth, pageId))) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need view permission to access this channel' }, { status: 403 }));
  }

  const notFound = () => NextResponse.json({ error: 'Message not found' }, { status: 404 });
  const message = await channelMessageRepository.loadChannelMessageWithRelations(messageId);
  if (!message || message.pageId !== pageId || !message.isActive) return notFound();
  // The replies of a deleted message are not listed either.
  if (message.parentId !== null) {
    const parent = await channelMessageRepository.findChannelMessageInPage({ messageId: message.parentId, pageId });
    if (!parent?.isActive) return notFound();
  }
  const [shown] = await attachQuotedMessages([message], 'channel');

  auditRequest(req, { eventType: 'data.read', userId: auth.userId, resourceType: 'channel_message', resourceId: messageId, details: { pageId } });

  return NextResponse.json(shown);
}

/**
 * PATCH /api/channels/[pageId]/messages/[messageId]
 * Edit a channel message (own messages only, requires edit permission)
 */
export async function PATCH(req: Request, { params }: RouteParams) {
  const { pageId, messageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need edit permission to modify channel messages' }, { status: 403 }));
  }

  const message = await channelMessageRepository.findChannelMessageInPage({ messageId, pageId });

  if (!message) {
    return NextResponse.json({ error: 'Message not found' }, { status: 404 });
  }

  if (message.userId !== userId) {
    return NextResponse.json({ error: 'You can only edit your own messages' }, { status: 403 });
  }

  if (message.aiMeta) {
    return NextResponse.json({ error: 'AI messages cannot be edited' }, { status: 403 });
  }

  const { content } = await req.json() as { content: string };
  if (!content || typeof content !== 'string' || !content.trim()) {
    return NextResponse.json({ error: 'Content is required' }, { status: 400 });
  }

  const editedAt = new Date();
  await channelMessageRepository.updateChannelMessageContent({
    messageId,
    content: content.trim(),
    editedAt,
  });

  auditRequest(req, {
    eventType: 'data.write',
    userId,
    resourceType: 'channel_message',
    resourceId: messageId,
    details: { pageId },
  });

  if (process.env.INTERNAL_REALTIME_URL) {
    try {
      const requestBody = JSON.stringify({
        channelId: pageId,
        event: 'message_edited',
        payload: { messageId, content: content.trim(), editedAt: editedAt.toISOString() },
      });
      await fetch(`${process.env.INTERNAL_REALTIME_URL}/api/broadcast`, {
        method: 'POST',
        headers: createSignedBroadcastHeaders(requestBody),
        body: requestBody,
      });
    } catch (error) {
      loggers.realtime.error('Failed to broadcast message_edited:', error as Error);
    }
  }

  return NextResponse.json({ id: messageId, content: content.trim(), editedAt: editedAt.toISOString() });
}

/**
 * DELETE /api/channels/[pageId]/messages/[messageId]
 * Soft-delete a channel message (own messages only, requires edit permission)
 */
export async function DELETE(req: Request, { params }: RouteParams) {
  const { pageId, messageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need edit permission to modify channel messages' }, { status: 403 }));
  }

  const message = await channelMessageRepository.findChannelMessageInPage({ messageId, pageId });

  if (!message) {
    return NextResponse.json({ error: 'Message not found' }, { status: 404 });
  }

  if (message.userId !== userId) {
    return NextResponse.json({ error: 'You can only delete your own messages' }, { status: 403 });
  }

  // softDeleteChannelMessage is gated on isActive=true, so a concurrent or
  // duplicate DELETE returns 0 affected rows. Surface that as a 404 instead of
  // re-broadcasting message_deleted (and re-auditing) for an already-deleted
  // row.
  const deleted = await channelMessageRepository.softDeleteChannelMessage(messageId);
  if (deleted === 0) {
    return NextResponse.json({ error: 'Message not found' }, { status: 404 });
  }

  auditRequest(req, {
    eventType: 'data.delete',
    userId,
    resourceType: 'channel_message',
    resourceId: messageId,
    details: { pageId },
  });

  if (process.env.INTERNAL_REALTIME_URL) {
    try {
      const requestBody = JSON.stringify({
        channelId: pageId,
        event: 'message_deleted',
        payload: { messageId },
      });
      await fetch(`${process.env.INTERNAL_REALTIME_URL}/api/broadcast`, {
        method: 'POST',
        headers: createSignedBroadcastHeaders(requestBody),
        body: requestBody,
      });
    } catch (error) {
      loggers.realtime.error('Failed to broadcast message_deleted:', error as Error);
    }
  }

  return NextResponse.json({ success: true });
}
