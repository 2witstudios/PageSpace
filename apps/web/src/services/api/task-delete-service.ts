import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { createChangeGroupId, inferChangeGroupType } from '@pagespace/lib/monitoring/change-group';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { deleteTaskTriggers, disableTriggersOfTrashedTasks } from '@/lib/workflows/task-trigger-helpers';
import type { PageMutationContext } from './page-mutation-service';
import { approveTrashTree, trashTree, type DeletablePages } from './page-trash-tree';

export interface TrashedTaskPage {
  id: string;
  parentId: string | null;
  driveId: string;
}

/**
 * Delete a task: its row for good, its page and every live page below it to the trash, all or nothing. The rows of
 * tasks below stay, as they do when a page with tasks in it is trashed, so restoring the page brings them back; their
 * triggers are switched off. The caller has already checked access to the task itself.
 *
 * Throws DescendantDeleteForbiddenError when a page below may not be deleted, and PageRevisionMismatchError when one
 * was changed meanwhile. Returns the pages that went to the trash, the task's own among them.
 */
export async function deleteTaskWithPages({ taskId, pageId, deletablePages, context }: {
  taskId: string;
  pageId: string;
  deletablePages: DeletablePages;
  context: PageMutationContext;
}): Promise<TrashedTaskPage[]> {
  const approval = await approveTrashTree([pageId], deletablePages);
  const grouped: PageMutationContext = {
    changeGroupId: createChangeGroupId(),
    changeGroupType: inferChangeGroupType({ isAiGenerated: context.isAiGenerated }),
    ...context,
  };

  const { triggers, trashed } = await db.transaction(async (tx) => {
    let trashed: TrashedTaskPage[] = [];
    // Everything but the page writes comes before them: the first one takes the global activity log lock until commit.
    const { triggers } = await trashTree(pageId, tx, approval, grouped, async (pageIds) => {
      trashed = await tx.select({ id: pages.id, parentId: pages.parentId, driveId: pages.driveId }).from(pages).where(inArray(pages.id, pageIds));
      await deleteTaskTriggers(tx, taskId);
      await tx.delete(taskItems).where(eq(taskItems.id, taskId));
      await disableTriggersOfTrashedTasks(tx, pageIds);
    });
    return { triggers, trashed };
  });
  for (const trigger of triggers) trigger();
  return trashed;
}

const BROADCASTS_AT_ONCE = 20;

/** One event per page: realtime sends each only to the people who can view that page. */
export async function broadcastTrashedPages(trashed: readonly TrashedTaskPage[]): Promise<void> {
  for (let i = 0; i < trashed.length; i += BROADCASTS_AT_ONCE) {
    await Promise.all(trashed.slice(i, i + BROADCASTS_AT_ONCE).map(({ id, parentId, driveId }) =>
      broadcastPageEvent(createPageEventPayload(driveId, id, 'trashed', { parentId }))));
  }
}
