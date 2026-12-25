/**
 * Who holds a custom role. Without it they count as normal members, who can view every page that isn't private, so a
 * role in use is not deleted unless someone confirmed that.
 */
import type { db } from '@pagespace/db/db';
import { and, count, eq, gt, inArray, isNull, ne, or } from '@pagespace/db/operators';
import { mcpTokens } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { driveShareLinks } from '@pagespace/db/schema/share-links';
import type { RoleGrant } from '../organizations/loosening-core';
import { listDriveAudience } from './drive-audience';
import { roleInUseMessage, type RoleHolders } from './role-holders-core';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export class RoleInUseError extends Error {
  constructor(readonly holders: RoleHolders, message: string) {
    super(message);
    this.name = 'RoleInUseError';
  }
}

/**
 * Only a MEMBER is narrowed by a custom role: an admin, and a key that acts with its owner's access, are not counted.
 * Neither is an invite or a link that can no longer be used. A paused link counts, because it can come back.
 */
export async function countRoleHolders(executor: Executor, roleId: string): Promise<RoleHolders> {
  const [role] = await executor.select({ driveId: drives.id, ownerId: drives.ownerId }).from(driveRoles)
    .innerJoin(drives, eq(drives.id, driveRoles.driveId)).where(eq(driveRoles.id, roleId)).limit(1);
  if (!role) return { people: 0, agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 };
  const { driveId, ownerId } = role;
  const now = new Date();
  // Members of an open organization drive have its default role without a row of their own.
  const people = new Set((await listDriveAudience(driveId, executor)).filter((m) => m.role === 'MEMBER' && m.customRoleId === roleId).map((m) => m.userId));
  const rows = await executor.select({ userId: driveMembers.userId }).from(driveMembers)
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.role, 'MEMBER'), eq(driveMembers.customRoleId, roleId)));
  for (const { userId } of rows) people.add(userId);
  people.delete(ownerId);

  const [agents] = await executor.select({ n: count() }).from(driveAgentMembers)
    .where(and(eq(driveAgentMembers.driveId, driveId), eq(driveAgentMembers.role, 'MEMBER'), eq(driveAgentMembers.customRoleId, roleId)));
  const [apiKeys] = await executor.select({ n: count() }).from(mcpTokenDrives).innerJoin(mcpTokens, eq(mcpTokens.id, mcpTokenDrives.tokenId))
    .where(and(eq(mcpTokenDrives.driveId, driveId), eq(mcpTokenDrives.role, 'MEMBER'), eq(mcpTokenDrives.customRoleId, roleId), isNull(mcpTokens.revokedAt)));
  const [invites] = await executor.select({ n: count() }).from(pendingInvites)
    .where(and(
      eq(pendingInvites.driveId, driveId), eq(pendingInvites.role, 'MEMBER'), eq(pendingInvites.customRoleId, roleId),
      isNull(pendingInvites.consumedAt), or(isNull(pendingInvites.expiresAt), gt(pendingInvites.expiresAt, now)),
    ));
  const [shareLinks] = await executor.select({ n: count() }).from(driveShareLinks)
    .where(and(
      eq(driveShareLinks.driveId, driveId), eq(driveShareLinks.role, 'MEMBER'), eq(driveShareLinks.customRoleId, roleId),
      eq(driveShareLinks.isActive, true), or(isNull(driveShareLinks.expiresAt), gt(driveShareLinks.expiresAt, now)),
    ));
  return { people: people.size, agents: agents.n, apiKeys: apiKeys.n, invites: invites.n, shareLinks: shareLinks.n };
}

/** The people who hold one of these roles, with what it gives them. Not the drive's owner, whom no role narrows. */
export async function listPeopleWithRoles(executor: Executor, driveId: string, roleIds: string[]): Promise<Array<{ userId: string; grant: RoleGrant }>> {
  if (roleIds.length === 0) return [];
  const rows = await executor.select({ userId: driveMembers.userId, permissions: driveRoles.permissions, driveWidePermissions: driveRoles.driveWidePermissions })
    .from(driveMembers)
    .innerJoin(driveRoles, eq(driveRoles.id, driveMembers.customRoleId))
    .innerJoin(drives, eq(drives.id, driveMembers.driveId))
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.role, 'MEMBER'), inArray(driveMembers.customRoleId, roleIds), ne(driveMembers.userId, drives.ownerId)));
  return rows.map(({ userId, permissions, driveWidePermissions }) => ({ userId, grant: { permissions, driveWidePermissions: driveWidePermissions ?? null } }));
}

/** Refuse (RoleInUseError) when someone holds the role. Locks it, so nobody can be given it until the transaction ends. */
export async function assertRoleUnused(tx: Executor, roleId: string): Promise<void> {
  await tx.select({ id: driveRoles.id }).from(driveRoles).where(eq(driveRoles.id, roleId)).for('update');
  const holders = await countRoleHolders(tx, roleId);
  const message = roleInUseMessage(holders);
  if (message) throw new RoleInUseError(holders, message);
}
