/**
 * Drive Member Service - Core business logic for drive member operations
 *
 * This service encapsulates all drive member-related database operations,
 * providing a clean seam for testing route handlers.
 */

import { checkActorDriveAuthentication } from '../permissions/actor-authentication';
import { db } from '@pagespace/db/db';
import { eq, and, inArray, sql, isNotNull } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, userProfiles, driveRoles, pagePermissions } from '@pagespace/db/schema/members';
import { acceptedOrgMemberIds, driveOrgIdOf, isDriveGuest, isStaleOrgRow, type DriveMemberSource } from '../permissions/drive-member-labels';
import { decryptUserRow, decryptUsersByIdOnce } from '../auth/user-repository';
import { loadEffectiveDriveMembership } from '../permissions/org-drive-membership';
import { isDriveLead } from '../permissions/drive-relationship';
import { listDriveAudience } from '../permissions/drive-audience';
import { isGuestRole } from '../permissions/guest-role';
import { guardDriveAccess } from '../permissions/org-lapse-guard';
import { grantHasEnded, grantRuns } from '../permissions/page-grant-end';
import type { AccessActor } from '../permissions/access-actor';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

// ============================================================================
// Types
// ============================================================================

export interface MemberWithDetails {
  id: string;
  userId: string;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  /** How their standing came to be: an invitation, org membership (DRV-5), or the drive's lead. */
  source: DriveMemberSource;
  /** DRV-8: a member of an ORG drive with no accepted role in its org, labeled a guest (UI-5). */
  isGuest: boolean;
  invitedBy: string | null;
  invitedAt: Date | null;
  acceptedAt: Date | null;
  lastAccessedAt: Date | null;
  user: {
    id: string;
    email: string;
    name: string | null;
    /** `agent` marks a self-named AI agent account wherever the name is shown (Phase 2b). */
    accountType: 'human' | 'agent';
  } | null;
  profile: {
    username: string | null;
    displayName: string | null;
    avatarUrl: string | null;
  } | null;
  customRole: {
    id: string;
    name: string;
    color: string | null;
  } | null;
  permissionCounts?: {
    view: number;
    edit: number;
    share: number;
  };
}

export interface DriveAccessResult {
  isOwner: boolean;
  isAdmin: boolean;
  isMember: boolean;
  drive: typeof drives.$inferSelect | null;
}

export interface AddMemberInput {
  userId: string;
  role?: 'ADMIN' | 'MEMBER';
}

export interface MemberPermission {
  pageId: string;
  canView: boolean;
  canEdit: boolean;
  canShare: boolean;
}

// ============================================================================
// Service Functions
// ============================================================================

/**
 * Check if user has access to drive and get their role
 */
export async function checkDriveAccess(
  driveId: string,
  actor: AccessActor
): Promise<DriveAccessResult> {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
  });

  if (!drive) {
    return { isOwner: false, isAdmin: false, isMember: false, drive: null };
  }

  // SEC-2/3: a credential the drive's org refuses holds no role in it, lead or not.
  if (!(await checkActorDriveAuthentication(actor, driveId)).allowed) {
    return { isOwner: false, isAdmin: false, isMember: false, drive };
  }
  const { userId } = actor;

  const isOwner = isDriveLead(userId, drive);

  if (isOwner) {
    return { isOwner: true, isAdmin: true, isMember: true, drive };
  }

  // The shared org-aware membership: accepted rows only, org Owner/Admin power, implicit Open
  // membership, and stale org or former-lead OWNER rows counting for nothing.
  const membership = await loadEffectiveDriveMembership(userId, drive);

  if (!membership) {
    return { isOwner: false, isAdmin: false, isMember: false, drive };
  }

  return {
    isOwner: false,
    isAdmin: membership.role === 'ADMIN',
    isMember: true,
    drive,
  };
}

