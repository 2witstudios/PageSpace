import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { othersLoseAccessInHome, pagesThatWouldMove } from '@pagespace/lib/permissions/others-access';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { authenticateRequestWithOptions, getPrincipalTreePermissions, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

const requestSchema = z.object({
  pageIds: z.array(z.string().min(1)).min(1).max(1000),
  targetDriveId: z.string().min(1),
});

/**
 * Whether other people lose access when these pages, with everything under them, move into this drive, for the move
 * dialog to say so first. Only a move into the caller's own Home takes access away. For someone who may edit every one
 * of them, those below included, as the move asks.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  const { pageIds, targetDriveId } = parsed.data;

  try {
    const target = await db.query.drives.findFirst({ where: eq(drives.id, targetDriveId), columns: { kind: true, ownerId: true } });
    if (!target || !isHomeDrive(target) || !isDriveLead(auth.userId, target)) return NextResponse.json({ othersLoseAccess: false });

    const moving = await pagesThatWouldMove(pageIds, targetDriveId);
    const asked = [...new Set([...pageIds, ...moving.map(({ id }) => id)])];
    const permissions = await getPrincipalTreePermissions(auth, asked);
    if (asked.some((id) => !permissions.get(id)?.canEdit)) {
      // The same answer whichever page it is: one below may be one the caller does not know of.
      return deniedResponse(actorFromAuth(auth), pageIds[0], NextResponse.json({ error: 'You need edit permission to move these pages' }, { status: 403 }));
    }
    return NextResponse.json({ othersLoseAccess: await othersLoseAccessInHome(moving, target.ownerId) });
  } catch (error) {
    loggers.api.error('Error checking who loses access in a move:', error as Error);
    return NextResponse.json({ error: 'Failed to check who loses access' }, { status: 500 });
  }
}
