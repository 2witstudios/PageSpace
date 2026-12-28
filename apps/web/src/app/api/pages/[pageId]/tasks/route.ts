import { NextResponse } from 'next/server';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db'
import { eq, and, or, desc, asc, inArray, notInArray, count, ilike, gt, lte, sql } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { taskLists, taskItems, taskStatusConfigs, taskAssignees } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { createTaskTriggerWorkflow, type TaskTriggerWorkflowResult } from '@/lib/workflows/task-trigger-helpers';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope } from '@/lib/auth';
import { isChatPageClosedTo } from '@/lib/auth/chat-page-scope';
import { canPrincipalViewPage, canPrincipalEditPage } from '@/lib/auth'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { broadcastTaskEvent, broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { getActorInfo, logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { createTaskAssignedNotification } from '@pagespace/lib/notifications/notifications';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { computeHasContent } from './task-utils';
import { parseTaskDateInput, isStartAfterDue, START_AFTER_DUE_ERROR } from '@/lib/tasks/task-dates';
import { resolveVisibleSlot } from '@/lib/tasks/visible-slot';
import { hideAgentTitles } from '@/lib/tasks/hide-agent-titles';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';
import { getSubTaskCountsByPageId } from '@/lib/tasks/subtask-counts';
import { backfillMissingTaskItems, seedInheritedTaskStatusConfigs, resolveSeedStatus, resolveSeedCompletedAt } from '@/services/api/task-sync-service';
import { compareByPagePosition, computeTaskMovePosition } from '@/services/api/task-ordering';
import { reorderTaskListChildPages } from '@/services/api/task-reorder-service';
import { computeReorderPlan } from '@pagespace/lib/services/reorder';
import { resolveTimezone } from '@/lib/ai/core/personalization-utils';
import { isNaiveISODatetime } from '@/lib/ai/core/timestamp-utils';
import { decryptTaskUserRelations, decryptTaskUserRelationsOne } from '@/lib/tasks/decrypt-task-relations';
import { escapeLikePattern } from '@pagespace/lib/db/like-pattern';
import { parseTaskQuerySpec } from './query-spec';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { readPlacementHomes, readTaskBlockers, readTaskPlacements, readOtherTaskPlacements } from '@/lib/tasks/task-relationships';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * Get or create task list for a page, ensuring default status configs exist
 */
async function getOrCreateTaskListForPage(pageId: string, userId: string) {
  // Check if task list exists for this page
  let taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  // If not, create one with default status configs
  if (!taskList) {
    taskList = await db.transaction(async (tx) => {
      const [created] = await tx.insert(taskLists).values({
        userId,
        pageId,
        title: 'Task List',
        status: 'pending',
      }).returning();

      // Inherit the nearest ancestor task list's vocabulary rather than always
      // seeding the four defaults. A sub-list born with a different status set
      // from its parent is what makes a nested status dropdown produce slugs the
      // PATCH route rejects — see seedInheritedTaskStatusConfigs.
      await seedInheritedTaskStatusConfigs(tx, created.id, pageId);

      return created;
    });
  } else {
    // Ensure status configs exist for existing task lists (migration path)
    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const existingConfigs = await db.query.taskStatusConfigs.findMany({
      where: eq(taskStatusConfigs.taskListId, taskList.id),
    });

    if (existingConfigs.length === 0) {
      // Same inheritance as the create path: a legacy list left half-initialized
      // should come back with its ancestor's vocabulary, not the defaults.
      //
      // In one transaction, as on the agent read paths: the seed writes twice —
      // the configs, then the rows conformed to them — and this repair only ever
      // runs while the vocabulary is empty. Commit the configs without the rows
      // and those rows hold a slug their own list does not define, permanently,
      // because no later read comes back for them.
      const listId = taskList.id;
      await db.transaction((tx) => seedInheritedTaskStatusConfigs(tx, listId, pageId));
    }
  }

  return taskList;
}

/**
 * GET /api/pages/[pageId]/tasks
 * Fetch all tasks for a TASK_LIST page, including status configs and assignees
 */
export async function GET(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  // Check view permission
  const canView = await canPrincipalViewPage(auth, pageId);
  if (!canView) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({
      error: 'You need view permission to access this task list',
    }, { status: 403 }));
  }

  // Get or create task list (also ensures default status configs)
  const taskList = await getOrCreateTaskListForPage(pageId, userId);

  // Parse query params for filtering + pagination bounds
  const url = new URL(req.url);
  const { status, statusGroup, perStatus, assigneeId, search, sortOrder, limit, offset } = parseTaskQuerySpec(url.searchParams);

  // Fetch status configs for this task list
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const statusConfigs = await db.query.taskStatusConfigs.findMany({
    where: eq(taskStatusConfigs.taskListId, taskList.id),
    orderBy: [asc(taskStatusConfigs.position)],
  });

  // Derive tasks from pages that are direct TASK_LIST children of this page
  const childPages = await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(
      eq(pages.parentId, pageId),
      eq(pages.type, 'TASK_LIST'),
      eq(pages.isTrashed, false),
    ));
  const allChildPageIds = childPages.map(p => p.id);
  // Opening the list opens no task in it: each task page is checked itself
  const readViewable = viewableByPrincipal(auth);
  const viewableChildIds = await readViewable(allChildPageIds);
  const childPageIds = allChildPageIds.filter(id => viewableChildIds.has(id));
  const includeRelationships = req.headers.get('x-pagespace-task-relationships') === '1';
  const placements = includeRelationships
    ? await readTaskPlacements(auth, pageId, { status, statusGroup, perStatus, assigneeId, search, sortOrder, limit, offset })
    : [];

  const emptyTasksResponse = () => NextResponse.json({
    taskList: {
      id: taskList.id,
      title: taskList.title,
      description: taskList.description,
      status: taskList.status,
      updatedAt: taskList.updatedAt,
    },
    tasks: [],
    statusConfigs,
    hasMore: false,
  });

  // Self-heal: any TASK_LIST child missing its task_items row (created or moved via a
  // path that skipped the sync) gets backfilled here so it always shows up as a task.
  if (allChildPageIds.length > 0) await backfillMissingTaskItems(db, { parentId: pageId, childPageIds: allChildPageIds, userId });

  if (childPageIds.length === 0 && placements.length === 0) {
    return emptyTasksResponse();
  }

  // Phase 1: a lightweight join resolves the ordered (by pages.position, the single
  // ordering rail — #2143), filtered, bounded set of task ids — this is what keeps
  // the query from pulling every task into memory (the OOM crash this route caused).
  // Phase 2 hydrates only those ids' relations.
  const positionOrder = sortOrder === 'desc' ? desc(pages.position) : asc(pages.position);

  // The Active / Completed tabs filter in SQL so a page of results is a page of
  // matching tasks — filtering after the fetch let completed rows crowd active ones
  // out of the first page. A slug no config classifies counts as active, matching the
  // client's isCompletedStatus.
  const doneSlugs = statusConfigs.filter(c => c.group === 'done').map(c => c.slug);
  let statusGroupCondition;
  if (statusGroup === 'active' && doneSlugs.length > 0) {
    statusGroupCondition = notInArray(taskItems.status, doneSlugs);
  } else if (statusGroup === 'completed') {
    statusGroupCondition = doneSlugs.length > 0 ? inArray(taskItems.status, doneSlugs) : sql`false`;
  }

  const filterConditions = and(
    placements.length === 0
      ? and(inArray(taskItems.pageId, childPageIds), statusGroupCondition)
      : or(
        and(inArray(taskItems.pageId, childPageIds), statusGroupCondition),
        inArray(taskItems.id, placements.map(({ taskId }) => taskId)),
      ),
    status ? eq(taskItems.status, status) : undefined,
    assigneeId ? eq(taskItems.assigneeId, assigneeId) : undefined,
    search ? ilike(pages.title, `%${escapeLikePattern(search)}%`) : undefined,
  );

  // Requesting one row past the page lets the response report `hasMore` (for the
  // frontend's Load More) without a separate COUNT(*) query. In perStatus mode the
  // window is per column instead — rank within status — so `hasMore` means "some
  // column has rows beyond this window", which is what the board's Load More needs.
  // A page is then up to limit × (number of statuses) rows; limit is capped, and a
  // list's status vocabulary is small.
  let boundedTaskIds: string[];
  let hasMore: boolean;
  if (perStatus) {
    const ranked = db
      .select({
        id: taskItems.id,
        rank: sql<number>`row_number() over (partition by ${taskItems.status} order by ${positionOrder}, ${taskItems.id})`.as('rank'),
      })
      .from(taskItems)
      .innerJoin(pages, eq(pages.id, taskItems.pageId))
      .where(filterConditions)
      .as('ranked');
    const pageEnd = offset + limit;
    // One window pass: the row just past the page (rank pageEnd + 1) in any column is the
    // `hasMore` signal, costing at most one extra row per column.
    const rankedRows = await db
      .select({ id: ranked.id, rank: ranked.rank })
      .from(ranked)
      .where(and(gt(ranked.rank, offset), lte(ranked.rank, pageEnd + 1)));
    hasMore = rankedRows.some(r => r.rank > pageEnd);
    boundedTaskIds = rankedRows.filter(r => r.rank <= pageEnd).map(r => r.id);
  } else {
    const orderedIdRows = await db
      .select({ id: taskItems.id })
      .from(taskItems)
      .innerJoin(pages, eq(pages.id, taskItems.pageId))
      .where(filterConditions)
      // taskItems.id is a tiebreaker, not a sort key the user chose: without it, two tasks
      // sharing a position (e.g. a read-then-write race in POST's nextPosition, or backfilled
      // pages that never got a distinct one) have no guaranteed stable order across repeated
      // LIMIT/OFFSET calls, so paging (offset=0, then offset=100) can skip or duplicate rows.
      .orderBy(positionOrder, asc(taskItems.id))
      .limit(limit + 1)
      .offset(offset);
    hasMore = orderedIdRows.length > limit;
    boundedTaskIds = orderedIdRows.slice(0, limit).map(r => r.id);
  }

  if (boundedTaskIds.length === 0) {
    return emptyTasksResponse();
  }

  // Phase 2: hydrate the 5 relations only for the bounded page of ids from phase 1.
  // The explicit `limit` is redundant with `boundedTaskIds` already being capped at phase 1
  // — kept as defense-in-depth so this call stays bounded even if that invariant is ever
  // broken upstream, and so it stays self-evidently bounded to a lint rule scanning for one.
  const query = db.query.taskItems.findMany({
    where: inArray(taskItems.id, boundedTaskIds),
    limit: boundedTaskIds.length,
    columns: {
      id: true,
      userId: true,
      assigneeId: true,
      assigneeAgentId: true,
      pageId: true,
      status: true,
      priority: true,
      startDate: true,
      dueDate: true,
      metadata: true,
      completedAt: true,
      createdAt: true,
      updatedAt: true,
    },
    with: {
      assignee: {
        columns: {
          id: true,
          name: true,
          image: true,
          accountType: true,
        },
      },
      assigneeAgent: {
        columns: {
          id: true,
          title: true,
          type: true,
        },
      },
      user: {
        columns: {
          id: true,
          name: true,
          image: true,
          accountType: true,
        },
      },
      page: {
        columns: {
          id: true,
          title: true,
          type: true,
          isTrashed: true,
          position: true,
          content: true,
        },
      },
      assignees: {
        with: {
          user: {
            columns: {
              id: true,
              name: true,
              image: true,
              accountType: true,
            },
          },
          agentPage: {
            columns: {
              id: true,
              title: true,
              type: true,
            },
          },
        },
      },
    },
  });

  const tasks = await hideAgentTitles(await decryptTaskUserRelations(await query), readViewable);

  // Phase 2's `inArray` hydration does not preserve phase 1's order, so re-apply it
  // here against the same rail and the same id tiebreaker.
  tasks.sort((a, b) => compareByPagePosition(a, b, sortOrder));

  // Ground-truth active trigger count from task_triggers so badges don't go
  // stale when an agent page is trashed: the workflows row cascade-deletes,
  // which in turn cascade-deletes the task_triggers row.
  const triggerCountByTaskId = new Map<string, number>();
  if (tasks.length > 0) {
    const taskIdList = tasks.map((t) => t.id);
    const triggerRows = await db
      .select({ taskItemId: taskTriggers.taskItemId, total: count() })
      .from(taskTriggers)
      .where(and(
        inArray(taskTriggers.taskItemId, taskIdList),
        eq(taskTriggers.isEnabled, true),
      ))
      .groupBy(taskTriggers.taskItemId);
    for (const row of triggerRows) {
      triggerCountByTaskId.set(row.taskItemId, Number(row.total));
    }
  }

  // Batch-count sub-tasks (total + completed) for each task's linked page via pages.parentId
  const subTaskCountsByPageId = await getSubTaskCountsByPageId(
    tasks.map(t => t.pageId).filter((id): id is string => !!id),
    readViewable,
  );
  const [placementHomes, blockers, otherPlacements] = includeRelationships ? await Promise.all([
    readPlacementHomes(auth, placements.filter(({ taskId }) => boundedTaskIds.includes(taskId))),
    readTaskBlockers(auth, boundedTaskIds),
    readOtherTaskPlacements(auth, pageId, boundedTaskIds),
  ]) : [];

  const enrichedTasks = tasks.map(({ page, ...t }) => ({
    ...t,
    // Sourced from the linked page — the single ordering rail (#2143).
    position: page?.position ?? 0,
    title: page?.title ?? '',
    activeTriggerCount: triggerCountByTaskId.get(t.id) ?? 0,
    hasContent: computeHasContent(page?.content),
    subTaskCount: subTaskCountsByPageId.get(t.pageId ?? '')?.total ?? 0,
    subTaskCompletedCount: subTaskCountsByPageId.get(t.pageId ?? '')?.completed ?? 0,
    ...(placementHomes?.has(t.id) ? { homeList: placementHomes.get(t.id) } : {}),
    ...(otherPlacements?.has(t.id) ? { otherPlacements: otherPlacements.get(t.id) } : {}),
    ...(blockers?.has(t.id) ? { blockers: blockers.get(t.id) } : {}),
    page: page ? { id: page.id, type: page.type, isTrashed: page.isTrashed, position: page.position } : null,
  }));

  return NextResponse.json({
    taskList: {
      id: taskList.id,
      title: taskList.title,
      description: taskList.description,
      status: taskList.status,
      updatedAt: taskList.updatedAt,
    },
    tasks: enrichedTasks,
    statusConfigs,
    hasMore,
  });
}

