import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, lt, sql } from '@pagespace/db/operators';
import { favorites, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { channelMessages } from '@pagespace/db/schema/chat';
import { findImagoPagesToKeep } from '@pagespace/lib/agents/imago-page-care';
import { findProtectedMemoryPages } from '@pagespace/lib/memory/memory-pages';
import { deleteConversationsForPages, type DbHandle } from '@pagespace/lib/repositories/conversation-cleanup';
import type { DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { applyPageMutation, type PageMutationContext } from './page-mutation-service';
import { syncTaskItemOnMove } from './task-sync-service';

/** The pages nobody erases one by one: memory pages, and Imago with the pages that still hold its chats. */
const findPagesToKeep = async (ids: string[]): Promise<Set<string>> =>
  new Set([...await findProtectedMemoryPages(ids), ...await findImagoPagesToKeep(ids)]);

type PageRow = Pick<typeof pages.$inferSelect, 'id' | 'parentId' | 'type' | 'title' | 'driveId' | 'revision' | 'isTrashed'>;

export const PERMANENT_DELETE_REFUSED = 'Some pages below this one can only be deleted by a drive admin';

/** A page below may not be deleted by the caller, or the tree changed since it was approved. Nothing is deleted. */
export class PermanentDeleteForbiddenError extends Error {
  constructor() {
    super(PERMANENT_DELETE_REFUSED);
  }
}

export const STILL_PUBLISHED = "The published copy couldn't be removed, so the page is still in the trash. Try again in a moment.";

/** A page's public files are still there, so its row, which says where they are, has to stay. Nothing is deleted. */
export class StillPublishedError extends Error {
  constructor() {
    super(STILL_PUBLISHED);
  }
}

/** Agreed before the transaction, which reads no permissions of its own. */
export interface PermanentDeleteApproval {
  rootId: string;
  /** The root and the pages in the trash below it. */
  erase: ReadonlySet<string>;
  /** Memory pages and Imago below stay, also when they are in the trash. */
  protectedIds: ReadonlySet<string>;
}

/**
 * Splits what is below the root: pages in the trash go with it. A live page or a protected one stays, with everything
 * under it, so the walk stops there.
 */
async function splitTree(
  rootId: string,
  childrenOf: (parentIds: string[]) => Promise<PageRow[]>,
  protectedAmong: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<{ erase: Set<string>; kept: PageRow[] }> {
  const erase = new Set([rootId]);
  const kept: PageRow[] = [];
  let level = [rootId];
  while (level.length > 0) {
    const children = (await childrenOf(level)).filter((child) => !erase.has(child.id));
    const protectedIds = await protectedAmong(children.map((child) => child.id));
    level = [];
    for (const child of children) {
      if (!child.isTrashed || protectedIds.has(child.id)) {
        kept.push(child);
      } else {
        erase.add(child.id);
        level.push(child.id);
      }
    }
  }
  return { erase, kept };
}

const columns = {
  id: pages.id, parentId: pages.parentId, type: pages.type, title: pages.title, driveId: pages.driveId, revision: pages.revision, isTrashed: pages.isTrashed,
};

/** Delete on every page in the trash below the root, or the whole is refused. The caller has checked the root itself. */
export async function approvePermanentDelete(
  rootId: string,
  treePermissions: (pageIds: string[]) => Promise<ReadonlyMap<string, { canDelete: boolean }>>,
): Promise<PermanentDeleteApproval> {
  const protectedIds = new Set<string>();
  const { erase } = await splitTree(
    rootId,
    (parentIds) => db.select(columns).from(pages).where(inArray(pages.parentId, parentIds)),
    async (ids) => {
      const found = await findPagesToKeep(ids);
      for (const id of found) protectedIds.add(id);
      return found;
    },
  );
  const below = [...erase].filter((id) => id !== rootId);
  if (below.length > 0) {
    const permissions = await treePermissions(below);
    if (below.some((id) => !permissions.get(id)?.canDelete)) throw new PermanentDeleteForbiddenError();
  }
  return { rootId, erase, protectedIds };
}

/** Where a page goes whose parent is erased: the nearest page above that is live and in its drive, or the drive's root. */
async function nearestLiveAncestor(tx: DbHandle, page: PageRow, erased: ReadonlySet<string>): Promise<string | null> {
  const seen = new Set([page.id]);
  let id = page.parentId;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const [above] = await tx
      .select({ parentId: pages.parentId, driveId: pages.driveId, isTrashed: pages.isTrashed })
      .from(pages)
      .where(eq(pages.id, id));
    if (!above) return null;
    if (!erased.has(id) && !above.isTrashed && above.driveId === page.driveId) return id;
    id = above.parentId;
  }
  return null;
}

/** The files these pages reference, by a file_pages link or by path. Read before the rows go, which takes the links along. */
async function filesOf(tx: DbHandle, ids: string[]): Promise<string[]> {
  const result = await tx.execute(sql`
    WITH erased AS (
      SELECT id, "filePath" FROM pages WHERE ${inArray(pages.id, ids)}
    )
    SELECT DISTINCT f.id
    FROM files f
    WHERE f.id IN (SELECT fp."fileId" FROM file_pages fp JOIN erased e ON fp."pageId" = e.id)
       OR f."storagePath" IN (SELECT "filePath" FROM erased WHERE "filePath" IS NOT NULL)
  `);
  return (result.rows as Array<{ id: string }>).map((row) => row.id);
}

/** Exactly these pages, with their chats. Task items and tags cascade. */
async function eraseRows(tx: DbHandle, ids: string[]): Promise<void> {
  await tx.delete(pagePermissions).where(inArray(pagePermissions.pageId, ids));
  await tx.delete(favorites).where(inArray(favorites.pageId, ids));
  // Nothing else takes the chat history with the pages (epic "Agent-Session Single Source of Truth", Phase 4 / D6):
  // `conversations.contextId` is no foreign key and `agentPageId` is ON DELETE SET NULL. It goes BEFORE the pages,
  // whose delete clears `agentPageId`.
  await deleteConversationsForPages(tx, ids);
  await tx.delete(channelMessages).where(inArray(channelMessages.pageId, ids));
  await tx.delete(pages).where(inArray(pages.id, ids));
}

/** The pages among these with a published copy. With their rows locked, none can be published after this. */
async function publishedAmong(tx: DbHandle, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.select({ pageId: publishedPages.pageId }).from(publishedPages).where(inArray(publishedPages.pageId, ids));
  return new Set(rows.map((row) => row.pageId));
}

export interface MovedPage { id: string; title: string; driveId: string; parentId: string | null }

/**
 * Erase the approved pages with their conversations. A page that stays moves to the nearest live page above, because
 * the page it was in is gone. The tree is read again under lock, so a page restored since the approval stays, and
 * one that arrived in the trash since refuses the whole. The caller has removed the public files
 * (`removePublishedFiles`); a page published again since refuses the whole too.
 */
export async function erasePageTree(
  tx: DbHandle,
  approval: PermanentDeleteApproval,
  context: PageMutationContext,
): Promise<{ kept: MovedPage[]; triggers: DeferredWorkflowTrigger[]; fileIds: string[] }> {
  const [root] = await tx.select(columns).from(pages).where(eq(pages.id, approval.rootId)).for('update');
  if (!root?.isTrashed) throw new PermanentDeleteForbiddenError();

  const { erase, kept } = await splitTree(
    approval.rootId,
    (parentIds) => tx.select(columns).from(pages).where(inArray(pages.parentId, parentIds)).for('update'),
    async (ids) => new Set(ids.filter((id) => approval.protectedIds.has(id))),
  );
  const ids = [...erase];
  if (ids.some((id) => !approval.erase.has(id))) throw new PermanentDeleteForbiddenError();

  if ((await publishedAmong(tx, ids)).size > 0) throw new StillPublishedError();

  const fileIds = await filesOf(tx, ids);
  const triggers: DeferredWorkflowTrigger[] = [];
  const movedPages: MovedPage[] = [];
  for (const page of kept) {
    const parentId = await nearestLiveAncestor(tx, page, erase);
    const moved = await applyPageMutation({
      pageId: page.id,
      operation: 'move',
      updates: { parentId, originalParentId: null },
      updatedFields: ['parentId', 'originalParentId'],
      expectedRevision: page.revision,
      context,
      tx: tx as unknown as typeof db,
    });
    if (moved.deferredTrigger) triggers.push(moved.deferredTrigger);
    // Before the old parent goes: it decides whether the page had a task row there.
    await syncTaskItemOnMove(tx, {
      movedPageId: page.id, movedPageType: page.type, oldParentId: page.parentId, newParentId: parentId, userId: context.userId,
    });
    movedPages.push({ id: page.id, title: page.title, driveId: page.driveId, parentId });
  }

  await eraseRows(tx, ids);
  return { kept: movedPages, triggers, fileIds };
}

const expiredBefore = (olderThan: Date) => and(eq(pages.isTrashed, true), isNotNull(pages.trashedAt), lt(pages.trashedAt, olderThan));

/** The pages the scheduled purge erases for this cutoff, to remove their public files first. Memory pages and Imago always stay. */
export async function listExpiredTrashedPageIds(olderThan: Date): Promise<string[]> {
  const ids = (await db.select({ id: pages.id }).from(pages).where(expiredBefore(olderThan))).map((row) => row.id);
  const keep = await findPagesToKeep(ids);
  return ids.filter((id) => !keep.has(id));
}

/**
 * The scheduled purge: erase the listed pages (`listExpiredTrashedPageIds`) that are still past the cutoff.
 * No person asks for it, so there is no access to check. A page below that isn't being purged stays and moves to the
 * nearest live page above. So does a page that is still published: its row says where the public file is, and the next
 * run tries it again. Returns how many pages were erased.
 */
export async function purgeExpiredTrashedPages(olderThan: Date, listed: readonly string[]): Promise<number> {
  if (listed.length === 0) return 0;
  return db.transaction(async (tx) => {
    // Under lock, so a page restored meanwhile is not among them.
    const rows = await tx.select(columns).from(pages).where(and(expiredBefore(olderThan), inArray(pages.id, [...listed]))).for('update');
    const published = await publishedAmong(tx, rows.map((row) => row.id));
    // Asked again under the lock: a chat may have reached a replaced Imago page since the list was made.
    const imago = await findImagoPagesToKeep(rows.map((row) => row.id), tx);
    const ids = rows.map((row) => row.id).filter((id) => !published.has(id) && !imago.has(id));
    if (ids.length === 0) return 0;

    const erased = new Set(ids);
    const below = await tx.select(columns).from(pages).where(inArray(pages.parentId, ids)).for('update');
    for (const page of below) {
      if (erased.has(page.id)) continue;
      const parentId = await nearestLiveAncestor(tx, page, erased);
      // Only the task row it had in the old list goes here. A task list it lands in adds its own when it is next read.
      await syncTaskItemOnMove(tx, {
        movedPageId: page.id, movedPageType: page.type, oldParentId: page.parentId, newParentId: null, userId: '',
      });
      // A plain write: no person made this move, and an activity entry or a new version would need one.
      await tx.update(pages).set({ parentId, originalParentId: null }).where(eq(pages.id, page.id));
    }
    await eraseRows(tx, ids);
    return ids.length;
  });
}

export const keptPagesText = (count: number): string =>
  count === 0 ? '' : ` ${count} ${count === 1 ? "page below it wasn't" : "pages below it weren't"} deleted and moved up.`;
