import { NextResponse } from 'next/server';
import {
  authenticateRequestWithOptions,
  authenticateWithEnforcedContext,
  isAuthError,
  isEnforcedAuthError,
} from '@/lib/auth';
import { z } from 'zod/v4';
import { createPermissionNotification } from '@pagespace/lib/notifications/notifications';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log'
import { grantPagePermission, revokePagePermission } from '@pagespace/lib/permissions/permission-mutations';
import { permissionManagementService, rolePermissionService } from '@/services/api';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core';
import { broadcastPageEvent, broadcastPageTreeChanged, createPageEventPayload } from '@/lib/websocket';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

export async function GET(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const { pageId } = await params;

  try {
    // Check authorization
    const canView = await permissionManagementService.canUserViewPermissions(actorFromAuth(auth), pageId);
    if (!canView) {
      loggers.api.warn('Unauthorized permission list access attempt', { userId, pageId });
      return NextResponse.json(
        {
          error: 'You need share permission to view the permission list for this page',
          details: 'Only users who can manage permissions can view who has access'
        },
        { status: 403 }
      );
    }

    // Get permissions
    const [result, roles] = await Promise.all([
      permissionManagementService.getPagePermissions(pageId),
      rolePermissionService.getPageRoleGrants(pageId),
    ]);
    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({
      owner: result.owner,
      permissions: result.permissions,
      roles,
    });
  } catch (error) {
    loggers.api.error('Error fetching permissions:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch permissions' },
      { status: 500 }
    );
  }
}

const postSchema = z.object({
  userId: z.string(),
  canView: z.boolean().default(false),
  canEdit: z.boolean().default(false),
  canShare: z.boolean().default(false),
  canDelete: z.boolean().default(false),
});

