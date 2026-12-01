import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, canPrincipalViewPage } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { listWakeups, loadBoundConversation } from '@/lib/wakeups/wakeup-service';

/**
 * GET /api/wakeups?agentPageId=… | ?conversationId=…
 *
 * The signed-in person's OWN pending wakeups and active watches — for one agent
 * (agent settings → Scheduled) or one conversation (the chip above the
 * composer). Wakeups are personal: every row returned is one this person
 * scheduled, so another member of a shared agent never sees them.
 *
 * Authorization: an agent listing requires view access to the agent page
 * (centralized `canPrincipalViewPage`); a conversation listing requires owning
 * the conversation. Either refusal is a 404, the same as a missing id — except
 * an org sign-in policy refusal, which is named (`deniedResponse`) so the
 * person is asked to sign in again.
 */
const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const { searchParams } = new URL(request.url);
  const agentPageId = searchParams.get('agentPageId');
  const conversationId = searchParams.get('conversationId');
  if (!agentPageId && !conversationId) {
    return NextResponse.json({ error: 'agentPageId or conversationId is required' }, { status: 400 });
  }

  if (agentPageId && !(await canPrincipalViewPage(auth, agentPageId))) {
    // An org sign-in policy refusal is named so the person is asked to sign in again; anything else is a 404.
    return deniedResponse(actorFromAuth(auth), agentPageId, NextResponse.json({ error: 'Not found' }, { status: 404 }));
  }
  if (conversationId) {
    const conversation = await loadBoundConversation(conversationId);
    if (!conversation || !conversation.isActive || conversation.userId !== auth.userId) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
  }

  const wakeups = await listWakeups({
    userId: auth.userId,
    ...(agentPageId ? { agentPageId } : {}),
    ...(conversationId ? { conversationId } : {}),
  });
  auditRequest(request, {
    eventType: 'data.read',
    userId: auth.userId,
    resourceType: 'agent_wakeup',
    resourceId: agentPageId ?? conversationId ?? 'list',
    details: { scope: agentPageId ? 'agent' : 'conversation', count: wakeups.length },
  });
  return NextResponse.json({ wakeups });
}
