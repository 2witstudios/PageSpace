import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { authenticateServiceSecret } from '@/lib/auth/service-secret';
import { purgeDriveSites } from '@/lib/drives/drive-trash-sites';

const bodySchema = z.object({ driveId: z.string().min(1) });

/**
 * POST /api/internal/published-files/drive
 *
 * Remove every public file of a drive that is about to be deleted for good. Called by the admin app
 * (`removeDriveSitesViaWeb`): only the web app has access to the publish bucket.
 *
 * Auth: the shared service secret. As defence in depth the acting user must be an active admin.
 *
 * Answers 200 only when the files are gone; anything else means the caller must not delete the drive yet.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = authenticateServiceSecret(request);
  if (!auth.ok) return auth.response;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
  const { driveId } = parsed.data;

  const [actor] = await db.select({ role: users.role, suspendedAt: users.suspendedAt }).from(users).where(eq(users.id, auth.userId)).limit(1);
  if (actor?.role !== 'admin' || actor.suspendedAt !== null) return Response.json({ error: 'Forbidden' }, { status: 403 });
  const [drive] = await db.select({ id: drives.id }).from(drives).where(eq(drives.id, driveId)).limit(1);
  if (!drive) return Response.json({ error: 'Drive not found' }, { status: 404 });

  try {
    await purgeDriveSites(driveId);
    return Response.json({ success: true });
  } catch (error) {
    loggers.api.error('Could not remove the published files of a drive', error as Error, { driveId });
    return Response.json({ error: 'The published files could not be removed' }, { status: 502 });
  }
}
