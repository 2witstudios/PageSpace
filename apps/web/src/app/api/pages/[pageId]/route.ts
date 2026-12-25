import { NextResponse } from 'next/server';
import { z } from "zod/v4";
import { broadcastPageEvent, broadcastPageTreeChanged, createPageEventPayload } from '@/lib/websocket';
import { kickForPagePermissionRevocation } from '@pagespace/lib/permissions/revocation-kick';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { trackPageOperation } from '@pagespace/lib/monitoring/activity-tracker';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope, isMCPAuthResult, canPrincipalSharePage, canPrincipalViewPage, canPrincipalEditPage, canPrincipalDeletePage, getPrincipalBatchPagePermissions } from '@/lib/auth';
import { jsonResponse } from '@pagespace/lib/utils/api-utils';
import { pageService } from '@/services/api';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { findStillPublished, unpublishTrashed } from '@/lib/canvas/find-still-published';
import { stillPublishedField, trashedSiteFields } from '@/lib/canvas/still-published';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

export async function GET(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) {
    return auth.error;
  }

  // Check MCP token scope before page access
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  const userId = auth.userId;

  try {
    // Scoped MCP tokens authorize with their OWN drive-membership role.
    const result = await pageService.getPage(pageId, actorFromAuth(auth), {
      authorizeView: (id) => canPrincipalViewPage(auth, id),
      childPermissions: (ids) => getPrincipalBatchPagePermissions(auth, ids),
    });

    if (!result.success) {
      const refused = NextResponse.json({ error: result.error }, { status: result.status });
      return result.status === 403 ? deniedResponse(actorFromAuth(auth), pageId, refused) : refused;
    }

    auditRequest(req, { eventType: 'data.read', userId, resourceType: 'page', resourceId: pageId, details: { operation: 'read' } });

    return jsonResponse(result.page);
  } catch (error) {
    loggers.api.error('Error fetching page details:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch page details' }, { status: 500 });
  }
}

const patchSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  contentMode: z.enum(['html', 'markdown']).optional(),
  aiProvider: z.string().optional(),
  aiModel: z.string().optional(),
  parentId: z.string().nullable().optional(),
  isPaginated: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  expectedRevision: z.number().int().min(0).optional(),
  expectedContentRevision: z.number().int().min(0).optional(),
  changeGroupId: z.string().optional(), // Groups related edits in activity log
});

export async function PATCH(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }

  // Check MCP token scope before page access
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  const userId = auth.userId;

  try {
    const body = await req.json();
    const safeBody = patchSchema.parse(body);
    const { expectedRevision, expectedContentRevision, changeGroupId, isPrivate: isPrivateUpdate, ...contentUpdates } = safeBody;

    // isPrivate is a visibility-level change — requires share permission, NOT edit permission.
    // Apply it through the service with skipPermissionCheck so users with canShare but not
    // canEdit (e.g. page creator) can still toggle privacy.
    if (isPrivateUpdate !== undefined) {
      const canShare = await canPrincipalSharePage(auth, pageId);
      if (!canShare) {
        return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'Only page owners and drive admins can change page visibility' }, { status: 403 }));
      }
    }

    const isMCP = isMCPAuthResult(auth);
    const mcpMeta = isMCP ? { source: 'mcp' as const } : undefined;
    const context = (changeGroupId || mcpMeta)
      ? { changeGroupId, metadata: mcpMeta }
      : undefined;

    // Capture current isPrivate before the update so we can detect false→true transitions
    let previousIsPrivate: boolean | undefined;
    if (isPrivateUpdate !== undefined) {
      const currentPage = await db.query.pages.findFirst({
        where: eq(pages.id, pageId),
        columns: { isPrivate: true },
      });
      previousIsPrivate = currentPage?.isPrivate;
    }

    // Build the full updates object, applying isPrivate with skipPermissionCheck when present
    const updates = isPrivateUpdate !== undefined
      ? { ...contentUpdates, isPrivate: isPrivateUpdate }
      : contentUpdates;

    const result = await pageService.updatePage(pageId, actorFromAuth(auth), updates, {
      expectedRevision,
      expectedContentRevision,
      context,
      skipPermissionCheck: isPrivateUpdate !== undefined && Object.keys(contentUpdates).length === 0,
      // Scoped MCP tokens authorize with their OWN drive-membership role.
      authorizeEdit: (id) => canPrincipalEditPage(auth, id),
      childPermissions: (ids) => getPrincipalBatchPagePermissions(auth, ids),
    });

    if (!result.success) {
      const refused = NextResponse.json(
        {
          error: result.error,
          currentRevision: result.currentRevision,
          expectedRevision: result.expectedRevision,
          currentContentRevision: result.currentContentRevision,
          expectedContentRevision: result.expectedContentRevision,
        },
        { status: result.status }
      );
      return result.status === 403 ? deniedResponse(actorFromAuth(auth), pageId, refused) : refused;
    }

    // Side effects: broadcast
    const driveId = result.driveId;
    const socketId = req.headers.get('X-Socket-ID') || undefined;

    // Broadcast title update (affects tree structure)
    if (safeBody.title) {
      await broadcastPageEvent(
        createPageEventPayload(driveId, pageId, 'updated', {
          title: safeBody.title,
          parentId: result.page.parentId ?? undefined,
          socketId
        })
      );

    }

    // Broadcast content update (for document synchronization)
    // `!== undefined`, not truthiness: deleting all text saves '' and must still broadcast.
    if (safeBody.content !== undefined) {
      await broadcastPageEvent(
        createPageEventPayload(driveId, pageId, 'content-updated', {
          title: result.page.title ?? undefined,
          parentId: result.page.parentId ?? undefined,
          socketId
        })
      );
    }

    // Instant revocation: kick the drive's members (the org-aware enumeration) whom the canonical
    // viewer check no longer lets see the page now that it is private.
    if (isPrivateUpdate === true && previousIsPrivate === false) {
      const members = await getDriveRecipientUserIds(result.driveId);
      const stillViewing = await getUsersWhoCanViewPage(pageId, members);
      const membersLosingAccess = members.filter((memberId) => !stillViewing.has(memberId));

      await Promise.all(
        membersLosingAccess.map((memberId) =>
          kickForPagePermissionRevocation({ userId: memberId, pageId, reason: 'page_private' })
        )
      );
      await broadcastPageTreeChanged(result.driveId, membersLosingAccess);
    }

    // Broadcast privacy change so connected clients revalidate their tree
    if (isPrivateUpdate !== undefined) {
      await broadcastPageEvent(
        createPageEventPayload(result.driveId, pageId, 'updated', {
          isPrivate: isPrivateUpdate,
          socketId,
        })
      );
    }

    // Track page update
    trackPageOperation(userId, 'update', pageId, {
      updatedFields: result.updatedFields,
      hasContentUpdate: safeBody.content !== undefined,
      hasTitleUpdate: !!safeBody.title
    });

    auditRequest(req, { eventType: 'data.write', userId, resourceType: 'page', resourceId: pageId, details: { operation: 'update' } });

    // A page made private stays published until someone unpublishes it: say so in the answer.
    const stillPublished = isPrivateUpdate === true && previousIsPrivate === false
      ? await findStillPublished([pageId], {
          // This answer carries the page itself; the caller is told even when making it private closed it to them.
          canView: async () => true,
          canEdit: (id) => canPrincipalEditPage(auth, id),
        })
      : [];

    return jsonResponse({ ...result.page, ...stillPublishedField(stillPublished) });
  } catch (error) {
    // [D-OW-33] the page was private and its drive's org is lapsed: making it readable by the drive is refused.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    loggers.api.error('Error updating page:', error as Error);
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.issues }, { status: 400 });
    }
    return NextResponse.json({ error: 'Failed to update page' }, { status: 500 });
  }
}

