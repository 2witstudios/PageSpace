import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { validateAgentMessagePreferencesPatch } from '@pagespace/lib/notifications/agent-message-policy';
import { getAgentMessageSettings, updateAgentMessagePreferences } from '@pagespace/lib/notifications/agent-messages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * GET /api/settings/agent-messages — the signed-in person's own agent-message settings
 * (SLP-2.4): on/off, quiet hours, daily cap, and the timezone they are judged in.
 *
 * The row is always the authenticated user's: nothing in the request can name another user.
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    return NextResponse.json(await getAgentMessageSettings(auth.userId));
  } catch (error) {
    loggers.api.error('Error fetching agent message settings:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch agent message settings' }, { status: 500 });
  }
}

/** PATCH /api/settings/agent-messages — change any of the person's own fields. */
export async function PATCH(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const body = await request.json().catch(() => null);
    const decision = validateAgentMessagePreferencesPatch(body);
    if ('error' in decision) {
      return NextResponse.json({ error: decision.error }, { status: 400 });
    }

    await updateAgentMessagePreferences(auth.userId, decision.patch);
    audit({ eventType: 'admin.settings.changed', userId: auth.userId, resourceType: 'agent_message_preferences' });
    return NextResponse.json(await getAgentMessageSettings(auth.userId));
  } catch (error) {
    loggers.api.error('Error updating agent message settings:', error as Error);
    return NextResponse.json({ error: 'Failed to update agent message settings' }, { status: 500 });
  }
}
