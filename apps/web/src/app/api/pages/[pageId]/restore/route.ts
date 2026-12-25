import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { trackPageOperation } from '@pagespace/lib/monitoring/activity-tracker';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { authenticateRequestWithOptions, isAuthError, isMCPAuthResult, checkMCPPageScope, canPrincipalDeletePage, canPrincipalEditPage, getPrincipalTreePermissions } from '@/lib/auth';
import { serveRestoredNotFoundPages } from '@/lib/canvas/restored-not-found-page';
import { canRestorePage } from './restore-authorization';
import { leftInTrashText, restorePageTree } from '@/services/api/page-restore-tree';
import { createChangeGroupId, inferChangeGroupType } from '@pagespace/lib/monitoring/change-group';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

export async function POST(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  try {
    // Check MCP token scope before page access. Keeps scoped MCP tokens bounded
    // to their drives (returns 403/404). Session auth and unscoped tokens pass.
    const scopeError = await checkMCPPageScope(auth, pageId);
    if (scopeError) return scopeError;

    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      with: {
        drive: {
          columns: { id: true },
        },
      },
    });

    if (!page || !page.isTrashed) {
      return NextResponse.json({ error: 'Page is not in trash' }, { status: 400 });
    }

    // Resource authorization (security finding H1): require the SAME delete/manage
    // permission the sibling trash endpoint enforces. Without this, any
    // authenticated caller could restore any trashed page in any drive (IDOR).
    // The decision itself is the pure `canRestorePage`; this shell only resolves
    // the facts it consumes.
    // `withinTokenScope` is always true here because `checkMCPPageScope` above
    // already returned on an out-of-scope token; we still pass it so the pure
    // decision models the full rule (defense-in-depth) rather than assuming it.
    const canDelete = await canPrincipalDeletePage(auth, pageId);
    if (!canRestorePage({ canDelete, withinTokenScope: scopeError === null })) {
      return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: "You don't have permission to restore this page." }, { status: 403 }));
    }

    const actorInfo = await getActorInfo(auth.userId);
    const changeGroupId = createChangeGroupId();
    const changeGroupType = inferChangeGroupType({ isAiGenerated: false });
    const isMCP = isMCPAuthResult(auth);

    const { restored, leftInTrash } = await restorePageTree({
      pageId,
      treePermissions: (ids) => getPrincipalTreePermissions(auth, ids),
      context: {
        userId: auth.userId,
        actorEmail: actorInfo.actorEmail,
        actorDisplayName: actorInfo.actorDisplayName ?? undefined,
        changeGroupId,
        changeGroupType,
        metadata: isMCP ? { source: 'mcp' } : undefined,
      },
    });

    await serveRestoredNotFoundPages(restored, { actor: actorFromAuth(auth), canEdit: (id) => canPrincipalEditPage(auth, id) });

    if (page.drive?.id) {
      await broadcastPageEvent(
        createPageEventPayload(page.drive.id, pageId, 'restored', {
          title: page.title,
          parentId: page.parentId,
          type: page.type,
        }),
      );
    }

    trackPageOperation(auth.userId, 'restore', pageId, {
      pageTitle: page.title,
      pageType: page.type,
    });

    auditRequest(req, { eventType: 'data.write', userId: auth.userId, resourceType: 'page', resourceId: pageId, details: { operation: 'restore' } });

    return NextResponse.json({ message: `Page restored successfully.${leftInTrashText(leftInTrash)}`, leftInTrash });
  } catch (error) {
    loggers.api.error('Error restoring page:', error as Error);
    return NextResponse.json({ error: 'Failed to restore page' }, { status: 500 });
  }
}
