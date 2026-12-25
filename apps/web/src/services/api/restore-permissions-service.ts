import { randomUUID } from 'node:crypto';
import { eq, and, inArray, isNull, notInArray, sql } from '@pagespace/db/operators';
import { driveAgentMembers, driveMembers, driveRoles, mcpTokenDrives, pagePermissions } from '@pagespace/db/schema/members';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { driveShareLinks } from '@pagespace/db/schema/share-links';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { personAccessWidens, type DriveMemberRoleName, type RoleGrant } from '@pagespace/lib/organizations/loosening-core';
import { pagesOpenToMembers } from '@pagespace/lib/permissions/org-lapse-guard';
import { listPeopleWithRoles } from '@pagespace/lib/permissions/role-holders';
import { revokeAgentMembershipsGrantedBy } from '@pagespace/lib/services/drive-agent-service';
import { clearDefaultRole } from '@pagespace/lib/services/drive-role-service';

type BackupPerm = {
  pageId: string;
  userId: string;
  canView: boolean;
  canEdit: boolean;
  canShare: boolean;
  canDelete: boolean;
  [key: string]: unknown;
};

type CurrentPerm = { pageId: string; userId: string };
type BackupMember = { userId: string; [key: string]: unknown };
type CurrentMember = { userId: string };
type BackupRole = { roleId: string; [key: string]: unknown };
type CurrentRole = { roleId: string };

export function planPermissionRestoreOps(
  backupPerms: BackupPerm[],
  currentPerms: CurrentPerm[],
  affectedPageIds: string[],
): { toDelete: { pageId: string; userId: string }[]; toInsert: BackupPerm[] } {
  const affectedSet = new Set(affectedPageIds);

  const toDelete = currentPerms.filter(p => affectedSet.has(p.pageId)).map(p => ({
    pageId: p.pageId,
    userId: p.userId,
  }));

  const toInsert = backupPerms.filter(p => affectedSet.has(p.pageId));

  return { toDelete, toInsert };
}

export function planMemberRestoreOps(
  backupMembers: BackupMember[],
  currentMembers: CurrentMember[],
): { toDelete: string[]; toInsert: BackupMember[] } {
  return {
    toDelete: currentMembers.map(m => m.userId),
    toInsert: backupMembers,
  };
}

/**
 * A role that is in both keeps its row, so everyone who holds it keeps it: agents, API keys, invites and share links
 * are not in a backup and could not be given their role again.
 */
export function planRoleRestoreOps(
  backupRoles: BackupRole[],
  currentRoles: CurrentRole[],
): { toDelete: string[]; toUpdate: BackupRole[]; toInsert: BackupRole[] } {
  const inBackup = new Set(backupRoles.map(r => r.roleId));
  const current = new Set(currentRoles.map(r => r.roleId));
  return {
    toDelete: [...current].filter(id => !inBackup.has(id)),
    toUpdate: backupRoles.filter(r => current.has(r.roleId)),
    toInsert: backupRoles.filter(r => !current.has(r.roleId)),
  };
}

type PermOps = ReturnType<typeof planPermissionRestoreOps>;
type MemberOps = ReturnType<typeof planMemberRestoreOps>;
type RoleOps = ReturnType<typeof planRoleRestoreOps>;

type Tx = Parameters<typeof revokeAgentMembershipsGrantedBy>[0];

type DbLike = {
  delete: (table: unknown) => { where: (cond: unknown) => Promise<unknown> };
  insert: (table: unknown) => { values: (values: unknown) => Promise<unknown> };
  select: () => { from: (table: unknown) => { where: (cond: unknown) => Promise<{ id: string }[]> } };
};

/**
 * POL-2 for a restore (independent review of #2762, P1-3): may this person's restored access go back in? Asked once
 * per person with everything the backup would give them on the drive. `admit` writes it; `refused` (the org has
 * guests off) skips it and reports it; `held` (approve) queued it for an Owner or Admin and writes nothing.
 */
export type RestoreAdmission = (input: {
  userId: string;
  member: Record<string, unknown> | null;
  grants: BackupPerm[];
}) => Promise<'admit' | 'refused' | 'held'>;

export const admitEveryone: RestoreAdmission = async () => 'admit';

/**
 * Close what holds a role that is about to be removed. Without its role each would count as a plain member, who can
 * view every page that isn't private. Only a MEMBER is narrowed by a custom role: an admin, and a key that acts with
 * its owner's access, stay as they are. The people read at the start of the restore are gone by now (see
 * gainingWithoutTheirRole for who comes back); whoever was given the role since then goes here, and is
 * returned. Never the owner, whom no role narrows.
 */
