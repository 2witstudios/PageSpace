import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope, canPrincipalViewPage } from '@/lib/auth';
import { getPageVersionHistory, getUserRetentionDays } from '@/services/api';
import { eq } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { activityAccess, withoutDeletedChannelText } from '@/lib/activities/activity-access';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskIdentifier } from '@/lib/logging/mask';
import { optionalAbsoluteInstant } from '@/lib/validation/date-params';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { withActorAccountTypes } from '@/lib/activities/actor-account-types';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: false };

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  // Absolute instants, not wall-clock times — see optionalAbsoluteInstant.
  startDate: optionalAbsoluteInstant,
  endDate: optionalAbsoluteInstant,
  actorId: z.string().optional(),
  operation: z.string().optional(),
  includeAiOnly: z.coerce.boolean().optional(),
});

/**
 * GET /api/pages/[pageId]/history
 *
 * Fetch version history for a specific page
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ pageId: string }> }
) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const { pageId } = await context.params;
  const userId = auth.userId;
  const { searchParams } = new URL(request.url);

  // Check MCP token scope before page access
  const scopeError = await checkMCPPageScope(auth, pageId);
  if (scopeError) return scopeError;

  loggers.api.debug('[History:Route] GET page history request', {
    pageId: maskIdentifier(pageId),
    userId: maskIdentifier(userId),
  });

  // Check permission to view the page
  const canView = await canPrincipalViewPage(auth, pageId);
  if (!canView) {
    loggers.api.debug('[History:Route] Permission denied');
    return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json(
      { error: 'Unauthorized - you do not have access to this page' },
      { status: 403 }
    ));
  }

  // Parse query params
  const parseResult = querySchema.safeParse({
    limit: searchParams.get('limit') ?? undefined,
    offset: searchParams.get('offset') ?? undefined,
    startDate: searchParams.get('startDate') ?? undefined,
    endDate: searchParams.get('endDate') ?? undefined,
    actorId: searchParams.get('actorId') ?? undefined,
    operation: searchParams.get('operation') ?? undefined,
    includeAiOnly: searchParams.get('includeAiOnly') ?? undefined,
  });

  if (!parseResult.success) {
    return NextResponse.json(
      { error: parseResult.error.issues.map(i => i.message).join('. ') },
      { status: 400 }
    );
  }

  const params = parseResult.data;

  // Resolve history retention for the requested resource.
  const retentionDays = await getUserRetentionDays(userId, { pageId });

  // Apply retention limit to startDate if not unlimited (-1)
  let effectiveStartDate = params.startDate;
  if (retentionDays > 0) {
    const retentionCutoff = new Date();
    retentionCutoff.setDate(retentionCutoff.getDate() - retentionDays);

    if (!effectiveStartDate || effectiveStartDate < retentionCutoff) {
      effectiveStartDate = retentionCutoff;
    }
  }

  // Fetch version history
  const { activities, total } = await getPageVersionHistory(pageId, userId, {
    access: (await activityAccess(auth, eq(activityLogs.pageId, pageId))).rows,
    limit: params.limit,
    offset: params.offset,
    startDate: effectiveStartDate,
    endDate: params.endDate,
    actorId: params.actorId,
    operation: params.operation,
    includeAiOnly: params.includeAiOnly,
  });

  // The actor's live accountType marks an agent at render (Agent Signup Phase 2c).
  const versionsWithRollback = await withActorAccountTypes(await withoutDeletedChannelText(activities));

  loggers.api.debug('[History:Route] Returning page history', {
    versionsCount: versionsWithRollback.length,
    total,
    retentionDays,
  });

  auditRequest(request, { eventType: 'data.read', userId, resourceType: 'page_history', resourceId: pageId, details: { action: 'view_history', count: versionsWithRollback.length } });

  return NextResponse.json({
    versions: versionsWithRollback,
    pagination: {
      total,
      limit: params.limit,
      offset: params.offset,
      hasMore: params.offset + activities.length < total,
    },
    retentionDays,
  });
}
