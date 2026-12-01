'use client';

import { useEffect, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import { useGlobalChatConversation } from '@/contexts/GlobalChatContext';
import { usePageAgentDashboardStore } from '@/stores/page-agents';
import { setConversationId } from '@/lib/url-state';

/**
 * A Global Assistant agent message's deep link (SLP-2.1): `?c=<conversation>&messageId=<message>`.
 *
 * The global chat reads `?c` once, at mount, and ignores it when an agent is selected — so a link
 * followed while the app is open (bell, toast, desktop notification) or a cold load with an agent
 * in the cookie would leave the assistant on whatever it was showing. Here, a link carrying a
 * messageId selects the Global Assistant, loads that conversation, and reveals the assistant;
 * MessageDeepLinkScroller then scrolls to the message and drops `messageId`.
 *
 * Only a link WITH a messageId is acted on: a bare `?c` is the chat's own durable state.
 */
export function GlobalConversationDeepLink({ onReveal }: { onReveal: () => void }) {
  const params = useSearchParams();
  const conversationId = params?.get('c') ?? null;
  const messageId = params?.get('messageId') ?? null;
  const agentId = params?.get('agent') ?? null;
  const { loadConversation } = useGlobalChatConversation();
  const handledRef = useRef<string | null>(null);
  const loadRef = useRef(loadConversation);
  loadRef.current = loadConversation;
  const revealRef = useRef(onReveal);
  revealRef.current = onReveal;

  useEffect(() => {
    if (!messageId) {
      handledRef.current = null;
      return;
    }
    if (!conversationId || agentId) return;
    const key = `${conversationId}:${messageId}`;
    if (handledRef.current === key) return;
    handledRef.current = key;

    const agents = usePageAgentDashboardStore.getState();
    if (agents.selectedAgent) agents.selectAgent(null);
    void loadRef.current(conversationId).then(() => setConversationId(conversationId, 'replace'));
    revealRef.current();
  }, [conversationId, messageId, agentId]);

  return null;
}
