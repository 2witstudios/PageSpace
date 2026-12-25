/**
 * The pages that moved up when a page went into the trash. They come back with it, unless someone has put them
 * elsewhere since: the condition restorePageTree uses for a direct restore.
 */
import { and, eq, isNull } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { ensureTaskItemForPage } from '@/services/api/task-sync-service';
import type { PageUpdateContext, RollbackDeps } from './deps';
import { applyPageUpdateWithRevision } from './page-mutation';

export interface MovedUpChild { id: string; type: string }

/** Ask before the page is restored: restoring may move it, and its children moved up to where it was in the trash. */
export async function findMovedUpChildren(deps: RollbackDeps, pageId: string): Promise<MovedUpChild[]> {
  const [page] = await deps.db.select({ driveId: pages.driveId, parentId: pages.parentId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return [];
  return deps.db
    .select({ id: pages.id, type: pages.type })
    .from(pages)
    .where(and(
      eq(pages.originalParentId, pageId),
      eq(pages.driveId, page.driveId),
      page.parentId === null ? isNull(pages.parentId) : eq(pages.parentId, page.parentId),
    ));
}

/** A task list that comes back under a task list is a task of it again, as after a direct restore. */
export async function moveBackUnder(deps: RollbackDeps, pageId: string, children: readonly MovedUpChild[], context: PageUpdateContext): Promise<void> {
  for (const { id, type } of children) {
    await applyPageUpdateWithRevision(deps, id, { parentId: pageId, originalParentId: null }, context);
    await ensureTaskItemForPage(deps.db, { pageId: id, pageType: type, parentId: pageId, userId: context.userId });
  }
}
