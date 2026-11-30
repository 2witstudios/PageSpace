import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { updateSessionPolicyBody } from '@/lib/agent-accounts/account-request-schemas';
import { changeResponse, stepUpProofFor } from '@/lib/agent-accounts/account-change-response';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

type RouteContext = { params: Promise<{ accountId: string }> };

/**
 * POST /api/agent-accounts/[accountId]/session-policy
 * A website login's saved sign-ins (slice 4c): how long one is kept (`maxAgeDays`, 0 = never save), whether the agent
 * may reuse it without asking, and whether scheduled runs may. Keeping one longer or reusing without asking needs
 * step-up (401 `step_up_required`). Any change signs everyone out of this login's saved sign-ins.
 */
export async function POST(request: Request, context: RouteContext) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const { accountId } = await context.params;
  const authority = getAccountAuthority();
  if (authority === null) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  const parsed = updateSessionPolicyBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  try {
    const stepUp = await stepUpProofFor({ userId: auth.userId, accountId, token: parsed.data.stepUpToken });
    if (!stepUp.ok) return stepUp.response;
    const actor = actorFromAuth(auth);
    const policy = { maxAgeDays: parsed.data.maxAgeDays, reuseWithoutAsking: parsed.data.reuseWithoutAsking, allowScheduled: parsed.data.allowScheduled };
    const result = await authority.updateSessionPolicy({ actor, accountId, policy, stepUp: stepUp.proof });
    if (result.ok || stepUp.proof !== null) auditRequest(request, { eventType: 'authz.permission.granted', userId: auth.userId, resourceType: 'agent_account', resourceId: accountId, details: { change: 'session_policy', ...policy, steppedUp: stepUp.proof !== null, outcome: result.ok ? 'applied' : result.reason } });
    return await changeResponse(actor, result);
  } catch (error) {
    loggers.api.error('Error changing saved sign-in settings', error as Error);
    return NextResponse.json({ error: 'Failed to change saved sign-in settings' }, { status: 500 });
  }
}
