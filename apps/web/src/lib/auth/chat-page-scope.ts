import type { NextResponse } from 'next/server';
import { imagoChatsClosedTo } from '@/lib/ai/core/imago-chat-access';
import { checkMCPPageScope, type AuthResult } from './index';
import { accountLevelRefusal, isLimitedToDrives } from './account-level-read';

/**
 * The scope check for a page's CHATS: the page must be inside the credential's
 * drives, and a built-in Imago page's chats also need an account-level
 * credential, wherever the page sits (`imago-chat-access.ts`).
 *
 * Every route that lists, reads, sends or changes a page's chats asks this
 * instead of `checkMCPPageScope`; the page itself (its title, its settings)
 * stays under the page check alone.
 */
export async function checkChatPageScope(auth: AuthResult, pageId: string): Promise<NextResponse | null> {
  return (await checkMCPPageScope(auth, pageId)) ?? refuseImagoChat(auth, pageId);
}

/** The second half alone, for a chat that was reached by its own id and not through its page. */
export async function refuseImagoChat(auth: AuthResult, pageId: string | null): Promise<NextResponse | null> {
  return (await imagoChatsClosedTo(isLimitedToDrives(auth), pageId)) ? accountLevelRefusal() : null;
}
