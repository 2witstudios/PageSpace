/**
 * After a role change has committed: people who can no longer view a page leave its live rooms and its conversations'
 * rooms, and reload the drive's page tree. Who can view a page is asked afresh, so someone with access another way stays.
 */
import { db } from '@pagespace/db/db';
import { and, eq, exists, inArray, or, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { driveRoles, pagePermissions } from '@pagespace/db/schema/members';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { listDriveAudience } from '@pagespace/lib/permissions/drive-audience';
import { closePages } from './rollback/close-pages';
import { waitBriefly } from './wait-briefly';

/** Whom a role change may touch, and the pages the role names. */
interface RoleReach {
  exists: boolean;
  /** Everyone who holds the role. */
  userIds: string[];
  pageIds: string[];
}

const NO_REACH: RoleReach = { exists: false, userIds: [], pageIds: [] };

async function neverThrow<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    loggers.api.error('Closing live access after a role change failed', error as Error);
    return fallback;
  }
}

/**
 * The default role counts too: on an organization's open drive it is the role of everyone without one, and a change to one
 * role can make another the default.
 */
async function reachOf(driveId: string, roleId: string | null): Promise<RoleReach> {
  const roles = await db
    .select({ id: driveRoles.id, permissions: driveRoles.permissions })
    .from(driveRoles)
    .where(and(eq(driveRoles.driveId, driveId), or(roleId === null ? undefined : eq(driveRoles.id, roleId), eq(driveRoles.isDefault, true))));
  const ids = new Set(roles.map(({ id }) => id));
  const holders = (await listDriveAudience(driveId)).filter(({ customRoleId }) => customRoleId !== null && ids.has(customRoleId));
  return {
    exists: roleId !== null && ids.has(roleId),
    userIds: holders.map(({ userId }) => userId),
    pageIds: roles.flatMap(({ permissions }) => Object.keys(permissions ?? {})),
  };
}

/** Ask `userIds` about those of `pageIds` that are pages of this drive. */
async function closeNamed(driveId: string, userIds: readonly string[], pageIds: readonly string[]): Promise<void> {
  if (userIds.length === 0 || pageIds.length === 0) return;
  const rows = await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.driveId, driveId), inArray(pages.id, [...new Set(pageIds)])));
  await closePages(rows.map(({ id }) => id), driveId, [...new Set(userIds)], 'permission_revoked');
}

/**
 * Change or delete a custom role with `write`, then close the pages its holders can no longer view. Who holds the role is
 * read first: afterwards nobody holds a deleted one. A role about to be created has no id yet: it matters when it becomes
 * the default. Only `write` can throw.
 */
export async function closingLostPages<T>(driveId: string, roleId: string | null, write: () => Promise<T>): Promise<T> {
  const before = await neverThrow(() => reachOf(driveId, roleId), NO_REACH);
  const result = await write();
  await waitBriefly(neverThrow(async () => {
    const after = await reachOf(driveId, roleId);
    await closeNamed(driveId, [...before.userIds, ...after.userIds], [...before.pageIds, ...after.pageIds]);
  }, undefined));
  return result;
}

/**
 * Call once the undo of a custom role's change has committed. Who held a role that the undo deleted is no longer known, so
 * everyone left without a role is asked about.
 */
export const closeAfterRoleUndo = (driveId: string, roleId: string, pageIds: readonly string[]): Promise<void> =>
  neverThrow(async () => {
    const after = await reachOf(driveId, roleId);
    const withoutRole = after.exists ? [] : (await listDriveAudience(driveId))
      .filter(({ role, customRoleId, isOwner }) => !isOwner && role === 'MEMBER' && customRoleId === null)
      .map(({ userId }) => userId);
    await closeNamed(driveId, [...after.userIds, ...withoutRole], [...pageIds, ...after.pageIds]);
  }, undefined);

/**
 * Call once a member's role has changed, directly or by an undo. Only pages a member may be kept from are asked about:
 * private ones, those a role of the drive names, and those with a permission of the person's own. Never throws.
 */
export const closeAfterMemberChange = (driveId: string, userId: string): Promise<void> =>
  neverThrow(async () => {
    const member = (await listDriveAudience(driveId)).find((person) => person.userId === userId);
    if (member && (member.isOwner || member.role === 'ADMIN')) return;
    const rows = await db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.driveId, driveId), or(
        eq(pages.isPrivate, true),
        exists(db.select({ one: sql`1` }).from(driveRoles).where(and(eq(driveRoles.driveId, driveId), sql`jsonb_exists(${driveRoles.permissions}::jsonb, ${pages.id})`))),
        exists(db.select({ one: sql`1` }).from(pagePermissions).where(and(eq(pagePermissions.pageId, pages.id), eq(pagePermissions.userId, userId)))),
      )));
    await closePages(rows.map(({ id }) => id), driveId, [userId], 'permission_revoked');
  }, undefined);
