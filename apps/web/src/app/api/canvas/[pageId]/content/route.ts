import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { normalizeEmptyDocumentContent } from '@pagespace/lib/documents/page-save';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { PageType } from '@pagespace/lib/utils/enums';
import { authenticateRequestWithOptions, canPrincipalViewPage, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await params;
  const auth = await authenticateRequestWithOptions(request, { allow: ['session'], requireCSRF: false });
  if (isAuthError(auth)) return auth.error;
  if (!(await canPrincipalViewPage(auth, pageId))) {
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'Forbidden' }, { status: 403, headers }));
  }

  const after = Number(new URL(request.url).searchParams.get('after') ?? '-1');
  if (!Number.isSafeInteger(after) || after < -1) {
    return Response.json({ error: 'Invalid content revision' }, { status: 400, headers });
  }

  // One statement observes the HTML and its revision together. Unchanged
  // polls omit HTML at the database, so a large canvas costs only a small row.
  const [page] = await db.select({
    contentRevision: pages.contentRevision,
    contentMode: pages.contentMode,
    content: sql<string | null>`case when ${pages.contentRevision}::bigint > ${after} then ${pages.content} end`,
  }).from(pages).where(and(
    eq(pages.id, pageId),
    eq(pages.type, PageType.CANVAS),
    eq(pages.isTrashed, false),
  )).limit(1);

  if (!page) return Response.json({ error: 'Not found' }, { status: 404, headers });
  if (page.contentRevision <= after) return Response.json({ contentRevision: page.contentRevision }, { headers });

  auditRequest(request, {
    eventType: 'data.read', userId: auth.userId, resourceType: 'page', resourceId: pageId,
    details: { operation: 'read', surface: 'canvas_content' },
  });
  return Response.json({
    contentRevision: page.contentRevision,
    contentMode: page.contentMode,
    content: normalizeEmptyDocumentContent(page.content ?? ''),
  }, { headers });
}
