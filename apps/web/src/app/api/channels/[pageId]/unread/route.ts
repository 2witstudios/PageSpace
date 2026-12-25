import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { canPrincipalViewPage } from '@/lib/auth/principal-permissions';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { broadcastInboxEvent } from '@/lib/websocket/socket-utils';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * POST /api/channels/[pageId]/unread - Mark a channel unread for the viewer, from the newest post
 * by someone else. 409 when nobody else has posted, so there is nothing to mark.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ pageId: string }> }
) {
  const { pageId } = await context.params;

  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  try {
    const channel = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { id: true, type: true, driveId: true },
    });
    if (!channel || channel.type !== 'CHANNEL') {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }
    if (!(await canPrincipalViewPage(auth, pageId))) {
      return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
    }

    const unreadCount = await channelMessageRepository.markChannelUnread({ userId, channelId: pageId });
    if (unreadCount === 0) {
      return NextResponse.json({ error: 'There is nothing to mark as unread' }, { status: 409 });
    }

    await broadcastInboxEvent(userId, {
      operation: 'read_status_changed',
      type: 'channel',
      id: pageId,
      driveId: channel.driveId,
      unreadCount,
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'channel', resourceId: pageId, details: { operation: 'mark_unread' } });

    return NextResponse.json({ success: true, unreadCount });
  } catch (error) {
    loggers.api.error('Error marking channel as unread:', error as Error);
    return NextResponse.json({ error: 'Failed to mark channel as unread' }, { status: 500 });
  }
}
