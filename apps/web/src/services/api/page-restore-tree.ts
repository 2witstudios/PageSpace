import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNull } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import type { DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { applyPageMutation, type PageMutationContext } from './page-mutation-service';
import { ensureTaskItemForPage } from './task-sync-service';

/** The pages in the trash below this one, through pages that are in the trash themselves. */
async function trashedPagesBelow(executor: Pick<typeof db, 'select'>, rootId: string): Promise<string[]> {
  const seen = new Set([rootId]);
  let level = [rootId];
  while (level.length > 0) {
    const children = await executor
      .select({ id: pages.id })
      .from(pages)
      .where(and(inArray(pages.parentId, level), eq(pages.isTrashed, true)));
    level = children.map((child) => child.id).filter((id) => !seen.has(id));
    for (const id of level) seen.add(id);
  }
  seen.delete(rootId);
  return [...seen];
}

async function restoreTree(
  pageId: string,
  tx: typeof db,
  deletable: ReadonlySet<string>,
  context: PageMutationContext,
): Promise<{ triggers: DeferredWorkflowTrigger[]; restored: string[]; leftInTrash: number }> {
  const triggers: DeferredWorkflowTrigger[] = [];
  const restored: string[] = [];
  let leftInTrash = 0;

  const [pageRecord] = await tx
    .select({ revision: pages.revision, driveId: pages.driveId, parentId: pages.parentId })
    .from(pages)
    .where(eq(pages.id, pageId))
    .limit(1);

  if (!pageRecord) return { triggers, restored, leftInTrash };

  const restoreResult = await applyPageMutation({
    pageId,
    operation: 'restore',
    updates: { isTrashed: false, trashedAt: null },
    updatedFields: ['isTrashed', 'trashedAt'],
    expectedRevision: pageRecord.revision,
    context,
    tx,
  });
  if (restoreResult.deferredTrigger) triggers.push(restoreResult.deferredTrigger);
  restored.push(pageId);

  const children = await tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.parentId, pageId), eq(pages.isTrashed, true)));

  for (const child of children) {
    if (!deletable.has(child.id)) {
      leftInTrash += 1 + (await trashedPagesBelow(tx, child.id)).length;
      continue;
    }
    const below = await restoreTree(child.id, tx, deletable, context);
    triggers.push(...below.triggers);
    restored.push(...below.restored);
    leftInTrash += below.leftInTrash;
  }

  // Pages that moved up when this one was trashed come back, unless someone has put them elsewhere since.
  const orphanedChildren = await tx
    .select({ id: pages.id, revision: pages.revision, type: pages.type })
    .from(pages)
    .where(and(
      eq(pages.originalParentId, pageId),
      eq(pages.driveId, pageRecord.driveId),
      pageRecord.parentId === null ? isNull(pages.parentId) : eq(pages.parentId, pageRecord.parentId),
    ));

  for (const child of orphanedChildren) {
    const moveResult = await applyPageMutation({
      pageId: child.id,
      operation: 'move',
      updates: { parentId: pageId, originalParentId: null },
      updatedFields: ['parentId', 'originalParentId'],
      expectedRevision: child.revision,
      context,
      tx,
    });
    if (moveResult.deferredTrigger) triggers.push(moveResult.deferredTrigger);

    // Re-parenting an orphan back under a restored TASK_LIST must restore its task_items row.
    await ensureTaskItemForPage(tx, {
      pageId: child.id,
      pageType: child.type,
      parentId: pageId,
      userId: context.userId,
    });
  }

  return { triggers, restored, leftInTrash };
}

/**
 * Bring a page back from the trash with the trashed pages below it that the caller may delete. Any other page below
 * stays in the trash with everything under it, and only their number is returned. The caller has already checked delete
 * on the page itself. Permissions are read before the transaction, which takes no second connection for them.
 */
export async function restorePageTree(params: {
  pageId: string;
  /** What the caller may do on these pages, all of them in the trash. A page it leaves out stays there. */
  treePermissions: (pageIds: string[]) => Promise<ReadonlyMap<string, { canDelete: boolean }>>;
  context: PageMutationContext;
}): Promise<{ restored: string[]; leftInTrash: number }> {
  const below = await trashedPagesBelow(db, params.pageId);
  const permissions = below.length > 0 ? await params.treePermissions(below) : new Map<string, { canDelete: boolean }>();
  const deletable = new Set(below.filter((id) => permissions.get(id)?.canDelete));
  const { triggers, restored, leftInTrash } = await db.transaction((tx) =>
    restoreTree(params.pageId, tx as unknown as typeof db, deletable, params.context));
  for (const trigger of triggers) trigger();
  return { restored, leftInTrash };
}

/** Said after a restore that left pages behind: how many, never which. */
export const leftInTrashText = (count: number): string =>
  count === 0 ? '' : ` ${count} ${count === 1 ? 'page' : 'pages'} below it stayed in the trash. A drive admin can restore ${count === 1 ? 'it' : 'them'}.`;
