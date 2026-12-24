import { db } from '@pagespace/db/db'
import { and, eq, inArray } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { taskItems } from '@pagespace/db/schema/tasks'
import type { ReadViewablePages } from '@/lib/auth/viewable-pages'

export interface SubTaskCounts {
  total: number;
  completed: number;
}

/**
 * Batch-count direct, untrashed sub-tasks for a set of task pages, keyed by the
 * parent task's linked page id (sub-tasks are task_items whose page's parentId is
 * that page), counting only sub-tasks the reader can open. Completed = `completedAt IS NOT NULL`.
 *
 * Pages absent from the map have no sub-tasks.
 */
export async function getSubTaskCountsByPageId(
  parentPageIds: readonly string[],
  readViewable: ReadViewablePages,
): Promise<Map<string, SubTaskCounts>> {
  const result = new Map<string, SubTaskCounts>();
  if (parentPageIds.length === 0) return result;

  const rows = await db
    .select({
      pageId: pages.id,
      parentId: pages.parentId,
      completedAt: taskItems.completedAt,
    })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .where(and(inArray(pages.parentId, [...parentPageIds]), eq(pages.isTrashed, false)));

  const viewable = await readViewable(rows.map((row) => row.pageId));
  for (const { pageId, parentId, completedAt } of rows) {
    if (!parentId || !viewable.has(pageId)) continue;
    const { total, completed } = result.get(parentId) ?? { total: 0, completed: 0 };
    result.set(parentId, { total: total + 1, completed: completed + (completedAt ? 1 : 0) });
  }
  return result;
}
