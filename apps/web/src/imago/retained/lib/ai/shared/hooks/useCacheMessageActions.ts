/**
 * useCacheMessageActions — the ONE store-first wrapper around useMessageActions
 * (F2 + F9, PR #2098 review), shared by AiChatView, GlobalAssistantView and
 * SidebarChatTab so the edit/delete/retry cache semantics cannot drift between
 * surfaces.
 *
 * ACTIONS OPERATE ON SETTLED ROWS ONLY. The rendered list includes synthesized
 * live-stream rows (mode 'streaming'), and feeding those into the action hook
 * let Retry select an IN-FLIGHT assistant message: handleRetry then DELETEd the
 * streaming message's DB row mid-generation (destroying a collaborator's — or a
 * second tab's — reply server-side) and kicked off a duplicate, double-billed
 * regenerate. Stop is the verb for a live stream; edit/delete/retry act on
 * settled content, so `stableMessages` filters mode 'streaming' out before
 * anything action-shaped sees the list. Surfaces keep passing the RENDERED
 * last-assistant id to their layouts (affordance placement + streaming
 * animation are display concerns over the rendered list).
 *
 * CACHE WRITES AFTER THE BASE CALL RESOLVES (network-confirmed) for edit and
 * delete: the sender's own tab never receives its own legacy edited/deleted
 * broadcast back, so without the explicit cache write the action would render no
 * change. A base-call failure leaves the cache untouched.
 *
 * RETRY WRITES NOTHING TO THE CACHE (CHAT-3). The server supersedes the old
 * replies inside the regenerate turn and emits a rev-carrying
 * `conversation:message_deleted` per row to the conversation room — which has no
 * own-tab filter — so this tab's cache drops them the same way every other
 * subscriber's does.
 */
import { useCallback, useMemo } from 'react';
import type { UIMessage } from 'ai';
import { useMessageActions } from './useMessageActions';
import { conversationMessagesActions } from '@/imago/retained/hooks/conversationMessagesActions';
import { useEditingStore } from '@/imago/retained/stores/useEditingStore';
import { planRetry } from '@/imago/retained/lib/ai/streams/planRetry';
import type { MessageEditPayload } from '@/imago/retained/lib/ai/streams/applyMessageEdit';
import type { RenderedMessage } from '@/imago/retained/lib/ai/streams/selectRenderedMessages';

export interface UseCacheMessageActionsOptions {
  /** For agent mode: the agent/page ID. For global mode: null. */
  agentId: string | null;
  conversationId: string | null;
  /** The full rendered list (selectRenderedMessages output, mode included). */
  renderedMessages: RenderedMessage[];
  regenerate: (options: { body: Record<string, unknown>; userMessageId: string }) => void;
  /**
   * The surface's per-request body builder — the SAME one its send uses — so a Retry runs on
   * the send's model and toggles rather than on bare `{ chatId, conversationId }` (CHAT-3).
   */
  buildBody: () => Record<string, unknown>;
  /**
   * The surface's `useSendHandoff.wrapSend` — the SAME one its send uses.
   *
   * RETRY IS A SEND AND NOW GOES THROUGH SEND'S OPTIMISTIC PATH. It never did: `regenerate` was
   * called bare, so `pendingSendConversationId` stayed null, every surface's
   * `displayIsStreaming` stayed FALSE for the whole window, and the composer sat there with an
   * enabled textarea and a Send button while a regeneration was already under way. The one
   * visible change was the old assistant bubble vanishing — which reads as "something broke",
   * not "working on it". Send had complete optimistic UI the entire time; the two were never
   * meaningfully different in server work, only in feedback.
   *
   * Wrapped HERE rather than at each surface's regenerate adapter: this hook is the one shared
   * wrapper every surface already funnels retry through, so there is a single place to get it
   * right and nothing to drift. It also covers more than `regenerate` alone would — see
   * handleRetry.
   */
  wrapSend: <T>(sendFn: () => T) => T | undefined;
}

/**
 * TWO THINGS THIS HOOK USED TO DO AND NO LONGER NEEDS TO.
 *
 * `prepareSend` — Retry is a send, and under the shared-`Chat` design a Retry issued for the
 * conversation on screen while the chat consumed ANOTHER conversation's stream would re-send
 * the other conversation's transport trail under this conversation's body. That was a
 * cross-conversation content leak, and the handoff ran before the destructive steps so a
 * refusal deleted nothing. `useChatSession` has no shared instance and no shared trail —
 * `regenerate` sends the store's view of THIS conversation — so there is nothing to hand off
 * and nothing to refuse.
 *
 * `hydrateTransportBeforeReinvoke` + `getIsOwnSendLive` — `regenerate` indexed into useChat's
 * own array, which was empty after a reload, so the settled rows had to be copied in first;
 * and that copy had to be skipped while a send was live (the array was the mirror's read
 * source), which meant reading liveness AFTER the handoff settled rather than from the
 * render-captured prop. All of it existed to keep two stateful containers agreeing. There is
 * now one: the store.
 */

