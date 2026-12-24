import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, getPrincipalDriveIds, getPrincipalBatchPagePermissions } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const AUTH_OPTIONS = { allow: ['session'] as const };

/**
 * GET /api/ai/page-agents/orb-colors
 *
 * The orb colours chosen for the agents the viewer can see, by agent page id. An agent draws its
 * orb wherever it is named (lists, tabs, search, tool results, channel posts), and most of those
 * only know its page id, so the client reads this map once. An agent that is absent chose no
 * colour and takes its automatic one.
 */
export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent', resourceId: 'orb_colors', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
    return auth.error;
  }

  try {
    const driveIds = await getPrincipalDriveIds(auth, { includeUnlisted: true });
    const agents = driveIds.length
      ? await db
          .select({ id: pages.id, orbColor: pages.orbColor })
          .from(pages)
          .where(and(
            inArray(pages.driveId, driveIds),
            eq(pages.type, 'AI_CHAT'),
            eq(pages.isTrashed, false),
            isNotNull(pages.orbColor),
          ))
      : [];
    const permissions = await getPrincipalBatchPagePermissions(auth, agents.map((agent) => agent.id));
    const colors = Object.fromEntries(
      agents.filter((agent) => permissions.get(agent.id)?.canView).map((agent) => [agent.id, agent.orbColor]),
    );

    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'page_agent', resourceId: 'orb_colors', details: { action: 'list_orb_colors', agentCount: Object.keys(colors).length } });

    return NextResponse.json({ colors });
  } catch (error) {
    loggers.api.error('Error listing agent orb colors:', error as Error);
    return NextResponse.json({ error: 'Failed to list agent colors' }, { status: 500 });
  }
}
