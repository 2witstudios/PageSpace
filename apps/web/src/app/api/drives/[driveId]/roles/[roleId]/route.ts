import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log'
import { checkDriveAccessForRoles, getRoleById, roleNotFoundMessage, updateDriveRole, deleteDriveRole, validateRolePermissions, validateRolePermissionsPatch, OpenRoleFloorError, RoleInUseError, type DriveRole } from '@pagespace/lib/services/drive-role-service';
import { ROLE_IN_USE_CODE } from '@pagespace/lib/permissions/role-holders-core';
import { getActorInfo, logRoleActivity } from '@pagespace/lib/monitoring/activity-logger';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { broadcastDriveEvent, createDriveEventPayload } from '@/lib/websocket';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { closingLostPages } from '@/services/api/close-role-access';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

// GET /api/drives/[driveId]/roles/[roleId] - Get a specific role
export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string; roleId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;

    const { driveId, roleId } = await context.params;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    // Check if user has access to this drive
    const access = await checkDriveAccessForRoles(driveId, actorFromAuth(auth));

    if (!access.drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isMember) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Not a member of this drive' }, { status: 403 }));
    }

    const role = await getRoleById(driveId, roleId);

    if (!role) {
      // `roleNotFoundMessage`, not a bare 'Role not found' — here and in PATCH
      // and DELETE below: asking for a SYSTEM role name (member/admin/owner)
      // can only ever miss whichever verb it arrives at, and the caller needs
      // to be told where those live instead of being left at a dead end.
      return NextResponse.json({ error: roleNotFoundMessage(roleId) }, { status: 404 });
    }

    return NextResponse.json({ role });
  } catch (error) {
    console.error('Error fetching role:', error);
    return NextResponse.json({ error: 'Failed to fetch role' }, { status: 500 });
  }
}

// PATCH /api/drives/[driveId]/roles/[roleId] - Update a role
export async function PATCH(
  request: Request,
  context: { params: Promise<{ driveId: string; roleId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { driveId, roleId } = await context.params;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    // Check if user is owner or admin
    const access = await checkDriveAccessForRoles(driveId, actorFromAuth(auth));

    if (!access.drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only owners and admins can update roles' }, { status: 403 }));
    }

    // Check role exists
    const existingRole = await getRoleById(driveId, roleId);

    if (!existingRole) {
      return NextResponse.json({ error: roleNotFoundMessage(roleId) }, { status: 404 });
    }

    const body = await request.json();
    const { name, description, color, isDefault, permissions, permissionsPatch, driveWidePermissions } = body;

    // Validate name length if provided
    if (name !== undefined) {
      const trimmedName = name.trim();
      if (trimmedName.length === 0 || trimmedName.length > 50) {
        return NextResponse.json({ error: 'Role name must be between 1 and 50 characters' }, { status: 400 });
      }
    }

    if (permissions !== undefined && permissionsPatch !== undefined) {
      return NextResponse.json({ error: 'Cannot specify both permissions and permissionsPatch' }, { status: 400 });
    }

    // Validate permissions structure if provided
    if (permissions !== undefined && !validateRolePermissions(permissions)) {
      return NextResponse.json({ error: 'Invalid permissions structure' }, { status: 400 });
    }

    // permissionsPatch is a read-merge-write per-page patch: unlike `permissions`
    // (a full-map replace), pages not named in the patch are left untouched — a
    // single-page PATCH can never wipe another page's grant. `null` prunes a
    // page's override rather than persisting an explicit all-false entry.
    if (permissionsPatch !== undefined && !validateRolePermissionsPatch(permissionsPatch)) {
      return NextResponse.json({ error: 'Invalid permissionsPatch structure' }, { status: 400 });
    }

    const accessMayChange = [permissions, permissionsPatch, driveWidePermissions, isDefault].some((value) => value !== undefined);

    // Forward permissionsPatch to the service untouched: updateDriveRole
    // merges it against the role row it locks inside its transaction. Merging
    // here against the unlocked `existingRole` read above would reintroduce
    // the read-modify-write race the patch input exists to prevent.
    const update = () => updateDriveRole(driveId, roleId, {
      name,
      description,
      color,
      isDefault,
      permissions,
      ...(permissionsPatch !== undefined && { permissionsPatch }),
      ...(driveWidePermissions !== undefined && { driveWidePermissions }),
    });
    const { role: updatedRole, previousRole, replacedDefaultRoleId } = await (accessMayChange ? closingLostPages(driveId, update) : update());

    // Broadcast role change so other admins see it live (best-effort — don't fail the request if it errors)
    try {
      const recipientUserIds = await getDriveRecipientUserIds(driveId);
      await broadcastDriveEvent(createDriveEventPayload(driveId, 'updated', {}), recipientUserIds);
    } catch (broadcastError) {
      console.error('Failed to broadcast role update event for drive', driveId, broadcastError);
    }

    // Log activity for audit trail
    const actorInfo = await getActorInfo(userId);
    const pickSet = (role: DriveRole) => ({
      ...(name !== undefined && { name: role.name }),
      ...(description !== undefined && { description: role.description }),
      ...(color !== undefined && { color: role.color }),
      ...(isDefault !== undefined && { isDefault: role.isDefault }),
    });
    logRoleActivity(userId, 'update', {
      roleId,
      roleName: updatedRole.name,
      driveId,
      replacedDefaultRoleId,
      // Only what this change set: undoing it writes these back
      fields: pickSet(updatedRole),
      previousFields: pickSet(previousRole),
      ...((permissions !== undefined || permissionsPatch !== undefined) && {
        permissions: updatedRole.permissions,
        previousPermissions: previousRole.permissions,
      }),
      ...(driveWidePermissions !== undefined && {
        driveWidePermissions: driveWidePermissions ?? null,
        previousDriveWidePermissions: previousRole.driveWidePermissions ?? null,
      }),
    }, actorInfo);

    auditRequest(request, { eventType: 'authz.role.assigned', userId, resourceType: 'drive', resourceId: driveId, details: { roleId, operation: 'update' } });

    return NextResponse.json({ role: updatedRole });
  } catch (error) {
    console.error('Error updating role:', error);
    // [D-OW-33] the write would give a role's holders more while the drive's org is lapsed.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    if (error instanceof OpenRoleFloorError) {
      return NextResponse.json({ error: error.message, code: error.code, policy: error.policy }, { status: error.status });
    }
    if (error instanceof Error && error.message.includes('unique')) {
      return NextResponse.json({ error: 'A role with this name already exists' }, { status: 409 });
    }
    return NextResponse.json({ error: 'Failed to update role' }, { status: 500 });
  }
}

