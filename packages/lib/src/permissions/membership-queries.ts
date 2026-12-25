import { db } from '@pagespace/db/db';
import { eq, and, isNotNull, inArray } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { loadEffectiveDriveMembership } from './org-drive-membership';
import { driveRoles, driveMembers } from '@pagespace/db/schema/members';
import { isGuestRole } from './guest-role';
import { applyOpenDriveFloor } from './open-drive-floor';
import type { OpenRoleFloor } from '../organizations/policies-core';

export type CustomRolePerms = Record<string, { canView: boolean; canEdit: boolean; canShare: boolean }>;
export type PagePerm = { canView: boolean; canEdit: boolean; canShare: boolean };

/**
 * Resolves the effective permissions for a pageId against a custom role.
 * Per-page entry wins; driveWidePermissions is the fallback for pages not
 * explicitly listed. Returns null when neither is set.
 *
 * An entry that is not a set of permissions (a stored true or false) gives no access: it does not say
 * which access was meant, and the page was listed, so the fallback is not meant either.
 */
export function resolveCustomRolePermissions(
  role: { permissions: CustomRolePerms; driveWidePermissions: PagePerm | null },
  pageId: string,
): PagePerm | null {
  const perPage = role.permissions[pageId];
  if (perPage !== undefined && perPage !== null && typeof perPage !== 'object') return { canView: false, canEdit: false, canShare: false };
  if (perPage !== undefined) return perPage;
  return role.driveWidePermissions ?? null;
}

export async function fetchDriveIdForPage(targetPageId: string): Promise<{ driveId: string; isPrivate: boolean }> {
  const page = await db
    .select({ driveId: pages.driveId, isPrivate: pages.isPrivate })
    .from(pages)
    .where(eq(pages.id, targetPageId))
    .limit(1);
  // If no page exists, treat targetPageId itself as a drive ID (drive-as-root-node pattern).
  return page.length > 0
    ? { driveId: page[0].driveId, isPrivate: page[0].isPrivate ?? false }
    : { driveId: targetPageId, isPrivate: false };
}

// driveId is required to prevent a custom role from one drive being applied to another.
export async function fetchCustomRolePermissions(
  customRoleId: string,
  driveId: string,
): Promise<{ permissions: CustomRolePerms; driveWidePermissions: PagePerm | null } | null> {
  const result = await db
    .select({ permissions: driveRoles.permissions, driveWidePermissions: driveRoles.driveWidePermissions })
    .from(driveRoles)
    .where(and(eq(driveRoles.id, customRoleId), eq(driveRoles.driveId, driveId)))
    .limit(1);
  if (result.length === 0) return null;
  return {
    permissions: result[0].permissions,
    driveWidePermissions: result[0].driveWidePermissions as PagePerm | null,
  };
}

// Returns the customRoleId assigned to the user in this drive, or null if none / not a member / a guest.
// It is the EFFECTIVE membership's role: an implicit Open member holds the drive's default role, an
// org Owner/Admin none, and a stale org row counts for nothing.
export async function getMemberCustomRoleId(driveId: string, userId: string): Promise<string | null> {
  const [drive] = await db
    .select({ id: drives.id, orgId: drives.orgId, orgVisibility: drives.orgVisibility })
    .from(drives)
    .where(eq(drives.id, driveId))
    .limit(1);
  if (!drive) return null;
  return (await loadEffectiveDriveMembership(userId, drive))?.customRoleId ?? null;
}

// True when the user's ACCEPTED drive_members row in this drive is a GUEST row (a redeemed page
// share link). The membership resolvers read that row as no membership (driveMembershipRole); a
// caller that also admits page collaborators reads it here to tell a guest apart from them.
export async function holdsAcceptedGuestRow(driveId: string, userId: string): Promise<boolean> {
  const result = await db
    .select({ role: driveMembers.role })
    .from(driveMembers)
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId), isNotNull(driveMembers.acceptedAt)))
    .limit(1);
  return result.length > 0 && isGuestRole(result[0].role);
}

