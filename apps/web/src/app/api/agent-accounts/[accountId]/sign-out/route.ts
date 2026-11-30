import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

type RouteContext = { params: Promise<{ accountId: string }> };

/**
 * POST /api/agent-accounts/[accountId]/sign-out
 * Revoke YOUR saved sign-in for this website login (slice 4c): the next browser_login types the password again,
 * with a passkey approval. Other people's saved sign-ins for the login are theirs to sign out of.
 */
export async function POST(request: Request, context: RouteContext) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const { accountId } = await context.params;
  const authority = getAccountAuthority();
  if (authority === null) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  try {
    const result = await authority.signOutSession({ actor: actorFromAuth(auth), loginAccountId: accountId });
    if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 404 });
    auditRequest(request, { eventType: 'auth.token.revoked', userId: auth.userId, resourceType: 'agent_account', resourceId: accountId, details: { change: 'sign_out', signedOut: result.signedOut } });
    return NextResponse.json({ signedOut: result.signedOut });
  } catch (error) {
    loggers.api.error('Error signing out of a saved sign-in', error as Error);
    return NextResponse.json({ error: 'Failed to sign out' }, { status: 500 });
  }
}