export async function POST(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  // Authenticate and get EnforcedAuthContext for zero-trust operations
  const auth = await authenticateWithEnforcedContext(req, AUTH_OPTIONS_WRITE);
  if (isEnforcedAuthError(auth)) return auth.error;
  const { ctx } = auth;

  const { pageId } = await params;

  try {
    const body = await req.json();
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues }, { status: 400 });
    }
    const { userId: targetUserId, canView, canEdit, canShare, canDelete } = parsed.data;

    // Zero-trust grant - authorization happens inside the function
    const result = await grantPagePermission(ctx, {
      pageId,
      targetUserId,
      permissions: { canView, canEdit, canShare, canDelete },
    });

    if (!result.ok) {
      // Map error codes to HTTP responses
      switch (result.error.code) {
        case 'VALIDATION_FAILED':
          return NextResponse.json({ error: result.error.issues }, { status: 400 });
        case 'INVALID_PERMISSION_COMBINATION':
          return NextResponse.json({ error: result.error.message }, { status: 400 });
        case 'SELF_PERMISSION_DENIED':
          return NextResponse.json({ error: result.error.reason }, { status: 400 });
        case 'PAGE_NOT_ACCESSIBLE':
          return NextResponse.json({ error: 'You do not have permission to share this page' }, { status: 403 });
        case 'HOME_DRIVE':
          return NextResponse.json({ error: result.error.message }, { status: 403 });
        case 'USER_NOT_FOUND':
          return NextResponse.json({ error: 'Target user not found' }, { status: 404 });
        case 'INSUFFICIENT_PERMISSION':
          return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
        // POL-2: the org's guests policy decided the grant. Off refuses naming the policy; approve queued it and
        // granted nothing (202), so no notification or broadcast follows.
        case 'GUEST_POLICY_OFF':
          return NextResponse.json({ error: result.error.message, code: 'org_policy', policy: 'guests' }, { status: 403 });
        case 'GUEST_APPROVAL_PENDING':
          return NextResponse.json({ kind: 'pending_approval', holdId: result.error.holdId, message: result.error.message }, { status: 202 });
        // [D-OW-33] the drive's org is lapsed: the grant would give someone more.
        case 'ORG_LAPSED':
          return orgLapsedResponse(result.error.message);
        default:
          return NextResponse.json({ error: 'Permission operation failed' }, { status: 500 });
      }
    }

    // Send notification (audit logging already handled by zero-trust function)
    await createPermissionNotification(
      targetUserId,
      pageId,
      result.data.isUpdate ? 'updated' : 'granted',
      { canView, canEdit, canShare, canDelete },
      ctx.userId
    );

    auditRequest(req, { eventType: 'authz.permission.granted', userId: ctx.userId, resourceType: 'page', resourceId: pageId, details: { targetUserId, canView, canEdit } });

    // Fetch permission details for response
    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { driveId: true },
    });

    if (page?.driveId) {
      broadcastPageEvent(
        createPageEventPayload(page.driveId, pageId, 'updated')
      ).catch((err: Error) => {
        loggers.api.error('Failed to broadcast page permission event:', err);
      });
      if (!canView) void broadcastPageTreeChanged(page.driveId, [targetUserId]);
    }

    return NextResponse.json({
      id: result.data.permissionId,
      pageId,
      userId: targetUserId,
      canView,
      canEdit,
      canShare,
      canDelete,
      grantedBy: ctx.userId,
      driveId: page?.driveId,
    }, { status: result.data.isUpdate ? 200 : 201 });
  } catch (error) {
    loggers.api.error('Error creating permission:', error as Error);
    return NextResponse.json({ error: 'Failed to create permission' }, { status: 500 });
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  // Authenticate and get EnforcedAuthContext for zero-trust operations
  const auth = await authenticateWithEnforcedContext(req, AUTH_OPTIONS_WRITE);
  if (isEnforcedAuthError(auth)) return auth.error;
  const { ctx } = auth;

  const { pageId } = await params;

  try {
    const { userId: targetUserId } = await req.json();

    // Zero-trust revoke - authorization happens inside the function
    const result = await revokePagePermission(ctx, {
      pageId,
      targetUserId,
    });

    if (!result.ok) {
      // Map error codes to HTTP responses
      switch (result.error.code) {
        case 'VALIDATION_FAILED':
          return NextResponse.json({ error: result.error.issues }, { status: 400 });
        case 'SELF_PERMISSION_DENIED':
          return NextResponse.json({ error: result.error.reason }, { status: 400 });
        case 'PAGE_NOT_ACCESSIBLE':
          return NextResponse.json({ error: 'You do not have permission to manage this page' }, { status: 403 });
        case 'INSUFFICIENT_PERMISSION':
          return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
        // POL-2: the org's guests policy decided the grant. Off refuses naming the policy; approve queued it and
        // granted nothing (202), so no notification or broadcast follows.
        case 'GUEST_POLICY_OFF':
          return NextResponse.json({ error: result.error.message, code: 'org_policy', policy: 'guests' }, { status: 403 });
        case 'GUEST_APPROVAL_PENDING':
          return NextResponse.json({ kind: 'pending_approval', holdId: result.error.holdId, message: result.error.message }, { status: 202 });
        default:
          return NextResponse.json({ error: 'Permission operation failed' }, { status: 500 });
      }
    }

    // Send notification and kick user only if permission was actually revoked
    // (Audit logging already handled by zero-trust function with previousValues)
    if (result.data.revoked) {
      await createPermissionNotification(
        targetUserId,
        pageId,
        'revoked',
        {},
        ctx.userId
      );

      auditRequest(req, { eventType: 'authz.permission.revoked', userId: ctx.userId, resourceType: 'page', resourceId: pageId, details: { targetUserId } });

      // Kick from real-time rooms: revokePagePermission (#2158) already
      // triggers this itself via kickForPagePermissionRevocation, centralized
      // at the permission-mutation layer so no caller has to remember it.
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error deleting permission:', error as Error);
    return NextResponse.json({ error: 'Failed to delete permission' }, { status: 500 });
  }
}
