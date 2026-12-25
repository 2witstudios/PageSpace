import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { z } from 'zod/v4';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { permissionManagementService, rolePermissionService } from '@/services/api';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { rollbackBusyResponse } from '@/services/api/rollback-slots';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

export async function GET(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;

  const { pageId } = await params;

  try {
    const canView = await permissionManagementService.canUserViewPermissions(actorFromAuth(auth), pageId);
    if (!canView) {
      return NextResponse.json(
        { error: 'You need share permission to view role access for this page' },
        { status: 403 }
      );
    }

    const roles = await rolePermissionService.getPageRoleGrants(pageId);
    return NextResponse.json({ roles });
  } catch (error) {
    loggers.api.error('Error fetching role permissions:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch role permissions' }, { status: 500 });
  }
}

const putSchema = z.object({
  roleId: z.string(),
  canView: z.boolean().default(true),
  canEdit: z.boolean().default(false),
  canShare: z.boolean().default(false),
});

export async function PUT(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;

  const { pageId } = await params;

  try {
    const body = await req.json();
    const parsed = putSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues }, { status: 400 });
    }
    const { roleId, canView, canEdit, canShare } = parsed.data;

    const result = await rolePermissionService.setRolePagePermission(
      actorFromAuth(auth),
      pageId,
      roleId,
      { canView, canEdit, canShare },
    );

    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    auditRequest(req, {
      eventType: 'authz.permission.granted',
      userId: auth.userId,
      resourceType: 'page',
      resourceId: pageId,
      details: { roleId, canView, canEdit, canShare },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    // [D-OW-33] widening a role its holders use, while the drive's org is lapsed.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    const busy = rollbackBusyResponse(error);
    if (busy) return busy;
    loggers.api.error('Error setting role permission:', error as Error);
    return NextResponse.json({ error: 'Failed to set role permission' }, { status: 500 });
  }
}

const deleteSchema = z.object({
  roleId: z.string(),
});

export async function DELETE(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;

  const { pageId } = await params;

  try {
    const body = await req.json();
    const parsed = deleteSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues }, { status: 400 });
    }

    const result = await rolePermissionService.removeRolePagePermission(
      actorFromAuth(auth),
      pageId,
      parsed.data.roleId,
    );

    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    auditRequest(req, {
      eventType: 'authz.permission.revoked',
      userId: auth.userId,
      resourceType: 'page',
      resourceId: pageId,
      details: { roleId: parsed.data.roleId },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    // [D-OW-33] without its entry the page would open to the role's holders, while the drive's org is lapsed.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    const busy = rollbackBusyResponse(error);
    if (busy) return busy;
    loggers.api.error('Error removing role permission:', error as Error);
    return NextResponse.json({ error: 'Failed to remove role permission' }, { status: 500 });
  }
}
