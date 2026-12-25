/**
 * The route-side form of `canAccessConversation`: null when the caller may open the conversation,
 * otherwise the response to return.
 *
 * A refusal is the route's own "not found" response, so it says nothing about whether the
 * conversation exists. The one exception is the org sign-in code, given only to someone the
 * conversation belongs to or is shared with, who can open it again after signing in.
 *
 * Page access is asked of the CREDENTIAL (`canPrincipalViewPage`), so a scoped key reaches a shared
 * conversation only through a page inside its scope.
 */
import type { NextResponse } from 'next/server';
import { canAccessConversation, type ConversationAccessRow } from '@pagespace/lib/permissions/conversation-access';
import { canPrincipalViewPage, type AuthResult } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

export async function conversationAccessRefusal(
  auth: AuthResult,
  conversation: ConversationAccessRow | null | undefined,
  notFound: NextResponse,
): Promise<NextResponse | null> {
  if (!conversation) return notFound;
  const actor = actorFromAuth(auth);
  const allowed = await canAccessConversation(actor, conversation, {
    getPageAccess: (_actor, pageId) => canPrincipalViewPage(auth, pageId),
  });
  if (allowed) return null;
  const isTheirs = conversation.userId === auth.userId || conversation.isShared;
  return isTheirs ? deniedResponse(actor, conversation.contextId, notFound) : notFound;
}