async function closeHoldersOf(tx: Tx, driveId: string, roleIds: string[]): Promise<string[]> {
  const late = await tx.delete(driveMembers)
    .where(and(
      eq(driveMembers.driveId, driveId), eq(driveMembers.role, 'MEMBER'), inArray(driveMembers.customRoleId, roleIds),
      notInArray(driveMembers.userId, tx.select({ id: drives.ownerId }).from(drives).where(eq(drives.id, driveId))),
    ))
    .returning({ userId: driveMembers.userId });
  await tx.delete(driveAgentMembers)
    .where(and(eq(driveAgentMembers.driveId, driveId), eq(driveAgentMembers.role, 'MEMBER'), inArray(driveAgentMembers.customRoleId, roleIds)));
  await tx.delete(mcpTokenDrives)
    .where(and(eq(mcpTokenDrives.driveId, driveId), eq(mcpTokenDrives.role, 'MEMBER'), inArray(mcpTokenDrives.customRoleId, roleIds)));
  await tx.delete(pendingInvites)
    .where(and(eq(pendingInvites.driveId, driveId), eq(pendingInvites.role, 'MEMBER'), inArray(pendingInvites.customRoleId, roleIds), isNull(pendingInvites.consumedAt)));
  await tx.update(driveShareLinks).set({ isActive: false })
    .where(and(eq(driveShareLinks.driveId, driveId), eq(driveShareLinks.role, 'MEMBER'), inArray(driveShareLinks.customRoleId, roleIds), eq(driveShareLinks.isActive, true)));
  return late.map(({ userId }) => userId);
}

/** The people who hold a role that is being removed, and whom their membership in the backup would give more than it. */
async function gainingWithoutTheirRole(tx: Tx, driveId: string, memberOps: MemberOps, roleOps: RoleOps): Promise<Set<string>> {
  const holders = await listPeopleWithRoles(tx, driveId, roleOps.toDelete);
  // The pages are restored by now, so this is what every member can view after the restore
  const open = await pagesOpenToMembers(tx, driveId, holders.map(({ grant }) => grant));
  const restoredRoles = new Map([...roleOps.toUpdate, ...roleOps.toInsert].map((role) => [role.roleId, role as unknown as RoleGrant]));
  const restoredMembers = new Map(memberOps.toInsert.map((member) => [member.userId, member]));
  return new Set(holders.filter(({ userId, grant }) => {
    const member = restoredMembers.get(userId);
    return member !== undefined && personAccessWidens(
      { role: 'MEMBER', customRole: grant },
      { role: member.role as DriveMemberRoleName, customRole: restoredRoles.get(member.customRoleId as string) ?? null },
      (pageId) => open.has(pageId),
    );
  }).map(({ userId }) => userId));
}

async function applyRoleRestoreOps(tx: Tx, driveId: string, { toDelete, toUpdate, toInsert }: RoleOps): Promise<string[]> {
  let late: string[] = [];
  // Locks the drive's roles, so nothing can be given one of them until the restore is done.
  if (toDelete.length + toUpdate.length > 0) await clearDefaultRole(tx, driveId);
  if (toDelete.length > 0) {
    late = await closeHoldersOf(tx, driveId, toDelete);
    await tx.delete(driveRoles).where(and(eq(driveRoles.driveId, driveId), inArray(driveRoles.id, toDelete)));
  }
  if (toUpdate.length > 0) {
    // Names are unique in a drive, and two roles may have traded theirs: every role lets go of its name first.
    await tx.update(driveRoles).set({ name: sql`${randomUUID()} || ${driveRoles.id}` })
      .where(and(eq(driveRoles.driveId, driveId), inArray(driveRoles.id, toUpdate.map(r => r.roleId))));
  }
  for (const { roleId, ...values } of toUpdate) {
    await tx.update(driveRoles).set(values as Partial<typeof driveRoles.$inferInsert>).where(and(eq(driveRoles.driveId, driveId), eq(driveRoles.id, roleId)));
  }
  for (const { roleId, ...values } of toInsert) {
    await tx.insert(driveRoles).values({ ...values, id: roleId, driveId } as typeof driveRoles.$inferInsert);
  }
  return late;
}