const deleteSchema = z.object({
  trash_children: z.boolean().optional(),
}).nullable();

export async function DELETE(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }

  // Check MCP token scope before page access
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  const userId = auth.userId;

  try {
    // Safely parse JSON body - handle empty or malformed bodies
    let body: unknown = null;
    try {
      body = await req.json();
    } catch {
      // Empty or invalid JSON body - use null which schema allows
      body = null;
    }
    const parsedBody = deleteSchema.parse(body);
    const trashChildren = parsedBody?.trash_children ?? true;

    const isMCP = isMCPAuthResult(auth);
    const result = await pageService.trashPage(pageId, actorFromAuth(auth), {
      trashChildren,
      metadata: isMCP ? { source: 'mcp' } : undefined,
      // Scoped MCP tokens authorize with their OWN drive-membership role.
      authorizeDelete: (id) => canPrincipalDeletePage(auth, id),
      deletablePages: async (ids) => {
        const permissions = await getPrincipalBatchPagePermissions(auth, ids);
        return new Set(ids.filter((id) => permissions.get(id)?.canDelete));
      },
    });

    if (!result.success) {
      const refused = NextResponse.json({ error: result.error }, { status: result.status });
      return result.status === 403 ? deniedResponse(actorFromAuth(auth), pageId, refused) : refused;
    }

    // Side effects: broadcast
    await broadcastPageEvent(
      createPageEventPayload(result.driveId, pageId, 'trashed', {
        title: result.pageTitle ?? undefined,
        parentId: result.parentId ?? undefined
      })
    );

    // Track page deletion/trash
    trackPageOperation(userId, 'trash', pageId, {
      trashChildren: trashChildren,
      pageTitle: result.pageTitle,
      pageType: result.pageType
    });

    const site = await unpublishTrashed([pageId], {
      below: trashChildren,
      canView: (id) => canPrincipalViewPage(auth, id),
      canEdit: (id) => canPrincipalEditPage(auth, id),
    });

    auditRequest(req, { eventType: 'data.delete', userId, resourceType: 'page', resourceId: pageId, details: { operation: 'trash', unpublished: site.unpublished } });

    return NextResponse.json({ message: 'Page moved to trash successfully.', ...trashedSiteFields(site) });
  } catch (error) {
    loggers.api.error('Error deleting page:', error as Error);
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.issues }, { status: 400 });
    }
    return NextResponse.json({ error: 'Failed to delete page' }, { status: 500 });
  }
}
