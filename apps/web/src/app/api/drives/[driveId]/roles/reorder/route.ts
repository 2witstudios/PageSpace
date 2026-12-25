import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log'
import { checkDriveAccessForRoles, reorderDriveRoles } from '@pagespace/lib/services/drive-role-service';
import { db } from '@pagespace/db/db'
import { eq, asc } from '@pagespace/db/operators'
import { driveRoles } from '@pagespace/db/schema/members';
import { getActorInfo, logRoleActivity } from '@pagespace/lib/monitoring/activity-logger';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { broadcastDriveEvent, createDriveEventPayload } from '@/lib/websocket';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { rollbackBusyResponse } from '@/services/api/rollback-slots';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

// PATCH /api/drives/[driveId]/roles/reorder - Reorder roles
export async function PATCH(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { driveId } = await context.params;

    // Check if user is owner or admin
    const access = await checkDriveAccessForRoles(driveId, actorFromAuth(auth));

    if (!access.drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only owners and admins can reorder roles' }, { status: 403 }));
    }

    const body = await request.json();
    const { roleIds } = body;

    if (!Array.isArray(roleIds)) {
      return NextResponse.json({ error: 'roleIds must be an array' }, { status: 400 });
    }

    // Capture previous order before reordering
    const previousRoles = await db
      .select({ id: driveRoles.id })
      .from(driveRoles)
      .where(eq(driveRoles.driveId, driveId))
      .orderBy(asc(driveRoles.position));
    const previousOrder = previousRoles.map(r => r.id);

    await reorderDriveRoles(driveId, roleIds);

    // Broadcast role change so other admins see it live (best-effort — don't fail the request if it errors)
    try {
      const recipientUserIds = await getDriveRecipientUserIds(driveId);
      await broadcastDriveEvent(createDriveEventPayload(driveId, 'updated', {}), recipientUserIds);
    } catch (broadcastError) {
      console.error('Failed to broadcast role reorder event for drive', driveId, broadcastError);
    }

    // Log activity for audit trail
    const actorInfo = await getActorInfo(userId);
    logRoleActivity(userId, 'role_reorder', {
      driveId,
      driveName: access.drive.name,
      previousOrder,
      newOrder: roleIds,
    }, actorInfo);

    auditRequest(request, { eventType: 'authz.role.assigned', userId, resourceType: 'drive', resourceId: driveId, details: { operation: 'reorder', previousOrder, newOrder: roleIds } });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error reordering roles:', error);
    // [D-OW-33] a reorder that changes which default role members follow, to a wider one, while lapsed.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    const busy = rollbackBusyResponse(error);
    if (busy) return busy;
    if (error instanceof Error && error.message === 'Invalid role IDs') {
      return NextResponse.json({ error: 'Invalid role IDs' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Failed to reorder roles' }, { status: 500 });
  }
}