/**
 * Get all user IDs that are members of a drive: the drive's lead and everyone the org-aware
 * membership admits (listDriveAudience). Pending invitations and stale org rows are no members.
 */
export async function getDriveMemberUserIds(driveId: string): Promise<string[]> {
  return (await listDriveAudience(driveId)).map((m) => m.userId);
}

/**
 * Get all user IDs who should receive broadcast events for a drive: the lead plus every
 * effective member (org Owner/Admins and implicit Open members included, stale org rows and
 * pending invitations excluded).
 */
export async function getDriveRecipientUserIds(driveId: string): Promise<string[]> {
  return (await listDriveAudience(driveId)).map((m) => m.userId);
}

/**
 * Get user IDs of drive members with a specific standard role (the effective role: an org
 * Owner/Admin is ADMIN). OWNER is the drive's lead (drives.ownerId).
 */
export async function getDriveMemberUserIdsByStandardRole(
  driveId: string,
  role: 'OWNER' | 'ADMIN' | 'MEMBER',
): Promise<string[]> {
  return (await listDriveAudience(driveId))
    .filter((m) => (role === 'OWNER' ? m.isOwner : !m.isOwner && m.role === role))
    .map((m) => m.userId);
}

/**
 * Get user IDs of drive members assigned a specific custom role (an implicit Open member holds
 * the drive's default role).
 */
export async function getDriveMemberUserIdsByCustomRole(
  driveId: string,
  customRoleId: string,
): Promise<string[]> {
  return (await listDriveAudience(driveId))
    .filter((m) => !m.isOwner && m.customRoleId === customRoleId)
    .map((m) => m.userId);
}

/**
 * List all members of a drive with their details and permission counts
 */
export async function listDriveMembers(driveId: string): Promise<MemberWithDetails[]> {
  const rows = await db
    .select({
      id: driveMembers.id,
      userId: driveMembers.userId,
      role: driveMembers.role,
      source: driveMembers.source,
      invitedBy: driveMembers.invitedBy,
      invitedAt: driveMembers.invitedAt,
      acceptedAt: driveMembers.acceptedAt,
      lastAccessedAt: driveMembers.lastAccessedAt,
      user: {
        id: users.id,
        email: users.email,
        name: users.name,
        accountType: users.accountType,
      },
      profile: {
        username: userProfiles.username,
        displayName: userProfiles.displayName,
        avatarUrl: userProfiles.avatarUrl,
      },
      customRole: {
        id: driveRoles.id,
        name: driveRoles.name,
        color: driveRoles.color,
      },
    })
    .from(driveMembers)
    .leftJoin(users, eq(driveMembers.userId, users.id))
    .leftJoin(userProfiles, eq(driveMembers.userId, userProfiles.userId))
    .leftJoin(driveRoles, eq(driveMembers.customRoleId, driveRoles.id))
    .where(eq(driveMembers.driveId, driveId));

  // A GUEST is not a member of the drive: it is listed where its page grants
  // are (the page's share dialog), not on the Members page or in member counts.
  const members = rows.filter((m) => !isGuestRole(m.role));

  if (members.length === 0) return [];

  const memberUserIds = members.map((m) => m.userId);
  const idList = sql.join(memberUserIds.map((id) => sql`${id}`), sql`, `);

  const { rows: permCountRows } = await db.execute(sql`
    SELECT pp."userId",
      COUNT(CASE WHEN pp."canView" THEN 1 END) as view_count,
      COUNT(CASE WHEN pp."canEdit" THEN 1 END) as edit_count,
      COUNT(CASE WHEN pp."canShare" THEN 1 END) as share_count
    FROM page_permissions pp
    JOIN pages p ON pp."pageId" = p.id
    WHERE p."driveId" = ${driveId}
      AND pp."userId" IN (${idList})
      AND (pp."expiresAt" IS NULL OR pp."expiresAt" > (now() at time zone 'utc'))
    GROUP BY pp."userId"
  `);

  const permMap = new Map(
    (permCountRows as Array<Record<string, unknown>>).map((row) => [
      row.userId as string,
      {
        view: Number(row.view_count || 0),
        edit: Number(row.edit_count || 0),
        share: Number(row.share_count || 0),
      },
    ])
  );

  // Decrypt each unique joined user once (legacy plaintext passes through),
  // even if the same user is ever joined in on more than one row.
  const decryptedUsersById = await decryptUsersByIdOnce(members.map((member) => member.user));

  // DRV-8: on an org drive, a member with no accepted role in its org is a guest.
  const driveOrgId = await driveOrgIdOf(driveId);
  const orgMemberIds = driveOrgId ? await acceptedOrgMemberIds(driveOrgId, memberUserIds) : new Set<string>();

  // A departed org member's materialized row is stale: not a member, not a guest (DRV-8).
  return members.filter((member) => !isStaleOrgRow({ driveOrgId, isOrgMember: orgMemberIds.has(member.userId), source: member.source })).map((member) => ({
    ...member,
    isGuest: isDriveGuest({ driveOrgId, isOrgMember: orgMemberIds.has(member.userId) }),
    user: member.user ? decryptedUsersById.get(member.user.id) ?? member.user : member.user,
    role: member.role as 'OWNER' | 'ADMIN' | 'MEMBER',
    permissionCounts: permMap.get(member.userId) ?? { view: 0, edit: 0, share: 0 },
  }));
}