/**
 * POST /api/pages/[pageId]/tasks
 * Create a new task with an auto-created document page
 * Supports multiple assignees via assigneeIds array
 */
export async function POST(req: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const writeScopeError = await checkMCPPageScope(auth, pageId);
  if (writeScopeError) return writeScopeError;

  // Check edit permission
  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({
      error: 'You need edit permission to add tasks',
    }, { status: 403 }));
  }

  const body = await req.json();
  const {
    title,
    status,
    priority,
    assigneeId,
    assigneeAgentId,
    assigneeIds,
    dueDate,
    startDate,
    note,
    position,
    timezone,
    agentTrigger,
  } = body;

  if (!title || typeof title !== 'string' || title.trim().length === 0) {
    return NextResponse.json({ error: 'Title is required' }, { status: 400 });
  }

  // Get the task list page to find its driveId
  const taskListPage = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { id: true, driveId: true },
  });

  if (!taskListPage) {
    return NextResponse.json({ error: 'Task list page not found' }, { status: 404 });
  }

  // Validate assigneeAgentId if provided (legacy single agent)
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

    if (agentPage.driveId !== taskListPage.driveId) {
      return NextResponse.json({ error: 'Agent must be in the same drive as the task list' }, { status: 400 });
    }
  }

  // Validate agent trigger shape (business logic validation done by createTaskTriggerWorkflow)
  if (agentTrigger) {
    if (!taskListPage.driveId) {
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
    if (triggerType === 'due_date' && !dueDate) {
      return NextResponse.json({ error: 'Due date is required for due_date triggers' }, { status: 400 });
    }
    if (agentTrigger.contextPageIds && (!Array.isArray(agentTrigger.contextPageIds) || agentTrigger.contextPageIds.length > 10)) {
      return NextResponse.json({ error: 'contextPageIds must be an array of at most 10 page IDs' }, { status: 400 });
    }
    // Normalize triggerType for downstream
    agentTrigger.triggerType = triggerType;
  }

  // Get or create task list
  const taskList = await getOrCreateTaskListForPage(pageId, userId);

  // Validate status against task list's status configs
  let initialCompletedAt: Date | null = null;
  if (status) {
    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const validStatuses = await db.query.taskStatusConfigs.findMany({
      where: eq(taskStatusConfigs.taskListId, taskList.id),
      columns: { slug: true, group: true },
    });
    const validSlugs = validStatuses.map(s => s.slug);
    if (validSlugs.length > 0 && !validSlugs.includes(status)) {
      return NextResponse.json({ error: `Invalid status "${status}". Valid statuses: ${validSlugs.join(', ')}` }, { status: 400 });
    }
    const matchedConfig = validStatuses.find(s => s.slug === status);
    if (matchedConfig?.group === 'done' || (!matchedConfig && status === 'completed')) {
      initialCompletedAt = new Date();
    }
  }

  // Get highest position for the new page. `pages.position` is the single ordering
  // rail (#2143).
  const lastChildPage = await db.query.pages.findFirst({
    where: and(eq(pages.parentId, pageId), eq(pages.isTrashed, false)),
    orderBy: [desc(pages.position)],
  });

  const nextPosition = (lastChildPage?.position ?? 0) + 1;

  // A caller-supplied `position` is resolved against the current siblings up front
  // and applied to the insert directly, in the same transaction — not as a second
  // move afterward. A split commit (insert, then a separate move transaction) would
  // let a mid-flight failure leave a task the client sees as failed but that a retry
  // would then duplicate.
  const newTaskPageId = createId();
  let initialPagePosition = nextPosition;
  let densifyPlan: Extract<ReturnType<typeof computeTaskMovePosition>, { kind: 'densify' }> | undefined;
  if (typeof position === 'number') {
    const taskListPeers = await db
      .select({ id: pages.id, position: pages.position })
      .from(pages)
      .where(and(eq(pages.parentId, pageId), eq(pages.type, 'TASK_LIST'), eq(pages.isTrashed, false)))
      .orderBy(asc(pages.position), asc(pages.id));
    const { targetIndex } = await resolveVisibleSlot(taskListPeers.map(p => p.id), newTaskPageId, position, viewableByPrincipal(auth));
    const plan = computeTaskMovePosition({ peers: taskListPeers, movedId: newTaskPageId, targetIndex });
    if (plan.kind === 'single') {
      initialPagePosition = plan.position;
    } else {
      densifyPlan = plan;
    }
  }

  // Determine primary assignee for backward compat fields (derive from assigneeIds if present)
  const primaryAssigneeId = assigneeId || assigneeIds?.find((a: { type: string }) => a.type === 'user')?.id || null;
  const primaryAgentId = assigneeAgentId || assigneeIds?.find((a: { type: string }) => a.type === 'agent')?.id || null;

  // Resolve the timezone once, up front: explicit body value wins, else the
  // caller's profile timezone, else UTC — matching the internal create_task tool.
  //
  // Needed for the trigger workflow AND for reading the due date: a naive
  // "2026-02-19T19:00:00" is a wall-clock time that means nothing without a
  // zone. Resolving only for the trigger would leave the due date itself read
  // in the server's zone (#2404). An absolute due date needs no zone, so the
  // profile lookup stays skipped in the common case.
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
  if (isStartAfterDue(parsedStartDate, parsedDueDate)) {
    return NextResponse.json({ error: START_AFTER_DUE_ERROR }, { status: 400 });
  }

  // Create task and its document page in a transaction
  const result = await db.transaction(async (tx) => {
    // Resolve the default from the LIST's own vocabulary rather than hardcoding
    // 'pending'. Sub-lists now inherit their ancestor's statuses, so a list
    // customised to e.g. icebox/building/shipped does not define 'pending' at
    // all — writing it would produce exactly the orphaned-status row that
    // normalizeStatusForList exists to prevent: unclassifiable by
    // isCompletedStatus, and rendered by the dropdown's raw-slug fallback with
    // no matching option. addTaskItemUnderParent already resolves it this way.
    const seedStatus = status || await resolveSeedStatus(tx, taskList.id);
    // A resolved default can itself be a done-group slug: resolveSeedStatus
    // falls back to the first config by position, and a vocabulary with no
    // open status leaves that in the done group. Without stamping completedAt
    // the row reads as complete to isCompletedStatus while the parent's
    // subTaskCompletedCount — which counts `completedAt IS NOT NULL` — does not
    // see it, and the two drift apart.
    const seedCompletedAt = status
      ? initialCompletedAt
      : await resolveSeedCompletedAt(tx, taskList.id, seedStatus);
    // Create task list page (description + sub-tasks live here)
    const [taskPage] = await tx.insert(pages).values({
      id: newTaskPageId,
      title: title.trim(),
      type: 'TASK_LIST',
      parentId: pageId,
      driveId: taskListPage.driveId,
      content: '',
      position: initialPagePosition,
      updatedAt: new Date(),
    }).returning();

    // Create task metadata — list membership is derived from pages.parentId
    const [newTask] = await tx.insert(taskItems).values({
      userId,
      pageId: taskPage.id,
      status: seedStatus,
      priority: priority || 'medium',
      assigneeId: primaryAssigneeId,
      assigneeAgentId: primaryAgentId,
      startDate: parsedStartDate,
      dueDate: parsedDueDate,
      completedAt: seedCompletedAt,
      metadata: {
        createdAt: new Date().toISOString(),
        note,
      },
    }).returning();

    // Create assignees in junction table
    const assigneeRows: { taskId: string; userId?: string; agentPageId?: string }[] = [];

    // Handle new assigneeIds array (format: [{ type: 'user'|'agent', id: string }])
    if (Array.isArray(assigneeIds) && assigneeIds.length > 0) {
      for (const entry of assigneeIds) {
        if (entry.type === 'user' && entry.id) {
          assigneeRows.push({ taskId: newTask.id, userId: entry.id });
        } else if (entry.type === 'agent' && entry.id) {
          assigneeRows.push({ taskId: newTask.id, agentPageId: entry.id });
        }
      }
    } else {
      // Backward compat: populate junction table from legacy single-assignee fields
      if (primaryAssigneeId) {
        assigneeRows.push({ taskId: newTask.id, userId: primaryAssigneeId });
      }
      if (primaryAgentId) {
        assigneeRows.push({ taskId: newTask.id, agentPageId: primaryAgentId });
      }
    }

    if (assigneeRows.length > 0) {
      await tx.insert(taskAssignees).values(assigneeRows);
    }

    // Create agent trigger workflow if requested
    let agentTriggerResult: TaskTriggerWorkflowResult | undefined;
    if (agentTrigger && taskListPage.driveId) {
      agentTriggerResult = await createTaskTriggerWorkflow({
        database: tx,
        driveId: taskListPage.driveId,
        userId,
        taskId: newTask.id,
        taskMetadata: newTask.metadata as Record<string, unknown> | null,
        agentTrigger,
        canViewPage: (id) => canPrincipalViewPage(auth, id),
        isAgentClosed: (id) => isChatPageClosedTo(auth, id),
        dueDate: parsedDueDate,
        timezone: resolvedTimezone,
      });
    }

    // A densify plan (the float4 gap between the target slot's neighbours could no
    // longer be split) re-derives every sibling's position in the same transaction
    // as the insert, so the whole placement — new row included — commits atomically.
    if (densifyPlan) {
      await reorderTaskListChildPages(tx, pageId, computeReorderPlan([...densifyPlan.positions]));
    }

    return { task: newTask, page: taskPage, agentTriggerResult };
  }).catch((error: unknown) => {
    // The transaction rolled back: a refused trigger creates no task.
    if (error instanceof AgentTriggerInputError) return { refused: error.message };
    throw error;
  });
  if ('refused' in result) return NextResponse.json({ error: result.refused }, { status: 400 });

  // Densify overwrote the insert's position for every sibling including the new
  // page; everything else already landed on `initialPagePosition` at insert time.
  const createdPosition = densifyPlan
    ? densifyPlan.positions.find(p => p.id === newTaskPageId)?.position ?? result.page.position
    : result.page.position;

  // Fetch task with relations (including assignees)
  const fetchedTask = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, result.task.id),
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
        columns: { id: true, title: true },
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
  const decryptedTask = await decryptTaskUserRelationsOne(fetchedTask);
  const [taskWithRelations] = decryptedTask ? await hideAgentTitles([decryptedTask], viewableByPrincipal(auth)) : [];

  const createdTitle = result.page.title;

  // Notify newly assigned users (self-assign guard is inside createTaskAssignedNotification)
  const assignedUserIds = (taskWithRelations?.assignees ?? [])
    .map(a => a.userId)
    .filter((id): id is string => !!id);
  for (const assignedUserId of assignedUserIds) {
    void createTaskAssignedNotification(
      assignedUserId,
      result.task.id,
      createdTitle,
      pageId,
      userId
    ).catch((error: unknown) => loggers.api.error('Failed to send task assignment notification:', error as Error));
  }

  // Broadcast events
  await Promise.all([
    broadcastTaskEvent({
      type: 'task_added',
      taskId: result.task.id,
      taskListId: taskList.id,
      userId,
      pageId,
      // Names nothing: the room can hold people who cannot open the task, and clients refetch
      data: { id: result.task.id, pageId: result.page.id },
    }),
    broadcastPageEvent(
      createPageEventPayload(taskListPage.driveId, result.page.id, 'created', {
        parentId: pageId,
        title: createdTitle,
        type: 'TASK_LIST',
      }),
    ),
  ]);

  // Log task creation for compliance (fire-and-forget)
  const actorInfo = await getActorInfo(userId);
  logPageActivity(userId, 'create', {
    id: result.page.id,
    title: createdTitle,
    driveId: taskListPage.driveId,
  }, {
    ...actorInfo,
    metadata: {
      taskId: result.task.id,
      taskListId: taskList.id,
      taskListPageId: pageId,
    },
  });

  auditRequest(req, { eventType: 'data.write', userId, resourceType: 'task', resourceId: result.task.id, details: { pageId } });

  return NextResponse.json({
    ...taskWithRelations,
    position: createdPosition,
    title: createdTitle,
    pageId: result.page.id,
    // nowRunsAsSaver and armed are for the AI tools' own answer (undefined: left out of the JSON).
    ...(result.agentTriggerResult ? { agentTrigger: { ...result.agentTriggerResult, nowRunsAsSaver: undefined, armed: undefined } } : {}),
  }, { status: 201 });
}
