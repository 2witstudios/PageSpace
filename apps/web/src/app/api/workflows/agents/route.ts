import { isPrincipalDriveMember } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';

// GET /api/workflows/agents?driveId=xxx - List the AI_CHAT pages in a drive that the caller can view
export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, { allow: ['session'] as const, requireCSRF: false });
  if (isAuthError(auth)) return auth.error;

  const { searchParams } = new URL(request.url);
  const driveId = searchParams.get('driveId');

  if (!driveId) {
    return NextResponse.json({ error: 'driveId is required' }, { status: 400 });
  }

  const isMember = await isPrincipalDriveMember(auth, driveId);
  if (!isMember) {
    return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Not a member of this drive' }, { status: 403 }));
  }

  const inDrive = await db
    .select({ id: pages.id, title: pages.title, type: pages.type })
    .from(pages)
    .where(
      and(
        eq(pages.driveId, driveId),
        eq(pages.type, 'AI_CHAT'),
        eq(pages.isTrashed, false)
      )
    )
    .orderBy(pages.title);
  const viewable = await viewableByPrincipal(auth)(inDrive.map((agent) => agent.id));
  const agents = inDrive.filter((agent) => viewable.has(agent.id));

  auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'agent', resourceId: driveId, details: { count: agents.length } });

  return NextResponse.json(agents);
}
