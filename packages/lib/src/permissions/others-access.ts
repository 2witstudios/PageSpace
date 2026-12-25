/**
 * What lets anyone but the owner reach a page: grants, invites that wait, and share links. A Home drive is not shared, so
 * a page that moves into one leaves them behind. A denial (a grant row that allows
 * nothing at all) lets nobody in and stays with its page.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNull, ne, or, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';
import { pageShareLinks } from '@pagespace/db/schema/share-links';
import { listDriveAudiences } from './drive-audience';
import { canAnyoneViewAnyOf } from './permissions';

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Page ids per statement: bounds each bind list. */
const PAGE_CHUNK = 500;

const chunksOf = (ids: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / PAGE_CHUNK) }, (_, i) => ids.slice(i * PAGE_CHUNK, (i + 1) * PAGE_CHUNK));

/** The grant rows that allow something: view, edit, share and delete each count without the others. A row with none is a denial. */
export const allowsSomething = () =>
  or(eq(pagePermissions.canView, true), eq(pagePermissions.canEdit, true), eq(pagePermissions.canShare, true), eq(pagePermissions.canDelete, true));

const othersGrants = (ids: string[], ownerId: string) =>
  and(inArray(pagePermissions.pageId, ids), ne(pagePermissions.userId, ownerId), allowsSomething());
const openInvites = (ids: string[]) => and(inArray(pendingPageInvites.pageId, ids), isNull(pendingPageInvites.consumedAt));

const GRANT = {
  pageId: pagePermissions.pageId, userId: pagePermissions.userId, canView: pagePermissions.canView, canEdit: pagePermissions.canEdit,
  canShare: pagePermissions.canShare, canDelete: pagePermissions.canDelete, grantedBy: pagePermissions.grantedBy, expiresAt: pagePermissions.expiresAt,
};
const INVITE = {
  pageId: pendingPageInvites.pageId, permissions: pendingPageInvites.permissions, invitedBy: pendingPageInvites.invitedBy, expiresAt: pendingPageInvites.expiresAt,
};
const LINK = {
  pageId: pageShareLinks.pageId, permissions: pageShareLinks.permissions, createdBy: pageShareLinks.createdBy, expiresAt: pageShareLinks.expiresAt,
  isActive: pageShareLinks.isActive, suspendedByPolicy: pageShareLinks.suspendedByPolicy,
};

type Grant = Pick<typeof pagePermissions.$inferSelect, keyof typeof GRANT>;
type Invite = Pick<typeof pendingPageInvites.$inferSelect, keyof typeof INVITE>;
type Link = Pick<typeof pageShareLinks.$inferSelect, keyof typeof LINK>;

/** Others' access to some pages, without tokens or addresses. */
export interface OthersAccess {
  grants: Grant[];
  invites: Invite[];
  shareLinks: Link[];
}

/** The part of it that lets somebody in now: not run out, switched off or suspended. */
export function liveAccess({ grants, invites, shareLinks }: OthersAccess, now = new Date()): OthersAccess {
  const runs = ({ expiresAt }: { expiresAt: Date | null }) => expiresAt === null || expiresAt > now;
  return {
    grants: grants.filter(runs),
    invites: invites.filter(runs),
    shareLinks: shareLinks.filter((link) => runs(link) && link.isActive && link.suspendedByPolicy === null),
  };
}

export const isEmptyAccess = ({ grants, invites, shareLinks }: OthersAccess): boolean =>
  grants.length + invites.length + shareLinks.length === 0;

/** Remove what lets anyone but `ownerId` reach these pages, and say what it was. No page below them is looked up. */
export async function removeOthersAccess(tx: Executor, pageIds: readonly string[], ownerId: string): Promise<OthersAccess> {
  const removed: OthersAccess = { grants: [], invites: [], shareLinks: [] };
  for (const ids of chunksOf(pageIds)) {
    removed.grants.push(...await tx.delete(pagePermissions).where(othersGrants(ids, ownerId)).returning(GRANT));
    removed.invites.push(...await tx.delete(pendingPageInvites).where(openInvites(ids)).returning(INVITE));
    removed.shareLinks.push(...await tx.delete(pageShareLinks).where(inArray(pageShareLinks.pageId, ids)).returning(LINK));
  }
  return removed;
}

export interface MovingPage {
  id: string;
  driveId: string;
  type: string;
}

/** These pages and everything under them, trash included, without those of `pageIds` that are in `targetDriveId` already. */
export async function pagesThatWouldMove(pageIds: readonly string[], targetDriveId: string): Promise<MovingPage[]> {
  if (pageIds.length === 0) return [];
  const roots = sql.join(pageIds.map((id) => sql`${id}`), sql`, `);
  // UNION, not UNION ALL: a page met twice ends the walk instead of looping.
  const { rows } = await db.execute(sql`
    WITH RECURSIVE moving AS (
      SELECT p.id, p."driveId", p.type FROM ${pages} p WHERE p.id IN (${roots}) AND p."driveId" <> ${targetDriveId}
      UNION
      SELECT p.id, p."driveId", p.type FROM ${pages} p JOIN moving m ON p."parentId" = m.id
    )
    SELECT id, "driveId", type FROM moving
  `);
  return rows as unknown as MovingPage[];
}

/**
 * Whether anyone but `ownerId` would lose access if these pages moved into the owner's Home: someone `removeOthersAccess`
 * takes live access from, or a member of the drive a page is in now who can view it. Changes nothing.
 */
export async function othersLoseAccessInHome(moving: readonly MovingPage[], ownerId: string): Promise<boolean> {
  const pageIds = moving.map(({ id }) => id);
  for (const ids of chunksOf(pageIds)) {
    const found: OthersAccess = {
      grants: await db.select(GRANT).from(pagePermissions).where(othersGrants(ids, ownerId)),
      invites: await db.select(INVITE).from(pendingPageInvites).where(openInvites(ids)),
      shareLinks: await db.select(LINK).from(pageShareLinks).where(inArray(pageShareLinks.pageId, ids)),
    };
    if (!isEmptyAccess(liveAccess(found))) return true;
  }
  const audiences = await listDriveAudiences(moving.map(({ driveId }) => driveId));
  return canAnyoneViewAnyOf(pageIds, new Map([...audiences].map(([driveId, people]) =>
    [driveId, people.map(({ userId }) => userId).filter((userId) => userId !== ownerId)])));
}
