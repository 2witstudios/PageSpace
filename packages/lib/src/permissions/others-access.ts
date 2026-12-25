/**
 * What lets anyone but the owner reach a page: grants, invites that wait, and share links. A Home drive is not shared, so
 * a page that moves into one leaves them behind.
 */
import { db } from '@pagespace/db/db';
import { and, eq, gt, inArray, isNull, ne, or, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';
import { pageShareLinks } from '@pagespace/db/schema/share-links';
import { listDriveAudiences } from './drive-audience';
import { getUsersWhoCanViewPage } from './permissions';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Page ids per statement: bounds each bind list. */
const PAGE_CHUNK = 500;

const chunksOf = (ids: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / PAGE_CHUNK) }, (_, i) => ids.slice(i * PAGE_CHUNK, (i + 1) * PAGE_CHUNK));

export interface RemovedAccess {
  grants: number;
  invites: number;
  shareLinks: number;
  /** Whose grants they were, each once. */
  userIds: string[];
}

/** Remove what lets anyone but `ownerId` reach these pages. Give every page meant: none below them is looked up. */
export async function removeOthersAccess(tx: Tx, pageIds: readonly string[], ownerId: string): Promise<RemovedAccess> {
  const removed = { grants: 0, invites: 0, shareLinks: 0 };
  const userIds = new Set<string>();
  for (const ids of chunksOf(pageIds)) {
    const grants = await tx.delete(pagePermissions)
      .where(and(inArray(pagePermissions.pageId, ids), ne(pagePermissions.userId, ownerId)))
      .returning({ userId: pagePermissions.userId });
    const invites = await tx.delete(pendingPageInvites).where(inArray(pendingPageInvites.pageId, ids)).returning({ id: pendingPageInvites.id });
    const shareLinks = await tx.delete(pageShareLinks).where(inArray(pageShareLinks.pageId, ids)).returning({ id: pageShareLinks.id });
    removed.grants += grants.length;
    removed.invites += invites.length;
    removed.shareLinks += shareLinks.length;
    for (const { userId } of grants) userIds.add(userId);
  }
  return { ...removed, userIds: [...userIds] };
}

/**
 * Whether anyone but `ownerId` would lose access if these pages, with everything under them, moved into the Home drive
 * `homeDriveId`: someone with a grant, an invite or a share link, or a member of the drive a page is in now who can view
 * it. A page that is in that Home already does not count. Changes nothing.
 */
export async function othersLoseAccessInHome(pageIds: readonly string[], homeDriveId: string, ownerId: string): Promise<boolean> {
  if (pageIds.length === 0) return false;
  const roots = sql.join(pageIds.map((id) => sql`${id}`), sql`, `);
  // UNION, not UNION ALL: a page met twice ends the walk instead of looping. Open pages first: most likely to be seen.
  const { rows } = await db.execute(sql`
    WITH RECURSIVE moving AS (
      SELECT p.id FROM ${pages} p WHERE p.id IN (${roots}) AND p."driveId" <> ${homeDriveId}
      UNION
      SELECT p.id FROM ${pages} p JOIN moving m ON p."parentId" = m.id
    )
    SELECT p.id, p."driveId", p."isTrashed" FROM moving m JOIN ${pages} p ON p.id = m.id ORDER BY p."isPrivate", p.id
  `);
  const moving = rows as unknown as { id: string; driveId: string; isTrashed: boolean }[];

  const now = new Date();
  for (const ids of chunksOf(moving.map(({ id }) => id))) {
    const [grant] = await db.select({ id: pagePermissions.id }).from(pagePermissions).where(and(
      inArray(pagePermissions.pageId, ids), ne(pagePermissions.userId, ownerId), eq(pagePermissions.canView, true),
      or(isNull(pagePermissions.expiresAt), gt(pagePermissions.expiresAt, now)),
    )).limit(1);
    if (grant) return true;
    const [invite] = await db.select({ id: pendingPageInvites.id }).from(pendingPageInvites).where(and(
      inArray(pendingPageInvites.pageId, ids), isNull(pendingPageInvites.consumedAt),
      or(isNull(pendingPageInvites.expiresAt), gt(pendingPageInvites.expiresAt, now)),
    )).limit(1);
    if (invite) return true;
    const [link] = await db.select({ id: pageShareLinks.id }).from(pageShareLinks).where(and(
      inArray(pageShareLinks.pageId, ids), eq(pageShareLinks.isActive, true),
      or(isNull(pageShareLinks.expiresAt), gt(pageShareLinks.expiresAt, now)),
    )).limit(1);
    if (link) return true;
  }

  const audiences = await listDriveAudiences(moving.map(({ driveId }) => driveId));
  for (const { id, driveId, isTrashed } of moving) {
    const others = (audiences.get(driveId) ?? []).map(({ userId }) => userId).filter((userId) => userId !== ownerId);
    if (isTrashed || others.length === 0) continue;
    if ((await getUsersWhoCanViewPage(id, others, { throwOnError: true })).size > 0) return true;
  }
  return false;
}
