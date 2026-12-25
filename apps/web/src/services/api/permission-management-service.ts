import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { pages } from '@pagespace/db/schema/core'
import { pagePermissions } from '@pagespace/db/schema/members';
import { decryptUserRow } from '@pagespace/lib/auth/user-repository';
import { getUserAccessLevel, isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { grantRuns } from '@pagespace/lib/permissions/page-grant-end';
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { listDriveRoles, getRoleById, updateDriveRole, type UpdateRoleInput } from '@pagespace/lib/services/drive-role-service';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { closingLostPages } from './close-role-access';
import { logRoleUpdated } from './log-role-change';

/**
 * User info for permission display
 */
export interface PermissionUser {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
  /** `agent` marks a self-named AI agent account in the share dialog (Agent Signup Phase 2b). */
  accountType: 'human' | 'agent';
}

/**
 * Permission entry
 */
export interface PermissionEntry {
  id: string;
  userId: string;
  canView: boolean;
  canEdit: boolean;
  canShare: boolean;
  canDelete: boolean;
  grantedBy: string | null;  // Can be null if granter is deleted (onDelete: 'set null')
  grantedAt: Date;
  user: PermissionUser | null;
}

/**
 * Result types for permission operations
 */
export interface GetPermissionsSuccess {
  success: true;
  owner: PermissionUser;
  permissions: PermissionEntry[];
}

export interface GetPermissionsError {
  success: false;
  error: string;
  status: number;
}

export type GetPermissionsResult = GetPermissionsSuccess | GetPermissionsError;

export interface RevokePermissionSuccess {
  success: true;
}

export interface RevokePermissionError {
  success: false;
  error: string;
  status: number;
}

export type RevokePermissionResult = RevokePermissionSuccess | RevokePermissionError;

/**
 * Permission management service - encapsulates all DB operations for page permissions
 * This is the boundary seam that route tests should mock
 */
export const permissionManagementService = {
  /**
   * Check if user can view the permission list for a page
   */
  async canUserViewPermissions(actor: AccessActor, pageId: string): Promise<boolean> {
    const accessLevel = await getUserAccessLevel(actor, pageId);
    return accessLevel?.canShare || false;
  },

  /**
   * Check if user can manage (grant/revoke) permissions for a page
   */
  async canUserManagePermissions(actor: AccessActor, pageId: string): Promise<boolean> {
    const accessLevel = await getUserAccessLevel(actor, pageId);
    if (accessLevel?.canShare) return true;

    // Check if owner or admin
    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      with: { drive: true }
    });

    if (!page?.drive) return false;

    // Owner or ACCEPTED admin — a pending ADMIN invite grants nothing.
    return isDriveOwnerOrAdmin(actor, page.drive.id);
  },

  /**
   * Get all permissions for a page: the grants that still run, denials included
   */
  async getPagePermissions(pageId: string): Promise<GetPermissionsResult> {
    const pageWithDrive = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      with: {
        drive: {
          with: {
            owner: {
              columns: { id: true, name: true, email: true, image: true, accountType: true },
            },
          },
        },
      },
    });

    if (!pageWithDrive) {
      return { success: false, error: 'Page not found', status: 404 };
    }

    const permissions = await db.select({
      id: pagePermissions.id,
      userId: pagePermissions.userId,
      canView: pagePermissions.canView,
      canEdit: pagePermissions.canEdit,
      canShare: pagePermissions.canShare,
      canDelete: pagePermissions.canDelete,
      grantedBy: pagePermissions.grantedBy,
      grantedAt: pagePermissions.grantedAt,
      user: {
        id: users.id,
        name: users.name,
        email: users.email,
        image: users.image,
        accountType: users.accountType,
      }
    })
    .from(pagePermissions)
    .leftJoin(users, eq(pagePermissions.userId, users.id))
    .where(and(eq(pagePermissions.pageId, pageId), grantRuns()));

    return {
      success: true,
      // Decrypt PII at the edge so owner + grantee identities show plaintext.
      owner: (await decryptUserRow(pageWithDrive.drive.owner)) as PermissionUser,
      permissions: await Promise.all(permissions.map(async p => ({
        id: p.id,
        userId: p.userId,
        canView: p.canView,
        canEdit: p.canEdit,
        canShare: p.canShare,
        canDelete: p.canDelete,
        grantedBy: p.grantedBy,
        grantedAt: p.grantedAt,
        user: (await decryptUserRow(p.user)) as PermissionUser | null,
      }))),
    };
  },

  /**
   * Revoke permissions for a user on a page
   */
  async revokePermission(params: {
    pageId: string;
    targetUserId: string;
  }): Promise<RevokePermissionResult> {
    const { pageId, targetUserId } = params;

    await db.delete(pagePermissions)
      .where(and(
        eq(pagePermissions.pageId, pageId),
        eq(pagePermissions.userId, targetUserId)
      ));

    return { success: true };
  },
};

