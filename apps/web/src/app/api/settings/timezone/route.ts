import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { isValidTimezone } from '@pagespace/lib/notifications/agent-message-policy';
import { setUserTimezone, syncBrowserTimezone } from '@pagespace/lib/services/user-timezone';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * PUT /api/settings/timezone — the signed-in person's own timezone (SLP-2.4).
 *
 * Body `{ timezone, mode }`:
 *  - `sync`: app load reporting the browser's Intl zone. Saved only when nothing is stored, or
 *    when it changed and the stored one was not picked by hand.
 *  - `manual`: picked in Settings. Saved, and app load stops overwriting it.
 *  - `browser`: "Use my browser's timezone" in Settings. Saved, and app load follows it again.
 */
export async function PUT(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const body = (await request.json().catch(() => null)) as { timezone?: unknown; mode?: unknown } | null;
    const timezone = typeof body?.timezone === 'string' ? body.timezone.trim() : '';
    const mode = body?.mode;
    if (!timezone || !isValidTimezone(timezone)) {
      return NextResponse.json({ error: 'timezone must be an IANA timezone, like Europe/London' }, { status: 400 });
    }
    if (mode !== 'sync' && mode !== 'manual' && mode !== 'browser') {
      return NextResponse.json({ error: "mode must be 'sync', 'manual' or 'browser'" }, { status: 400 });
    }

    if (mode === 'sync') {
      return NextResponse.json(await syncBrowserTimezone(auth.userId, timezone));
    }

    const saved = await setUserTimezone(auth.userId, timezone, mode);
    audit({ eventType: 'admin.settings.changed', userId: auth.userId, resourceType: 'user_timezone' });
    return NextResponse.json({ ...saved, updated: true });
  } catch (error) {
    loggers.api.error('Error saving timezone:', error as Error);
    return NextResponse.json({ error: 'Failed to save timezone' }, { status: 500 });
  }
}
