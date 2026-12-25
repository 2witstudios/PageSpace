import { NextResponse } from 'next/server';
import { getClosedNoticeIds, getUserNotifications, getUnreadNotificationCount } from '@pagespace/lib/notifications/notifications';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authenticateRequestWithOptions, getPrincipalDriveIds, isAuthError } from '@/lib/auth';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';
import { parseBoundedIntParam } from '@/lib/utils/query-params';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }
  const userId = auth.userId;

  try {
    const { searchParams } = new URL(req.url);
    const limit = parseBoundedIntParam(searchParams.get('limit'), {
      defaultValue: 50,
      min: 1,
      max: 100,
    });
    const countOnly = searchParams.get('countOnly') === 'true';

    const closedIds = await getClosedNoticeIds(userId, { unreadOnly: countOnly, readViewable: viewableByPrincipal(auth, { throwOnError: true }) });

    if (countOnly) {
      const count = await getUnreadNotificationCount(userId, closedIds);
      return NextResponse.json({ count });
    }

    const [stored, unreadCount, driveIds] = await Promise.all([
      getUserNotifications(userId, limit, closedIds),
      getUnreadNotificationCount(userId, closedIds),
      getPrincipalDriveIds(auth, { includeUnlisted: true }),
    ]);
    // A notification outlives its reader's access: name only the drives they can open now
    const openDrives = new Set(driveIds);
    const notifications = stored.map((notification) => {
      if (!notification.drive || openDrives.has(notification.drive.id)) return notification;
      const { driveName: _name, driveSlug: _slug, ...metadata } = (notification.metadata ?? {}) as Record<string, unknown>;
      return { ...notification, drive: null, metadata };
    });

    auditRequest(req, { eventType: 'data.read', userId, resourceType: 'notification', resourceId: 'self' });

    return NextResponse.json({
      notifications,
      unreadCount,
    });
  } catch (error) {
    loggers.api.error('Error fetching notifications:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch notifications' },
      { status: 500 }
    );
  }
}
