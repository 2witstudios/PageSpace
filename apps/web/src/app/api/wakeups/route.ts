import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, canPrincipalViewPage, type AuthResult } from '@/lib/auth';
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
 * Not audited per read (see AUDIT_EXEMPT_ROUTES): it returns only the caller's
 * own rows and is polled by the conversation chip; the cancel route audits.
 *
 * Authorization: an agent listing requires view access to the agent page
 * (centralized `canPrincipalViewPage`); a conversation listing requires owning
 * the conversation. Either refusal is a 404, the same as a missing id — except
 * an org sign-in policy refusal, which is named (`deniedResponse`) so the
 * person is asked to sign in again.
 */
const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

/** Exactly one listing scope per request. */
type ListScope = { kind: 'agent'; agentPageId: string } | { kind: 'conversation'; conversationId: string };

function parseScope(searchParams: URLSearchParams): ListScope | null {
  const agentPageId = searchParams.get('agentPageId');
  const conversationId = searchParams.get('conversationId');
  if (agentPageId && !conversationId) return { kind: 'agent', agentPageId };
  if (conversationId && !agentPageId) return { kind: 'conversation', conversationId };
  return null;
}

/**
 * The one authorization every listing passes, whichever scope it names: null when allowed, else the refusal.
 * An agent listing needs view access to the agent page; a conversation listing needs owning the conversation.
 */
async function refuseScope(auth: AuthResult, scope: ListScope): Promise<NextResponse | null> {
  const notFound = NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (scope.kind === 'agent') {
    if (await canPrincipalViewPage(auth, scope.agentPageId)) return null;
    // An org sign-in policy refusal is named so the person is asked to sign in again; anything else is a 404.
    return deniedResponse(actorFromAuth(auth), scope.agentPageId, notFound);
  }
  const conversation = await loadBoundConversation(scope.conversationId);
  const owned = conversation !== null && conversation.isActive && conversation.userId === auth.userId;
  return owned ? null : notFound;
}

export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const scope = parseScope(new URL(request.url).searchParams);
  if (!scope) {
    return NextResponse.json({ error: 'Give exactly one of agentPageId or conversationId' }, { status: 400 });
  }

  const refusal = await refuseScope(auth, scope);
  if (refusal) return refusal;

  const wakeups = await listWakeups(
    scope.kind === 'agent'
      ? { userId: auth.userId, agentPageId: scope.agentPageId }
      : { userId: auth.userId, conversationId: scope.conversationId },
  );
  return NextResponse.json({ wakeups });
}
