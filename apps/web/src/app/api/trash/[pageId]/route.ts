import { canPrincipalDeletePage } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, inArray, sql } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getActorInfo, logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { reapOrphanedFiles } from '@/lib/storage/reap-orphaned-files';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { createChangeGroupId } from '@pagespace/lib/monitoring/change-group';
import { PermanentDeleteForbiddenError, approvePermanentDelete, erasePageTree, keptPagesText } from '@/services/api/page-permanent-delete';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

// Collect the file IDs these pages reference — via file_pages links or via a page's filePath matching a file's
// storagePath — BEFORE the page rows (and their cascading file_pages links) are deleted. Reaping is then scoped to
// just these files instead of sweeping the whole files table inside the request.
async function collectFileIds(pageIds: string[]): Promise<string[]> {
  const result = await db.execute(sql`
    WITH erased AS (
      SELECT id, "filePath" FROM pages WHERE ${inArray(pages.id, pageIds)}
    )
    SELECT DISTINCT f.id
    FROM files f
    WHERE f.id IN (SELECT fp."fileId" FROM file_pages fp JOIN erased e ON fp."pageId" = e.id)
       OR f."storagePath" IN (SELECT "filePath" FROM erased WHERE "filePath" IS NOT NULL)
  `);
  return (result.rows as Array<{ id: string }>).map(row => row.id);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const canDelete = await canPrincipalDeletePage(auth, pageId);
  if (!canDelete) {
    return deniedResponse(actorFromAuth(auth), pageId, new NextResponse("Forbidden", { status: 403 }));
  }

  try {
    const page = await db.query.pages.findFirst({ where: eq(pages.id, pageId) });
    if (!page || !page.isTrashed) {
      return NextResponse.json({ error: 'Page is not in trash' }, { status: 400 });
    }

    // Capture page info before deletion for audit trail
    const pageTitle = page.title;
    const driveId = page.driveId;

    const approval = await approvePermanentDelete(pageId, (id) => canPrincipalDeletePage(auth, id));
    const actorInfo = await getActorInfo(userId);

    // Snapshot the files these pages reference BEFORE deleting — afterwards the
    // cascaded file_pages links are gone and the set can't be recovered.
    const candidateFileIds = await collectFileIds([...approval.erase]);

    const { kept, triggers } = await db.transaction((tx) => erasePageTree(tx, approval, {
      userId,
      actorEmail: actorInfo.actorEmail,
      actorDisplayName: actorInfo.actorDisplayName ?? undefined,
      changeGroupId: createChangeGroupId(),
      changeGroupType: 'user',
    }));
    for (const trigger of triggers) trigger();
    for (const moved of kept) {
      await broadcastPageEvent(createPageEventPayload(moved.driveId, moved.id, 'moved', { title: moved.title, parentId: null }));
    }

    // Deleting the page rows cascades away their file_pages links, so any file
    // backing only these pages is now orphaned. Reap just those files inline so
    // the user's storage cap frees immediately rather than waiting for the weekly
    // cron — scoped by candidateFileIds so a backlog of unrelated orphans can't
    // make this request block. Best-effort: never fail the delete if reaping
    // hiccups, and skip the scan entirely when the subtree had no files.
    if (candidateFileIds.length > 0) {
      try {
        const reaped = await reapOrphanedFiles(db, { fileIds: candidateFileIds });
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
    loggers.api.error('Error permanently deleting page:', error as Error);
    return NextResponse.json({ error: 'Failed to permanently delete page' }, { status: 500 });
  }
}