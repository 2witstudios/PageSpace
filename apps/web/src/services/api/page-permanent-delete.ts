import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { favorites, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { channelMessages } from '@pagespace/db/schema/chat';
import { findProtectedMemoryPages } from '@pagespace/lib/memory/memory-pages';
import { deleteConversationsForPages, type DbHandle } from '@pagespace/lib/repositories/conversation-cleanup';
import type { DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { applyPageMutation, type PageMutationContext } from './page-mutation-service';
import { syncTaskItemOnMove } from './task-sync-service';

type PageRow = Pick<typeof pages.$inferSelect, 'id' | 'parentId' | 'type' | 'title' | 'driveId' | 'revision' | 'isTrashed'>;

export const PERMANENT_DELETE_REFUSED = 'Some pages below this one can only be deleted by a drive admin';

/** A page below may not be deleted by the caller, or the tree changed since it was approved. Nothing is deleted. */
export class PermanentDeleteForbiddenError extends Error {
  constructor() {
    super(PERMANENT_DELETE_REFUSED);
  }
}

/** Agreed before the transaction, which reads no permissions of its own. */
export interface PermanentDeleteApproval {
  rootId: string;
  /** The root and the pages in the trash below it. */
  erase: ReadonlySet<string>;
  /** Memory pages below stay, also when they are in the trash. */
  protectedIds: ReadonlySet<string>;
}

/**
 * Splits what is below the root: pages in the trash go with it. A live page or a memory page stays, with everything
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
    const memory = await protectedAmong(children.map((child) => child.id));
    level = [];
    for (const child of children) {
      if (!child.isTrashed || memory.has(child.id)) {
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
  mayDelete: (pageId: string) => Promise<boolean>,
): Promise<PermanentDeleteApproval> {
  const protectedIds = new Set<string>();
  const { erase } = await splitTree(
    rootId,
    (parentIds) => db.select(columns).from(pages).where(inArray(pages.parentId, parentIds)),
    async (ids) => {
      const found = await findProtectedMemoryPages(ids);
      for (const id of found) protectedIds.add(id);
      return found;
    },
  );
  for (const id of erase) {
    if (id !== rootId && !(await mayDelete(id))) throw new PermanentDeleteForbiddenError();
  }
  return { rootId, erase, protectedIds };
}

/**
 * Erase the approved pages with their conversations. Pages that stay move to the top level of their drive, because
 * the page they were in is gone. The tree is read again under lock, so a page restored since the approval stays, and
 * one that arrived in the trash since refuses the whole.
 */
export async function erasePageTree(
  tx: DbHandle,
  approval: PermanentDeleteApproval,
  context: PageMutationContext,
): Promise<{ kept: PageRow[]; triggers: DeferredWorkflowTrigger[] }> {
  const [root] = await tx.select(columns).from(pages).where(eq(pages.id, approval.rootId)).for('update');
  if (!root?.isTrashed) throw new PermanentDeleteForbiddenError();

  const { erase, kept } = await splitTree(
    approval.rootId,
    (parentIds) => tx.select(columns).from(pages).where(inArray(pages.parentId, parentIds)).for('update'),
    async (ids) => new Set(ids.filter((id) => approval.protectedIds.has(id))),
  );
  const ids = [...erase];
  if (ids.some((id) => !approval.erase.has(id))) throw new PermanentDeleteForbiddenError();

  const triggers: DeferredWorkflowTrigger[] = [];
  for (const page of kept) {
    const moved = await applyPageMutation({
      pageId: page.id,
      operation: 'move',
      updates: { parentId: null, originalParentId: null },
      updatedFields: ['parentId', 'originalParentId'],
      expectedRevision: page.revision,
      context,
      tx: tx as unknown as typeof db,
    });
    if (moved.deferredTrigger) triggers.push(moved.deferredTrigger);
    // Before the old parent goes: it decides whether the page had a task row there.
    await syncTaskItemOnMove(tx, {
      movedPageId: page.id, movedPageType: page.type, oldParentId: page.parentId, newParentId: null, userId: context.userId,
    });
  }

  await tx.delete(pagePermissions).where(inArray(pagePermissions.pageId, ids));
  await tx.delete(favorites).where(inArray(favorites.pageId, ids));
  // Nothing else takes the chat history with the pages (epic "Agent-Session Single Source of Truth", Phase 4 / D6):
  // `conversations.contextId` is no foreign key and `agentPageId` is ON DELETE SET NULL. It goes BEFORE the pages,
  // whose delete clears `agentPageId`. Task items and tags do cascade.
  await deleteConversationsForPages(tx, ids);
  await tx.delete(channelMessages).where(inArray(channelMessages.pageId, ids));
  await tx.delete(pages).where(inArray(pages.id, ids));
  return { kept, triggers };
}

export const keptPagesText = (count: number): string =>
  count === 0 ? '' : ` ${count} ${count === 1 ? "page below it wasn't" : "pages below it weren't"} deleted and moved to the top level of the drive.`;