export interface UseCacheMessageActionsResult {
  handleEdit: (messageId: string, newContent: string) => Promise<void>;
  handleDelete: (messageId: string) => Promise<void>;
  handleRetry: () => Promise<void>;
  /** Rendered rows minus live-stream synth rows — what every action reasons over. */
  stableMessages: UIMessage[];
}

export function useCacheMessageActions({
  agentId,
  conversationId,
  renderedMessages,
  regenerate,
  buildBody,
  wrapSend,
}: UseCacheMessageActionsOptions): UseCacheMessageActionsResult {
  const stableMessages = useMemo(
    () => renderedMessages.filter((r) => r.mode !== 'streaming').map((r) => r.message),
    [renderedMessages],
  );

  const {
    handleEdit: handleEditBase,
    handleDelete: handleDeleteBase,
    handleRetry: handleRetryBase,
  } = useMessageActions({
    agentId,
    conversationId,
    messages: stableMessages,
    regenerate,
    buildBody,
  });

  const handleEdit = useCallback(async (messageId: string, newContent: string) => {
    const original = stableMessages.find((m) => m.id === messageId);
    await handleEditBase(messageId, newContent);
    if (!conversationId || !original) return;
    const payload: MessageEditPayload = {
      messageId,
      parts: original.parts.map((p) => (p.type === 'text' ? { ...p, text: newContent } : p)),
      editedAt: new Date(),
    };
    conversationMessagesActions.applyEdit(conversationId, payload);
  }, [handleEditBase, stableMessages, conversationId]);

  const handleDelete = useCallback(async (messageId: string) => {
    await handleDeleteBase(messageId);
    if (!conversationId) return;
    conversationMessagesActions.applyDelete(conversationId, messageId);
  }, [handleDeleteBase, conversationId]);

  const handleRetry = useCallback(async () => {
    // THE DUPLICATE-RETRY GUARD, and it is deliberately not local state.
    //
    // Every other guard is too late or too narrow. `planRetry`'s live-stream check and the
    // button's `retryDisabled` are both state-derived, and state only settles after a render —
    // so a double-click lands both handlers inside the same await window. A ref would close
    // that, but only per hook INSTANCE, and the dashboard and the sidebar each mount their own
    // for the same conversation: two Retry buttons, two refs, neither aware of the other.
    //
    // That is not a theoretical gap. The server's per-conversation takeover explicitly does not
    // close it — "two near-simultaneous sends can BOTH find zero in-flight rows and BOTH
    // proceed: two generations, two sets of tool calls, two bills" (stream-takeover.ts) — so
    // the client is the only place it can be closed.
    //
    // `useEditingStore.pendingSends` is already exactly this latch: app-wide, keyed by
    // conversation, and written by the very `wrapSend` below (synchronously, before it returns).
    // Reusing it rather than adding a second registry means there is one answer to "is a send in
    // flight for this conversation", and it inherits that store's release paths — including
    // wrapSend's safety timeout, so a hung request cannot wedge Retry the way a bespoke latch of
    // our own would.
    //
    // A null `conversationId` needs no guard: `wrapSend` returns without calling its argument in
    // that case, so no retry can have started and none can be duplicated.
    if (conversationId && useEditingStore.getState().hasPendingSend(conversationId)) return;

    // planRetry is the guard: it plans nothing while a stream is live anywhere in the rendered
    // list, so an in-flight run is never regenerated over. No user turn to retry from is the
    // same no-op.
    const { lastUserMessage } = planRetry(renderedMessages);
    if (!lastUserMessage) return;

    // THE OPTIMISTIC PATH: from this call the surface's `displayIsStreaming` is true, so the
    // composer locks and offers Stop within a frame, same as a send. The superseded replies stay
    // on screen until the server's `conversation:message_deleted` events remove them — moments
    // later, once the turn has superseded them — rather than vanishing locally on a claim the
    // server might not honour.
    //
    // It always dispatches once registered: `wrapSend` calls it only for a conversation, and the
    // regenerate is an immediate POST — there is no decline path to release a pendingSend for.
    wrapSend(() => handleRetryBase(lastUserMessage.id));
  }, [renderedMessages, handleRetryBase, conversationId, wrapSend]);

  return { handleEdit, handleDelete, handleRetry, stableMessages };
}
