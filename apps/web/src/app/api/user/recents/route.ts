import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { eq, desc } from '@pagespace/db/operators'
import { userPageViews } from '@pagespace/db/schema/page-views';
import { PageType } from '@pagespace/lib/utils/enums';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const };

export type RecentPage = {
  id: string;
  title: string;
  type: PageType;
  driveId: string;
  driveName: string;
  viewedAt: string;
};

function toPageType(type: string): PageType | null {
  switch (type) {
    case 'FOLDER':
      return PageType.FOLDER;
    case 'DOCUMENT':
      return PageType.DOCUMENT;
    case 'CHANNEL':
      return PageType.CHANNEL;
    case 'AI_CHAT':
      return PageType.AI_CHAT;
    case 'CANVAS':
      return PageType.CANVAS;
    case 'FILE':
      return PageType.FILE;
    case 'SHEET':
      return PageType.SHEET;
    case 'TASK_LIST':
      return PageType.TASK_LIST;
    case 'CODE':
      return PageType.CODE;
    default:
      return null;
  }
}

export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  auditRequest(req, { eventType: 'data.read', userId, resourceType: 'recents', resourceId: 'self' });

  const { searchParams } = new URL(req.url);
  const limitParam = searchParams.get('limit');
  const parsedLimit = Number.parseInt(limitParam ?? '8', 10);
  const safeLimit = Number.isNaN(parsedLimit) ? 8 : parsedLimit;
  const limit = Math.min(Math.max(safeLimit, 1), 50);

  try {
    const recentViews = await db.query.userPageViews.findMany({
      where: eq(userPageViews.userId, userId),
      orderBy: [desc(userPageViews.viewedAt)],
      limit: limit * 2, // Fetch extra in case some pages are trashed or no longer the viewer's to see
      with: {
        page: {
          columns: {
            id: true,
            title: true,
            type: true,
            driveId: true,
            isTrashed: true,
          },
          with: {
            drive: {
              columns: {
                id: true,
                name: true,
                isTrashed: true,
              },
            },
          },
        },
      },
    });

    // Having opened a page once is not access to it now.
    const permissions = await getBatchPagePermissions(actorFromAuth(auth), recentViews.map(view => view.pageId));

    // Filter out trashed pages and drives and lost pages, then limit
    const recents: RecentPage[] = recentViews
      .filter(view => {
        if (!view.page) return false;
        if (view.page.isTrashed) return false;
        if (!view.page.drive) return false;
        if (view.page.drive.isTrashed) return false;
        if (!toPageType(view.page.type)) return false;
        if (!permissions.get(view.page.id)?.canView) return false;
        return true;
      })
      .slice(0, limit)
      .map(view => ({
        id: view.page!.id,
        title: view.page!.title,
        type: toPageType(view.page!.type)!,
        driveId: view.page!.driveId,
        driveName: view.page!.drive!.name,
        viewedAt: view.viewedAt.toISOString(),
      }));

    auditRequest(req, { eventType: 'data.read', userId: auth.userId, resourceType: 'recent', resourceId: 'self' });

    return NextResponse.json({ recents });
  } catch (error) {
    loggers.api.error('Error fetching recent pages:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch recent pages' }, { status: 500 });
  }
}
