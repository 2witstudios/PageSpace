'use client';

// What the chat pane reads: the viewer's Imago agents, the open drive's
// agents, their conversations with an agent page, and a conversation's
// messages.
//
// Everything loads through the imago client and SWR's shared cache. An Imago
// agent not provisioned yet has a null pageId, and a hook given a null id
// fetches nothing. Conversations and messages page on demand: conversations
// forward by page number, messages backward from the newest by cursor.

import { useEffect, useRef } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { useApiClient } from '@/imago/api/swr-provider';
import { getUiState, useUiState } from '@/imago/ui/store/store';
import { isStreaming } from '../chat-plugin';
import { imagoPageIdOf } from '../chat-agents/chat-agents';
import type { AgentConversation, ChatMessage, ConversationsPage, MessagesPage } from '../chat-model/chat';
import { BUILTIN_AGENTS_KEY } from './builtin-agents-key';
import { fetchBuiltinAgents, fetchConversationMessages, fetchConversationsPage, fetchDriveAgents } from '../chat-api/chat-api';

/** The viewer's Imago agent pointers, in registry order. */
export const useImagoAgents = () => {
  const client = useApiClient();
  const { data, error, isLoading } = useSWR(BUILTIN_AGENTS_KEY, () => fetchBuiltinAgents(client));
  return { agents: data, error: error as unknown, isLoading };
};

/**
 * Imago's page id, null until it loads. Wherever Imago shows up as a page (the tree, tabs,
 * recents, search) it is drawn as its metal orb rather than as an agent page.
 */
export const useImagoPageId = (): string | null => imagoPageIdOf(useImagoAgents().agents);

/** The agents of a drive the viewer can use, as the server lists them; nothing without a drive. */
export const useDriveAgents = (driveId: string | null) => {
  const client = useApiClient();
  const { data, error } = useSWR(driveId === null ? null : (['imago:drive-agents', driveId] as const), ([, id]) =>
    fetchDriveAgents(client, id),
  );
  return { agents: data, error: error as unknown };
};

/** Rows from every loaded page, once each: a conversation created between page loads shifts the offsets. */
const uniqueById = <T extends { readonly id: string }>(rows: readonly T[]): readonly T[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
};

/** The viewer's conversations with an agent page, most recent first; more pages on `loadMore`. */
export const useAgentConversations = (agentId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading, isValidating, size, setSize, mutate } = useSWRInfinite(
    (page: number, previous: ConversationsPage | null) =>
      agentId === null || (previous !== null && !previous.hasMore)
        ? null
        : (['imago:agent-conversations', agentId, page] as const),
    ([, id, page]) => fetchConversationsPage(client, id, page),
    // A list opened again is always read again (requests in flight are still shared): SWR's two
    // seconds of reuse would answer "no conversations" for an agent the viewer has just written to.
    { dedupingInterval: 0 },
  );
  const conversations: readonly AgentConversation[] | undefined =
    data === undefined ? undefined : uniqueById(data.flatMap((page) => page.conversations));
  const hasMore = data?.at(-1)?.hasMore === true;
  return {
    conversations,
    hasMore,
    loadMore: async (): Promise<void> => {
      if (hasMore) await setSize(size + 1);
    },
    /** Reads the loaded pages again: a new conversation, or one that moved to the top. */
    revalidate: async (): Promise<void> => {
      await mutate();
    },
    isLoading,
    isLoadingMore: isValidating && data !== undefined && data.length < size,
    error: error as unknown,
  };
};

/**
 * A conversation's messages, oldest first, `parts` as stored; older pages on
 * `loadOlder`. While a turn streams into the conversation (the `streaming`
 * resource), SWR is paused for it: a revalidation then would replace the
 * thread under the live reply, so it fetches nothing (older pages included)
 * until the turn ends. When `streaming` leaves the conversation, every mounted
 * reader of it loads it again, whichever pane sent the turn and whether or not
 * that pane is still mounted.
 */
export const useConversationMessages = (agentId: string | null, conversationId: string | null) => {
  const client = useApiClient();
  // SWR asks isPaused about a new key during the render that brings it, before
  // it takes this render's options: a closure over the id would answer for the
  // previous conversation, and moving off a streaming one would never load the
  // next. The ref names this render's conversation.
  const shown = useRef(conversationId);
  shown.current = conversationId;
  const { data, error, isLoading, isValidating, size, setSize, mutate } = useSWRInfinite(
    (page: number, newer: MessagesPage | null) => {
      if (agentId === null || conversationId === null) return null;
      if (page === 0) return ['imago:conversation-messages', agentId, conversationId, null] as const;
      return newer?.olderCursor ? (['imago:conversation-messages', agentId, conversationId, newer.olderCursor] as const) : null;
    },
    ([, agent, conversation, cursor]) => fetchConversationMessages(client, agent, conversation, cursor ?? undefined),
    // Read at call time: the store, not a render, says whether a turn is live.
    { isPaused: () => isStreaming(getUiState(), shown.current) },
  );
  const streaming = useUiState((state) => isStreaming(state, conversationId));
  const seen = useRef({ conversationId, streaming });
  useEffect(() => {
    const before = seen.current;
    seen.current = { conversationId, streaming };
    if (before.conversationId === conversationId && before.streaming && !streaming) void mutate();
  }, [conversationId, streaming, mutate]);

  // Pages arrive newest first; each page is oldest first within itself.
  const messages: readonly ChatMessage[] | undefined =
    data === undefined ? undefined : [...data].reverse().flatMap((page) => page.messages);
  const hasOlder = data !== undefined && (data.at(-1)?.olderCursor ?? null) !== null;
  return {
    messages,
    hasOlder,
    loadOlder: async (): Promise<void> => {
      if (hasOlder) await setSize(size + 1);
    },
    /** Reads the loaded pages again; does nothing while a turn streams into the conversation. */
    revalidate: async (): Promise<void> => {
      await mutate();
    },
    /** The rev the newest page was read at, the watermark for live updates. */
    rev: data?.[0]?.rev ?? null,
    isLoading,
    isLoadingOlder: isValidating && data !== undefined && data.length < size,
    error: error as unknown,
  };
};
