import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { getImagoDriveAccess, setImagoDriveAccess } from '@pagespace/lib/agents/imago-drive-access';
import { emitSpendPreferencesChanged } from '@pagespace/lib/realtime/org-wallet-events';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
// requireCSRF also turns on the Origin check for session requests.
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

const putBodySchema = z.object({ enabled: z.boolean() }).strict();

/**
 * GET /api/drives/{driveId}/imago-access
 * Whether the session viewer's Imago may work in the drive: on unless they
 * keep it out (IMG-10.10). Any user who can access the drive.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string }> },
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const { userId } = auth;

    const { driveId } = await context.params;

    const result = await getImagoDriveAccess(actorFromAuth(auth), driveId);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'drive', resourceId: driveId, details: { imagoAccess: result.access.enabled } });

    return NextResponse.json(result.access);
  } catch (error) {
    loggers.api.error('Error reading Imago access:', error as Error);
    return NextResponse.json({ error: 'Failed to read Imago access' }, { status: 500 });
  }
}

/**
 * PUT /api/drives/{driveId}/imago-access  { enabled: boolean }
 * Let the session viewer's Imago into the drive, or keep it out — their own
 * choice, touching nobody else's Imago. Any user who can access the drive;
 * their own Home drive is refused. Returns the new state.
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ driveId: string }> },
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const { userId } = auth;

    const { driveId } = await context.params;

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    const parsed = putBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request body', issues: parsed.error.flatten().fieldErrors }, { status: 400 });
    }
    const { enabled } = parsed.data;

    const result = await setImagoDriveAccess(actorFromAuth(auth), driveId, enabled);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    auditRequest(request, {
      eventType: enabled ? 'authz.permission.granted' : 'authz.permission.revoked',
      userId,
      resourceType: 'drive',
      resourceId: driveId,
      details: { imagoAccess: enabled },
    });
    // The assistant spends as in this drive only while it may work here: their open composers ask again who pays.
    await emitSpendPreferencesChanged({ userId });

    return NextResponse.json(result.access);
  } catch (error) {
    loggers.api.error('Error setting Imago access:', error as Error);
    return NextResponse.json({ error: 'Failed to set Imago access' }, { status: 500 });
  }
}
