import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskDependencies, taskItems, taskPlacements } from '@pagespace/db/schema/tasks';
import { z } from 'zod';
import {
  authenticateRequestWithOptions,
  canPrincipalEditPage,
  canPrincipalViewPage,
  checkMCPPageScope,
  isAuthError,
} from '@/lib/auth';
import { broadcastTaskEvent } from '@/lib/websocket';

const authOptions = { allow: ['session', 'mcp'] as const, requireCSRF: true };
const relationshipSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('placement'), listPageId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('dependency'), prerequisiteId: z.string().min(1) }).strict(),
]);

type Context = { params: Promise<{ taskId: string }> };

const notFound = () => Response.json({ error: 'Task or list not found' }, { status: 404 });
const cannotEdit = () => Response.json({ error: 'You need edit permission to change this task relationship' }, { status: 403 });

const findTaskPage = (taskId: string) => db.query.taskItems.findFirst({
  where: eq(taskItems.id, taskId),
  columns: { id: true },
  with: { page: { columns: { id: true, parentId: true, isTrashed: true } } },
});

async function addDependency(taskId: string, prerequisiteId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Two concurrent inserts must not each validate against a graph missing the other edge.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('task-dependency-graph'))`);
    const cycle = await tx.execute(sql`
      with recursive prerequisites(id) as (
        select ${prerequisiteId}::text
        union
        select ${taskDependencies.prerequisiteId}
        from ${taskDependencies}
        join prerequisites on ${taskDependencies.taskId} = prerequisites.id
      )
      select id from prerequisites where id = ${taskId}
    `);
    if (cycle.rows.length > 0) return false;
    await tx.insert(taskDependencies).values({ taskId, prerequisiteId }).onConflictDoNothing();
    return true;
  });
}

async function changeRelationship(request: Request, { params }: Context, remove: boolean) {
  const auth = await authenticateRequestWithOptions(request, authOptions);
  if (isAuthError(auth)) return auth.error;
  const { taskId } = await params;
  const input = relationshipSchema.safeParse(await request.json().catch(() => undefined));
  if (!input.success) return Response.json({ error: 'Invalid task relationship' }, { status: 400 });

  const task = await findTaskPage(taskId);
  const home = task?.page.parentId;
  if (task === undefined || !home || task.page.isTrashed) return notFound();
  const scopeError = await checkMCPPageScope(auth, task.page.id);
  if (scopeError) return scopeError;
  if (!await canPrincipalViewPage(auth, task.page.id)) return notFound();

  const relationship = input.data;
  if (relationship.kind === 'placement') {
    const { listPageId } = relationship;
    const scopeError = await checkMCPPageScope(auth, listPageId);
    if (scopeError) return scopeError;
    if (!await canPrincipalEditPage(auth, listPageId)) return cannotEdit();
    const list = await db.query.pages.findFirst({
      where: and(eq(pages.id, listPageId), eq(pages.type, 'TASK_LIST'), eq(pages.isTrashed, false)),
      columns: { id: true },
    });
    if (!list) return notFound();
    if (remove) {
      await db.delete(taskPlacements).where(and(eq(taskPlacements.listPageId, listPageId), eq(taskPlacements.taskId, taskId)));
    } else {
      if (!await canPrincipalEditPage(auth, home) || !await canPrincipalEditPage(auth, task.page.id)) return cannotEdit();
      const taskOwnedList = await db.query.taskItems.findFirst({ where: eq(taskItems.pageId, listPageId), columns: { id: true } });
      if (listPageId === home || taskOwnedList) {
        return Response.json({ error: 'Choose another task list' }, { status: 400 });
      }
      await db.insert(taskPlacements).values({ taskId, listPageId }).onConflictDoNothing();
    }
    await broadcastTaskEvent({ type: 'task_updated', userId: auth.userId, pageId: listPageId, data: {} });
  } else {
    if (!await canPrincipalEditPage(auth, home) || !await canPrincipalEditPage(auth, task.page.id)) return cannotEdit();
    const { prerequisiteId } = relationship;
    if (remove) {
      await db.delete(taskDependencies).where(and(eq(taskDependencies.taskId, taskId), eq(taskDependencies.prerequisiteId, prerequisiteId)));
    } else {
      const prerequisite = await findTaskPage(prerequisiteId);
      if (!prerequisite?.page.parentId || prerequisite.page.isTrashed) return notFound();
      const scopeError = await checkMCPPageScope(auth, prerequisite.page.id);
      if (scopeError) return scopeError;
      if (!await canPrincipalViewPage(auth, prerequisite.page.id) || !await canPrincipalViewPage(auth, prerequisite.page.parentId)) return notFound();
      if (!await addDependency(taskId, prerequisiteId)) {
        return Response.json({ error: 'This prerequisite would create a circular dependency' }, { status: 409 });
      }
    }
    await broadcastTaskEvent({ type: 'task_updated', userId: auth.userId, pageId: home, data: {} });
  }
  return Response.json({ ok: true });
}

export function POST(request: Request, context: Context) {
  return changeRelationship(request, context, false);
}

export function DELETE(request: Request, context: Context) {
  return changeRelationship(request, context, true);
}