/**
 * Build a MemberWithDetails-shaped entry for the drive owner. The owner is
 * never a row in drive_members (ownership lives on drives.ownerId), so
 * listDriveMembers alone omits them — callers that need a complete roster
 * (e.g. the members list API) must prepend this. Returns null only if the
 * drive itself doesn't exist.
 */
export async function getDriveOwnerAsMember(driveId: string): Promise<MemberWithDetails | null> {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      accountType: users.accountType,
      username: userProfiles.username,
      displayName: userProfiles.displayName,
      avatarUrl: userProfiles.avatarUrl,
    })
    .from(drives)
    .innerJoin(users, eq(drives.ownerId, users.id))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(eq(drives.id, driveId))
    .limit(1);

  if (!row) return null;

  return {
    id: `owner-${row.id}`,
    userId: row.id,
    role: 'OWNER',
    source: 'lead',
    isGuest: false,
    invitedBy: null,
    invitedAt: null,
    acceptedAt: null,
    lastAccessedAt: null,
    user: await decryptUserRow({ id: row.id, email: row.email, name: row.name, accountType: row.accountType }),
    profile: { username: row.username, displayName: row.displayName, avatarUrl: row.avatarUrl },
    customRole: null,
    permissionCounts: { view: 0, edit: 0, share: 0 },
  };
}

/**
 * Check if a user is a member of a drive: its lead or an effective member (listDriveAudience).
 */
export async function isMemberOfDrive(driveId: string, userId: string): Promise<boolean> {
  return (await listDriveAudience(driveId)).some((m) => m.userId === userId);
}

/**
 * Get a specific member's details with their permissions
 */
