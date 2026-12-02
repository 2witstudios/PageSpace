import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, asc, desc, inArray } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { taskLists, taskStatusConfigs, taskItems } from '@pagespace/db/schema/tasks';
import { seedInheritedTaskStatusConfigs, resolveInheritedStatusSeed } from '@/services/api/task-sync-service';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope } from '@/lib/auth';
import { canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { broadcastTaskEvent } from '@/lib/websocket';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const MAX_WIP_LIMIT = 999;
const WIP_LIMIT_ERROR = `wipLimit must be a positive integer no greater than ${MAX_WIP_LIMIT}, or null`;

/**
 * Normalise a status's advisory WIP limit from an unvalidated body.
 * Absent (undefined) or null → null (no limit); PUT checks presence itself so an
 * absent field leaves the stored value alone. A positive integer up to
 * MAX_WIP_LIMIT is kept. Anything else is invalid. The limit is advisory only:
 * no write path ever refuses a status move because a column is over it.
 */
function parseWipLimit(input: unknown): { ok: true; value: number | null } | { ok: false } {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > MAX_WIP_LIMIT) {
    return { ok: false };
  }
  return { ok: true, value: input };
}

/**
 * GET /api/pages/[pageId]/tasks/statuses
 * Get all status configs for a task list
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ pageId: string }> }
) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  const canView = await canPrincipalViewPage(auth, pageId);
  if (!canView) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
  }

  const taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  if (!taskList) {
    // No list row yet, so preview what this page WOULD be seeded with rather
    // than the four built-ins. Since sub-lists inherit their ancestor's
    // vocabulary, the built-ins are the right answer only for a page with no
    // task-list ancestor — everywhere else this screen was naming four statuses
    // that were never going to exist, one function above the POST that seeds the
    // inherited set. A read: resolveInheritedStatusSeed only walks and reads.
    //
    // It discloses an ancestor's status names to a principal who may not be able
    // to view that ancestor — but only the same names this very route returns
    // once anything has initialised the list, with no ancestor check either.
    // The preview is earlier, not wider. (See the note on
    // resolveInheritedStatusSeed for why the seed itself is not gated.) The walk
    // is bounded at STATUS_INHERITANCE_MAX_DEPTH and runs only for a page that
    // has no list row yet, which is once.
    const seed = await resolveInheritedStatusSeed(db, pageId);
    auditRequest(req, { eventType: 'data.read', userId, resourceType: 'task_status_config', resourceId: pageId, details: { action: 'list_status_configs' } });

    return NextResponse.json({
      statusConfigs: seed.map((s, i) => ({
        id: `default-${s.slug}`,
        taskListId: '',
        ...s,
        wipLimit: null,
        position: i,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })),
    });
  }

  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const statusConfigs = await db.query.taskStatusConfigs.findMany({
    where: eq(taskStatusConfigs.taskListId, taskList.id),
    orderBy: [asc(taskStatusConfigs.position)],
  });

  auditRequest(req, { eventType: 'data.read', userId, resourceType: 'task_status_config', resourceId: pageId, details: { action: 'list_status_configs' } });

  return NextResponse.json({ statusConfigs });
}

/**
 * POST /api/pages/[pageId]/tasks/statuses
 * Add a new custom status to a task list
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ pageId: string }> }
) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const postScopeError = await checkMCPPageScope(auth, pageId);
  if (postScopeError) return postScopeError;

  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need edit permission to manage statuses' }, { status: 403 }));
  }

  const body = await req.json();
  const { name, color, group, position } = body;
  const wipLimitResult = parseWipLimit(body.wipLimit);
  if (!wipLimitResult.ok) {
    return NextResponse.json({ error: WIP_LIMIT_ERROR }, { status: 400 });
  }

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return NextResponse.json({ error: 'Name is required' }, { status: 400 });
  }

  if (!group || !['todo', 'in_progress', 'done'].includes(group)) {
    return NextResponse.json({ error: 'Group must be one of: todo, in_progress, done' }, { status: 400 });
  }

  if (!color || typeof color !== 'string') {
    return NextResponse.json({ error: 'Color is required' }, { status: 400 });
  }

  // Get or create task list
  let taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  if (!taskList) {
    taskList = await db.transaction(async (tx) => {
      const [created] = await tx.insert(taskLists).values({
        userId,
        pageId,
        title: 'Task List',
        status: 'pending',
      }).returning();

      // Inherit, not defaults. This is a lazy-init like every other, and the
      // vocabulary is decided permanently by whichever path touches the page
      // first — so a sub-list whose statuses are opened here before anyone
      // reads it would otherwise be stamped with the four built-ins while its
      // ancestor defines its own, and every later PATCH against an inherited
      // slug 400s.
      await seedInheritedTaskStatusConfigs(tx, created.id, pageId);

      return created;
    });
  }

  // Generate slug
  const slug = slugify(name);
  if (!slug) {
    return NextResponse.json({ error: 'Name must contain alphanumeric characters' }, { status: 400 });
  }

  // Check for slug collision
  const existingSlug = await db.query.taskStatusConfigs.findFirst({
    where: and(
      eq(taskStatusConfigs.taskListId, taskList.id),
      eq(taskStatusConfigs.slug, slug),
    ),
  });

  if (existingSlug) {
    return NextResponse.json({ error: `A status with slug "${slug}" already exists` }, { status: 409 });
  }

  // Determine position
  let newPosition = position;
  if (newPosition === undefined) {
    const lastConfig = await db.query.taskStatusConfigs.findFirst({
      where: eq(taskStatusConfigs.taskListId, taskList.id),
      orderBy: [desc(taskStatusConfigs.position)],
    });
    newPosition = (lastConfig?.position ?? -1) + 1;
  }

  const [newConfig] = await db.insert(taskStatusConfigs).values({
    taskListId: taskList.id,
    name: name.trim(),
    slug,
    color,
    group,
    position: newPosition,
    wipLimit: wipLimitResult.value,
  }).returning();

  // Broadcast update
  await broadcastTaskEvent({
    type: 'task_updated',
    taskListId: taskList.id,
    userId,
    pageId,
    data: { statusConfigAdded: newConfig },
  });

  auditRequest(req, { eventType: 'data.write', userId, resourceType: 'task_status_config', resourceId: newConfig.id, details: { action: 'create_status_config', pageId, group } });

  return NextResponse.json(newConfig, { status: 201 });
}

/**
 * PUT /api/pages/[pageId]/tasks/statuses
 * Bulk update status configs (for reordering, renaming, etc.)
 */
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ pageId: string }> }
) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const putScopeError = await checkMCPPageScope(auth, pageId);
  if (putScopeError) return putScopeError;

  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need edit permission to manage statuses' }, { status: 403 }));
  }

  const body = await req.json();
  const { statuses } = body;

  if (!Array.isArray(statuses)) {
    return NextResponse.json({ error: 'statuses array is required' }, { status: 400 });
  }

  const taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  if (!taskList) {
    return NextResponse.json({ error: 'Task list not found' }, { status: 404 });
  }

  // Validate each status
  // undefined = leave the stored limit untouched (field absent from the body).
  const wipLimits: (number | null | undefined)[] = [];
  for (const s of statuses) {
    if (!s.id) {
      return NextResponse.json({ error: 'Each status must have an id' }, { status: 400 });
    }
    if (!s.name || typeof s.name !== 'string') {
      return NextResponse.json({ error: 'Each status must have a name' }, { status: 400 });
    }
    if (!['todo', 'in_progress', 'done'].includes(s.group)) {
      return NextResponse.json({ error: 'Each status group must be: todo, in_progress, or done' }, { status: 400 });
    }
    // Only an explicit wipLimit (number or null) is written. Clients that predate
    // the field (e.g. StatusConfigManager) PUT statuses without it, and that must
    // not wipe a limit set elsewhere.
    if (s !== null && typeof s === 'object' && 'wipLimit' in s) {
      const wip = parseWipLimit(s.wipLimit);
      if (!wip.ok) {
        return NextResponse.json({ error: WIP_LIMIT_ERROR }, { status: 400 });
      }
      wipLimits.push(wip.value);
    } else {
      wipLimits.push(undefined);
    }
  }

  // Update each status config
  await db.transaction(async (tx) => {
    for (let i = 0; i < statuses.length; i++) {
      const s = statuses[i];
      await tx.update(taskStatusConfigs)
        .set({
          name: s.name.trim(),
          color: s.color,
          group: s.group,
          position: s.position ?? i,
          ...(wipLimits[i] !== undefined ? { wipLimit: wipLimits[i] } : {}),
        })
        .where(and(
          eq(taskStatusConfigs.id, s.id),
          eq(taskStatusConfigs.taskListId, taskList.id),
        ));
    }
  });

  // Fetch updated configs
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const updatedConfigs = await db.query.taskStatusConfigs.findMany({
    where: eq(taskStatusConfigs.taskListId, taskList.id),
    orderBy: [asc(taskStatusConfigs.position)],
  });

  // Broadcast update
  await broadcastTaskEvent({
    type: 'task_updated',
    taskListId: taskList.id,
    userId,
    pageId,
    data: { statusConfigsUpdated: updatedConfigs },
  });

  auditRequest(req, { eventType: 'data.write', userId, resourceType: 'task_status_config', resourceId: pageId, details: { action: 'bulk_update_status_configs', count: statuses.length } });

  return NextResponse.json({ statusConfigs: updatedConfigs });
}