// DELETE /api/drives/[driveId]/roles/[roleId] - Delete a role. One in use is refused (409, with who holds it) unless
// ?confirmed=true: its holders become normal members.
export async function DELETE(
  request: Request,
  context: { params: Promise<{ driveId: string; roleId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { driveId, roleId } = await context.params;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    // Check if user is owner or admin
    const access = await checkDriveAccessForRoles(driveId, actorFromAuth(auth));

    if (!access.drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only owners and admins can delete roles' }, { status: 403 }));
    }

    // Check role exists
    const existingRole = await getRoleById(driveId, roleId);

    if (!existingRole) {
      return NextResponse.json({ error: roleNotFoundMessage(roleId) }, { status: 404 });
    }

    const confirmed = new URL(request.url).searchParams.get('confirmed') === 'true';
    const deletedRole = await closingLostPages(driveId, () => deleteDriveRole(driveId, roleId, { confirmed }));

    // Broadcast role change so other admins see it live (best-effort — don't fail the request if it errors)
    try {
      const recipientUserIdsForDelete = await getDriveRecipientUserIds(driveId);
      await broadcastDriveEvent(createDriveEventPayload(driveId, 'updated', {}), recipientUserIdsForDelete);
    } catch (broadcastError) {
      console.error('Failed to broadcast role delete event for drive', driveId, broadcastError);
    }

    // Log activity for audit trail
    const actorInfo = await getActorInfo(userId);
    logRoleActivity(userId, 'delete', {
      roleId,
      roleName: deletedRole.name,
      driveId,
      previousFields: {
        name: deletedRole.name,
        description: deletedRole.description,
        color: deletedRole.color,
        isDefault: deletedRole.isDefault,
        position: deletedRole.position,
      },
      previousPermissions: deletedRole.permissions,
      previousDriveWidePermissions: deletedRole.driveWidePermissions ?? null,
    }, actorInfo);

    auditRequest(request, { eventType: 'authz.role.removed', userId, resourceType: 'drive', resourceId: driveId, details: { roleId } });

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof RoleInUseError) {
      return NextResponse.json({ error: error.message, code: ROLE_IN_USE_CODE, holders: error.holders }, { status: 409 });
    }
    // Someone else deleted it first
    if (error instanceof Error && error.message === 'Role not found') {
      return NextResponse.json({ error: 'Role not found' }, { status: 404 });
    }
    console.error('Error deleting role:', error);
    // [D-OW-33] the write would give a role's holders more while the drive's org is lapsed.
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    if (error instanceof OpenRoleFloorError) {
      return NextResponse.json({ error: error.message, code: error.code, policy: error.policy }, { status: error.status });
    }
    return NextResponse.json({ error: 'Failed to delete role' }, { status: 500 });
  }
}
