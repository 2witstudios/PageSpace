import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError, canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { eq, and } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { recomputeTaskTriggerMetadata } from '@/lib/workflows/task-trigger-helpers';
import { broadcastTaskEvent } from '@/lib/websocket';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const SESSION_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

const triggerTypeParam = z.enum(['due_date', 'completion']);

// DELETE /api/tasks/[taskId]/triggers/[triggerType] — disable one specific trigger
export async function DELETE(
  request: Request,
  context: { params: Promise<{ taskId: string; triggerType: string }> },
) {
  const auth = await authenticateRequestWithOptions(request, SESSION_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  const { taskId, triggerType } = await context.params;

  const parsedType = triggerTypeParam.safeParse(triggerType);
  if (!parsedType.success) {
    return NextResponse.json({ error: 'Invalid trigger type' }, { status: 400 });
  }
  const triggerTypeValue = parsedType.data;

  const task = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, taskId),
    with: { page: { columns: { parentId: true } } },
  });
  if (!task?.page?.parentId) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  const taskListPageId = task.page.parentId;
  const [taskListPage, taskList] = await Promise.all([
    db.query.pages.findFirst({
      where: eq(pages.id, taskListPageId),
      columns: { id: true, isTrashed: true },
    }),
    db.query.taskLists.findFirst({
      where: eq(taskLists.pageId, taskListPageId),
      columns: { id: true },
    }),
  ]);
  if (!taskListPage || taskListPage.isTrashed) {
    return NextResponse.json({ error: 'Task list page not found' }, { status: 404 });
  }

  const canEdit = await canPrincipalEditPage(auth, taskListPageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), taskListPageId, NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }
  if (!(await canPrincipalViewPage(auth, task.pageId))) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  await db
    .update(taskTriggers)
    .set({ isEnabled: false, lastFireError: 'Disabled by user', nextRunAt: null })
    .where(and(eq(taskTriggers.taskItemId, taskId), eq(taskTriggers.triggerType, triggerTypeValue)));

  await recomputeTaskTriggerMetadata(db, taskId, task.metadata as Record<string, unknown> | null);

  auditRequest(request, {
    eventType: 'data.delete',
    userId,
    resourceType: 'task_triggers',
    resourceId: taskId,
    details: { triggerType: triggerTypeValue },
  });

  void broadcastTaskEvent({
    type: 'task_updated',
    taskId,
    taskListId: taskList?.id,
    userId,
    pageId: taskListPageId,
    data: { id: taskId, removedTriggerType: triggerTypeValue },
  });

  return NextResponse.json({ success: true });
}
