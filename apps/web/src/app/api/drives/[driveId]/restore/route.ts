import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { drives } from '@pagespace/db/schema/core';
import { passOverRunsMissedInTrash } from '@pagespace/lib/services/trashed-drive-workflows';
import { isHomeDrive, homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { broadcastDriveEvent, createDriveEventPayload } from '@/lib/websocket';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { authenticateRequestWithOptions, isAuthError, isMCPAuthResult, checkMCPDriveScope, isScopedMCPAuth } from '@/lib/auth';
import { getAppDriveMembership } from '@pagespace/lib/permissions/app-permissions';
import { getActorInfo, logDriveActivity } from '@pagespace/lib/monitoring/activity-logger';
import { loadDriveLeadAuthority } from '@pagespace/lib/permissions/drive-relationship-loader';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { bringRestoredDriveSitesBack } from '@/lib/drives/drive-trash-sites';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

export async function POST(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  try {
    const { driveId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      return auth.error;
    }

    // Check MCP token scope before drive access
    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    // Restoring a drive is owner-only for users. An inherited key uses its
    // owner's identity (same rule); an explicit-role key needs the OWNER role —
    // ADMIN is not enough, mirroring the user-side ownership requirement.
    let scopedExplicitRole: 'OWNER' | 'ADMIN' | 'MEMBER' | null | undefined;
    if (isScopedMCPAuth(auth)) {
      const membership = await getAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
      if (!membership) {
        return NextResponse.json({ error: 'Drive not found or access denied' }, { status: 404 });
      }
      scopedExplicitRole = membership.role;
      if (scopedExplicitRole !== null && scopedExplicitRole !== 'OWNER') {
        return NextResponse.json({ error: 'Drive not found or access denied' }, { status: 404 });
      }
    }

    const requireUserOwnership = !isScopedMCPAuth(auth) || scopedExplicitRole === null;
    // Restoring a drive takes lead authority (the lead, or on an org drive an org Owner/Admin,
    // audited), unless an explicit OWNER-role key acts.
    const found = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
    });
    const drive = found && (!requireUserOwnership || (await loadDriveLeadAuthority(actorFromAuth(auth), found, 'restore')).allowed)
      ? found
      : undefined;

    if (!drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found or access denied' }, { status: 404 }));
    }

    if (isHomeDrive(drive)) {
      return NextResponse.json({ error: homeDriveActionError(drive, 'restore') }, { status: 403 });
    }

    if (!drive.isTrashed) {
      return NextResponse.json({ error: 'Drive is not in trash' }, { status: 400 });
    }

    await db.transaction(async (tx) => {
      await passOverRunsMissedInTrash(tx, drive.id);
      await tx
        .update(drives)
        .set({
          isTrashed: false,
          trashedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(drives.id, drive.id));
    });

    // Bring the published site (subdomain and custom domains) back AFTER the flag is clear, so the reconcile sweep
    // cannot re-hold it. Never throws; another hold (a takedown or a suspension) keeps the site offline.
    const sites = await bringRestoredDriveSitesBack(drive.id);

    const recipientUserIds = await getDriveRecipientUserIds(drive.id);
    await broadcastDriveEvent(
      createDriveEventPayload(drive.id, 'updated', {
        name: drive.name,
        slug: drive.slug,
      }),
      recipientUserIds
    );

    // Log activity for audit trail
    const actorInfo = await getActorInfo(auth.userId);
    const isMCP = isMCPAuthResult(auth);
    logDriveActivity(auth.userId, 'restore', {
      id: driveId,
      name: drive.name,
    }, {
      ...actorInfo,
      metadata: isMCP ? { source: 'mcp' } : undefined,
      previousValues: { isTrashed: true },
      newValues: { isTrashed: false, publishedSites: sites.status },
    });

    auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive', resourceId: driveId, details: { operation: 'restore' } });

    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error restoring drive:', error as Error);
    return NextResponse.json({ error: 'Failed to restore drive' }, { status: 500 });
  }
}
