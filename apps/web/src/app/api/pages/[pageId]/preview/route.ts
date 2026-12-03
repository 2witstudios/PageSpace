import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { and, asc, eq, sql } from '@pagespace/db/operators';
import { PageType } from '@pagespace/lib/client-safe';
import { pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { authenticateRequestWithOptions, canPrincipalViewPage, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { makePagePreview } from '@/lib/ai/tools/page-preview';
import { NextResponse } from 'next/server';

export async function GET(request: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const auth = await authenticateRequestWithOptions(request, { allow: ['session'] });
  if (isAuthError(auth)) return auth.error;
  const { pageId } = await params;
  if (!(await canPrincipalViewPage(auth, pageId))) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'Page unavailable' }, { status: 404 }));
  }

  const [page] = await db.select({
    id: pages.id,
    driveId: pages.driveId,
    title: pages.title,
    type: pages.type,
    parentId: pages.parentId,
    contentMode: pages.contentMode,
    content: sql<string | null>`case when ${pages.type} in ('DOCUMENT', 'TASK_LIST') then left(${pages.content}, 12000) end`,
    contentClipped: sql<boolean>`length(${pages.content}) > 12000`,
  }).from(pages).where(and(eq(pages.id, pageId), eq(pages.isTrashed, false))).limit(1);
  if (!page) return Response.json({ error: 'Page unavailable' }, { status: 404 });

  const taskColumns = { status: taskItems.status, priority: taskItems.priority, dueDate: taskItems.dueDate };
  const [ownTask] = page.parentId && await canPrincipalViewPage(auth, page.parentId)
    ? await db.select(taskColumns).from(taskItems).where(eq(taskItems.pageId, pageId)).limit(1)
    : [];
  const rows = page.type === PageType.TASK_LIST
    ? await db.select({ id: pages.id, title: pages.title, ...taskColumns }).from(pages)
      .innerJoin(taskItems, eq(taskItems.pageId, pages.id))
      .where(and(eq(pages.parentId, pageId), eq(pages.type, 'TASK_LIST'), eq(pages.isTrashed, false)))
      .orderBy(asc(pages.position), asc(pages.id)).limit(8)
    : [];
  const access = await Promise.all(rows.map(({ id }) => canPrincipalViewPage(auth, id)));
  const serializeTask = <T extends { dueDate: Date | null }>(task: T) =>
    ({ ...task, dueDate: task.dueDate?.toISOString() ?? null });
  const children = rows.filter((_, index) => access[index]).slice(0, 4).map(serializeTask);

  auditRequest(request, {
    eventType: 'data.read', userId: auth.userId, resourceType: 'page', resourceId: pageId,
    details: { operation: 'preview' },
  });
  return Response.json(makePagePreview(page, ownTask ? serializeTask(ownTask) : null, children), {
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