export async function getDriveMemberDetails(
  driveId: string,
  targetUserId: string
): Promise<MemberWithDetails | null> {
  const memberData = await db
    .select({
      id: driveMembers.id,
      userId: driveMembers.userId,
      role: driveMembers.role,
      source: driveMembers.source,
      customRoleId: driveMembers.customRoleId,
      invitedBy: driveMembers.invitedBy,
      invitedAt: driveMembers.invitedAt,
      acceptedAt: driveMembers.acceptedAt,
      lastAccessedAt: driveMembers.lastAccessedAt,
      user: {
        id: users.id,
        email: users.email,
        name: users.name,
        accountType: users.accountType,
      },
      profile: {
        username: userProfiles.username,
        displayName: userProfiles.displayName,
        avatarUrl: userProfiles.avatarUrl,
      },
    })
    .from(driveMembers)
    .leftJoin(users, eq(driveMembers.userId, users.id))
    .leftJoin(userProfiles, eq(driveMembers.userId, userProfiles.userId))
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, targetUserId)))
    .limit(1);

  // A GUEST is not a drive member, so it has no member detail page.
  if (memberData.length === 0 || isGuestRole(memberData[0].role)) {
    return null;
  }

  const driveOrgId = await driveOrgIdOf(driveId);
  const isOrgMember = driveOrgId ? (await acceptedOrgMemberIds(driveOrgId, [targetUserId])).has(targetUserId) : false;
  if (isStaleOrgRow({ driveOrgId, isOrgMember, source: memberData[0].source })) return null;
  return {
    ...memberData[0],
    isGuest: isDriveGuest({ driveOrgId, isOrgMember }),
    // Decrypt the joined user's PII at the edge (legacy plaintext passes through).
    user: await decryptUserRow(memberData[0].user),
    role: memberData[0].role as 'OWNER' | 'ADMIN' | 'MEMBER',
    customRole: null, // Would need to join separately if customRoleId exists
  };
}

/**
 * Get the page permissions a member has in a drive now: one that has ended is not among them
 */
export async function getMemberPermissions(
  driveId: string,
  targetUserId: string
): Promise<MemberPermission[]> {
  const permissions = await db
    .select({
      pageId: pagePermissions.pageId,
      canView: pagePermissions.canView,
      canEdit: pagePermissions.canEdit,
      canShare: pagePermissions.canShare,
    })
    .from(pagePermissions)
    .innerJoin(pages, eq(pagePermissions.pageId, pages.id))
    .where(and(eq(pagePermissions.userId, targetUserId), eq(pages.driveId, driveId), grantRuns()));

  return permissions;
}

/**
 * Update a member's role. Reached through updateMemberAccess, which guards the write ([D-OW-33]).
 */
export async function updateMemberRole(
  driveId: string,
  targetUserId: string,
  role: 'ADMIN' | 'MEMBER',
  customRoleId?: string | null,
  executor: Executor = db,
): Promise<{ oldRole: string; oldCustomRoleId: string | null }> {
  const [existing] = await executor
    .select({ role: driveMembers.role, customRoleId: driveMembers.customRoleId })
    .from(driveMembers)
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, targetUserId)))
    .limit(1);

  const oldRole = existing?.role || 'MEMBER';
  const oldCustomRoleId = existing?.customRoleId ?? null;

  const updateData: { role?: 'OWNER' | 'ADMIN' | 'MEMBER'; customRoleId?: string | null } = {};
  if (role) {
    updateData.role = role;
  }
  if (customRoleId !== undefined) {
    updateData.customRoleId = customRoleId || null;
  }

  if (Object.keys(updateData).length > 0) {
    await executor
      .update(driveMembers)
      .set(updateData)
      .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, targetUserId)));
  }

  return { oldRole, oldCustomRoleId };
}

/** The flags the member settings show for a page. */
type PageFlags = Pick<MemberPermission, 'canView' | 'canEdit' | 'canShare'>;

const sameFlags = (a: PageFlags, b: PageFlags): boolean => a.canView === b.canView && a.canEdit === b.canEdit && a.canShare === b.canShare;

/** A grant that allows nothing: it keeps the person out of the page. */
const isDenial = (grant: PageFlags & { canDelete: boolean }): boolean => !grant.canView && !grant.canEdit && !grant.canShare && !grant.canDelete;

/**
 * Set a member's page permissions in a drive to the pages ticked in `permissions`. Reached through updateMemberAccess.
 *
 * A page that stays ticked keeps its grant: only the three flags change, and its end date, its note and who gave it stay.
 * The right to delete stays too, as long as the page can be viewed. An unticked page loses its grant, unless that grant
 * is a denial, which allows nothing and stays as it is. A newly ticked page gets a fresh grant, also where the one it had
 * was a denial or has ended.
 */
