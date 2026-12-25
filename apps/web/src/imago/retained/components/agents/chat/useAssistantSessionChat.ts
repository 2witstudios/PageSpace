'use client';

/**
 * useAssistantSessionChat — `useAgentSessionChat`'s sibling for the GLOBAL
 * ASSISTANT: one assistant conversation (a `type: 'global'` row) inside an
 * agent session's pane.
 *
 * A sibling, not a parameter, because the assistant runs on the OTHER chat
 * pipeline end to end — the same five substitutions everywhere, stated once:
 *
 * | concern            | agent                          | assistant                                  |
 * |--------------------|--------------------------------|--------------------------------------------|
 * | stream channel     | the agent's page id            | `globalChannelId(userId)`                  |
 * | endpoint           | `/api/ai/chat`                 | `/api/ai/global/[conversationId]/messages` |
 * | message loader     | `loadAgentConversationMessages`| `loadGlobalConversationMessages`           |
 * | request body       | `buildSessionChatRequestBody`  | `buildGlobalChatRequestBody`               |
 * | channel socket     | `useAgentChannelMultiplayer`   | none HERE — `GlobalChatProvider` (app-wide)|
 * |                    | (per-agent, mounted per hook)  | already subscribes this user's channel     |
 *
 * Identity (model/provider) comes from `useAssistantSettingsStore` — the same
 * source every assistant surface reads — not from an agent page, because there
 * is no agent page (that absence is what `agentPageId: null` means).
 *
 * Returns the exact `UseAgentSessionChatReturn` shape so the one presentation
 * (`SessionChatView`) renders either without knowing which pipeline it's on.
 */
import type { PresentationGrid } from '@pagespace/lib/client-safe';
import { useCallback, useEffect, useMemo } from 'react';
import type { UIMessage, FileUIPart } from 'ai';
import { toast } from 'sonner';
import { createId } from '@paralleldrive/cuid2';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import {
  useChatSession,
  useCacheMessageActions,
  useSendHandoff,
  useQueuedSends,
  useChatErrorCause,
  useAnswerAskUser,
  buildGlobalChatRequestBody,
} from '@/imago/retained/lib/ai/shared';
import { buildContextRef, type ContextRef } from '@/imago/retained/lib/ai/shared/buildContextRef';
import { buildUserMessage } from '@/lib/ai/streams/buildUserMessage';
import { rollbackOptimisticSendOnFailure } from '@/imago/retained/lib/ai/streams/rollbackOptimisticSendOnFailure';
import { restoreDraftOnBodyTooLarge } from '@/lib/ai/shared/restoreDraftOnBodyTooLarge';
import { conversationMessagesActions } from '@/imago/retained/hooks/conversationMessagesActions';
import { getOutboundMessages } from '@/imago/retained/hooks/outboundMessages';
import {
  loadGlobalConversationMessages,
  loadOlderGlobalConversationMessages,
} from '@/imago/retained/hooks/conversationMessagesLoaders';
import {
  useRenderedMessages,
  useConversationLoadState,
  useConversationOlderPageState,
} from '@/imago/retained/hooks/useRenderedMessages';
import { useActiveStream, useConversationActiveStream } from '@/hooks/useActiveStream';
import { useStopStream } from '@/imago/retained/hooks/useStopStream';
import { useAuth } from '@/imago/retained/hooks/useAuth';
import { useDesktopMcp } from '@/imago/lib/native/desktop/desktop-mcp';
import { useChatTurn } from '@/imago/ui/chat/chat-after-page';
import { useRouteAddress } from '@/imago/ui/frame/drives/use-section-scope';

import { useConversationSubscription } from '@/imago/retained/hooks/useConversationSubscription';
import { useAssistantSettingsStore } from '@/stores/useAssistantSettingsStore';
import type { UseAgentSessionChatReturn } from './useAgentSessionChat';