// Who added this person to the drive: null unless they accepted an invitation to be a MEMBER of it. A guest
// (only shared a page) and a row made from an org's membership were not added by anyone. `invitedBy` is null
// when that person's account is gone. It names the inviter and grants nothing.
export async function acceptedInvitationTo(driveId: string, userId: string): Promise<{ invitedBy: string | null } | null> {
  const [row] = await db
    .select({ role: driveMembers.role, source: driveMembers.source, invitedBy: driveMembers.invitedBy })
    .from(driveMembers)
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId), isNotNull(driveMembers.acceptedAt)))
    .limit(1);
  if (!row || row.source !== 'invite' || isGuestRole(row.role)) return null;
  return { invitedBy: row.invitedBy };
}

// Returns true only when the custom role exists and belongs to the specified drive.
export async function customRoleBelongsToDrive(customRoleId: string, driveId: string): Promise<boolean> {
  const result = await db
    .select({ id: driveRoles.id })
    .from(driveRoles)
    .where(and(eq(driveRoles.id, customRoleId), eq(driveRoles.driveId, driveId)))
    .limit(1);
  return result.length > 0;
}

export interface DriveWideEditEntry {
  driveId: string;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  customRoleId?: string | null;
  /**
   * POL-6: the effective membership's `openDriveFloor` (an implicit Open-drive member's org floor), or null for
   * anything else (an owner, an explicit token role, a personal drive). Required so no caller drops it silently.
   */
  openDriveFloor: OpenRoleFloor | null;
}

/**
 * The single drive-wide canEdit rule (#2627).
 *
 * OWNER, ADMIN and a plain MEMBER (no custom role) can edit drive-wide — and
 * therefore create root-level pages, which the API authorizes as edit on the
 * drive-as-root. A custom role bounds a MEMBER to what the role's
 * driveWidePermissions explicitly grant; an unresolvable role or a null
 * driveWidePermissions fails closed. This mirrors getUserDrivePermissions and
 * the token resolvers (getAppAccessLevel / getScopedAccessLevel) so the drives
 * DTO flag, the session check and the token checks can never disagree.
 *
 * Callers pass ONE entry per drive the user actually owns or holds a
 * membership in. Page-collaborator-only drives are NOT memberships and must
 * not be passed — they fail closed at the call site.
 *
 * A custom role only counts for the drive it belongs to — the same binding
 * fetchCustomRolePermissions enforces — so a membership pointing at another
 * drive's role fails closed.
 *
 * Batched: one query regardless of how many custom roles are involved.
 */
export async function resolveDriveWideCanEdit(
  entries: DriveWideEditEntry[],
): Promise<Map<string, boolean>> {
  const customRoleIds = [
    ...new Set(entries.filter((entry) => entry.customRoleId).map((entry) => entry.customRoleId as string)),
  ];

  const roles = new Map<string, { driveId: string; driveWidePermissions: PagePerm | null }>();
  if (customRoleIds.length > 0) {
    const rows = await db
      .select({ id: driveRoles.id, driveId: driveRoles.driveId, driveWidePermissions: driveRoles.driveWidePermissions })
      .from(driveRoles)
      .where(inArray(driveRoles.id, customRoleIds))
      .limit(customRoleIds.length);
    for (const row of rows) {
      roles.set(row.id, {
        driveId: row.driveId,
        driveWidePermissions: (row.driveWidePermissions as PagePerm | null) ?? null,
      });
    }
  }

  const result = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry.role === 'OWNER' || entry.role === 'ADMIN' || !entry.customRoleId) {
      result.set(entry.driveId, true);
      continue;
    }
    // Fail closed: an unresolvable custom role, a role bound to another
    // drive, or a role without explicit drive-wide edit grants nothing at the
    // drive root.
    const role = roles.get(entry.customRoleId);
    const canEdit = role?.driveId === entry.driveId && role.driveWidePermissions?.canEdit === true;
    // POL-6: an implicit Open-drive member edits drive-wide when the org's floor is edit.
    result.set(
      entry.driveId,
      applyOpenDriveFloor({ canView: true, canEdit, canShare: false, canDelete: false }, entry.openDriveFloor, { isPrivate: false })?.canEdit === true,
    );
  }
  return result;
}