// ============================================================================
// Role permission types
// ============================================================================

export interface RolePermissionFlags {
  canView: boolean;
  canEdit: boolean;
  canShare: boolean;
}

export interface RoleGrant extends RolePermissionFlags {
  roleId: string;
  name: string;
  color: string | null;
}

type RolePermResult = { success: true } | { success: false; error: string; status: number };

// ============================================================================
// Role permission service functions
// ============================================================================

async function changeRole(actor: AccessActor, driveId: string, roleId: string, input: UpdateRoleInput): Promise<void> {
  const log = logRoleUpdated(actor.userId, input, await getActorInfo(actor.userId));
  await closingLostPages(driveId, () => updateDriveRole(driveId, roleId, input, log));
}

export const rolePermissionService = {
  async getPageRoleGrants(pageId: string): Promise<RoleGrant[]> {
    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { driveId: true },
    });
    if (!page) return [];

    const roles = await listDriveRoles(page.driveId);
    return roles
      .filter(role => role.permissions[pageId] != null)
      .map(role => ({
        roleId: role.id,
        name: role.name,
        color: role.color,
        canView: role.permissions[pageId].canView,
        canEdit: role.permissions[pageId].canEdit,
        canShare: role.permissions[pageId].canShare,
      }));
  },

  async setRolePagePermission(
    actor: AccessActor,
    pageId: string,
    roleId: string,
    permissions: RolePermissionFlags,
  ): Promise<RolePermResult> {
    if ((permissions.canEdit || permissions.canShare) && !permissions.canView) {
      return { success: false, error: 'canView must be true when canEdit or canShare is set', status: 400 };
    }

    const canManage = await permissionManagementService.canUserManagePermissions(actor, pageId);
    if (!canManage) return { success: false, error: 'Insufficient permissions', status: 403 };

    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { driveId: true },
    });
    if (!page) return { success: false, error: 'Page not found', status: 404 };

    const role = await getRoleById(page.driveId, roleId);
    if (!role) return { success: false, error: 'Role not found', status: 404 };

    // permissionsPatch merges this single page atomically against whatever
    // permissions map is current at write time — a full `permissions` replace
    // computed from the `role` read above would race a concurrent grant/revoke
    // on a different page and silently drop it.
    await changeRole(actor, page.driveId, roleId, {
      permissionsPatch: {
        [pageId]: {
          canView: permissions.canView,
          canEdit: permissions.canEdit,
          canShare: permissions.canShare,
        },
      },
    });
    return { success: true };
  },

  async removeRolePagePermission(
    actor: AccessActor,
    pageId: string,
    roleId: string,
  ): Promise<RolePermResult> {
    const canManage = await permissionManagementService.canUserManagePermissions(actor, pageId);
    if (!canManage) return { success: false, error: 'Insufficient permissions', status: 403 };

    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { driveId: true },
    });
    if (!page) return { success: false, error: 'Page not found', status: 404 };

    const role = await getRoleById(page.driveId, roleId);
    if (!role) return { success: false, error: 'Role not found', status: 404 };

    // permissionsPatch with a `null` entry prunes just this page atomically —
    // see setRolePagePermission above for why a full `permissions` replace
    // computed from the `role` read would race a concurrent mutation.
    await changeRole(actor, page.driveId, roleId, { permissionsPatch: { [pageId]: null } });
    return { success: true };
  },
};
