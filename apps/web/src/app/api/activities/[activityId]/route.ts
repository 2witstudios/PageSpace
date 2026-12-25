import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope, checkMCPDriveScope, canPrincipalViewPage, isPrincipalDriveMember } from '@/lib/auth';
import { ACTIVITY_NOT_FOUND } from '@/services/api/rollback/activity-not-found';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { previewRollback } from '@/services/api';
import { ACTIVITY_FEED_COLUMNS, activityAccess, toFeedEntry, withoutDeletedChannelText } from '@/lib/activities/activity-access';
import type { RollbackContext } from '@pagespace/lib/permissions/rollback-permissions';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: false };

const querySchema = z.object({
  context: z.enum(['page', 'drive', 'ai_tool', 'user_dashboard']).default('page'),
});

/**
 * GET /api/activities/[activityId]
 *
 * Fetch a single activity log with rollback preview
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ activityId: string }> }
) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const { activityId } = await context.params;
  const userId = auth.userId;
  const { searchParams } = new URL(request.url);

  // Parse query params
  const parseResult = querySchema.safeParse({
    context: searchParams.get('context') ?? undefined,
  });

  if (!parseResult.success) {
    return NextResponse.json(
      { error: parseResult.error.issues.map(i => i.message).join('. ') },
      { status: 400 }
    );
  }

  const rollbackContext = parseResult.data.context as RollbackContext;

  const notFound = () => NextResponse.json({ error: 'Activity not found' }, { status: 404 });

  const [source] = await db
    .select({ userId: activityLogs.userId, driveId: activityLogs.driveId, pageId: activityLogs.pageId })
    .from(activityLogs)
    .where(eq(activityLogs.id, activityId))
    .limit(1);
  if (!source) return notFound();

  // A refusal answers as an unknown activity does. The one exception is deniedResponse below: a person who could open
  // the page or drive after signing in the way its organization asks is told so.
  const inTokenScope = source.pageId
    ? !(await checkMCPPageScope(auth, source.pageId))
    : !source.driveId || !checkMCPDriveScope(auth, source.driveId);
  if (!inTokenScope) return notFound();

  const mayRead = source.pageId
    ? await canPrincipalViewPage(auth, source.pageId)
    : source.driveId
      ? await isPrincipalDriveMember(auth, source.driveId)
      : source.userId === userId;
  if (!mayRead) {
    return deniedResponse(actorFromAuth(auth), source.pageId ?? source.driveId, notFound());
  }

  const thisActivity = eq(activityLogs.id, activityId);
  const activity = await db.query.activityLogs.findFirst({
    columns: ACTIVITY_FEED_COLUMNS,
    where: and(thisActivity, (await activityAccess(auth, thisActivity)).rowsById),
  });
  if (!activity) return notFound();

  auditRequest(request, { eventType: 'data.read', userId, resourceType: 'activity', resourceId: activityId });

  // Get rollback preview to determine eligibility
  const preview = await previewRollback(activityId, actorFromAuth(auth), rollbackContext);

  // The person can open this activity, so a refusal here says that it cannot be undone, not that it is missing.
  if (preview.reason === ACTIVITY_NOT_FOUND) preview.reason = 'You cannot undo this change';

  const [shown] = await withoutDeletedChannelText([activity]);
  return NextResponse.json({
    activity: toFeedEntry(shown),
    preview,
  });
}
