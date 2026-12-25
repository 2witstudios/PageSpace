import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { syncTaskItemOnMove } from '@/services/api/task-sync-service';
import type { PageMutationMeta, PageUpdateContext, RollbackDeps } from './deps';
import { applyPageUpdateWithRevision } from './page-mutation';

/** Update a page. When that moves a task list, its task leaves the list it was in and joins the one it is in now, as after a direct move. */
export async function updatePageAndItsTask(
  deps: RollbackDeps,
  pageId: string,
  updateData: Record<string, unknown>,
  context: PageUpdateContext,
): Promise<PageMutationMeta> {
  const { parentId } = updateData;
  if (parentId !== null && typeof parentId !== 'string') return applyPageUpdateWithRevision(deps, pageId, updateData, context);
  const [before] = await deps.db.select({ type: pages.type, parentId: pages.parentId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  const meta = await applyPageUpdateWithRevision(deps, pageId, updateData, context);
  if (before) {
    await syncTaskItemOnMove(deps.db, { movedPageId: pageId, movedPageType: before.type, oldParentId: before.parentId, newParentId: parentId, userId: context.userId });
  }
  return meta;
}
