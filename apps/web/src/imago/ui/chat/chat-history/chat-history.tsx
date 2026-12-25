'use client';

// The chat section's list: the chat agent's past conversations from the
// conversations route (SWR's shared cache, the same list the chat pane reads
// for its latest), grouped by the viewer's day. Picking one or New chat only
// changes shell state, so the pane, its composer and the rail stay mounted.

import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSidebarControl } from '@/imago/ui/frame/list-pane/sidebar-controls';
import { usePhone } from '@/imago/ui/frame/viewport/use-viewport-tier';
import { useUiState } from '@/imago/ui/store/store';
import type { UiState } from '@/imago/ui/store/state';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { shownConversationId } from '../chat-plugin';
import { useAgentConversations } from '../use-chat-data/use-chat-data';
import { useChatAgent } from '../use-chat-agent/use-chat-agent';
import { historyDays, historyRowTime, untilNextDay } from './history-days';
import { renderChatHistory, type ChatHistoryList } from './chat-history.render';
import { useConversationMenu } from '../conversation-menu/conversation-menu';

const selectConversation = (state: UiState) => state.resources.chatConversationId;
const selectNew = (state: UiState) => state.resources.chatNew;
const selectStreaming = (state: UiState) => state.resources.streaming?.conversationId ?? null;

export type ChatHistoryProps = {
  readonly scope?: ReactNode;
  /** The phone drawer's recent chats. */
  readonly drawer?: boolean;
  /**
   * Void action, after a chat or New chat is picked: a phone shows the chat it picked, since a
   * pick changes only shell state and no navigation would leave the list.
   */
  readonly onPick?: () => void;
  /** The phone screen's Open sidebar, ahead of the title, and its Ask, last in the head. */
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
};

export function ChatHistory({ drawer = false, onPick, scope, leading, trailing }: ChatHistoryProps = {}) {
  const phone = usePhone();
  const { agents, agentId, chosenAgent, error: agentsError } = useChatAgent();
  const { conversations, error, hasMore, isLoadingMore, loadMore, revalidate } = useAgentConversations(agentId);
  const chatConversationId = useUiState(selectConversation);
  const chatNew = useUiState(selectNew);
  const activeId = shownConversationId({ chatConversationId, chatNew }, conversations?.[0]?.id ?? null);
  const overriding = useRetainedChatSelection((state) => state.selection !== null);
  // "Search chats" filters what has loaded: the conversations route has no search yet
  // (needs-api — conversation title search).
  const [filter, setFilter] = useSidebarControl(`chat:${chosenAgent?.id ?? 'imago'}:filter`, '');
  const query = filter.trim().toLowerCase();
  const shown = conversations?.filter((conversation) => query === '' || conversation.title.toLowerCase().includes(query));

  // Days are read from the clock on every render. A re-render is forced at
  // the viewer's next midnight, and when the page is shown or focused again:
  // a laptop asleep across midnight fires no timer on time.
  const [day, setDay] = useState(0);
  useEffect(() => {
    const refresh = () => setDay((count) => count + 1);
    const timer = setTimeout(refresh, untilNextDay(new Date()));
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [day]);

  // A turn starting or ending changes the list: a new chat's first send
  // creates its conversation, and every reply moves its chat to the top.
  const streaming = useUiState(selectStreaming);
  const seen = useRef(streaming);
  useEffect(() => {
    if (seen.current === streaming) return;
    seen.current = streaming;
    void revalidate();
  }, [streaming, revalidate]);

  const list = ((): ChatHistoryList => {
    // An agent not provisioned yet has no conversations to list.
    if (agents !== undefined && agentId === null) return { status: 'ready', days: [], hasMore: false, loadingMore: false };
    // The list needs only the agent's id: once that is known, a failed background check of the agents changes nothing here.
    if ((agentsError !== undefined && agentId === null) || error !== undefined) return { status: 'error' };
    if (conversations === undefined) return { status: 'loading' };
    return { status: 'ready', days: historyDays(shown ?? [], new Date()), hasMore, loadingMore: isLoadingMore };
  })();

  const menu = useConversationMenu({ agentId, activeId });

  return (
    <>
      {renderChatHistory({
    list,
    scope,
    // A conversation opened from the Console is shown over this list's own.
    activeId: overriding ? null : activeId,
    selectConversation: (conversationId) => { useRetainedChatSelection.getState().select(null); dispatch(transactions.openConversation, conversationId); onPick?.(); },
    startNewChat: () => { useRetainedChatSelection.getState().select(null); dispatch(transactions.startNewChat, undefined); onPick?.(); },
    hide: phone ? undefined : () => dispatch(transactions.collapseSection, 'chat'),
    leading,
    trailing,
    loadMore: () => void loadMore(),
    retry: () => void revalidate(),
    filter,
    onFilter: setFilter,
    timeOf: (iso) => historyRowTime(iso, new Date()),
    drawer,
    menuFor: menu.menuFor,
  })}
      {menu.dialogs}
    </>
  );
}