export async function applyPermRestoreOps(
  permOps: PermOps,
  memberOps: MemberOps,
  roleOps: RoleOps,
  driveId: string,
  tx: DbLike,
  admit: RestoreAdmission = admitEveryone,
): Promise<{ skippedMembers: string[]; skippedPermissions: string[]; refusedByGuestPolicy: string[]; queuedForApproval: string[]; notPutBack: string[] }> {
  const skippedMembers: string[] = [];
  const skippedPermissions: string[] = [];
  const refusedByGuestPolicy: string[] = [];
  const queuedForApproval: string[] = [];

  const gaining = await gainingWithoutTheirRole(tx as unknown as Tx, driveId, memberOps, roleOps);

  // 1. Delete current page permissions for affected pages
  for (const del of permOps.toDelete) {
    await tx.delete(pagePermissions).where(
      and(eq(pagePermissions.pageId, del.pageId), eq(pagePermissions.userId, del.userId)),
    );
  }

  // 2. Delete current drive members. Before the admission questions
  //    below, so a member row the restore removes is not taken as the person's standing on the drive.
  if (memberOps.toDelete.length > 0) {
    await tx.delete(driveMembers).where(
      and(eq(driveMembers.driveId, driveId), inArray(driveMembers.userId, memberOps.toDelete)),
    );
  }

  // 3. Ask the org's guests policy once per person the restore would put back (skip anyone whose account is gone).
  const membersByUser = new Map(memberOps.toInsert.filter((m) => !gaining.has(m.userId)).map((m) => [m.userId, m]));
  const grantsByUser = new Map<string, BackupPerm[]>();
  for (const perm of permOps.toInsert) grantsByUser.set(perm.userId, [...(grantsByUser.get(perm.userId) ?? []), perm]);
  const admitted = new Set<string>();
  for (const userId of new Set([...membersByUser.keys(), ...grantsByUser.keys()])) {
    const existing = await tx.select().from(users).where(eq(users.id, userId));
    if (!existing || existing.length === 0) {
      if (membersByUser.has(userId)) skippedMembers.push(userId);
      for (let i = 0; i < (grantsByUser.get(userId)?.length ?? 0); i += 1) skippedPermissions.push(userId);
      continue;
    }
    const decision = await admit({ userId, member: membersByUser.get(userId) ?? null, grants: grantsByUser.get(userId) ?? [] });
    if (decision === 'admit') admitted.add(userId);
    else if (decision === 'refused') refusedByGuestPolicy.push(userId);
    else queuedForApproval.push(userId);
  }

  // 4. Insert backup permissions of the admitted
  for (const perm of permOps.toInsert) {
    if (admitted.has(perm.userId)) await tx.insert(pagePermissions).values(perm);
  }

  // 5. Put the backup's roles in place, before the members that hold them
  const late = await applyRoleRestoreOps(tx as unknown as Tx, driveId, roleOps);

  // 6. Insert backup members of the admitted — roles are present now, so customRoleId FKs resolve
  for (const member of membersByUser.values()) {
    if (admitted.has(member.userId)) await tx.insert(driveMembers).values({ driveId, ...member });
  }

  return { skippedMembers, skippedPermissions, refusedByGuestPolicy, queuedForApproval, notPutBack: [...new Set([...gaining, ...late.filter((id) => !(admitted.has(id) && membersByUser.has(id)))])] };
}

/**
 * After `applyPermRestoreOps`: revoke the agent grants made by every member the
 * restore removed for good — deleted and not re-inserted from the backup — as
 * the member-removal route does, so their agents (Imago agents included) do not
 * stay in the drive. Members the backup brings back keep theirs, and so does
 * the drive owner: their access comes from `drives.ownerId`, not the member
 * row, which is created lazily on their first visit and so is missing from a
 * backup taken before it.
 */
export async function revokeAgentGrantsOfRemovedMembers(
  tx: Parameters<typeof revokeAgentMembershipsGrantedBy>[0],
  driveId: string,
  memberOps: MemberOps,
  skippedMembers: readonly string[],
  notPutBack: readonly string[] = [],
): Promise<void> {
  const [drive] = await tx.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, driveId)).limit(1);
  const skipped = new Set([...skippedMembers, ...notPutBack]);
  const kept = new Set(memberOps.toInsert.map((m) => m.userId).filter((userId) => !skipped.has(userId)));
  if (drive) kept.add(drive.ownerId);
  for (const userId of new Set([...memberOps.toDelete, ...notPutBack])) {
    if (!kept.has(userId)) await revokeAgentMembershipsGrantedBy(tx, driveId, userId);
  }
}
