import { canPrincipalDeletePage, getPrincipalTreePermissions } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getActorInfo, logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { reapOrphanedFiles } from '@/lib/storage/reap-orphaned-files';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { IMAGO_CHATS_DELETE_ERROR, IMAGO_PAGE_DELETE_ERROR, findBuiltinImagoPages, findImagoPagesToKeep } from '@pagespace/lib/agents/imago-page-care';
import { MEMORY_PAGE_DELETE_ERROR, isProtectedMemoryPage } from '@pagespace/lib/memory/memory-pages';
import { createChangeGroupId } from '@pagespace/lib/monitoring/change-group';
import { regeneratePublishedSiteFiles } from '@/lib/canvas/publish-page';
import { removePublishedFiles } from '@/lib/canvas/remove-published-files';
import { PermanentDeleteForbiddenError, StillPublishedError, approvePermanentDelete, erasePageTree, keptPagesText } from '@/services/api/page-permanent-delete';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

export async function DELETE(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const canDelete = await canPrincipalDeletePage(auth, pageId);
  if (!canDelete) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: "You don't have permission to delete this page." }, { status: 403 }));
  }

  try {
    const page = await db.query.pages.findFirst({ where: eq(pages.id, pageId) });
    if (!page || !page.isTrashed) {
      return NextResponse.json({ error: 'Page is not in trash' }, { status: 400 });
    }
    if (await isProtectedMemoryPage(pageId)) {
      return NextResponse.json({ error: MEMORY_PAGE_DELETE_ERROR }, { status: 403 });
    }
    if ((await findImagoPagesToKeep([pageId])).size > 0) {
      const isCurrent = (await findBuiltinImagoPages([pageId])).size > 0;
      return NextResponse.json({ error: isCurrent ? IMAGO_PAGE_DELETE_ERROR : IMAGO_CHATS_DELETE_ERROR }, { status: 403 });
    }

    // Capture page info before deletion for audit trail
    const pageTitle = page.title;
    const driveId = page.driveId;

    const approval = await approvePermanentDelete(pageId, (ids) => getPrincipalTreePermissions(auth, ids));
    const actorInfo = await getActorInfo(userId);

    // The public files of exactly the pages that go, and only once they may: the rows that say where they are go along.
    const removal = await removePublishedFiles([...approval.erase]);
    let erased: Awaited<ReturnType<typeof erasePageTree>>;
    try {
      if (removal.failedPageIds.length > 0) throw new StillPublishedError();
      erased = await db.transaction((tx) => erasePageTree(tx, approval, {
        userId,
        actorEmail: actorInfo.actorEmail,
        actorDisplayName: actorInfo.actorDisplayName ?? undefined,
        changeGroupId: createChangeGroupId(),
        changeGroupType: 'user',
      }));
    } finally {
      // The sitemap and 404 page follow whatever was taken down, also when the delete stopped here. Never throws.
      for (const siteDriveId of removal.driveIds) await regeneratePublishedSiteFiles(siteDriveId);
    }
    const { kept, triggers, fileIds } = erased;
    for (const trigger of triggers) trigger();
    for (const moved of kept) {
      await broadcastPageEvent(createPageEventPayload(moved.driveId, moved.id, 'moved', { title: moved.title, parentId: moved.parentId }));
    }

    // Deleting the page rows cascades away their file_pages links, so any file
    // backing only these pages is now orphaned. Reap just those files inline so
    // the user's storage cap frees immediately rather than waiting for the weekly
    // cron — scoped by fileIds so a backlog of unrelated orphans can't
    // make this request block. Best-effort: never fail the delete if reaping
    // hiccups, and skip the scan entirely when the erased pages had no files.
    if (fileIds.length > 0) {
      try {
        const reaped = await reapOrphanedFiles(db, { fileIds });
        if (reaped.dbRecordsDeleted > 0) {
          loggers.api.info(`Permanent delete reaped ${reaped.dbRecordsDeleted} orphaned file(s)`, { pageId });
        }
      } catch (error) {
        loggers.api.warn('Inline orphan reap after permanent delete failed; weekly cron will retry', { pageId, error: error as Error });
      }
    }

    // Log permanent deletion for compliance (fire-and-forget)
    logPageActivity(userId, 'delete', {
      id: pageId,
      title: pageTitle,
      driveId,
    }, actorInfo);

    auditRequest(req, { eventType: 'data.delete', userId, resourceType: 'page', resourceId: pageId, details: { driveId, source: 'trash' } });

    return NextResponse.json({ message: `Page permanently deleted.${keptPagesText(kept.length)}`, kept: kept.length });
  } catch (error) {
    if (error instanceof PermanentDeleteForbiddenError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof StillPublishedError) return NextResponse.json({ error: error.message }, { status: 503 });
    loggers.api.error('Error permanently deleting page:', error as Error);
    return NextResponse.json({ error: 'Failed to permanently delete page' }, { status: 500 });
  }
}