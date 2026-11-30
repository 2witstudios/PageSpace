import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { withAdminAuth } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isFeatureFlagKey } from '@pagespace/lib/feature-flags/flags';
import { createFeatureFlagRepository } from '@pagespace/lib/feature-flags/feature-flag-repository';

type RouteContext = { params: Promise<{ key: string; userId: string }> };

const setOverrideBody = z.object({ enabled: z.boolean() }).strict();

/** PUT /api/admin/feature-flags/[key]/users/[userId] — turn the flag on (or off) for this one person. */
export const PUT = withAdminAuth<RouteContext>(async (adminUser, request, context) => {
  const { key, userId } = await context.params;
  if (!isFeatureFlagKey(key)) return NextResponse.json({ error: 'Unknown flag' }, { status: 404 });
  const parsed = setOverrideBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
    if (!target) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    await createFeatureFlagRepository().setOverride({ flag: key, userId, enabled: parsed.data.enabled, adminUserId: adminUser.id });
    auditRequest(request, {
      eventType: 'admin.settings.changed',
      userId: adminUser.id,
      resourceType: 'feature_flag',
      resourceId: key,
      details: { source: 'admin', action: 'set_feature_flag_user', targetUserId: userId, enabled: parsed.data.enabled },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error setting feature flag for user', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to update feature flag' }, { status: 500 });
  }
});

/** DELETE /api/admin/feature-flags/[key]/users/[userId] — the person follows the flag's default again. */
export const DELETE = withAdminAuth<RouteContext>(async (adminUser, request, context) => {
  const { key, userId } = await context.params;
  if (!isFeatureFlagKey(key)) return NextResponse.json({ error: 'Unknown flag' }, { status: 404 });
  try {
    const removed = await createFeatureFlagRepository().removeOverride({ flag: key, userId });
    if (!removed) return NextResponse.json({ error: 'No setting for this person' }, { status: 404 });
    auditRequest(request, {
      eventType: 'admin.settings.changed',
      userId: adminUser.id,
      resourceType: 'feature_flag',
      resourceId: key,
      details: { source: 'admin', action: 'clear_feature_flag_user', targetUserId: userId },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error clearing feature flag for user', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to update feature flag' }, { status: 500 });
  }
});