export async function updateMemberPermissions(
  driveId: string,
  targetUserId: string,
  grantedBy: string,
  permissions: MemberPermission[],
  executor: Executor = db,
): Promise<number> {
  const ticked = new Map<string, PageFlags>(permissions
    .map((p) => [p.pageId, { canView: p.canView || false, canEdit: p.canEdit || false, canShare: p.canShare || false }] as const)
    .filter(([, flags]) => flags.canView || flags.canEdit || flags.canShare));

  const tickedPages = ticked.size === 0 ? [] : await executor
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.driveId, driveId), inArray(pages.id, [...ticked.keys()])));

  const held = await executor
    .select({
      id: pagePermissions.id,
      pageId: pagePermissions.pageId,
      canView: pagePermissions.canView,
      canEdit: pagePermissions.canEdit,
      canShare: pagePermissions.canShare,
      canDelete: pagePermissions.canDelete,
      expiresAt: pagePermissions.expiresAt,
    })
    .from(pagePermissions)
    .innerJoin(pages, eq(pagePermissions.pageId, pages.id))
    .where(and(eq(pagePermissions.userId, targetUserId), eq(pages.driveId, driveId)));
  const kept = held.filter((grant) => ticked.has(grant.pageId) && !isDenial(grant) && !grantHasEnded(grant.expiresAt));
  const keptIds = new Set(kept.map(({ id }) => id));
  const keptPages = new Set(kept.map(({ pageId }) => pageId));

  const dropped = held
    .filter((grant) => !keptIds.has(grant.id) && (ticked.has(grant.pageId) || !isDenial(grant)))
    .map(({ id }) => id);
  if (dropped.length > 0) await executor.delete(pagePermissions).where(inArray(pagePermissions.id, dropped));

  // One update for each set of flags, however many pages it is for.
  const changes = new Map<string, { flags: PageFlags; ids: string[] }>();
  for (const grant of kept) {
    const flags = ticked.get(grant.pageId)!;
    if (sameFlags(grant, flags)) continue;
    const key = `${flags.canView}:${flags.canEdit}:${flags.canShare}`;
    const change = changes.get(key) ?? { flags, ids: [] };
    change.ids.push(grant.id);
    changes.set(key, change);
  }
  for (const { flags, ids } of changes.values()) {
    await executor.update(pagePermissions)
      .set(flags.canView ? flags : { ...flags, canDelete: false })
      .where(inArray(pagePermissions.id, ids));
  }

  const fresh = tickedPages
    .filter(({ id }) => !keptPages.has(id))
    .map(({ id }) => ({ pageId: id, userId: targetUserId, ...ticked.get(id)!, grantedBy, grantedAt: new Date() }));
  if (fresh.length > 0) await executor.insert(pagePermissions).values(fresh);

  return tickedPages.length;
}

/**
 * The member settings PATCH: role, custom role and page grants, in ONE transaction. [D-OW-33] while the drive's org
 * is lapsed the change may only restrict: if it gave the member more (a promotion, a wider custom role, a wider page
 * grant), guardDriveAccess throws OrgLapsedError and nothing is written. Demoting and narrowing still apply.
 */
export async function updateMemberAccess(
  driveId: string,
  targetUserId: string,
  grantedBy: string,
  input: { role: 'ADMIN' | 'MEMBER'; customRoleId?: string | null; permissions: MemberPermission[] },
): Promise<{ oldRole: string; oldCustomRoleId: string | null; permissionsUpdated: number }> {
  return guardDriveAccess(db, driveId, { users: [targetUserId], agents: false }, async (tx) => {
    const old = await updateMemberRole(driveId, targetUserId, input.role, input.customRoleId, tx);
    const permissionsUpdated = await updateMemberPermissions(driveId, targetUserId, grantedBy, input.permissions, tx);
    return { ...old, permissionsUpdated };
  });
}
