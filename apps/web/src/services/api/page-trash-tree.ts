import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { findBuiltinImagoPages } from '@pagespace/lib/agents/imago-page-care';
import { findProtectedMemoryPages } from '@pagespace/lib/memory/memory-pages';
import type { DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { disableTriggersOfTrashedTasks } from '@pagespace/lib/services/trashed-task-triggers';
import { applyPageMutation, type PageMutationContext } from './page-mutation-service';

type Executor = Pick<typeof db, 'select'>;

export const DESCENDANT_DELETE_REFUSED = 'Some pages below this one can only be deleted by a drive admin';

/** The caller may not delete every page below the ones being trashed. Nothing is trashed. */
export class DescendantDeleteForbiddenError extends Error {
  constructor() {
    super(DESCENDANT_DELETE_REFUSED);
  }
}

/** Which of these pages the caller may delete. */
export type DeletablePages = (pageIds: string[]) => Promise<ReadonlySet<string>>;

/** What was agreed before the transaction, which reads no permissions of its own. */
export interface TrashTreeApproval {
  deletable: ReadonlySet<string>;
  /** Memory pages and Imago below the roots stay where they are, with everything under them. */
  protectedIds: ReadonlySet<string>;
}

/** The live pages below the roots, nearest first. Pages already in the trash are passed through, not returned. */
async function livePagesBelow(
  executor: Executor,
  rootIds: string[],
  protectedAmong: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<string[]> {
  const seen = new Set(rootIds);
  const live: string[] = [];
  let level = [...rootIds];
  while (level.length > 0) {
    const children = (await executor.select({ id: pages.id, isTrashed: pages.isTrashed }).from(pages).where(inArray(pages.parentId, level)))
      .filter((child) => !seen.has(child.id));
    const kept = children.length > 0 ? await protectedAmong(children.map((child) => child.id)) : new Set<string>();
    level = [];
    for (const child of children) {
      seen.add(child.id);
      if (kept.has(child.id)) continue;
      if (!child.isTrashed) live.push(child.id);
      level.push(child.id);
    }
  }
  return live;
}

/** Trashing a page with what is below it needs delete on every live page below it too. Throws when one is missing. */
export async function approveTrashTree(rootIds: string[], deletablePages: DeletablePages): Promise<TrashTreeApproval> {
  const protectedIds = new Set<string>();
  const below = await livePagesBelow(db, rootIds, async (ids) => {
    const found = new Set([...await findProtectedMemoryPages(ids), ...await findBuiltinImagoPages(ids)]);
    for (const id of found) protectedIds.add(id);
    return found;
  });
  const deletable = below.length > 0 ? await deletablePages(below) : new Set<string>();
  if (below.some((id) => !deletable.has(id))) throw new DescendantDeleteForbiddenError();
  return { deletable, protectedIds };
}

/** The tree read again inside the transaction: a page that arrived below the roots since the approval refuses the whole. */
export async function approvedTrashTree(tx: Executor, rootIds: string[], approval: TrashTreeApproval): Promise<string[]> {
  const below = await livePagesBelow(tx, rootIds, async (ids) => new Set(ids.filter((id) => approval.protectedIds.has(id))));
  if (below.some((id) => !approval.deletable.has(id))) throw new DescendantDeleteForbiddenError();
  return below;
}

/**
 * Trash a page with the approved pages below it, deepest first. Says how many pages below went with it.
 * `beforeTrash` is given every page about to go, and runs before the first of them is written: from that write on the
 * transaction holds the global activity log lock, so what else belongs in it is done there. The triggers of the tasks
 * that go are switched off right after it, for every caller.
 */
export async function trashTree(
  pageId: string,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  approval: TrashTreeApproval,
  context: PageMutationContext,
  beforeTrash?: (pageIds: string[]) => Promise<void>,
): Promise<{ triggers: DeferredWorkflowTrigger[]; trashedBelow: number }> {
  const triggers: DeferredWorkflowTrigger[] = [];
  const below = await approvedTrashTree(tx, [pageId], approval);

  const deepestFirst = [...below].reverse().concat(pageId);
  await beforeTrash?.(deepestFirst);
  await disableTriggersOfTrashedTasks(tx, deepestFirst);

  for (const id of deepestFirst) {
    const [pageRecord] = await tx.select({ revision: pages.revision }).from(pages).where(eq(pages.id, id)).limit(1);
    if (!pageRecord) continue;

    const result = await applyPageMutation({
      pageId: id,
      operation: 'trash',
      updates: { isTrashed: true, trashedAt: new Date() },
      updatedFields: ['isTrashed', 'trashedAt'],
      expectedRevision: pageRecord.revision,
      context,
      tx: tx as unknown as typeof db,
    });
    if (result.deferredTrigger) triggers.push(result.deferredTrigger);
  }

  return { triggers, trashedBelow: below.length };
}

/** Trash a page alone: the pages in it move up to where it was, and the tasks among them keep their triggers. */
export async function trashPageOnly(
  page: { id: string; parentId: string | null; revision: number },
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  context: PageMutationContext,
): Promise<DeferredWorkflowTrigger[]> {
  const triggers: DeferredWorkflowTrigger[] = [];
  // Before any page write, which takes the global activity log lock until commit
  await disableTriggersOfTrashedTasks(tx, [page.id]);
  const children = await tx.select({ id: pages.id, revision: pages.revision }).from(pages).where(eq(pages.parentId, page.id));
  for (const child of children) {
    const result = await applyPageMutation({
      pageId: child.id,
      operation: 'move',
      updates: { parentId: page.parentId, originalParentId: page.id },
      updatedFields: ['parentId', 'originalParentId'],
      expectedRevision: child.revision,
      context,
      tx: tx as unknown as typeof db,
    });
    if (result.deferredTrigger) triggers.push(result.deferredTrigger);
  }

  const result = await applyPageMutation({
    pageId: page.id,
    operation: 'trash',
    updates: { isTrashed: true, trashedAt: new Date() },
    updatedFields: ['isTrashed', 'trashedAt'],
    expectedRevision: page.revision,
    context,
    tx: tx as unknown as typeof db,
  });
  if (result.deferredTrigger) triggers.push(result.deferredTrigger);
  return triggers;
}
