import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { withAdminAuth } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { FEATURE_FLAGS, FEATURE_FLAG_KEYS } from '@pagespace/lib/feature-flags/flags';
import { createFeatureFlagRepository } from '@pagespace/lib/feature-flags/feature-flag-repository';

const setDefaultBody = z.object({ key: z.enum(FEATURE_FLAG_KEYS), enabledByDefault: z.boolean() }).strict();

/** GET /api/admin/feature-flags — every flag code defines, its default, and how many people have their own setting. */
export const GET = withAdminAuth(async () => {
  try {
    const states = await createFeatureFlagRepository().list();
    const onPrem = isOnPrem();
    return NextResponse.json({
      flags: states.map((state) => ({
        ...state,
        label: FEATURE_FLAGS[state.key].label,
        description: FEATURE_FLAGS[state.key].description,
        // Off on-prem whatever is set here: say so instead of offering a switch that does nothing.
        unavailableHere: onPrem && !FEATURE_FLAGS[state.key].availableOnPrem,
      })),
    });
  } catch (error) {
    loggers.api.error('Error listing feature flags', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to list feature flags' }, { status: 500 });
  }
});

/** PATCH /api/admin/feature-flags — turn a flag on or off for everyone who has no setting of their own. */
export const PATCH = withAdminAuth(async (adminUser, request) => {
  const parsed = setDefaultBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    await createFeatureFlagRepository().setDefault({ flag: parsed.data.key, enabled: parsed.data.enabledByDefault, adminUserId: adminUser.id });
    auditRequest(request, {
      eventType: 'admin.settings.changed',
      userId: adminUser.id,
      resourceType: 'feature_flag',
      resourceId: parsed.data.key,
      details: { source: 'admin', action: 'set_feature_flag_default', enabledByDefault: parsed.data.enabledByDefault },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error setting feature flag default', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to update feature flag' }, { status: 500 });
  }
});
