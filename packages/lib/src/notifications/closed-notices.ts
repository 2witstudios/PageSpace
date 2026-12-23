import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { notifications } from '@pagespace/db/schema/notifications';
import { taskItems } from '@pagespace/db/schema/tasks';
import { getGrantedViewablePages } from '../permissions/permissions';

/**
 * The mentions and assignments stored for `userId` whose page, or task, they cannot open now.
 * Their text carries its title. Read on demand, so a row shows again when access returns.
 */
export async function getClosedNoticeIds(userId: string, { unreadOnly = false } = {}): Promise<string[]> {
  const notices = await db
    .select({ id: notifications.id, type: notifications.type, pageId: notifications.pageId, taskPageId: taskItems.pageId })
    .from(notifications)
    // An assignment is stored against the task's list; the task has a page of its own
    .leftJoin(taskItems, and(eq(notifications.type, 'TASK_ASSIGNED'), eq(taskItems.id, sql`${notifications.metadata}->>'taskId'`)))
    .where(and(
      eq(notifications.userId, userId),
      inArray(notifications.type, ['MENTION', 'TASK_ASSIGNED']),
      ...(unreadOnly ? [eq(notifications.isRead, false)] : []),
    ));

  const pagesOf = (notice: (typeof notices)[number]) =>
    notice.type === 'TASK_ASSIGNED' ? [notice.pageId, notice.taskPageId] : [notice.pageId];
  const viewable = await getGrantedViewablePages(userId, [...new Set(notices.flatMap(pagesOf))].filter((id) => id !== null));

  return notices.filter((notice) => pagesOf(notice).some((id) => id === null || !viewable.has(id))).map((notice) => notice.id);
}
