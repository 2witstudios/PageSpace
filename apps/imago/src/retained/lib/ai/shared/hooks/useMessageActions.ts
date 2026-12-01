/**
 * useMessageActions - Shared hook for message edit/delete/retry operations
 * Used by both Agent engine and Global Assistant engine
 */

import { useCallback, useRef } from 'react';
import { patch, del } from '@/retained/lib/auth/auth-fetch';
import { toast } from 'sonner';
import type { UIMessage } from 'ai';
import { getBrowserSessionId } from '@/retained/lib/ai/core/browser-session-id';

const browserSessionHeaders = (): Record<string, string> => ({
  'X-Browser-Session-Id': getBrowserSessionId(),
});

interface UseMessageActionsOptions {
  /**
   * For agent mode: the agent/page ID
   * For global mode: null
   */
  agentId: string | null;
  /**
   * Current conversation ID
   */
  conversationId: string | null;
  /**
   * Current messages array
   */
  messages: UIMessage[];
  /**
   * Regenerate function (from useChatSession), bound to this conversation by the surface.
   */
  regenerate: (options?: { body?: Record<string, unknown>; userMessageId?: string }) => void;
  /**
   * The surface's per-request body builder — the SAME one its send uses (provider/model,
   * read-only / web-search / image toggles, `contextRef`, `mcpTools`). A retry used to send only
   * `{ chatId, conversationId }`, so a regenerated reply silently ran on the user's default model
   * with the composer's toggles dropped (CHAT-3).
   */
  buildBody: () => Record<string, unknown>;
  /**
   * Optional callback when edit version changes (for forcing re-renders)
   */
  onEditVersionChange?: () => void;
}

/**
 * What a retry did. A non-dispatch leaves a pendingSend registered that nothing else will clear
 * (the handoff effect is keyed on state that path never moves), so the caller releases it.
 *
 * Two reasons are gone with the client-side DELETE loop (CHAT-3): `delete-failed` (the server now
 * supersedes the replies inside its own turn, so there is no client DELETE to fail) and `stopped`
 * (it guarded the DELETE round trip, a window that no longer exists — a retry is now a POST as
 * immediate as a send's).
 */
export type RetryOutcome =
  | { dispatched: true }
  | { dispatched: false; reason: 'no-conversation' };

interface UseMessageActionsResult {
  /** Edit a message's content */
  handleEdit: (messageId: string, newContent: string) => Promise<void>;
  /** Delete a message */
  handleDelete: (messageId: string) => Promise<void>;
  /** Re-answer `userMessageId` (default: the conversation's last user message). */
  handleRetry: (userMessageId?: string) => Promise<RetryOutcome>;
  /** Get the last assistant message ID */
  lastAssistantMessageId: string | undefined;
  /** Get the last user message ID */
  lastUserMessageId: string | undefined;
}

/**
 * Hook for message action handlers in AI chat views
 * Handles edit, delete, and retry operations with appropriate API endpoints
 */
