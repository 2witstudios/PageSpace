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

/** The people a role change may touch, and the pages the role names. */
export interface RoleReach {
  userIds: string[];
  pageIds: string[];
}

const NOBODY: RoleReach = { userIds: [], pageIds: [] };

async function neverThrow<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    loggers.api.error('Closing live access after a role change failed', error as Error);
    return fallback;
  }
}

/**
 * Who holds the role, and the pages it names. The default role counts too: on an organization's open drive it is the role
 * of everyone without one, and a change to one role can make another the default.
 */
async function reachOf(driveId: string, roleId: string): Promise<RoleReach & { exists: boolean }> {
  const roles = await db
    .select({ id: driveRoles.id, permissions: driveRoles.permissions })
    .from(driveRoles)
    .where(and(eq(driveRoles.driveId, driveId), or(eq(driveRoles.id, roleId), eq(driveRoles.isDefault, true))));
  const ids = new Set(roles.map(({ id }) => id));
  const holders = (await listDriveAudience(driveId)).filter(({ customRoleId }) => customRoleId !== null && ids.has(customRoleId));
  return {
    exists: ids.has(roleId),
    userIds: holders.map(({ userId }) => userId),
    pageIds: roles.flatMap(({ permissions }) => Object.keys(permissions ?? {})),
  };
}

/** Read before a role is changed or deleted: afterwards nobody holds a deleted role. Never throws. */
export const readRoleReach = (driveId: string, roleId: string): Promise<RoleReach> =>
  neverThrow(() => reachOf(driveId, roleId), NOBODY);

/** The ids that are pages of this drive. */
const namedPages = async (driveId: string, pageIds: readonly string[]): Promise<string[]> =>
  pageIds.length === 0 ? [] : (await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.driveId, driveId), inArray(pages.id, [...new Set(pageIds)])))).map(({ id }) => id);

/** Call once a custom role's change or deletion has committed. Never throws: the change stands. */
export const closeAfterRoleChange = (driveId: string, roleId: string, before: RoleReach): Promise<void> =>
  neverThrow(async () => {
    const after = await reachOf(driveId, roleId);
    const userIds = [...new Set([...before.userIds, ...after.userIds])];
    if (userIds.length === 0) return;
    await closePages(await namedPages(driveId, [...before.pageIds, ...after.pageIds]), driveId, userIds, 'permission_revoked');
  }, undefined);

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
    await closePages(await namedPages(driveId, [...pageIds, ...after.pageIds]), driveId, [...new Set([...after.userIds, ...withoutRole])], 'permission_revoked');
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
