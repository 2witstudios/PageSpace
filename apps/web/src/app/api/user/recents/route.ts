import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { asc, desc, eq } from '@pagespace/db/operators'
import { userPageViews } from '@pagespace/db/schema/page-views';
import { PageType } from '@pagespace/lib/utils/enums';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const };

/** How many views each read after the first takes. */
const READ_ON_SIZE = 200;
/** Where reading on stops, so one request stays bounded for someone who lost a very large drive. */
const MAX_VIEWS_READ = 5000;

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
    const actor = actorFromAuth(auth);
    const recents = new Map<string, RecentPage>();
    // Trashed and lost pages are left out before the limit applies, reading further back until the
    // list is full or there are no more views.
    let size = limit * 2;
    for (let read = 0; recents.size < limit && read < MAX_VIEWS_READ;) {
      const views = await db.query.userPageViews.findMany({
        where: eq(userPageViews.userId, userId),
        orderBy: [desc(userPageViews.viewedAt), asc(userPageViews.pageId)],
        offset: read,
        limit: size,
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
      const listable = views.filter(({ page }) => page && !page.isTrashed && page.drive && !page.drive.isTrashed && toPageType(page.type));
      const permissions = await getBatchPagePermissions(actor, listable.map(({ page }) => page.id));
      for (const { page, viewedAt } of listable) {
        if (recents.size === limit) break;
        // A page opened again between two reads comes back in the second: keep its first place.
        if (recents.has(page.id) || !permissions.get(page.id)?.canView) continue;
        recents.set(page.id, {
          id: page.id,
          title: page.title,
          type: toPageType(page.type)!,
          driveId: page.driveId,
          driveName: page.drive.name,
          viewedAt: viewedAt.toISOString(),
        });
      }

      if (views.length < size) break;
      read += views.length;
      size = READ_ON_SIZE;
    }

    auditRequest(req, { eventType: 'data.read', userId: auth.userId, resourceType: 'recent', resourceId: 'self' });

    return NextResponse.json({ recents: [...recents.values()] });
  } catch (error) {
    loggers.api.error('Error fetching recent pages:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch recent pages' }, { status: 500 });
  }
}
