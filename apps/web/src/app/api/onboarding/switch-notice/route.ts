import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';
import { dismissSwitchNotice, shouldShowSwitchNotice } from '@pagespace/lib/onboarding/switch-notice';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * GET /api/onboarding/switch-notice — should the one-time "PageSpace has a new
 * look" card show (IMX-1.8)? Lifecycle state on the user, like /api/onboarding,
 * so the client can tell "still loading" from "show".
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    return NextResponse.json({ show: await shouldShowSwitchNotice(auth.userId) });
  } catch (error) {
    loggers.api.error('Failed to read switch notice state', { error });
    return NextResponse.json({ error: 'Failed to read switch notice state' }, { status: 500 });
  }
}

/** POST /api/onboarding/switch-notice — the person dismissed the card; it never shows again. */
export async function POST(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    await dismissSwitchNotice(auth.userId);
    // Audited like /api/onboarding's completion: it writes to the user record.
    audit({ eventType: 'admin.settings.changed', userId: auth.userId, resourceType: 'switch_notice' });
    return NextResponse.json({ ok: true });
  } catch (error) {
    loggers.api.error('Failed to dismiss switch notice', { error });
    return NextResponse.json({ error: 'Failed to dismiss switch notice' }, { status: 500 });
  }
}
