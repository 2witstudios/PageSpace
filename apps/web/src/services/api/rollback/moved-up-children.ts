/**
 * The pages that moved up when a page went into the trash. They come back with it, unless someone has put them
 * elsewhere since: the condition restorePageTree uses for a direct restore.
 */
import { and, eq, isNull } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import type { PageUpdateContext, RollbackDeps } from './deps';
import { applyPageUpdateWithRevision } from './page-mutation';

/** Ask before the page is restored: restoring may move it, and its children moved up to where it was in the trash. */
export async function findMovedUpChildren(deps: RollbackDeps, pageId: string): Promise<string[]> {
  const [page] = await deps.db.select({ driveId: pages.driveId, parentId: pages.parentId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return [];
  const children = await deps.db
    .select({ id: pages.id })
    .from(pages)
    .where(and(
      eq(pages.originalParentId, pageId),
      eq(pages.driveId, page.driveId),
      page.parentId === null ? isNull(pages.parentId) : eq(pages.parentId, page.parentId),
    ));
  return children.map(({ id }) => id);
}

export async function moveBackUnder(deps: RollbackDeps, pageId: string, childIds: readonly string[], context: PageUpdateContext): Promise<void> {
  for (const childId of childIds) {
    await applyPageUpdateWithRevision(deps, childId, { parentId: pageId, originalParentId: null }, context);
  }
}
