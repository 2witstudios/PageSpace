import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { taskItems, taskLists, taskStatusConfigs, taskAssignees } from '@pagespace/db/schema/tasks';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope } from '@/lib/auth';
import { isChatPageClosedTo } from '@/lib/auth/chat-page-scope';
import { canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { broadcastTaskEvent, broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { applyPageMutation, PageRevisionMismatchError } from '@/services/api/page-mutation-service';
import type { DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { createTaskAssignedNotification } from '@pagespace/lib/notifications/notifications';
import { loggers } from '@pagespace/lib/logging/logger-config';

import { syncTaskDueDateTrigger, cancelTaskDueDateTrigger, fireCompletionTrigger, disableTaskTriggers, createTaskTriggerWorkflow, type TaskTriggerWorkflowResult } from '@/lib/workflows/task-trigger-helpers';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';
import { checkSubTasksComplete, SUBTASKS_INCOMPLETE_STATUS } from '@/lib/tasks/completion-guard';
import { reorderTaskPeers } from '@/lib/ai/tools/task-helpers';
import { resolveTimezone } from '@/lib/ai/core/personalization-utils';
import { isNaiveISODatetime } from '@/lib/ai/core/timestamp-utils';
import { parseTaskDateInput, isStartAfterDue, START_AFTER_DUE_ERROR } from '@/lib/tasks/task-dates';
import { hideAgentTitles } from '@/lib/tasks/hide-agent-titles';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';
import { decryptTaskUserRelationsOne } from '@/lib/tasks/decrypt-task-relations';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { unpublishTrashed } from '@/lib/canvas/find-still-published';
import { trashedSiteFields } from '@/lib/canvas/still-published';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * PATCH /api/pages/[pageId]/tasks/[taskId]
 * Update a task - supports custom statuses and multiple assignees
 */
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ pageId: string; taskId: string }> }
) {
  const { pageId, taskId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  // Check edit permission
  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({
      error: 'You need edit permission to update tasks',
    }, { status: 403 }));
  }

  // Look up task list for status config validation and broadcast metadata
  const taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  // Verify task exists and its page is a direct child of this task list page
  const existingTask = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, taskId),
    with: {
      page: { columns: { title: true, parentId: true } },
    },
  });

  // Editing the list does not open its tasks: each is a page of its own
  if (!existingTask || existingTask.page?.parentId !== pageId || !(await canPrincipalViewPage(auth, existingTask.pageId))) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  const body = await req.json();
  const { title, status, priority, assigneeId, assigneeAgentId, assigneeIds, dueDate, startDate, position, note, timezone, agentTrigger } = body;

  // Build update object
  const updates: Partial<typeof taskItems.$inferInsert> = {};
  let trimmedTitle: string | undefined;

  if (title !== undefined) {
    if (typeof title !== 'string' || title.trim().length === 0) {
      return NextResponse.json({ error: 'Title cannot be empty' }, { status: 400 });
    }
    trimmedTitle = title.trim();
  }

  let statusMovedToDone = false;

  if (status !== undefined) {
    // Validate against task list's custom status configs
    const validStatuses = taskList
      // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
      ? await db.query.taskStatusConfigs.findMany({
          where: eq(taskStatusConfigs.taskListId, taskList.id),
          columns: { slug: true, group: true },
        })
      : [];

    if (validStatuses.length > 0) {
      const validConfig = validStatuses.find(s => s.slug === status);
      if (!validConfig) {
        const validSlugs = validStatuses.map(s => s.slug);
        return NextResponse.json({ error: `Invalid status "${status}". Valid statuses: ${validSlugs.join(', ')}` }, { status: 400 });
      }
      updates.status = status;
      // Set completedAt based on status group
      if (validConfig.group === 'done') {
        updates.completedAt = new Date();
        statusMovedToDone = !existingTask.completedAt; // Only true if newly completed
      } else if (existingTask.completedAt) {
        updates.completedAt = null;
      }
    } else {
      // Fallback for task lists without custom configs
      if (!['pending', 'in_progress', 'completed', 'blocked'].includes(status)) {
        return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
      }
      updates.status = status;
      if (status === 'completed') {
        updates.completedAt = new Date();
        statusMovedToDone = !existingTask.completedAt;
      } else if (existingTask.completedAt) {
        // Keyed on the STAMP, not on the old slug being the literal 'completed'.
        // A row can arrive in a config-less list already stamped while carrying
        // some other slug — normalizeStatusForList returns early when the
        // destination has no vocabulary, so a cross-list move leaves 'shipped'
        // and its timestamp intact — and testing the slug then left the stamp
        // behind on a move to an open status: a non-done row that every
        // `completedAt IS NOT NULL` counter still reads as finished.
        updates.completedAt = null;
      }
    }
  }

  // Add note to metadata (mirrors the internal update_task tool)
  if (note || status !== undefined) {
    updates.metadata = {
      ...(existingTask.metadata as Record<string, unknown> || {}),
      lastUpdate: {
        at: new Date().toISOString(),
        note,
        ...(status !== undefined ? { statusChange: { from: existingTask.status, to: status } } : {}),
      },
    };
  }

  if (priority !== undefined) {
    if (!['low', 'medium', 'high'].includes(priority)) {
      return NextResponse.json({ error: 'Invalid priority' }, { status: 400 });
    }
    updates.priority = priority;
  }

  // Handle legacy single-assignee fields
  if (assigneeId !== undefined) {
    updates.assigneeId = assigneeId || null;
  }

  // Get task list page for driveId (needed for validation and broadcasts)
  const taskListPage = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { driveId: true },
  });

  // Validate agent entries in assigneeIds
  if (Array.isArray(assigneeIds)) {
    for (const entry of assigneeIds) {
      if (entry.type === 'agent' && entry.id) {
        const agentPage = await db.query.pages.findFirst({
          where: and(
            eq(pages.id, entry.id),
            eq(pages.type, 'AI_CHAT'),
            eq(pages.isTrashed, false)
          ),
          columns: { id: true, driveId: true },
        });

        if (!agentPage) {
          return NextResponse.json({ error: `Invalid agent ID "${entry.id}" - must be an AI agent page` }, { status: 400 });
        }

        if (taskListPage && agentPage.driveId !== taskListPage.driveId) {
          return NextResponse.json({ error: 'Agent must be in the same drive as the task list' }, { status: 400 });
        }
      }
    }
  }

  if (assigneeAgentId !== undefined) {
    if (assigneeAgentId) {
      const agentPage = await db.query.pages.findFirst({
        where: and(
          eq(pages.id, assigneeAgentId),
          eq(pages.type, 'AI_CHAT'),
          eq(pages.isTrashed, false)
        ),
        columns: { id: true, driveId: true },
      });

      if (!agentPage) {
        return NextResponse.json({ error: 'Invalid agent ID - must be an AI agent page' }, { status: 400 });
      }

      if (taskListPage && agentPage.driveId !== taskListPage.driveId) {
        return NextResponse.json({ error: 'Agent must be in the same drive as the task list' }, { status: 400 });
      }
    }
    updates.assigneeAgentId = assigneeAgentId || null;
  }

  // Resolve the timezone once, before the due date is read: explicit body value
  // wins, else the caller's profile timezone, else UTC. A naive
  // "2026-02-19T19:00:00" is a wall-clock time with no meaning until it has a
  // zone, and the trigger workflow below must schedule against the very same
  // instant this write stores (#2404). An absolute due date needs no zone, so
  // the profile lookup stays skipped in the common case.
  const dueDateNeedsTimezone = (typeof dueDate === 'string' && isNaiveISODatetime(dueDate))
    || (typeof startDate === 'string' && isNaiveISODatetime(startDate));
  const resolvedTimezone = (agentTrigger || dueDateNeedsTimezone)
    ? await resolveTimezone(typeof timezone === 'string' ? timezone : null, userId)
    : 'UTC';
  // Only a string can be naive. Anything else — an epoch number, say — keeps the
  // prior `new Date()` behaviour instead of being stringified into an Invalid
  // Date; this route parses an unvalidated body, so that input is reachable.
  const dueDateResult = parseTaskDateInput(dueDate, resolvedTimezone);
  if (!dueDateResult.ok) {
    return NextResponse.json({ error: 'Invalid due date' }, { status: 400 });
  }
  const parsedDueDate = dueDateResult.value;
  const startDateResult = parseTaskDateInput(startDate, resolvedTimezone);
  if (!startDateResult.ok) {
    return NextResponse.json({ error: 'Invalid start date' }, { status: 400 });
  }
  const parsedStartDate = startDateResult.value;

  // Compare the EFFECTIVE values after this patch: a field absent from the body
  // keeps its stored value.
  const effectiveStartDate = startDate !== undefined ? parsedStartDate : existingTask.startDate;
  const effectiveDueDateForSpan = dueDate !== undefined ? parsedDueDate : existingTask.dueDate;
  if (isStartAfterDue(effectiveStartDate, effectiveDueDateForSpan)) {
    return NextResponse.json({ error: START_AFTER_DUE_ERROR }, { status: 400 });
  }

  if (dueDate !== undefined) {
    updates.dueDate = parsedDueDate;
  }
  if (startDate !== undefined) {
    updates.startDate = parsedStartDate;
  }

  // Validate agentTrigger shape up front (before any writes), mirroring the POST route.
  let normalizedAgentTrigger: typeof agentTrigger | undefined;
  if (agentTrigger) {
    if (!taskListPage?.driveId) {
      return NextResponse.json({ error: 'Agent triggers require a drive-based task list' }, { status: 400 });
    }
    if (!agentTrigger.agentPageId || typeof agentTrigger.agentPageId !== 'string') {
      return NextResponse.json({ error: 'agentTrigger.agentPageId is required' }, { status: 400 });
    }
    if (!agentTrigger.prompt && !agentTrigger.instructionPageId) {
      return NextResponse.json({ error: 'Agent trigger needs either a prompt or instructionPageId' }, { status: 400 });
    }
    if (agentTrigger.prompt && (typeof agentTrigger.prompt !== 'string' || agentTrigger.prompt.length > 10000)) {
      return NextResponse.json({ error: 'agentTrigger.prompt must be a string of at most 10000 characters' }, { status: 400 });
    }
    const triggerType = agentTrigger.triggerType || 'due_date';
    if (triggerType !== 'due_date' && triggerType !== 'completion') {
      return NextResponse.json({ error: 'agentTrigger.triggerType must be "due_date" or "completion"' }, { status: 400 });
    }
    const effectiveDueDate = dueDate !== undefined ? parsedDueDate : existingTask.dueDate;
    if (triggerType === 'due_date' && !effectiveDueDate) {
      return NextResponse.json({ error: 'Due date is required for due_date triggers' }, { status: 400 });
    }
    if (agentTrigger.contextPageIds && (!Array.isArray(agentTrigger.contextPageIds) || agentTrigger.contextPageIds.length > 10)) {
      return NextResponse.json({ error: 'contextPageIds must be an array of at most 10 page IDs' }, { status: 400 });
    }
    normalizedAgentTrigger = { ...agentTrigger, triggerType };
  }

  // Completion guard: cannot mark a task done while it has incomplete sub-tasks
  if (updates.completedAt instanceof Date && existingTask.pageId) {
    const blocked = await checkSubTasksComplete(existingTask.pageId, viewableByPrincipal(auth));
    if (blocked) {
      return NextResponse.json(blocked, { status: SUBTASKS_INCOMPLETE_STATUS });
    }
  }

  const actorInfo = await getActorInfo(userId);
  let linkedPageUpdated = false;

  // Fetch existing assignees before the transaction (for notification comparison)
  const existingAssignees = Array.isArray(assigneeIds)
    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    ? await db.query.taskAssignees.findMany({
        where: eq(taskAssignees.taskId, taskId),
        columns: { userId: true, agentPageId: true },
      })
    : [];

  // Update task and sync title to linked page if needed
  let updatedTask;
  let agentTriggerResult: TaskTriggerWorkflowResult | undefined;
  let deferredTrigger: DeferredWorkflowTrigger | undefined;
  try {
    [updatedTask] = await db.transaction(async (tx) => {
      // Update the task (only if there are field-level updates)
      let task: typeof taskItems.$inferSelect = existingTask;
      // A title-only edit touches the linked PAGE, not this row — but the row's
      // `updatedAt` is what the broadcast carries, and clients tell their own
      // echo from a foreign one by matching that stamp. Leaving it untouched
      // makes two tabs renaming the same task within the echo TTL broadcast the
      // SAME stamp, so the second tab reads the first's edit as its own and
      // drops it. A renamed task IS a changed task; stamp it.
      if (trimmedTitle !== undefined) {
        updates.updatedAt = new Date();
      }
      if (Object.keys(updates).length > 0) {
        [task] = await tx.update(taskItems)
          .set(updates)
          .where(eq(taskItems.id, taskId))
          .returning();
      }

      // In the same transaction as the task, so a trigger that is refused saves nothing. Before the title: a
      // refused edit announces no rename, and the trigger is not checked while the activity chain is locked.
      if (normalizedAgentTrigger && taskListPage?.driveId) {
        agentTriggerResult = await createTaskTriggerWorkflow({
          database: tx,
          driveId: taskListPage.driveId,
          userId,
          taskId,
          taskMetadata: task.metadata as Record<string, unknown> | null,
          agentTrigger: normalizedAgentTrigger,
          canViewPage: (id) => canPrincipalViewPage(auth, id),
          isAgentClosed: (id) => isChatPageClosedTo(auth, id),
          dueDate: task.dueDate,
          timezone: resolvedTimezone,
        });
      }

      // Title is owned by the linked page — sync there when it changes.
      if (trimmedTitle !== undefined) {
        const [linkedPage] = await tx
          .select({ revision: pages.revision })
          .from(pages)
          .where(eq(pages.id, existingTask.pageId))
          .limit(1);

        if (linkedPage) {
          const mutationResult = await applyPageMutation({
            pageId: existingTask.pageId,
            operation: 'update',
            updates: { title: trimmedTitle },
            updatedFields: ['title'],
            expectedRevision: linkedPage.revision,
            context: {
              userId,
              actorEmail: actorInfo.actorEmail,
              actorDisplayName: actorInfo.actorDisplayName ?? undefined,
              metadata: {
                taskId,
                taskListId: taskList?.id,
                taskListPageId: pageId,
              },
            },
            tx,
          });
          deferredTrigger = mutationResult.deferredTrigger;
          linkedPageUpdated = true;
        }
      }

      // Handle multiple assignees update
      if (Array.isArray(assigneeIds)) {
        // Delete existing assignees
        await tx.delete(taskAssignees).where(eq(taskAssignees.taskId, taskId));

        // Insert new assignees
        const assigneeRows: { taskId: string; userId?: string; agentPageId?: string }[] = [];
        for (const entry of assigneeIds) {
          if (entry.type === 'user' && entry.id) {
            assigneeRows.push({ taskId, userId: entry.id });
          } else if (entry.type === 'agent' && entry.id) {
            assigneeRows.push({ taskId, agentPageId: entry.id });
          }
        }

        if (assigneeRows.length > 0) {
          await tx.insert(taskAssignees).values(assigneeRows);
        }

        // Update legacy fields to first user/agent for backward compat
        const firstUser = assigneeIds.find((a: { type: string }) => a.type === 'user');
        const firstAgent = assigneeIds.find((a: { type: string }) => a.type === 'agent');
        await tx.update(taskItems).set({
          assigneeId: firstUser?.id || null,
          assigneeAgentId: firstAgent?.id || null,
        }).where(eq(taskItems.id, taskId));
      } else if (assigneeId !== undefined || assigneeAgentId !== undefined) {
        // Legacy single-assignee update: sync to junction table
        await tx.delete(taskAssignees).where(eq(taskAssignees.taskId, taskId));

        const assigneeRows: { taskId: string; userId?: string; agentPageId?: string }[] = [];
        const newAssigneeId = assigneeId !== undefined ? (assigneeId || null) : existingTask.assigneeId;
        const newAgentId = assigneeAgentId !== undefined ? (assigneeAgentId || null) : existingTask.assigneeAgentId;

        if (newAssigneeId) {
          assigneeRows.push({ taskId, userId: newAssigneeId });
        }
        if (newAgentId) {
          assigneeRows.push({ taskId, agentPageId: newAgentId });
        }

        if (assigneeRows.length > 0) {
          await tx.insert(taskAssignees).values(assigneeRows);
        }
      }

      return [task];
    });
    deferredTrigger?.();
  } catch (error) {
    if (error instanceof AgentTriggerInputError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof PageRevisionMismatchError) {
      return NextResponse.json(
        {
          error: error.message,
          currentRevision: error.currentRevision,
          expectedRevision: error.expectedRevision,
        },
        { status: error.expectedRevision === undefined ? 428 : 409 }
      );
    }
    throw error;
  }

  // Clamp to a slot in the list and move the task's page, matching the reorder_task
  // tool. The write lands on pages.position — the single ordering rail (#2143).
  if (position !== undefined) {
    await reorderTaskPeers(pageId, taskId, position, { userId }, viewableByPrincipal(auth));
  }

  // Task trigger cascades (after transaction commits)
  if (dueDate !== undefined) {
    void syncTaskDueDateTrigger(taskId, parsedDueDate);
  }
  if (statusMovedToDone) {
    void cancelTaskDueDateTrigger(taskId, 'Task completed before due date');
    void fireCompletionTrigger(taskId);
  }

  // Fetch with relations (including assignees)
  const fetchedTask = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, updatedTask.id),
    with: {
      assignee: {
        columns: { id: true, name: true, image: true, accountType: true },
      },
      assigneeAgent: {
        columns: { id: true, title: true, type: true },
      },
      user: {
        columns: { id: true, name: true, image: true, accountType: true },
      },
      page: {
        columns: { id: true, title: true, position: true },
      },
      assignees: {
        with: {
          user: {
            columns: { id: true, name: true, image: true, accountType: true },
          },
          agentPage: {
            columns: { id: true, title: true, type: true },
          },
        },
      },
    },
  });

  if (!fetchedTask) {
    return NextResponse.json({ error: 'Task not found after update' }, { status: 404 });
  }

  const [taskWithRelations] = await hideAgentTitles([await decryptTaskUserRelationsOne(fetchedTask)], viewableByPrincipal(auth));

  const responseTitle = taskWithRelations.page?.title ?? '';

  // Send notification if assignee was changed to a new user
  if (assigneeId !== undefined && assigneeId !== existingTask.assigneeId && assigneeId !== null) {
    void createTaskAssignedNotification(
      assigneeId,
      taskId,
      responseTitle,
      pageId,
      userId
    ).catch((error: unknown) => loggers.api.error('Failed to send task assignment notification:', error as Error));
  }

  // Send notifications for newly added user assignees (multi-assignee path)
  if (Array.isArray(assigneeIds)) {
    const previousUserIds = new Set(existingAssignees.map(a => a.userId).filter(Boolean));
    const newUserIds = assigneeIds
      .filter((a: { type: string; id: string }) => a.type === 'user' && a.id !== userId && !previousUserIds.has(a.id))
      .map((a: { id: string }) => a.id);
    for (const newUserId of newUserIds) {
      void createTaskAssignedNotification(
        newUserId,
        taskId,
        responseTitle,
        pageId,
        userId
      ).catch((error: unknown) => loggers.api.error('Failed to send task assignment notification:', error as Error));
    }
  }

  // Surface the trigger created/updated by an inline agentTrigger — otherwise
  // the response is indistinguishable from an update that touched no trigger.
  const responseBody = {
    ...taskWithRelations,
    title: responseTitle,
    // Sourced from the linked page — the single ordering rail (#2143).
    position: taskWithRelations.page?.position ?? 0,
    // nowRunsAsSaver is for the AI tools' own answer (undefined: left out of the JSON).
    ...(agentTriggerResult ? { agentTrigger: { ...agentTriggerResult, nowRunsAsSaver: undefined } } : {}),
  };

  // Broadcast events
  const broadcasts: Promise<void>[] = [
    broadcastTaskEvent({
      type: 'task_updated',
      taskId,
      taskListId: taskList?.id,
      userId,
      pageId,
      // Names nothing: the room can hold people who cannot open the task or its agent, and clients
      // refetch. `updatedAt` is how a tab knows its own write.
      data: { id: taskId, updatedAt: taskWithRelations.updatedAt },
    }),
  ];

  if (linkedPageUpdated && taskListPage) {
    broadcasts.push(
      broadcastPageEvent(
        createPageEventPayload(taskListPage.driveId, existingTask.pageId, 'updated', {
          title: trimmedTitle,
        }),
      ),
    );
  }

  await Promise.all(broadcasts);

  const auditFields = [...Object.keys(updates), ...(trimmedTitle !== undefined ? ['title'] : [])];
  auditRequest(req, { eventType: 'data.write', userId, resourceType: 'task', resourceId: taskId, details: { action: 'update_task', pageId, updatedFields: auditFields } });

  return NextResponse.json(responseBody);
}

