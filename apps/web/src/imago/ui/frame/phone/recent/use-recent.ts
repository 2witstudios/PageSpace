'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { shownConversationId } from '../../../chat/chat-plugin';
import { useChatAgent } from '../../../chat/use-chat-agent/use-chat-agent';
import { useAgentConversations } from '../../../chat/use-chat-data/use-chat-data';
import { RECENTS, recentsOf } from '../../../files/recents/recents';
import { useDirectThreads } from '../../../messages/use-messages/use-messages';
import type { UiState } from '../../../store/state';
import { useUiState } from '../../../store/store';
import { recentItems, type RecentItem } from './recent';

const selectConversation = (state: UiState) => state.resources.chatConversationId;
const selectNew = (state: UiState) => state.resources.chatNew;

export type Recent = {
  readonly items: readonly RecentItem[];
  /** Every source has answered or failed: one that failed adds nothing and holds nothing up. */
  readonly ready: boolean;
  /** The chat Imago shows; null in a new one. */
  readonly chatId: string | null;
  /** Void action: asks the server again what the viewer can open. */
  readonly refresh: () => void;
};

/**
 * What the viewer used last, from lists the server already filters to what they can open: viewed
 * pages, DMs and the chat agent's conversations. Read by the phone frame before its sidebar opens.
 */
export const useRecent = (driveId: string | null): Recent => {
  const pages = useSWR<unknown>(RECENTS);
  const { threads, error: threadsError, refresh: refreshThreads } = useDirectThreads();
  const { agents, agentId, error: agentsError } = useChatAgent();
  const { conversations, error: chatsError, revalidate } = useAgentConversations(agentId);
  const chatConversationId = useUiState(selectConversation);
  const chatNew = useUiState(selectNew);
  // A conversation opened from the Console is shown over the chat's own.
  const override = useRetainedChatSelection((state) => state.selection?.conversationId ?? null);
  const refreshPages = pages.mutate;
  const refresh = useCallback(() => {
    void refreshPages();
    void refreshThreads();
    void revalidate();
    // `revalidate` is new on every render; the lists it reads are named by the agent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshPages, refreshThreads, agentId]);
  const chatsReady = conversations !== undefined || chatsError !== undefined || agentsError !== undefined
    || (agents !== undefined && agentId === null);
  return {
    items: recentItems({
      pages: recentsOf(pages.data, null, Number.POSITIVE_INFINITY),
      threads: threads ?? [],
      chats: conversations ?? [],
      driveId,
    }),
    ready: (pages.data !== undefined || pages.error !== undefined) && (threads !== undefined || threadsError !== undefined) && chatsReady,
    chatId: override ?? shownConversationId({ chatConversationId, chatNew }, conversations?.[0]?.id ?? null),
    refresh,
  };
};
