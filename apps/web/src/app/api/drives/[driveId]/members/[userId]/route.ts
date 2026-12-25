import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log'
import {
  checkDriveAccess,
  getDriveMemberDetails,
  getMemberPermissions,
  updateMemberAccess,
  getDriveRecipientUserIds,
} from '@pagespace/lib/services/drive-member-service';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import {
  revokeAgentMembershipsGrantedBy,
  recapAgentMembershipsGrantedBy,
} from '@pagespace/lib/services/drive-agent-service';
import { createDriveNotification } from '@pagespace/lib/notifications/notifications';
import {
  broadcastDriveMemberEvent,
  broadcastDriveMemberEventToRecipients,
  createDriveMemberEventPayload,
} from '@/lib/websocket';
import { kickForDriveMembershipRevocation } from '@pagespace/lib/permissions/revocation-kick';
import { getActorInfo, logMemberActivity, logPermissionActivity } from '@pagespace/lib/monitoring/activity-logger';
import { trackDriveOperation } from '@pagespace/lib/monitoring/activity-tracker';
import { db } from '@pagespace/db/db'
import { eq, and, inArray } from '@pagespace/db/operators'
import { mcpTokenDrives } from '@pagespace/db/schema/members'
import { mcpTokens } from '@pagespace/db/schema/auth'
import { pages } from '@pagespace/db/schema/core'
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { recheckDriveRooms } from '@pagespace/lib/realtime/recheck-client';
import { waitBriefly } from '@/services/api/wait-briefly';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string; userId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);

    const { driveId, userId } = await context.params;

    // Check if user is owner or admin
    const access = await checkDriveAccess(driveId, actor);

    if (!access.drive) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Only drive owners and admins can manage member settings' }, { status: 403 }));
    }

    // Get member details
    const memberData = await getDriveMemberDetails(driveId, userId);

    if (!memberData) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }

    const member = {
      ...memberData,
      drive: {
        id: driveId,
        name: access.drive.name,
        slug: access.drive.slug,
        ownerId: access.drive.ownerId,
      }
    };

    // Get current permissions for this member
    const permissions = await getMemberPermissions(driveId, userId);

    return NextResponse.json({
      member,
      permissions
    });
  } catch (error) {
    loggers.api.error('Error fetching member details:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch member details' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ driveId: string; userId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const currentUserId = auth.userId;

    const { driveId, userId } = await context.params;

    const body = await request.json();
    const { role, customRoleId, permissions } = body;

    if (!permissions || !Array.isArray(permissions)) {
      return NextResponse.json({ error: 'Invalid permissions data' }, { status: 400 });
    }

    if (role && !['MEMBER', 'ADMIN'].includes(role)) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
    }

    // Check if user is owner or admin
    const access = await checkDriveAccess(driveId, actor);

    if (!access.drive) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Only drive owners and admins can manage member settings' }, { status: 403 }));
    }

    // Verify member exists in drive
    const memberData = await getDriveMemberDetails(driveId, userId);

    if (!memberData) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }

    // Update role, customRoleId and page permissions in one transaction. It returns
    // the pre-update values it read from the row (getDriveMemberDetails hardcodes
    // customRole: null, so it cannot be used to detect a custom-role change).
    // [D-OW-33] while the drive's org is lapsed a change that gives the member
    // more is refused (402 org_lapsed) and nothing is written.
    const { oldRole, oldCustomRoleId, permissionsUpdated } = await updateMemberAccess(driveId, userId, currentUserId, {
      role,
      customRoleId,
      permissions,
    });

    const roleChanged = Boolean(role) && role !== oldRole;
    // `customRoleId` is only meaningful when present in the request body;
    // `updateMemberAccess` coerces falsy values to null when clearing it, so a
    // clear (customRoleId: null over a prior role) is a real change too.
    const customRoleChanged = customRoleId !== undefined && (customRoleId || null) !== oldCustomRoleId;

    // Send notification if role changed (boundary obligation)
    if (roleChanged) {
      await createDriveNotification(
        userId,
        driveId,
        'role_changed',
        role,
        currentUserId
      );

      // Broadcast role change event to the affected user
      await broadcastDriveMemberEvent(
        createDriveMemberEventPayload(driveId, userId, 'member_role_changed', {
          role,
          driveName: access.drive.name
        })
      );

      // Log activity for audit trail (role change is a critical security event)
      const actorInfo = await getActorInfo(currentUserId);
      logMemberActivity(currentUserId, 'member_role_change', {
        driveId,
        driveName: access.drive.name,
        targetUserId: userId,
        targetUserEmail: memberData.user?.email,
        role: role as string,
        previousRole: oldRole as string,
      }, actorInfo);

      auditRequest(request, { eventType: 'authz.role.assigned', userId: currentUserId, resourceType: 'drive', resourceId: driveId, details: { targetUserId: userId, previousRole: oldRole, newRole: role } });
    }

    // Cascade: re-cap the external agents this user granted in the drive to the
    // grant they can make now. Triggered by ANY change to their grant ceiling —
    // a standard-role change OR a custom-role change (tightened or cleared) —
    // since both alter the driveAgentMembers row they could create today. A
    // custom-role downgrade would otherwise leave agents with stale access to
    // pages the user can no longer grant. recapAgentMembershipsGrantedBy never
    // escalates beyond the user's own access.
    if (roleChanged || customRoleChanged) {
      const recappedAgentIds = await recapAgentMembershipsGrantedBy(driveId, userId);
      if (recappedAgentIds.length > 0) {
        auditRequest(request, { eventType: 'authz.role.assigned', userId: currentUserId, resourceType: 'drive', resourceId: driveId, details: { targetUserId: userId, recappedAgentPageIds: recappedAgentIds, newCap: role ?? oldRole, reason: 'member_recap' } });
      }
    }

    if (permissions.length > 0) {
      auditRequest(request, { eventType: 'authz.permission.granted', userId: currentUserId, resourceType: 'drive', resourceId: driveId, details: { targetUserId: userId, permissionsUpdated: permissions.length } });
    }

    // Every save replaces the person's page permissions too, so it can end access without a new role
    await waitBriefly(recheckDriveRooms(driveId));

    return NextResponse.json({
      success: true,
      message: 'Permissions updated successfully',
      permissionsUpdated
    });
  } catch (error) {
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    loggers.api.error('Error updating member permissions:', error as Error);
    return NextResponse.json(
      { error: 'Failed to update member permissions' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/drives/[driveId]/members/[userId]
 * Remove a member from the drive (kick)
 * This also removes all their page permissions within the drive
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ driveId: string; userId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const currentUserId = auth.userId;

    const { driveId, userId: targetUserId } = await context.params;

    // Check if current user is owner or admin
    const access = await checkDriveAccess(driveId, actor);

    if (!access.drive) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actor, driveId, NextResponse.json({ error: 'Only drive owners and admins can remove members' }, { status: 403 }));
    }

    // Cannot remove the drive owner
    if (isDriveLead(targetUserId, access.drive)) {
      return NextResponse.json({ error: 'Cannot remove the drive owner' }, { status: 400 });
    }

    // Cannot remove yourself (use leave drive instead)
    if (targetUserId === currentUserId) {
      return NextResponse.json({ error: 'Cannot remove yourself. Use leave drive instead.' }, { status: 400 });
    }

    // Verify member exists
    const memberData = await getDriveMemberDetails(driveId, targetUserId);
    if (!memberData) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }

    // Get actor info for logging
    const actorInfo = await getActorInfo(currentUserId);

    // Remove member and their permissions in a transaction
    // Fix 12: Log permissions BEFORE deletion for rollback support
    let revokedAgentIds: string[] = [];
    await db.transaction(async (tx) => {
      // Get all pages in this drive
      const drivePages = await tx.select({ id: pages.id, title: pages.title })
        .from(pages)
        .where(eq(pages.driveId, driveId));

      // Delete all pagePermissions for this user on these pages
      if (drivePages.length > 0) {
        const pageIds = drivePages.map(p => p.id);

        // Query existing permissions BEFORE deletion for rollback audit trail
        const existingPermissions = await tx.select({
          pageId: pagePermissions.pageId,
          canView: pagePermissions.canView,
          canEdit: pagePermissions.canEdit,
          canShare: pagePermissions.canShare,
          canDelete: pagePermissions.canDelete,
          grantedBy: pagePermissions.grantedBy,
          note: pagePermissions.note,
          expiresAt: pagePermissions.expiresAt,
        })
          .from(pagePermissions)
          .where(and(
            inArray(pagePermissions.pageId, pageIds),
            eq(pagePermissions.userId, targetUserId)
          ));

        // Log each permission revocation with previousValues (fire-and-forget)
        const pageTitleMap = new Map(drivePages.map(p => [p.id, p.title]));
        for (const perm of existingPermissions) {
          logPermissionActivity(currentUserId, 'permission_revoke', {
            pageId: perm.pageId,
            driveId,
            targetUserId,
            pageTitle: pageTitleMap.get(perm.pageId) ?? undefined,
          }, {
            actorEmail: actorInfo.actorEmail,
            actorDisplayName: actorInfo.actorDisplayName,
            previousValues: {
              canView: perm.canView,
              canEdit: perm.canEdit,
              canShare: perm.canShare,
              canDelete: perm.canDelete,
              grantedBy: perm.grantedBy,
              note: perm.note,
              expiresAt: perm.expiresAt,
            },
            reason: 'member_removal',
          });
        }

        // Delete the permissions
        await tx.delete(pagePermissions)
          .where(and(
            inArray(pagePermissions.pageId, pageIds),
            eq(pagePermissions.userId, targetUserId)
          ));
      }

      // Delete drive membership
      await tx.delete(driveMembers)
        .where(and(
          eq(driveMembers.driveId, driveId),
          eq(driveMembers.userId, targetUserId)
        ));

      // Cascade: revoke the external agent memberships this user granted in the
      // drive. Their access was capped at this user's, so it must not outlive
      // their membership. (Home-drive memberships are preserved.)
      revokedAgentIds = await revokeAgentMembershipsGrantedBy(tx, driveId, targetUserId);

      // Cascade: the removed user's API keys lose this drive too. Inherited
      // rows would deny automatically (dangling-inherit), but explicit-role
      // rows would otherwise retain stale authority — delete both. Keys owned
      // by OTHER users (admin-added foreign apps) are untouched.
      await tx.delete(mcpTokenDrives)
        .where(and(
          eq(mcpTokenDrives.driveId, driveId),
          inArray(
            mcpTokenDrives.tokenId,
            tx.select({ id: mcpTokens.id }).from(mcpTokens).where(eq(mcpTokens.userId, targetUserId)),
          ),
        ));
    });

    trackDriveOperation(currentUserId, 'remove_member', driveId, {
      targetUserId,
      role: memberData.role,
    });

    // Log member removal for audit trail (fire-and-forget)
    // Include full membership data for rollback support
    logMemberActivity(currentUserId, 'member_remove', {
      driveId,
      driveName: access.drive.name,
      targetUserId,
      targetUserEmail: memberData.user?.email,
      role: memberData.role,
      customRoleId: memberData.customRole?.id ?? null,
      invitedBy: memberData.invitedBy,
      invitedAt: memberData.invitedAt,
      acceptedAt: memberData.acceptedAt,
    }, actorInfo);

    auditRequest(request, { eventType: 'authz.permission.revoked', userId: currentUserId, resourceType: 'drive', resourceId: driveId, details: { targetUserId } });

    // Audit the cascaded agent-membership revocations (the user's external
    // agents lost their inherited drive access alongside the user).
    if (revokedAgentIds.length > 0) {
      auditRequest(request, { eventType: 'authz.permission.revoked', userId: currentUserId, resourceType: 'drive', resourceId: driveId, details: { targetUserId, revokedAgentPageIds: revokedAgentIds, reason: 'member_removal' } });
    }

    // Fan out member_removed to owner + remaining accepted members so any admin
    // watching the members page sees the row disappear without a manual refresh.
    // Called after the transaction so the just-removed user is excluded.
    // Best-effort: the membership delete has already committed, so a transient
    // failure here must NOT turn a successful removal into a 500 response.
    try {
      const recipientUserIds = await getDriveRecipientUserIds(driveId);
      await broadcastDriveMemberEventToRecipients(
        createDriveMemberEventPayload(driveId, targetUserId, 'member_removed', {
          driveName: access.drive.name,
        }),
        recipientUserIds
      );
    } catch (broadcastError) {
      loggers.api.error(
        'Failed to broadcast member_removed (post-commit, non-fatal)',
        broadcastError instanceof Error ? broadcastError : new Error(String(broadcastError)),
      );
    }

    // Kick user from real-time rooms immediately (zero-trust revocation): the
    // centralized hook (#2158) kicks the drive-level rooms plus every page
    // room in the drive (page rooms use pageId, not a drive pattern). It is
    // best-effort by design and never throws — same contract as the broadcast
    // above: the membership delete has already committed, so a kick failure
    // must not turn a successful removal into a 500 response.
    await kickForDriveMembershipRevocation({
      userId: targetUserId,
      driveId,
      driveName: access.drive.name,
      reason: 'member_removed',
    });

    // Note: No in-app notification sent for removal - the broadcast event
    // will trigger a page refresh/redirect for the removed user, and the
    // activity log provides an audit trail for compliance

    return NextResponse.json({
      success: true,
      message: 'Member removed successfully',
    });
  } catch (error) {
    loggers.api.error('Error removing member:', error as Error);
    return NextResponse.json(
      { error: 'Failed to remove member' },
      { status: 500 }
    );
  }
}