/**
 * DELETE /api/pages/[pageId]/tasks/[taskId]
 * "Delete" a task by trashing its linked page
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ pageId: string; taskId: string }> }
) {
  const { pageId, taskId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  // Check edit permission
  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({
      error: 'You need edit permission to delete tasks',
    }, { status: 403 }));
  }

  // Get task list page for driveId
  const taskListPage = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { driveId: true },
  });

  // Look up task list for broadcast metadata
  const taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  // Verify task exists and its page is a direct child of this task list page
  const existingTask = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, taskId),
    with: {
      page: { columns: { title: true, parentId: true } },
    },
  });

  // Editing the list does not open its tasks: each is a page of its own
  if (!existingTask || existingTask.page?.parentId !== pageId || !(await canPrincipalViewPage(auth, existingTask.pageId))) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  const linkedPageId = existingTask.pageId;
  const existingTitle = existingTask.page?.title ?? '';

  // Task has a linked page - trash the page
  const actorInfo = await getActorInfo(userId);
  const [linkedPage] = await db
    .select({ revision: pages.revision })
    .from(pages)
    .where(eq(pages.id, linkedPageId))
    .limit(1);

  if (linkedPage) {
    try {
      await applyPageMutation({
        pageId: linkedPageId,
        operation: 'trash',
        updates: { isTrashed: true, trashedAt: new Date() },
        updatedFields: ['isTrashed', 'trashedAt'],
        expectedRevision: linkedPage.revision,
        context: {
          userId,
          actorEmail: actorInfo.actorEmail,
          actorDisplayName: actorInfo.actorDisplayName ?? undefined,
          metadata: {
            taskId,
            taskListId: taskList?.id,
            taskListPageId: pageId,
          },
        },
      });
    } catch (error) {
      if (error instanceof PageRevisionMismatchError) {
        return NextResponse.json(
          {
            error: error.message,
            currentRevision: error.currentRevision,
            expectedRevision: error.expectedRevision,
          },
          { status: error.expectedRevision === undefined ? 428 : 409 }
        );
      }
      throw error;
    }
  }

  // Disable triggers before hard-deleting the task row: task_triggers cascades on
  // taskItemId, so deleting first would wipe the rows this helper needs to read.
  await disableTaskTriggers(taskId, 'Task deleted');

  // Hard-delete the task row (REST parity with the internal delete_task tool) —
  // trashing the linked page alone left a resurrectable "deleted" task: restoring
  // the trashed page brought the task back since the taskItems row still existed.
  await db.delete(taskItems).where(eq(taskItems.id, taskId));

  // Broadcast events
  const broadcasts: Promise<void>[] = [
    broadcastTaskEvent({
      type: 'task_deleted',
      taskId,
      taskListId: taskList?.id,
      userId,
      pageId,
      data: { id: taskId },
    }),
  ];

  if (linkedPage && taskListPage) {
    broadcasts.push(
      broadcastPageEvent(
        createPageEventPayload(taskListPage.driveId, linkedPageId, 'trashed', {
          title: existingTitle,
          parentId: pageId,
        }),
      ),
    );
  }

  await Promise.all(broadcasts);

  // Only the task's own page went to the trash.
  const site = await unpublishTrashed([linkedPageId], {
    below: false,
    canView: (id) => canPrincipalViewPage(auth, id),
    canEdit: (id) => canPrincipalEditPage(auth, id),
  });

  auditRequest(req, { eventType: 'data.delete', userId, resourceType: 'task', resourceId: taskId, details: { action: 'delete_task', pageId, unpublished: site.unpublished } });

  return NextResponse.json({ success: true, ...trashedSiteFields(site) });
}
