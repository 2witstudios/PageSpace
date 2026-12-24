import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getDriveInvitation } from '@pagespace/lib/onboarding/drive-invitation';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };

/**
 * GET /api/onboarding/invitation?driveId= — whether somebody added the caller to this
 * drive, and who, so a new person can be greeted there. It only ever reads the caller's
 * own membership, so a drive they are not in answers the same as one they own: null.
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const driveId = new URL(request.url).searchParams.get('driveId');
    if (!driveId) return NextResponse.json({ error: 'driveId is required' }, { status: 400 });
    return NextResponse.json({ invitation: await getDriveInvitation(auth.userId, driveId) });
  } catch (error) {
    loggers.api.error('Failed to read the drive invitation', { error });
    return NextResponse.json({ error: 'Failed to read the drive invitation' }, { status: 500 });
  }
}
