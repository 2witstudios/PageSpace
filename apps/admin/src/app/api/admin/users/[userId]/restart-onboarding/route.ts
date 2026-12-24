import { NextResponse } from 'next/server';
import { withAdminAuth } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { restartOnboarding } from '@pagespace/lib/onboarding/restart-onboarding';

type RouteContext = { params: Promise<{ userId: string }> };

/**
 * POST /api/admin/users/[userId]/restart-onboarding — this person gets their first run
 * again on their next visit. Only for someone the `first_conversation` flag is on for:
 * nobody else should see the welcome pop-up a second time.
 */
export const POST = withAdminAuth<RouteContext>(async (adminUser, request, context) => {
  const { userId } = await context.params;
  try {
    if (!(await isFeatureEnabled('first_conversation', userId))) {
      return NextResponse.json({ error: 'Turn First conversation on for this person first' }, { status: 409 });
    }
    if (!(await restartOnboarding(userId))) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    auditRequest(request, {
      eventType: 'admin.settings.changed',
      userId: adminUser.id,
      resourceType: 'onboarding_restart',
      resourceId: userId,
      details: { source: 'admin', action: 'restart_onboarding', targetUserId: userId },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error restarting onboarding', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to restart onboarding' }, { status: 500 });
  }
});
