import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { withAdminAuth } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { decryptUserRows } from '@pagespace/lib/auth/user-repository';
import { isFeatureFlagKey } from '@pagespace/lib/feature-flags/flags';
import { createFeatureFlagRepository } from '@pagespace/lib/feature-flags/feature-flag-repository';

type RouteContext = { params: Promise<{ key: string }> };

/** GET /api/admin/feature-flags/[key]/users — the people with their own setting for this flag. */
export const GET = withAdminAuth<RouteContext>(async (_adminUser, _request, context) => {
  const { key } = await context.params;
  if (!isFeatureFlagKey(key)) return NextResponse.json({ error: 'Unknown flag' }, { status: 404 });
  try {
    const overrides = await createFeatureFlagRepository().listOverrides(key);
    const ids = overrides.map((override) => override.userId);
    const rows = ids.length === 0 ? [] : await decryptUserRows(await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return NextResponse.json({
      users: overrides.map((override) => ({
        userId: override.userId,
        name: byId.get(override.userId)?.name ?? null,
        email: byId.get(override.userId)?.email ?? null,
        enabled: override.enabled,
        updatedAt: override.updatedAt,
      })),
    });
  } catch (error) {
    loggers.api.error('Error listing feature flag users', error instanceof Error ? error : undefined);
    return NextResponse.json({ error: 'Failed to list people' }, { status: 500 });
  }
});
