/**
 * MAY THE CALLER CHAT WITH THIS PAGE'S AGENT? The one check behind a typed message and a voice call, and what each says
 * when the answer is no. Which conversations they may use is `authorizePageConversation`.
 */
import { canPrincipalEditPage, canPrincipalViewPage, type AuthResult } from '@/lib/auth';

export const PAGE_CHAT_REFUSALS = {
  no_view_permission: 'You do not have permission to view this AI chat',
  no_edit_permission: 'You do not have permission to send messages in this AI chat',
} as const;

export type PageChatRefusal = keyof typeof PAGE_CHAT_REFUSALS;

/** Why not, or null when they may. */
export async function pageChatRefusal(auth: AuthResult, pageId: string, onViewChecked?: () => void): Promise<PageChatRefusal | null> {
  const canView = await canPrincipalViewPage(auth, pageId);
  onViewChecked?.();
  if (!canView) return 'no_view_permission';
  return (await canPrincipalEditPage(auth, pageId)) ? null : 'no_edit_permission';
}
