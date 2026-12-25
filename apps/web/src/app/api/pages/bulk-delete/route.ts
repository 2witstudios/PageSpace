import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import {
  findProtectedMemoryPages,
  MEMORY_PAGE_DELETE_ERROR,
} from '@pagespace/lib/memory/memory-pages';
import { db } from '@pagespace/db/db'
import { and, eq, inArray } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core';
import { authenticateRequestWithOptions, isAuthError, getAllowedDriveIds, isMCPAuthResult, canPrincipalDeletePage, canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth';
import { getActorInfo, logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { createChangeGroupId } from '@pagespace/lib/monitoring/change-group';
import { syncTaskItemOnMove } from '@/services/api/task-sync-service';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { findStillPublished } from '@/lib/canvas/find-still-published';
import { stillPublishedField } from '@/lib/canvas/still-published';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

const requestSchema = z.object({
  pageIds: z.array(z.string()).min(1, 'At least one page ID is required'),
  trashChildren: z.boolean().default(true),
});

export async function DELETE(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }
  const userId = auth.userId;

  try {
    const body = await request.json();

    const parseResult = requestSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        { error: parseResult.error.issues.map(i => i.message).join('. ') },
        { status: 400 }
      );
    }

    const { pageIds, trashChildren } = parseResult.data;

    // Fetch source pages
    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const sourcePages = await db.query.pages.findMany({
      where: inArray(pages.id, pageIds),
    });

    if (sourcePages.length !== pageIds.length) {
      return NextResponse.json({ error: 'Some pages not found' }, { status: 404 });
    }

    // Check MCP token scope for all source pages
    const allowedDriveIds = getAllowedDriveIds(auth);
    if (allowedDriveIds.length > 0) {
      const allowedSet = new Set(allowedDriveIds);
      for (const page of sourcePages) {
        if (!allowedSet.has(page.driveId)) {
          return NextResponse.json(
            { error: 'This token does not have access to one or more pages' },
            { status: 403 }
          );
        }
      }
    }

    // Verify delete permissions for all pages
    for (const page of sourcePages) {
      const canDelete = await canPrincipalDeletePage(auth, page.id);
      if (!canDelete) {
        return deniedResponse(actorFromAuth(auth), page.id, NextResponse.json(
          { error: `You do not have permission to delete page: ${page.title}` },
          { status: 403 }
        ));
      }
    }

    // Refuse the whole batch if it contains a memory page, rather than deleting
    // the rest around it: a partial success here is how someone loses their
    // profile without noticing which item did it.
    const protectedIds = await findProtectedMemoryPages(sourcePages.map((p) => p.id));
    if (protectedIds.size > 0) {
      return NextResponse.json({ error: MEMORY_PAGE_DELETE_ERROR }, { status: 403 });
    }

    // Track affected drives for broadcast events
    const affectedDriveIds = new Set<string>();

    // Trash pages in transaction
    await db.transaction(async (tx) => {
      const now = new Date();

      for (const page of sourcePages) {
        affectedDriveIds.add(page.driveId);

        // Trash the page
        await tx.update(pages)
          .set({
            isTrashed: true,
            trashedAt: now,
            updatedAt: now,
          })
          .where(eq(pages.id, page.id));

        // Recursively trash children if requested
        if (trashChildren) {
          await trashChildrenRecursively(tx, page.id, now);
        } else {
          // Move children up to the deleted page's parent. Sync task_items per child so
          // a TASK_LIST leaving a deleted TASK_LIST loses its row (or gains one if the
          // new grandparent is also a TASK_LIST).
          const children = await tx
            .select({ id: pages.id, type: pages.type })
            .from(pages)
            .where(and(eq(pages.parentId, page.id), eq(pages.isTrashed, false)));

          await tx.update(pages)
            .set({
              parentId: page.parentId,
              updatedAt: now,
            })
            .where(eq(pages.parentId, page.id));

          for (const child of children) {
            await syncTaskItemOnMove(tx, {
              movedPageId: child.id,
              movedPageType: child.type,
              oldParentId: page.id,
              newParentId: page.parentId,
              userId,
            });
          }
        }
      }
    });

    // Log activity for each trashed page
    const actorInfo = await getActorInfo(userId);
    const isMCP = isMCPAuthResult(auth);
    const changeGroupId = createChangeGroupId();
    for (const page of sourcePages) {
      logPageActivity(userId, 'trash', {
        id: page.id,
        title: page.title ?? undefined,
        driveId: page.driveId,
      }, {
        ...actorInfo,
        changeGroupId,
        changeGroupType: 'user',
        updatedFields: ['isTrashed', 'trashedAt'],
        previousValues: { isTrashed: false },
        newValues: { isTrashed: true },
        metadata: {
          bulkOperation: 'delete',
          trashChildren,
          totalPages: pageIds.length,
          ...(isMCP && { source: 'mcp' }),
        },
      });
    }

    // Broadcast events
    for (const driveId of affectedDriveIds) {
      await broadcastPageEvent(
        createPageEventPayload(driveId, '', 'trashed')
      );
    }

    auditRequest(request, { eventType: 'data.delete', userId, resourceType: 'page', resourceId: 'bulk', details: { count: pageIds.length } });

    const stillPublished = await findStillPublished(pageIds, {
      trashedBelow: trashChildren,
      canView: (id) => canPrincipalViewPage(auth, id),
      canEdit: (id) => canPrincipalEditPage(auth, id),
    });

    return NextResponse.json({
      success: true,
      trashedCount: pageIds.length,
      ...stillPublishedField(stillPublished),
    });
  } catch (error) {
    loggers.api.error('Error bulk deleting pages:', error as Error);
    return NextResponse.json(
      { error: 'Failed to delete pages' },
      { status: 500 }
    );
  }
}

async function trashChildrenRecursively(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  parentId: string,
  trashedAt: Date
): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const children = await tx.query.pages.findMany({
    where: eq(pages.parentId, parentId),
  });

  for (const child of children) {
    await tx.update(pages)
      .set({
        isTrashed: true,
        trashedAt: trashedAt,
        updatedAt: trashedAt,
      })
      .where(eq(pages.id, child.id));

    await trashChildrenRecursively(tx, child.id, trashedAt);
  }
}