export function useMessageActions({
  agentId,
  conversationId,
  messages,
  regenerate,
  buildBody,
  onEditVersionChange,
}: UseMessageActionsOptions): UseMessageActionsResult {
  const isAgentMode = Boolean(agentId);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // Edit a message
  const handleEdit = useCallback(
    async (messageId: string, newContent: string) => {
      if (!conversationId) return;

      // Existence guard only. It used to also be the rollback snapshot; nothing is written
      // locally now, so all it does is refuse to PATCH a message this conversation does not
      // have — which is still worth refusing.
      if (!messagesRef.current.some((message) => message.id === messageId)) {
        return;
      }

      // NO optimistic transport write. The optimistic UI is the CACHE write in
      // `useCacheMessageActions.handleEdit` (`conversationMessagesActions.applyEdit`), which
      // is what actually renders under store-first rendering; the write that used to be here
      // went into useChat's array, which never rendered anything.
      try {
        if (isAgentMode) {
          await patch(
            `/api/ai/page-agents/${agentId}/conversations/${conversationId}/messages/${messageId}`,
            { content: newContent },
            { headers: browserSessionHeaders() }
          );
        } else {
          await patch(
            `/api/ai/global/${conversationId}/messages/${messageId}`,
            { content: newContent },
            { headers: browserSessionHeaders() }
          );
        }

        onEditVersionChange?.();
        toast.success('Message updated successfully');

        // THE RECONCILE REFETCH IS GONE, and its absence is the fix rather than a loss.
        //
        // It re-read the whole conversation and replaced useChat's array with it, guarded by
        // `isOwnStreamLive` because that array was the own-stream mirror's read source: DB
        // history whose newest row was a foreign assistant message made the mirror re-target
        // onto a finished message, the live entry went, and Stop then named an id the server
        // had no stream for while the generation kept running and kept billing.
        //
        // There is no transport array to replace now, and the cache — which is what renders —
        // is written by `useCacheMessageActions` from the edit itself. A server-side
        // reconciliation would be a whole-conversation refetch to update a container nothing
        // reads, so it is deleted rather than re-pointed at the cache: the next real load
        // re-syncs, exactly as this refetch's own comment described it ("non-critical").
      } catch (error) {
        // No local rollback: nothing was optimistically written HERE. The cache write in
        // `useCacheMessageActions` happens only after this resolves, so a failure leaves the
        // rendered content untouched — which is what the rollback was arranging for.
        console.error('Failed to edit message:', error);
        toast.error('Failed to save edit. Your local changes may not persist.');
        throw error;
      }
    },
    [isAgentMode, agentId, conversationId, onEditVersionChange]
  );

  // Delete a message
  const handleDelete = useCallback(
    async (messageId: string) => {
      if (!conversationId) return;

      // Existence guard only — see handleEdit.
      if (!messagesRef.current.some((message) => message.id === messageId)) {
        return;
      }

      try {
        if (isAgentMode) {
          await del(
            `/api/ai/page-agents/${agentId}/conversations/${conversationId}/messages/${messageId}`,
            undefined,
            { headers: browserSessionHeaders() }
          );
        } else {
          await del(
            `/api/ai/global/${conversationId}/messages/${messageId}`,
            undefined,
            { headers: browserSessionHeaders() }
          );
        }

        toast.success('Message deleted');
      } catch (error) {
        // No local rollback, for the same reason as handleEdit: the rendered removal is the
        // cache write in `useCacheMessageActions`, which only runs once this resolves.
        console.error('Failed to delete message:', error);
        toast.error('Failed to delete message');
        throw error;
      }
    },
    [isAgentMode, agentId, conversationId]
  );

  // Retry/regenerate a response — a `regenerate` TURN (CHAT-3).
  //
  // The server supersedes the replies to the named user message itself, inside the turn, through
  // the message repository: tombstones and rev bumps in one transaction, a
  // `conversation:message_deleted` per row after commit. That is how every cache — this tab's
  // included — drops the old answer. So there is no client DELETE loop any more, and with it went
  // the two ways it could go wrong: a failed DELETE that blocked the retry, and a DELETE raced
  // against the POST that handed the model its own previous answer as the newest turn.
  //
  // The body is the surface's SEND body with this conversation stamped last, so the regenerated
  // reply runs on the same model and toggles a fresh send would. conversationId is included for
  // both modes — it is what determines which conversation this lands in after a switch.
  //
  // Reports whether it DISPATCHED, like `handleSend`: a caller holding a pendingSend has to know.
  // See `useSendHandoff.releasePendingSend`.
  const handleRetry = useCallback(async (userMessageId?: string): Promise<RetryOutcome> => {
    if (!conversationId) return { dispatched: false, reason: 'no-conversation' };

    regenerate({
      userMessageId,
      body: {
        ...buildBody(),
        ...(isAgentMode ? { chatId: agentId, conversationId } : { conversationId }),
      },
    });
    return { dispatched: true };
  }, [isAgentMode, agentId, conversationId, regenerate, buildBody]);

  // Compute last message IDs for UI
  const lastAssistantMessageId = messages
    .filter((m) => m.role === 'assistant')
    .slice(-1)[0]?.id;

  const lastUserMessageId = messages
    .filter((m) => m.role === 'user')
    .slice(-1)[0]?.id;

  return {
    handleEdit,
    handleDelete,
    handleRetry,
    lastAssistantMessageId,
    lastUserMessageId,
  };
}
