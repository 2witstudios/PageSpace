/**
 * MAY THIS PERSON START A CALL IN THIS CONVERSATION? By the checks a typed message in it passes, before the provider is
 * contacted and before anything is reserved.
 */
import { conversationPageId } from '@pagespace/lib/billing/conversation-session';
import { authorizePageConversation } from '@/lib/ai/core/authorize-page-conversation';
import { PAGE_CHAT_REFUSALS, type PageChatRefusal } from '@/lib/ai/core/page-chat-access';
import type { SeedConversation } from './binding-loader';

const REFUSALS = {
  voice_conversation_forbidden: { status: 403, message: 'You do not have access to this conversation.' },
  voice_conversation_deleted: { status: 404, message: 'This conversation was deleted. The call was not started.' },
  no_view_permission: { status: 403, message: PAGE_CHAT_REFUSALS.no_view_permission },
  no_edit_permission: { status: 403, message: PAGE_CHAT_REFUSALS.no_edit_permission },
  voice_agent_unavailable: { status: 503, message: "This chat's agent could not be loaded. The call was not started and nothing was charged." },
} as const;

type RefusalCode = keyof typeof REFUSALS;
export type VoiceAccessRefusal = { ok: false; code: RefusalCode; status: number; message: string };
/** `agentPageId`: the agent the call runs as, or null for the Global Assistant. */
export type VoiceAccess = { ok: true; agentPageId: string | null } | VoiceAccessRefusal;

export const refuseVoice = (code: RefusalCode): VoiceAccessRefusal => ({ ok: false, code, ...REFUSALS[code] });

export type VoiceAccessDeps = {
  readonly loadConversation: (conversationId: string) => Promise<SeedConversation | undefined>;
  readonly canAccess: (userId: string, conversation: SeedConversation) => Promise<boolean>;
  readonly loadPage: (pageId: string) => Promise<{ type: string } | undefined>;
  readonly chatRefusal: (pageId: string) => Promise<PageChatRefusal | null>;
};

/** A failed read throws, and the call is not started. */
export async function voiceCallAccess(
  deps: VoiceAccessDeps,
  { userId, conversationId, agentPageId }: { userId: string; conversationId?: string; agentPageId?: string },
): Promise<VoiceAccess> {
  const conversation = conversationId === undefined ? undefined : await deps.loadConversation(conversationId);
  if (conversation && !(await deps.canAccess(userId, conversation))) return refuseVoice('voice_conversation_forbidden');
  if (conversation && !conversation.isActive) return refuseVoice('voice_conversation_deleted');

  // A thread with no row yet is on the page the client names; one that has a row is where the row says.
  const pageId = conversation ? conversationPageId(conversation) : conversationId === undefined ? null : agentPageId ?? null;
  if (pageId === null) return conversation?.type === 'client' ? refuseVoice('voice_agent_unavailable') : { ok: true, agentPageId: null };

  const refusal = await deps.chatRefusal(pageId);
  if (refusal) return refuseVoice(refusal);
  if (conversation && !authorizePageConversation(conversation, { userId, pageId }).allowed) return refuseVoice('voice_conversation_forbidden');

  const isAgent = (await deps.loadPage(pageId))?.type === 'AI_CHAT';
  if (!isAgent && conversation?.type === 'client') return refuseVoice('voice_agent_unavailable');
  return { ok: true, agentPageId: isAgent && conversation ? pageId : null };
}
