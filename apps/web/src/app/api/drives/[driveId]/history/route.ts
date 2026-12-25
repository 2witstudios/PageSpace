import { isPrincipalDriveOwnerOrAdmin } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { getDriveVersionHistory, getUserRetentionDays } from '@/services/api';
import { eq } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { activityAccess, withoutDeletedChannelText } from '@/lib/activities/activity-access';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskIdentifier } from '@/lib/logging/mask';
import { optionalAbsoluteInstant } from '@/lib/validation/date-params';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { withActorAccountTypes } from '@/lib/activities/actor-account-types';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  // Absolute instants, not wall-clock times — see optionalAbsoluteInstant.
  startDate: optionalAbsoluteInstant,
  endDate: optionalAbsoluteInstant,
  actorId: z.string().optional(),
  operation: z.string().optional(),
  resourceType: z.string().optional(),
});

/**
 * GET /api/drives/[driveId]/history
 *
 * Fetch version history for a drive (admin view)
 * Only drive owners and admins can access this endpoint
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const { driveId } = await context.params;
  const userId = auth.userId;
  const { searchParams } = new URL(request.url);

  loggers.api.debug('[History:Route] GET drive history request', {
    driveId: maskIdentifier(driveId),
    userId: maskIdentifier(userId),
  });

  // Check if user is drive owner or admin
  const isAdmin = await isPrincipalDriveOwnerOrAdmin(auth, driveId);
  if (!isAdmin) {
    loggers.api.debug('[History:Route] Permission denied - not drive admin');
    return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json(
      { error: 'Unauthorized - only drive owners and admins can view drive history' },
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
    resourceType: searchParams.get('resourceType') ?? undefined,
  });

  if (!parseResult.success) {
    return NextResponse.json(
      { error: parseResult.error.issues.map(i => i.message).join('. ') },
      { status: 400 }
    );
  }

  const params = parseResult.data;

  // Resolve history retention for the requested resource.
  const retentionDays = await getUserRetentionDays(userId, { driveId });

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
  const { activities, total } = await getDriveVersionHistory(driveId, userId, {
    access: (await activityAccess(auth, eq(activityLogs.driveId, driveId))).rows,
    limit: params.limit,
    offset: params.offset,
    startDate: effectiveStartDate,
    endDate: params.endDate,
    actorId: params.actorId,
    operation: params.operation,
    resourceType: params.resourceType,
  });

  // The actor's live accountType marks an agent at render (Agent Signup Phase 2c).
  const versionsWithRollback = await withActorAccountTypes(await withoutDeletedChannelText(activities));

  loggers.api.debug('[History:Route] Returning drive history', {
    versionsCount: versionsWithRollback.length,
    total,
    retentionDays,
  });

  auditRequest(request, { eventType: 'data.read', userId, resourceType: 'drive_history', resourceId: driveId, details: { action: 'view_history', count: versionsWithRollback.length } });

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
