import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { notifications } from '@pagespace/db/schema/notifications';
import { taskItems } from '@pagespace/db/schema/tasks';
import { getGrantedViewablePages } from '../permissions/permissions';

/** Pages asked about in one query. A reader may hold any number of notices. */
const PERMISSION_BATCH_SIZE = 200;

type ClosedNoticeOptions = {
  unreadOnly?: boolean;
  /**
   * Which pages the reader can open. A request passes its own check, which knows its credential. It must throw when it
   * cannot run: an answer of no pages would hide every notice.
   */
  readViewable?: (pageIds: string[]) => Promise<ReadonlySet<string>>;
};

/**
 * The mentions and assignments stored for `userId` whose page, or task, they cannot open now.
 * Their text carries its title. Read on demand, so a row shows again when access returns.
 * Without `readViewable` it goes by what the person holds: a device badge has no credential.
 * Throws when the check fails, so a caller never takes that for notices the reader may not see.
 */
export async function getClosedNoticeIds(
  userId: string,
  { unreadOnly = false, readViewable = (pageIds) => getGrantedViewablePages(userId, pageIds, { throwOnError: true }) }: ClosedNoticeOptions = {},
): Promise<string[]> {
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
  const pageIds = [...new Set(notices.flatMap(pagesOf))].filter((id) => id !== null);
  const viewable = new Set<string>();
  for (let i = 0; i < pageIds.length; i += PERMISSION_BATCH_SIZE) {
    for (const id of await readViewable(pageIds.slice(i, i + PERMISSION_BATCH_SIZE))) viewable.add(id);
  }

  return notices.filter((notice) => pagesOf(notice).some((id) => id === null || !viewable.has(id))).map((notice) => notice.id);
}