/**
 * DELETE /api/pages/[pageId]/tasks/statuses
 * Delete a status config and migrate tasks to a replacement status
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ pageId: string }> }
) {
  const { pageId } = await params;

  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Check MCP page scope
  const deleteScopeError = await checkMCPPageScope(auth, pageId);
  if (deleteScopeError) return deleteScopeError;

  const canEdit = await canPrincipalEditPage(auth, pageId);
  if (!canEdit) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need edit permission to manage statuses' }, { status: 403 }));
  }

  const { searchParams } = new URL(req.url);
  const statusId = searchParams.get('statusId');
  const migrateToSlug = searchParams.get('migrateToSlug');

  if (!statusId) {
    return NextResponse.json({ error: 'statusId is required' }, { status: 400 });
  }

  const taskList = await db.query.taskLists.findFirst({
    where: eq(taskLists.pageId, pageId),
  });

  if (!taskList) {
    return NextResponse.json({ error: 'Task list not found' }, { status: 404 });
  }

  // Find the status to delete
  const statusToDelete = await db.query.taskStatusConfigs.findFirst({
    where: and(
      eq(taskStatusConfigs.id, statusId),
      eq(taskStatusConfigs.taskListId, taskList.id),
    ),
  });

  if (!statusToDelete) {
    return NextResponse.json({ error: 'Status config not found' }, { status: 404 });
  }

  // Check if any tasks in this list use this status (join through pages.parentId)
  const tasksWithStatus = await db
    .select({ id: taskItems.id })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .where(and(
      eq(pages.parentId, pageId),
      eq(pages.isTrashed, false),
      eq(taskItems.status, statusToDelete.slug),
    ));

  if (tasksWithStatus.length > 0 && !migrateToSlug) {
    return NextResponse.json({
      error: 'Cannot delete a status that has tasks. Provide migrateToSlug to move tasks to another status.',
      taskCount: tasksWithStatus.length,
    }, { status: 400 });
  }

  // Verify migration target exists
  const targetConfig = migrateToSlug
    ? await db.query.taskStatusConfigs.findFirst({
      where: and(
        eq(taskStatusConfigs.taskListId, taskList.id),
        eq(taskStatusConfigs.slug, migrateToSlug),
      ),
    }) : undefined;
  if (migrateToSlug && !targetConfig) {
    return NextResponse.json({ error: `Migration target status "${migrateToSlug}" not found` }, { status: 400 });
  }

  // Ensure at least one status remains in each group
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const allConfigs = await db.query.taskStatusConfigs.findMany({
    where: eq(taskStatusConfigs.taskListId, taskList.id),
  });

  const remainingInGroup = allConfigs.filter(
    c => c.group === statusToDelete.group && c.id !== statusId
  );

  if (remainingInGroup.length === 0) {
    return NextResponse.json({
      error: `Cannot delete the last status in the "${statusToDelete.group}" group`,
    }, { status: 400 });
  }

  // Delete status and migrate tasks in a transaction
  await db.transaction(async (tx) => {
    // Migrate tasks to new status
    if (tasksWithStatus.length > 0 && targetConfig) {
      const taskIds = tasksWithStatus.map(t => t.id);
      const wasDone = statusToDelete.group === 'done';
      const isDone = targetConfig.group === 'done';
      await tx.update(taskItems)
        .set({
          status: targetConfig.slug,
          ...(wasDone === isDone ? {} : { completedAt: isDone ? new Date() : null }),
        })
        .where(inArray(taskItems.id, taskIds));
    }

    // Delete the status config
    await tx.delete(taskStatusConfigs).where(eq(taskStatusConfigs.id, statusId));
  });

  // Broadcast update
  await broadcastTaskEvent({
    type: 'task_updated',
    taskListId: taskList.id,
    userId,
    pageId,
    data: {
      statusConfigDeleted: statusToDelete.slug,
      migratedTo: migrateToSlug,
      migratedCount: tasksWithStatus.length,
    },
  });

  auditRequest(req, { eventType: 'data.delete', userId, resourceType: 'task_status_config', resourceId: statusId, details: { action: 'delete_status_config', pageId } });

  return NextResponse.json({ success: true });
}