/**
 * The context ref an assistant session sends — and therefore the drive the
 * SERVER scopes that turn to (`global-chat-turn` reads
 * `locationContext?.currentDrive?.id`). Exported so the composer can scope its
 * `/` command picker to the exact same drive: the picker and the execution it
 * feeds must never disagree about which drive's commands exist.
 *
 * The session's own drive wins over the pathname because the Agents console
 * never navigates as panes are clicked, so pathname parsing cannot see it.
 */
export function useAssistantContextRef(driveId: string | null): ContextRef {
  const stageHref = useRouteAddress();
  return useMemo(
    () => (driveId ? { routeType: 'drive', driveId } : buildContextRef(stageHref)),
    [driveId, stageHref],
  );
}

export function useAssistantSessionChat({
  conversationId,
  presentationGrid,
  driveId,
}: {
  /** The assistant conversation this pane is mounted for — fixed for the hook's life. */
  conversationId: string;
  presentationGrid?: PresentationGrid | null;
  /**
   * The session's own drive, when it has one — `null` for a driveless
   * global-assistant session. Takes priority over the pathname-derived
   * context below: the Agents console never navigates as panes/sessions are
   * clicked (`AgentsSidebar`'s whole design), and `agents` isn't even a
   * route `buildContextRef` recognizes as drive-scoped (see `tab-title.ts`),
   * so pathname parsing can never see this session's drive — the session
   * itself is the only reliable source.
   */
  driveId: string | null;
}): UseAgentSessionChatReturn {
  const { user } = useAuth();
  const contextRef = useAssistantContextRef(driveId);

  // The user's one global channel — every assistant stream, whichever surface
  // started it, broadcasts here. Null until auth resolves; every consumer
  // below degrades to the same "no channel yet" the other surfaces use.
  const channelId = user?.id ? globalChannelId(user.id) : null;

  // On a phone opened on a page, the first messages load after the page's text.
  const turn = useChatTurn();
  useEffect(() => {
    void loadGlobalConversationMessages(conversationId, turn);
  }, [conversationId, turn]);

  // `userId` is what `isOwnStream` compares, so the optimistic store entry this send opens is
  // recognised as the user's own in every tab and on every device — not just this one.
  const sendIdentity = useMemo(
    () => ({ userId: user?.id ?? '', displayName: user?.name || user?.email || 'You' }),
    [user?.id, user?.name, user?.email],
  );

  // ONE OWNED SEND SHELL, no `Chat` instance and no transport object.
  //
  // `getBaseMessages` is the settled store view — which is why answering an `ask_user`
  // question still works after a reload: the persisted assistant message carrying the
  // question IS the base, so there is no empty internal array to hydrate first.
  //
  // NO `onFinish` COMMIT either. This pane used to need one because the completed reply could
  // not depend on the best-effort `chat:stream_complete` broadcast — it has no
  // conversation-scoped subscriber of its own. It does not need one now: the stream session
  // registry fires its end notification on EVERY terminal path, including the purely local
  // one (the SSE join resolving), and it does so while the store entry is still present, so
  // the shared commit protocol runs off the same entry it always did.

  const {
    sendMessage,
    status,
    error,
    clearError,
    regenerate,
    addToolResult,
  } = useChatSession({
    presentationGrid,
    api: `/api/ai/global/${encodeURIComponent(conversationId)}/messages`,
    channelId,
    conversationId,
    triggeredBy: sendIdentity,
    getBaseMessages: getOutboundMessages,
    onError: (err: Error) => {
      console.error('Assistant session chat error:', err);
      toast.error('Chat error. Please try again.');
    },
  });

  // No channel socket mounted here: GlobalChatProvider wraps the whole Layout
  // and already subscribes this user's global channel, so remote lifecycle
  // events for this conversation land in the store regardless of which pane
  // (or none) is looking. Its rejoin is the recovery hook the send handoff
  // needs.


  // The CONVERSATION plane, though, is this pane's own (Agent-Session SSoT
  // epic, Phase 2): join `conv:<id>`, hold the rev watermark, apply the
  // authoritative `conversation:*` events. `channelId: null` deliberately skips
  // a second channel stream socket — the provider's is the one, and duplicating
  // its bootstrap would buy nothing. This is what makes a server-side dispatch
  // into an open global-assistant pane render live.
  useConversationSubscription(conversationId, { channelId, agentPageId: null });

  const renderedMessages = useRenderedMessages(channelId ?? '', conversationId);
  const messages = useMemo(() => renderedMessages.map((r) => r.message), [renderedMessages]);
  const loadState = useConversationLoadState(conversationId);

  const activeStream = useConversationActiveStream(channelId, conversationId);
  const { streams: remoteStreams } = useActiveStream(channelId ?? '', conversationId);

  const { wrapSend, pendingSendConversationId, releasePendingSend } = useSendHandoff(
    conversationId,
    status,
    activeStream?.isOwn === true,
  );

  const displayIsStreaming =
    activeStream?.isOwn === true ||
    (pendingSendConversationId !== null && pendingSendConversationId === conversationId);

  const webSearchEnabled = useAssistantSettingsStore((state) => state.webSearchEnabled);
  const imageGenEnabled = useAssistantSettingsStore((state) => state.imageGenEnabled);
  const writeMode = useAssistantSettingsStore((state) => state.writeMode);
  const showPageTree = useAssistantSettingsStore((state) => state.showPageTree);
  const currentProvider = useAssistantSettingsStore((state) => state.currentProvider);
  const currentModel = useAssistantSettingsStore((state) => state.currentModel);

  const { tools: mcpTools, composer: mcpComposer } = useDesktopMcp(conversationId, true);

  // Shared by handleSend and the ask_user answer path (submitting an answer
  // re-invokes the chat with the same per-request body a fresh send would use).
  const buildBody = useCallback(() => {
    return buildGlobalChatRequestBody({
      conversationId,
      isReadOnly: !writeMode,
      webSearchEnabled,
      imageGenEnabled,
      showPageTree,
      contextRef,
      selectedProvider: currentProvider,
      selectedModel: currentModel,
      mcpTools: [...mcpTools],
    });
  }, [
    conversationId,
    contextRef,
    writeMode,
    webSearchEnabled,
    imageGenEnabled,
    showPageTree,
    currentProvider,
    currentModel,
    mcpTools,
  ]);

  // renderedMessages (selector output), not useChat's raw `messages`: "answerable" is
  // decided by whether the ask_user part sits on the conversation's LAST message, and
  // remote edits/deletes/messages update the store, not useChat's local array.
  // isConversationBusy replaces status==='ready' — see selectAnswerableAskUserToolCallIds.
  //
  // Deliberately NOT displayIsStreaming (own-stream-only, what Stop is scoped to): a
  // REMOTE collaborator's stream leaves displayIsStreaming false while renderedMessages
  // filters out their in-flight message, so the conversation's last SETTLED message can
  // still be a stale ask_user prompt from before their run started. Submitting it would
  // invoke addToolResult, whose server-side per-conversation takeover aborts their
  // generation and resumes the stale prompt (Codex review, PR #2303).
  const isConversationBusyForAskUser = displayIsStreaming || remoteStreams.some((s) => !s.isOwn);
  const askUserAnswering = useAnswerAskUser({
    conversationId,
    renderedMessages,
    isConversationBusy: isConversationBusyForAskUser,
    addToolResult,
    wrapSend,
    releasePendingSend,
    buildBody,
  });

  /**
   * The one send path, shared by the composer and the DRAIN (issue #2676):
   * optimistic write first, then the wrapped dispatch with rollback — the
   * drain hook re-invokes this with each queued message.
   */
  const dispatchUserMessage = useCallback(
    (message: UIMessage) => {
      conversationMessagesActions.addOptimisticSend(conversationId, message);
      return rollbackOptimisticSendOnFailure(
        () => wrapSend(() => sendMessage(message, conversationId, { body: buildBody() })),
        conversationId,
        message.id,
      );
    },
    [conversationId, wrapSend, sendMessage, buildBody],
  );

  // Send queue (issue #2676): drains one queued message per observed stream
  // end, FIFO; manual sends/retries take precedence via the status guard.
  const {
    queuedSends,
    queueCount,
    isQueueFull,
    enqueue: enqueueQueuedSend,
    remove: removeQueuedSend,
    clear: clearQueuedSends,
    cancelPendingDrain: cancelQueuedDrain,
  } = useQueuedSends({
    conversationId,
    status,
    dispatch: dispatchUserMessage,
  });

  const handleSend = useCallback(
    async (text: string, files?: FileUIPart[], onTooLarge?: () => void) => {
      const trimmed = text.trim();
      if ((!trimmed && !files?.length) || !conversationId) return false;

      // NO PRE-SEND HANDOFF. There is nothing to hand off: this send is its own `fetch`, so a
      // generation already running in another conversation is simply not this send's concern.
      // The `stop()` + settle-wait + possible refusal that stood here is the thing this
      // workstream exists to delete.
      const sent = dispatchUserMessage(buildUserMessage({ id: createId(), text: trimmed || undefined, files }) as UIMessage);
      // CHAT-4: the send resolves at dispatch, before the server answers, so a refusal for size
      // reaches the composer through `onTooLarge` — which puts the draft back to be trimmed.
      if (onTooLarge) {
        const guarded = restoreDraftOnBodyTooLarge(sent, onTooLarge);
        if (guarded instanceof Promise) guarded.catch(() => {});
      }
      return true;
    },
    [conversationId, dispatchUserMessage],
  );

  const { handleStop, isStopping } = useStopStream({
    activeStream,
    pendingSendConversationId,
  });


  const { handleEdit, handleDelete, handleRetry } = useCacheMessageActions({
    // null = global mode — the cache actions' own dual-pipeline switch, the
    // same value the assistant's sidebar passes when no agent is selected.
    agentId: null,
    conversationId,
    renderedMessages,
    // Adapts the shell's explicit-conversation `regenerate` to the action hook's
    // conversation-less one. The id is bound HERE, where it is unambiguous, rather than being
    // inferred inside a shared `Chat` from whatever the surface last touched.
    regenerate: (opts: { body: Record<string, unknown>; userMessageId: string }) => {
      void regenerate(conversationId, opts);
    },
    // A Retry is a regenerate TURN with the send's own body (CHAT-3): same model and toggles.
    buildBody,
    // Retry inherits send's optimistic path — see useCacheMessageActions.
    wrapSend,
  });

  const lastAssistantMessageId = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'assistant')?.id,
    [messages],
  );
  const lastUserMessageId = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'user')?.id,
    [messages],
  );

  const reloadConversation = useCallback(async () => {
    await loadGlobalConversationMessages(conversationId);
  }, [conversationId]);

  const { isLoadingOlder, hasMoreOlder } = useConversationOlderPageState(conversationId);
  const handleScrollNearTop = useCallback(() => {
    void loadOlderGlobalConversationMessages(conversationId);
  }, [conversationId]);

  const { cause: errorCause, dismiss: dismissError } = useChatErrorCause(
    conversationId,
    error,
    clearError,
    pendingSendConversationId ?? conversationId,
  );

  return {
    messages,
    remoteStreams,
    displayIsStreaming,
    isMessagesLoading: loadState.isLoading,
    hasLoadError: loadState.hasError,
    messagesLoadStatus: loadState.status,
    reloadConversation,
    handleSend,
    handleStop,
    isStopping,
    handleEdit,
    handleDelete,
    handleRetry,
    queuedSends,
    queueCount,
    isQueueFull,
    enqueueQueuedSend,
    removeQueuedSend,
    clearQueuedSends,
    cancelQueuedDrain,
    lastAssistantMessageId,
    lastUserMessageId,
    handleScrollNearTop,
    isLoadingOlder,
    hasMoreOlder,
    errorCause,
    dismissError,
    askUserAnswering,
    mcpComposer,
  };
}
