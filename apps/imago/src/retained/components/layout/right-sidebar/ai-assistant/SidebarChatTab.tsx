import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import type { UIMessage } from 'ai';
import { usePathname } from '@/retained-adapters/navigation';
import { Button } from '@/retained/components/ui/button';
import { ChatInput, type ChatInputRef } from '@/retained/components/ai/chat/input';
import { useSideQuestion, parseSideQuestionInput } from '@/retained/components/ai/btw/useSideQuestion';
import { SideQuestionCard } from '@/retained/components/ai/btw/SideQuestionCard';
import { useImageAttachments } from '@/retained/lib/ai/shared/hooks/useImageAttachments';
import { hasVisionCapability } from '@/retained/lib/ai/core/vision-models';
import { Loader2, Plus } from 'lucide-react';
import { CompactMessageRenderer, AISelector, AiUsageMonitor, TasksDropdown, PlanChip } from '@/retained/components/ai/shared';
import { UndoAiChangesDialog, VirtualizedMessageList } from '@/retained/components/ai/shared/chat';
import { useChatColumnClass } from '@/retained/components/ai/shared/chat/chat-column';
import { useRovingMessageFocus } from '@/retained/components/ai/shared/chat/useRovingMessageFocus';
import { cn } from '@/retained/lib/utils';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  useConversationScrollRef
} from '@/retained/components/ai/ui/conversation';
import { useDriveStore } from '@/retained/hooks/useDrive';
import { useHomeDriveId } from '@/ui/frame/drives/home-drive-context';
import { useSectionScopes } from '@/ui/frame/drives/use-section-scope';
import { useAssistantSettingsStore } from '@/retained/stores/useAssistantSettingsStore';
import { useGlobalChatConversation } from '@/retained/contexts/GlobalChatContext';
import { usePageAgentSidebarState, type SidebarAgentInfo } from '@/retained/hooks/page-agents';
import { useDualModeChat } from '@/retained/hooks/useDualModeChat';
import { type PendingStream } from '@/retained/stores/usePendingStreamsStore';
import { useAuth } from '@/retained/hooks/useAuth';
import { dedupRemoteStreams } from '@/retained/lib/ai/streams/dedupRemoteStreams';
import { synthesizeAssistantMessage } from '@/retained/lib/ai/streams/synthesizeAssistantMessage';
import { useAgentChannelMultiplayer } from '@/retained/hooks/useAgentChannelMultiplayer';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { toast } from 'sonner';
import { LocationContext } from '@/retained/lib/ai/shared';
import { resolveLocationContext } from '@/retained/lib/ai/shared/resolveLocationContext';
import { buildContextRef, type ContextRef } from '@/retained/lib/ai/shared/buildContextRef';
import { useConversationActiveStream, useActiveStream } from '@/retained/hooks/useActiveStream';
import { useRenderedMessages, useConversationLoadState, useConversationOlderPageState } from '@/retained/hooks/useRenderedMessages';
import { conversationMessagesActions } from '@/retained/hooks/conversationMessagesActions';
import { getOutboundMessages } from '@/retained/hooks/outboundMessages';
import {
  loadGlobalConversationMessages,
  loadAgentConversationMessages,
  loadOlderGlobalConversationMessages,
  loadOlderAgentConversationMessages,
} from '@/retained/hooks/conversationMessagesLoaders';
import { buildUserMessage } from '@/retained/lib/ai/streams/buildUserMessage';
import { rollbackOptimisticSendOnFailure } from '@/retained/lib/ai/streams/rollbackOptimisticSendOnFailure';
import { restoreDraftOnBodyTooLarge } from '@/retained/lib/ai/shared/restoreDraftOnBodyTooLarge';
import { createId } from '@paralleldrive/cuid2';
import { useStopStream } from '@/retained/hooks/useStopStream';
import { useSendHandoff, useCacheMessageActions, useResumeBootstrap, useAnswerAskUser, useChatErrorCause, useQueuedSends, buildGlobalChatRequestBody } from '@/retained/lib/ai/shared';
import { AskUserAnswerProvider } from '@/retained/components/ai/shared/chat/ask-user/AskUserAnswerContext';
import { useMobileKeyboard } from '@/retained/hooks/useMobileKeyboard';
import { VoiceCallBarForConversation } from '@/retained/components/ai/voice/realtime';
import { useVoiceRebindStore } from '@/retained/stores/useVoiceRebindStore';
import { useDisplayPreferences } from '@/retained/hooks/useDisplayPreferences';
import { useEditingStore } from '@/retained/stores/useEditingStore';
import { ChatErrorBanner } from '@/retained/components/ai/shared/chat/ChatErrorBanner';
import { selectMessagesAreaMode } from '@/retained/lib/ai/streams/selectMessagesAreaMode';
import { canResumeRecovery } from '@/retained/lib/ai/streams/canResumeRecovery';
import { commandDriveIdFor } from '@/retained/lib/commands/command-scope';

// Threshold for enabling virtualization in sidebar (lower than main chat due to compact items)
const SIDEBAR_VIRTUALIZATION_THRESHOLD = 30;

/**
 * Inner component for rendering messages with access to stick-to-bottom context
 */
export interface SidebarMessagesContentProps {
  messages: UIMessage[];
  assistantName: string;
  /** Human-readable label for the current location, shown in the empty state. */
  contextLabel: string | null;
  /** Optional, matching CompactMessageRenderer: absent = the affordance is hidden (read-only viewers). */
  handleEdit?: (messageId: string, newContent: string) => Promise<void>;
  handleDelete?: (messageId: string) => Promise<void>;
  handleRetry?: () => Promise<void>;
  handleUndoFromHere?: (messageId: string) => void;
  lastAssistantMessageId: string | undefined;
  lastUserMessageId: string | undefined;
  displayIsStreaming: boolean;
  /** Remote in-progress streams to render inline below the messages. */
  remoteStreams: PendingStream[];
  /** Scroll-near-top handler (epic leaf 6.6) — fetches the next older page. */
  onScrollNearTop?: () => void;
  /** Whether an older page is currently loading. */
  isLoadingOlder?: boolean;
  /** Whether more (older) pages exist for this conversation — forces virtualization even
   *  under SIDEBAR_VIRTUALIZATION_THRESHOLD, since only the virtualized branch wires
   *  onScrollNearTop/isLoadingOlder (PR 6 review, CodeRabbit: the regular/non-virtualized
   *  branch had no near-top detection at all, so "load older" was unreachable below the
   *  threshold no matter how much older history existed). */
  hasMoreOlder?: boolean;
  /** Extra classes for the scrolled content, e.g. the clearance a floating composer needs at its end. */
  contentClassName?: string;
}

export const SidebarMessagesContent: React.FC<SidebarMessagesContentProps> = ({
  messages,
  assistantName,
  contextLabel,
  handleEdit,
  handleDelete,
  handleRetry,
  handleUndoFromHere,
  lastAssistantMessageId,
  lastUserMessageId,
  displayIsStreaming,
  remoteStreams,
  onScrollNearTop,
  isLoadingOlder,
  hasMoreOlder,
  contentClassName,
}) => {
  const scrollRef = useConversationScrollRef();
  const column = useChatColumnClass();
  const roving = useRovingMessageFocus<HTMLDivElement>();
  // Also virtualize whenever an older page remains, regardless of the count threshold —
  // the regular branch below has no scroll listener of its own, so "load older" would
  // otherwise be unreachable for a conversation with more history than the cache
  // currently holds but fewer than SIDEBAR_VIRTUALIZATION_THRESHOLD rendered messages.
  const shouldVirtualize = messages.length >= SIDEBAR_VIRTUALIZATION_THRESHOLD || hasMoreOlder === true;
  // Streams whose messageId already landed in `messages` are filtered out so
  // we don't render the same message twice during the brief window between
  // server-confirm and store-removal.
  const inflightRemoteStreams = useMemo(
    () => dedupRemoteStreams(remoteStreams, messages),
    [remoteStreams, messages],
  );
  const isEmpty = messages.length === 0 && inflightRemoteStreams.length === 0;

  // Memoized render function for virtualized list
  const renderMessage = useCallback((message: UIMessage) => (
    <CompactMessageRenderer
      key={message.id}
      message={message}
      onEdit={handleEdit}
      onDelete={handleDelete}
      onRetry={handleRetry}
      // A retry is a send: wrapSend flips displayIsStreaming synchronously, so this disables
      // the button in flight and for the whole generation (a second click = a second,
      // double-billed regeneration).
      retryDisabled={displayIsStreaming}
      onUndoFromHere={handleUndoFromHere}
      isLastAssistantMessage={message.id === lastAssistantMessageId}
      isLastUserMessage={message.id === lastUserMessageId}
      isStreaming={displayIsStreaming && message.id === lastAssistantMessageId && message.role === 'assistant'}
    />
  ), [
    handleEdit,
    handleDelete,
    handleRetry,
    handleUndoFromHere,
    lastAssistantMessageId,
    lastUserMessageId,
    displayIsStreaming
  ]);

  return (
    <ConversationContent data-testid="chat-messages-area" className={cn('p-3 min-w-0 gap-3', column, contentClassName)}>
      {/* display: contents, so the thread's gap still spaces the messages; one tab stop for them all. */}
      <div ref={roving} className="contents">
      {isEmpty ? (
        <div className="flex items-center justify-center h-20 text-muted-foreground text-xs text-center overflow-hidden">
          <div className="max-w-full px-2">
            <p className="font-medium truncate">{assistantName}</p>
            <p className="text-xs truncate">
              {contextLabel
                ? `Context-aware help for ${contextLabel}`
                : 'Ask me anything about your workspace'}
            </p>
          </div>
        </div>
      ) : shouldVirtualize ? (
        // Virtualized rendering for large conversations
        <VirtualizedMessageList
          messages={messages}
          renderMessage={renderMessage}
          scrollRef={scrollRef}
          onScrollNearTop={onScrollNearTop}
          isLoadingOlder={isLoadingOlder}
          estimatedRowHeight={60}
          overscan={5}
          gap={12}
        />
      ) : (
        // Regular rendering for smaller conversations
        messages.map(message => renderMessage(message))
      )}

      {inflightRemoteStreams.map((stream) => (
        <CompactMessageRenderer
          key={stream.messageId}
          message={synthesizeAssistantMessage(stream.messageId, stream.parts, stream.startedAt)}
          isStreaming
        />
      ))}

      {displayIsStreaming && (
        <div data-testid="streaming-indicator" className="mb-1">
          <div className="flex items-center space-x-2 text-gray-500 text-xs">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>Thinking...</span>
          </div>
        </div>
      )}
      </div>
    </ConversationContent>
  );
};

/**
 * Assistant chat tab for the right sidebar.
 *
 * Supports dual-mode operation:
 * - Global Mode (default): Uses GlobalChatContext, syncs with middle panel
 * - Agent Mode: Uses local state, independent from middle panel
 *
 * The sidebar maintains its own agent selection, separate from the middle panel's usePageAgentDashboardStore.
 */
const SidebarChatTab: React.FC = () => {
  const pathname = usePathname();

  // Mobile keyboard support - track keyboard state to adjust input positioning
  const { isOpen: isKeyboardOpen, height: keyboardHeight } = useMobileKeyboard();

  // ============================================
  // Global Chat Context (split into selective hooks to minimize re-renders)
  // ============================================
  const {
    currentConversationId: globalConversationId,
    isInitialized: globalIsInitialized,
    createNewConversation: createGlobalConversation,
    rejoinGlobalStream,
  } = useGlobalChatConversation();

  // ============================================
  // Sidebar Agent State (custom hook)
  // ============================================
  const {
    selectedAgent,
    conversationId: agentConversationId,
    isInitialized: agentIsInitialized,
    selectAgent,
    createNewConversation: createAgentConversation,
    loadConversation: loadSidebarAgentConversation,
  } = usePageAgentSidebarState();

  // ============================================
  // Agent Chat Configuration
  // ============================================

  // ============================================
  // Dashboard Streaming State (for agent mode sync)
  // NO dashboard-store stop/streaming slot reads (PR 5A). They existed so this surface could
  // show a Stop for a stream the DASHBOARD started (co-mounted after one dashboard visit), and
  // had to be keyed by (agent, conversation) to avoid answering a question we did not ask.
  // `useConversationActiveStream` below is already scoped to this surface's agent AND
  // conversation, and reads the same stream the dashboard reads — no slot, no key, no claim.


  // ============================================
  // Derived State
  // ============================================
  const currentConversationId = selectedAgent ? agentConversationId : globalConversationId;
  const isInitialized = selectedAgent ? agentIsInitialized : globalIsInitialized;
  const assistantName = selectedAgent ? selectedAgent.title : 'Global Assistant';

  // ============================================
  // Remote Streams (multiplayer rendering)
  // ============================================
  // Global mode bootstrap+socket runs in GlobalChatProvider above this
  // component; agent mode runs via useAgentChannelMultiplayer below. Either
  // way this selector just reads the store and the pure helper picks the
  // right channel + applies the conversation filter.
  const { user } = useAuth();
  const channelIdForGlobal = user?.id ? globalChannelId(user.id) : null;

  // ============================================
  // Sidebar Chat (custom hook - unified interface)
  // ============================================
  // Both modes' bases are the settled store view for their OWN conversation, read at call time
  // — see `useChatSession`. Answering an `ask_user` question after a reload therefore works
  // without any hydration step: the persisted assistant message IS the base.

  // `userId` is what `isOwnStream` compares, so a store entry opened by either send is
  // recognised as this user's own in every tab and on every device.
  const sendIdentity = useMemo(
    () => ({ userId: user?.id ?? '', displayName: user?.name || user?.email || 'You' }),
    [user?.id, user?.name, user?.email],
  );

  const {
    sendMessage,
    status,
    error,
    clearError,
    regenerate,
    addToolResult,
  } = useDualModeChat({
    selectedAgent,
    triggeredBy: sendIdentity,
    global: {
      api: globalConversationId
        ? `/api/ai/global/${encodeURIComponent(globalConversationId)}/messages`
        : '',
      channelId: channelIdForGlobal,
      conversationId: globalConversationId,
      getBaseMessages: getOutboundMessages,
      onError: (err: Error) => {
        console.error('Sidebar Global Chat error:', err);
        toast.error('Chat error. Please try again.');
      },
    },
    agent: {
      api: '/api/ai/chat',
      channelId: selectedAgent?.id ?? null,
      conversationId: agentConversationId,
      getBaseMessages: getOutboundMessages,
      onError: (err: Error) => {
        console.error('Sidebar Agent Chat error:', err);
        toast.error('Chat error. Please try again.');
      },
    },
  });
  // The channel this surface's streams live on: the agent's page id, or this user's global
  // channel id. Same key useChannelStreamSocket/useOwnStreamMirror write their entries under.
  const streamChannelId = selectedAgent ? selectedAgent.id : channelIdForGlobal;

  // THE stream identity for the conversation on screen (PR 5A) — one selector read, replacing
  // two holdForStream refs, the dashboard-store slot reads, and the context stream slot.
  //
  // The store entry IS what the hold-refs were reconstructing: {messageId, conversationId, isOwn}
  // latched at stream_start and immune to the surface moving. That matters because the surface
  // moves independently of the stream — switching conversation mid-stream does NOT abort the POST
  // (useChat's id is constant per surface), so `isStreaming` alone keeps reporting true for the
  // OLD conversation's still-in-flight request. Scoping the read by conversation answers
  // "is a stream live for what I'm showing" directly, with nothing to latch and nothing to claim.
  const activeStream = useConversationActiveStream(streamChannelId, currentConversationId);
  // Remote in-progress streams — one facade read per mode (container-agnostic
  // consumer rule: components never reach into usePendingStreamsStore directly).
  const { streams: agentRemoteStreams } = useActiveStream(selectedAgent?.id ?? '', agentConversationId);
  const { streams: globalRemoteStreams } = useActiveStream(channelIdForGlobal ?? '', globalConversationId);
  const remoteStreams = selectedAgent ? agentRemoteStreams : globalRemoteStreams;

  // ============================================
  // STORE-FIRST RENDERING (PR 5B, leaf 5.2)
  // ============================================
  // The rendered list is `selectRenderedMessages(conversationCache, activeStreams)`
  // via the facade — useChat's `messages` never renders (transport/controller only).
  // Loading/error UI reads the cache entry's load state (replaces the context's
  // isMessagesLoading, the sidebar store's flag, and this file's loadGlobalMessages
  // local state, stale-request ref and error state).
  const renderedMessages = useRenderedMessages(streamChannelId ?? '', currentConversationId);
  const plainMessages = useMemo(() => renderedMessages.map((r) => r.message), [renderedMessages]);
  const messagesLoadState = useConversationLoadState(currentConversationId);
  const isMessagesLoading = messagesLoadState.isLoading;

  // Reload the active conversation's cache entry — the one refetch path for this
  // surface (undo, app resume, error retry). Staleness is the loader's
  // loadGeneration gate; merge-at-render keeps a live stream visible over any DB
  // snapshot, which is what deleted this surface's #2061 clobber guards.
  const reloadCurrentConversation = useCallback(async () => {
    const conversationId = currentConversationId;
    if (!conversationId) return;
    if (selectedAgent) {
      await loadAgentConversationMessages(selectedAgent.id, conversationId);
    } else {
      await loadGlobalConversationMessages(conversationId);
    }
  }, [currentConversationId, selectedAgent]);

  // "Load older" (epic leaf 6.6, scroll-to-top) — same agent/global branch as reload.
  const { isLoadingOlder, hasMoreOlder } = useConversationOlderPageState(currentConversationId);
  const handleScrollNearTop = useCallback(() => {
    const conversationId = currentConversationId;
    if (!conversationId) return;
    if (selectedAgent) {
      void loadOlderAgentConversationMessages(selectedAgent.id, conversationId);
    } else {
      void loadOlderGlobalConversationMessages(conversationId);
    }
  }, [currentConversationId, selectedAgent]);

  // Agent-mode multiplayer wiring. No-op when selectedAgent is null. Message
  // callbacks write the shared conversation cache (PR 5B, leaf 5.6); reconnect
  // reloads via the sidebar state's cache-committing loader.
  const { rejoinActiveStreams: rejoinAgentStream } = useAgentChannelMultiplayer({
    selectedAgent,
    agentConversationId,
    loadConversation: loadSidebarAgentConversation,
  });

  // Effect-based handoff for pending send → streaming transition. The end-condition is the
  // STORE ENTRY appearing, not useChat's status (leaf 5.7).
  // OUR OWN stream, not merely "a stream exists" — a remote stream on a shared conversation
  // must not end a pendingSend it has nothing to do with.
  const { wrapSend, pendingSendConversationId, releasePendingSend } = useSendHandoff(
    currentConversationId,
    status,
    activeStream?.isOwn === true,
  );

  // Streaming for THE CONVERSATION ON SCREEN, from the store — plus the submitted window, which
  // no store entry covers yet. Replaces `isStreaming || dashboardIsStreaming` /
  // `isStreaming || contextIsStreaming`: those ORed a local flag (true for the OLD conversation
  // after a mid-stream switch) with a shared slot somebody had to claim correctly.
  // OWN streams only — same rule as the merged AiChatView (`isStreaming || ownStreamMessageId`).
  // A REMOTE stream on a shared conversation is live content worth SHOWING, but it is not
  // something this tab can stop: the server's abort is user-scoped, so a Stop wired to it reports
  // 'not_found' and stays silent. Folding remote streams in here would light a Stop button that
  // cannot work, and would suppress the `remoteStreamingUser` chip (gated on !displayIsStreaming)
  // that exists to say who IS generating.
  const displayIsStreaming =
    activeStream?.isOwn === true ||
    (pendingSendConversationId !== null && pendingSendConversationId === currentConversationId);

  const remoteStreamingUser = !displayIsStreaming
    ? remoteStreams.find((s) => !s.isOwn)?.triggeredBy ?? null
    : null;



  // NO OWN-STREAM MIRRORS, and no pre-send handoffs. Both are deleted rather than moved.
  //
  // Two `useOwnStreamMirror` mounts stood here, copying each chat's own live assistant reply
  // OUT of useChat's internal array and INTO `usePendingStreamsStore`. `useChatSession` opens
  // the store entry itself, from the admission envelope, keyed by the messageId the server
  // stated — so an own stream is in the store from the instant it is admitted, by the same
  // call that started it. There is nothing to mirror because nothing is duplicated.
  //
  // The old comment here noted that the sidebar's two chats "happen to be mutually exclusive
  // today (useDualModeChat stops the other mode's LOCAL fetch on switch)" and flagged that as
  // exactly the kind of invariant that looks fine until it isn't. It was right, and the
  // invariant is now gone in the other direction: those mode-switch stops are deleted (see
  // `useDualModeChat`), so both modes CAN be generating at once — and nothing here depends on
  // their not being.


  // Shared store-first message actions (F2/F9): actions reason over SETTLED rows
  // only — a synthesized live-stream row must never reach retry/delete's
  // server-side DELETEs (the live bubble's verb is Stop).
  // Read after an await (resume runs async), so a ref rather than the captured value.
  // Conversation-scoped counterpart, for consumers that must not see the OLD conversation's
  // still-in-flight raw useChat status as "busy" (PR 6 review, CodeRabbit) — AskUser
  // answerability and resume's isOwnStreamLive gate, unlike useCacheMessageActions' clobber
  // guard above, which is deliberately conversation-agnostic (see displayIsStreaming's docblock).
  const displayIsStreamingRef = useRef(displayIsStreaming);
  displayIsStreamingRef.current = displayIsStreaming;


  // The send-body builder is declared further down; Retry reads it at CLICK time through this
  // ref, so a retry carries exactly what a send would (CHAT-3).
  const buildRetryBodyRef = useRef<() => Record<string, unknown>>(() => ({}));
  const buildRetryBody = useCallback(() => buildRetryBodyRef.current(), []);

  const { handleEdit, handleDelete, handleRetry } = useCacheMessageActions({
    agentId: selectedAgent?.id || null,
    conversationId: currentConversationId,
    renderedMessages,
    // Adapts the shell's explicit-conversation `regenerate` to the action hook's
    // conversation-less one. Binding the id HERE is what makes a Retry unambiguous.
    regenerate: (opts?: { body?: Record<string, unknown>; userMessageId?: string }) => {
      if (!currentConversationId) return;
      void regenerate(currentConversationId, opts);
    },
    // A Retry is a regenerate TURN with the send's own body (CHAT-3): same model and toggles.
    buildBody: buildRetryBody,
    // Retry inherits send's optimistic path — the SAME wrapSend a send uses, so the composer
    // locks and offers Stop from the click.
    wrapSend,
    // …and its release: a retry that declines to dispatch would otherwise leave the pendingSend
    // it registered standing.
    releasePendingSend,
  });

  // Display ids come from the RENDERED list (affordance placement + streaming
  // animation are display concerns; the actions above use the settled set).
  const lastAssistantMessageId = useMemo(
    () => [...plainMessages].reverse().find((m) => m.role === 'assistant')?.id,
    [plainMessages],
  );
  const lastUserMessageId = useMemo(
    () => [...plainMessages].reverse().find((m) => m.role === 'user')?.id,
    [plainMessages],
  );


  // ============================================
  // Centralized Assistant Settings (from store)
  // ============================================
  const showPageTree = useAssistantSettingsStore((state) => state.showPageTree);
  const currentProvider = useAssistantSettingsStore((state) => state.currentProvider);
  const currentModel = useAssistantSettingsStore((state) => state.currentModel);
  const setProviderSettings = useAssistantSettingsStore((state) => state.setProviderSettings);
  const loadSettings = useAssistantSettingsStore((state) => state.loadSettings);

  // ============================================
  // Local Component State
  // ============================================
  const [input, setInput] = useState<string>('');
  const [showError, setShowError] = useState(true);
  const [locationContext, setLocationContext] = useState<LocationContext | null>(null);
  const [contextLabel, setContextLabel] = useState<string | null>(null);
  const [undoDialogMessageId, setUndoDialogMessageId] = useState<string | null>(null);

  // Display preferences
  const { preferences: displayPreferences } = useDisplayPreferences();

  // Image attachments for vision support
  const { attachments, addFiles, removeFile, restoreFiles, getFilesForSend } = useImageAttachments();

  // Get web search and write mode from store
  const webSearchEnabled = useAssistantSettingsStore((state) => state.webSearchEnabled);
  const imageGenEnabled = useAssistantSettingsStore((state) => state.imageGenEnabled);
  const writeMode = useAssistantSettingsStore((state) => state.writeMode);

  // Refs
  const chatInputRef = useRef<ChatInputRef>(null);

  // Detached /btw side question (#2678 contract): independent of the primary
  // chat lifecycle and activeStreamId; no persistence, ephemeral card.
  const sideQuestion = useSideQuestion(currentConversationId ?? '');
  const handleSideQuestion = useCallback(() => {
    const question = parseSideQuestionInput(input);
    if (!question || !currentConversationId) return;
    setInput('');
    void sideQuestion.ask(question);
  }, [input, currentConversationId, sideQuestion]);

  // ============================================
  // Effects: Drive Loading
  // ============================================
  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  // Subscribe to drives so the location-context effect re-runs once the store
  // populates (drive labels would otherwise stay null until the next nav).
  const drives = useDriveStore((state) => state.drives);
  const homeDriveId = useHomeDriveId();
  const sectionScopes = useSectionScopes();

  useEffect(() => {
    fetchDrives();
  }, [fetchDrives]);

  // ============================================
  // Effects: Location Context Extraction
  // ============================================
  // This effect drives the UI display only (the composer's location chip).
  // Message sends must NOT read `locationContext` state here — it can lag a
  // fast navigate-then-send by one async round trip. Sends build a
  // `ContextRef` instead (below), synchronously from the current
  // pathname/drives — the server resolves + permission-checks it at request
  // time (resolve-request-context.ts).
  useEffect(() => {
    let ignore = false;

    resolveLocationContext(pathname, drives).then(({ label, locationContext }) => {
      if (ignore) return;
      setContextLabel(label);
      setLocationContext(locationContext);
    });

    return () => {
      ignore = true;
    };
  }, [pathname, drives]);

  const buildFreshContextRef = useCallback(
    () => buildContextRef(pathname, homeDriveId, sectionScopes),
    [pathname, homeDriveId, sectionScopes],
  );

  // ============================================
  // Effects: Global Mode Sync to Context
  // ============================================
  // GlobalAssistantView is the PRIMARY syncer for global mode state (messages,
  // streaming status, stop function). The sidebar READS from context but does
  // not write back, preventing duplicate sync effects and race conditions.

  // NO editing-store registration here (PR 5A, leaf 5.7): the one derived, conversation-keyed
  // registration for the whole app lives in GlobalChatProvider
  // (useDerivedStreamingRegistrations). Registering per-surface meant this tab and the co-mounted
  // dashboard each held a session for the SAME stream, and neither covered a bootstrapped stream
  // (useChat is idle for those, so both reported "not streaming" while one was live on screen).

  // NO loadGlobalMessages and NO refreshSignal consumer (PR 5B, leaves 5.2/5.4):
  // every load/refresh commits to the shared conversation cache (context loaders,
  // sidebar-state loaders, reloadCurrentConversation above), remote events write the
  // cache directly in GlobalChatContext, and rendering merges the live stream back in
  // at render — so the stale-request ref, the own-stream reconcile merge, and the
  // #2061 clobber guards that arbitrated those writes are deleted, not moved.

  // ============================================
  // Effects: UI State
  // ============================================

  // Typed error cause, per-conversation (epic leaf 6.5) — replaces raw `error`/getAIErrorMessage.
  const { cause: errorCause, dismiss: dismissError } = useChatErrorCause(
    currentConversationId,
    error,
    clearError,
    pendingSendConversationId ?? currentConversationId,
  );

  useEffect(() => {
    if (errorCause) setShowError(true);
  }, [errorCause]);


  // Refresh this surface from the DB — the `reload` step of app-resume (useResumeBootstrap
  // below), catching a reply that landed while we were away. One cache reload for both
  // modes (leaf 5.4 W3).
  const handleAppResume = useCallback(async () => {
    if (!isInitialized) return;
    await reloadCurrentConversation();
  }, [isInitialized, reloadCurrentConversation]);

  // NO activeStreams cleanup (PR 5A, leaf 5.5.8): the client chatId->streamId map is deleted, so
  // there is no per-surface entry to free — and no way for one surface's cleanup to delete
  // another's key, which is exactly what this effect used to do (collapsing the sidebar while the
  // dashboard streamed the same conversation wiped the DASHBOARD's entry and broke its Stop).

  // ============================================
  // Effects: Initialize Settings Store
  // ============================================
  useEffect(() => {
    // Load provider settings from centralized store on mount
    loadSettings();
  }, [loadSettings]);

  // ============================================
  // Handlers
  // ============================================

  const handleRetryGlobalMessageLoad = useCallback(() => {
    void reloadCurrentConversation();
  }, [reloadCurrentConversation]);

  // NO load-on-select effects (PR 5B, leaf 5.2): loads commit straight to the
  // conversation cache (GlobalChatContext / sidebar-state loaders), and rendering is
  // `selectRenderedMessages(cacheEntry, activeStreams)` — there is no useChat array
  // to re-apply loaded history into and no mid-stream clobber to guard against
  // (merge-at-render). This deletes this surface's remaining #2061 clobber guards.

  const handleNewConversation = useCallback(async () => {
    try {
      if (selectedAgent) {
        // No setMessages([]) (leaf 5.4 W6): rendering is per-conversation from the
        // cache, and createAgentConversation seeds the new id loaded-empty.
        await createAgentConversation();
      } else {
        await createGlobalConversation();
      }
    } catch {
      toast.error('Failed to create new conversation');
    }
  }, [selectedAgent, createAgentConversation, createGlobalConversation]);

  // Shared shape for every sidebar send path (text, ask-user-answer) —
  // both need "the request body for wherever we're sending right now,
  // given a freshly-built contextRef." Centralized so the agent-mode vs
  // global-mode branch and field list can't drift between call sites.
  const buildSidebarChatRequestBody = useCallback((
    contextRef: ContextRef,
    isReadOnly: boolean,
  ) => {
    return selectedAgent
      ? {
          chatId: selectedAgent.id,
          conversationId: agentConversationId,
          isReadOnly,
          webSearchEnabled,
          imageGenEnabled,
          provider: selectedAgent.aiProvider,
          model: selectedAgent.aiModel,
          systemPrompt: selectedAgent.systemPrompt,
          contextRef,
          enabledTools: selectedAgent.enabledTools,
        }
      : buildGlobalChatRequestBody({
          conversationId: currentConversationId,
          isReadOnly,
          webSearchEnabled,
          imageGenEnabled,
          showPageTree,
          contextRef,
          selectedProvider: currentProvider,
          selectedModel: currentModel,
        });
  }, [
    selectedAgent,
    agentConversationId,
    webSearchEnabled,
    imageGenEnabled,
    showPageTree,
    currentConversationId,
    currentProvider,
    currentModel,
  ]);
  buildRetryBodyRef.current = () => buildSidebarChatRequestBody(buildFreshContextRef(), !writeMode);

  /**
   * The one send path for the mode on screen, shared by the composer and the
   * DRAIN (issue #2676): optimistic write first, then the wrapped dispatch
   * with rollback — the drain hook re-invokes it with each queued message, so
   * rollback/handoff/promotion behave exactly as for a composer send.
   */
  const dispatchUserMessage = useCallback((message: UIMessage) => {
    if (!currentConversationId) return;
    conversationMessagesActions.addOptimisticSend(currentConversationId, message);
    return rollbackOptimisticSendOnFailure(
      () => wrapSend(() => sendMessage(message, currentConversationId, { body: buildSidebarChatRequestBody(buildFreshContextRef(), !writeMode) })),
      currentConversationId,
      message.id,
    );
  }, [currentConversationId, wrapSend, sendMessage, buildSidebarChatRequestBody, buildFreshContextRef, writeMode]);

  // Send queue (issue #2676): drains one queued message per observed stream
  // end, FIFO; manual sends/retries take precedence via the status guard.
  const {
    queuedSends,
    isQueueFull,
    enqueue: enqueueQueuedSend,
    remove: removeQueuedSend,
    clear: clearQueuedSends,
    cancelPendingDrain: cancelQueuedDrain,
  } = useQueuedSends({
    conversationId: currentConversationId,
    status,
    dispatch: dispatchUserMessage,
  });

  const handleEnqueueFromComposer = useCallback(() => {
    if (enqueueQueuedSend(input)) setInput('');
  }, [enqueueQueuedSend, input]);

  const handleSendMessage = useCallback(async () => {
    const files = getFilesForSend();
    if ((!input.trim() && files.length === 0) || !currentConversationId) return;

    // Derive isReadOnly from writeMode (inverted)
    const isReadOnly = !writeMode;

    const contextRef = buildFreshContextRef();
    const text = input;
    const sendFiles = files.length > 0 ? files : undefined;
    // The ids behind `files` — same processed filter getFilesForSend applies. Attachments are
    // cleared per-id AFTER the handoff confirms, so a refusal loses nothing and anything
    // attached DURING the wait (a different id) survives the clear.
    const sentAttachments = attachments.filter((a) => !a.processing && a.dataUrl);
    const sentAttachmentIds = sentAttachments.map((a) => a.id);

    // Text clears immediately (typing during the wait must not merge into the old draft) and is
    // restored on refusal ONLY if the composer is still empty — newer keystrokes win.
    setInput('');

    // NO PRE-SEND HANDOFF, and no path that can refuse the send. A send is its own `fetch`;
    // a generation already running in another conversation — or in the other mode — is not
    // this send's concern. What stood here stopped the other read, waited up to 1.5s for a
    // status to settle, and on timeout put the user's text back in the composer behind a toast.
    for (const id of sentAttachmentIds) removeFile(id);

    // Client-minted id, parts-form send (PR 4 pattern): only that shape preserves the
    // id end to end, and the id is what lets the cache reconcile the optimistic bubble
    // against its broadcast/load echoes. Written to the cache immediately — the
    // sender's own tab never receives its own chat:user_message broadcast back, and
    // this is what makes the bubble appear the same tick (leaf 5.2 acceptance).
    const userMessage = buildUserMessage({
      id: createId(),
      text: text.trim().length > 0 ? text : undefined,
      files: sendFiles,
    }) as UIMessage;
    conversationMessagesActions.addOptimisticSend(currentConversationId, userMessage);

    // wrapSend handles pendingSend registration and cleanup when streaming starts. Refused as
    // too large (CHAT-4) → the draft comes back so the user can trim it.
    const sent = restoreDraftOnBodyTooLarge(
      rollbackOptimisticSendOnFailure(
        () => wrapSend(() => sendMessage(userMessage, currentConversationId, { body: buildSidebarChatRequestBody(contextRef, isReadOnly) })),
        currentConversationId,
        userMessage.id,
      ),
      () => {
        setInput((current) => (current === '' ? text : current));
        restoreFiles(sentAttachments);
      },
    );
    // The failure is reported through the send's own error state; this re-throw is only the
    // wrapper's, so nothing is left unhandled.
    if (sent instanceof Promise) sent.catch(() => {});
    // Note: scrollToBottom is now handled by use-stick-to-bottom when pinned
  }, [
    input,
    currentConversationId,
    writeMode,
    buildFreshContextRef,
    buildSidebarChatRequestBody,
    sendMessage,
    getFilesForSend,
    attachments,
    removeFile,
    restoreFiles,
    wrapSend,
  ]);

  // renderedMessages (selector output): "answerable" is decided by the conversation's
  // LAST message, and remote edits/deletes/messages update the store, not useChat.
  // isConversationBusy replaces status==='ready'. displayIsStreaming, not isOwnSendLive:
  // the latter includes raw useChat status, which stays true for the OLD conversation's
  // still-in-flight request after a switch (PR 6 review, CodeRabbit).
  const askUserAnswering = useAnswerAskUser({
    conversationId: currentConversationId,
    renderedMessages,
    isConversationBusy: displayIsStreaming,
    addToolResult,
    wrapSend,
    releasePendingSend,
    buildBody: useCallback(
      () => buildSidebarChatRequestBody(buildFreshContextRef(), !writeMode),
      [buildSidebarChatRequestBody, buildFreshContextRef, writeMode],
    ),
  });

  // NO heldStreamMsgIdRef (PR 5A): the stream's assistant messageId was latched here on the
  // first 'streaming' render and held so Stop could name it after the surface moved on. The store
  // entry already holds exactly that, written once at stream_start — `activeStream.messageId`.

  // Re-bootstrap whichever mode is on screen (epic leaf 6.2's `rejoin` step) — one
  // channel is live at a time in this surface (agent/global are mutually exclusive).
  const rejoinActiveMode = useCallback(() => {
    if (selectedAgent) {
      rejoinAgentStream();
    } else {
      rejoinGlobalStream();
    }
  }, [selectedAgent, rejoinAgentStream, rejoinGlobalStream]);

  // Gate on USER editing only, evaluated at fire time (callback form) — iOS freezes JS the
  // moment the app backgrounds, so a boolean captured at render would be stale.
  const resumeEnabled = useCallback(
    () => canResumeRecovery(currentConversationId, useEditingStore.getState().isAnyEditing()),
    [currentConversationId],
  );

  // App-resume = the same path as mount/socket-reconnect (epic leaf 6.2): re-bootstrap active
  // streams, reload the conversation into the cache, and settle a frozen local transport.
  // Nothing renders from the local fetch under store-first rendering, so there is no
  // native/web or was-i-streaming choreography left to make — this subsumes the old
  // tryRecover/decideRecovery probe tree, resolveResumeAction (deleted), and #2065.
  useResumeBootstrap({
    rejoin: rejoinActiveMode,
    reload: handleAppResume,
    enabled: resumeEnabled,
  });

  // Adapter for AgentSelector (converts SidebarAgentInfo to AgentInfo shape)
  //
  // THE SWITCHER IS THE VOICE SWITCHER. Choosing a different agent is the one
  // explicit act that moves a live call — navigation never does, which is why
  // the rebind is recorded HERE, on the click, and not derived from the target
  // changing (a route change changes the target identically, and following that
  // would hang the user's call up every time they opened a page).
  //
  // It records an INTENT rather than rebinding directly because `selectAgent`
  // clears the conversation id and re-resolves it asynchronously — there is
  // nothing to bind to yet at this moment. `VoiceSessionBridge` applies it when
  // there is, and drops it if no call is running.
  const requestVoiceRebind = useVoiceRebindStore((state) => state.requestRebind);
  const handleSelectAgent = useCallback((agent: SidebarAgentInfo | null) => {
    selectAgent(agent);
    requestVoiceRebind(agent?.id ?? null);
  }, [selectAgent, requestVoiceRebind]);

  // Stop, for both modes (PR 5A, leaf 5.5.6). One action, no dispatcher.
  //
  // What this replaces: an 82-line branch that first had to work out WHOSE stop function to call
  // — ours, the context's, or the dashboard store's — because each was a slot installed by
  // whichever surface got there first. That question had a wrong answer that shipped: the shared
  // stop belongs to the surface that installed it, and the sidebar and dashboard registered under
  // DIFFERENT chatIds (`sidebar:<convId>` vs the bare convId), so reaching for the shared stop
  // first aborted the DASHBOARD's stream while ours kept generating and kept billing.
  //
  // There is no whose. `activeStream` is a read of the one place a live stream is recorded, and
  // the abort names it by messageId — which no surface owns, and which needs no map.
  const { handleStop, isStopping } = useStopStream({
    activeStream,
    pendingSendConversationId,
  });

  const handleUndoFromHere = useCallback((messageId: string) => {
    setUndoDialogMessageId(messageId);
  }, []);

  // Undo restructures the conversation server-side — reload the cache entry (leaf 5.4
  // W4). No transport write and no own-stream merge dance: merge-at-render keeps a live
  // own stream visible over any DB snapshot.
  const handleUndoSuccess = useCallback(async () => {
    setUndoDialogMessageId(null);
    await reloadCurrentConversation();
  }, [reloadCurrentConversation]);

  // ============================================
  // Computed Values for Rendering
  // ============================================

  // The store-first render source (PR 5B): confirmed + optimistic + live-streaming,
  // merged at render. useChat's `messages` never renders.
  const displayMessages = plainMessages;

  // One "messages not ready yet" signal: the cache entry's load state.
  const messagesAreaMode = selectMessagesAreaMode({
    isLoading: isMessagesLoading,
    messageCount: displayMessages.length,
    streamCount: remoteStreams.length,
  });

  // ============================================
  // Render
  // ============================================
  // Only identity resolution gates the whole tab (header/input included) — a full
  // subtree swap. Once identity is known, `isMessagesLoading` becomes an in-place
  // indicator inside the messages pane (below), matching `selectMessagesAreaMode`'s
  // "skeleton only when loading AND no messages AND no streams" rule so a switch
  // between two non-empty conversations never blanks the header, input, or list.
  if (!isInitialized) {
    return (
      <div data-testid="sidebar-chat-spinner" className="flex flex-col h-full p-4">
        <div className="flex-grow flex items-center justify-center">
          <div className="flex items-center space-x-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading {assistantName}...</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <AskUserAnswerProvider value={askUserAnswering}>
    <div data-testid="sidebar-chat-tab" className="flex flex-col h-full">
      {/* Header */}
      <div className="flex flex-col border-b border-gray-200 dark:border-[var(--separator)] bg-card">
        <div className="flex items-center justify-between p-2">
          <AISelector
            selectedAgent={selectedAgent}
            onSelectAgent={handleSelectAgent}
            // The CONVERSATION's own liveness, not a raw chat status — switching agent while
            // something generates is a view change, not a send.
            disabled={displayIsStreaming}
            className="text-sm font-medium"
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={handleNewConversation}
            className="h-7 px-2"
          >
            <Plus className="h-3 w-3" />
          </Button>
        </div>

        {(currentConversationId || selectedAgent) && (
          <div className="flex items-center justify-between px-2 pb-2">
            {displayPreferences.showTokenCounts && (
              <AiUsageMonitor
                conversationId={selectedAgent ? undefined : currentConversationId}
                pageId={selectedAgent ? selectedAgent.id : undefined}
                compact
              />
            )}
            <PlanChip conversationId={currentConversationId} messages={displayMessages} />
            <TasksDropdown messages={displayMessages} driveId={locationContext?.currentDrive?.id} />
          </div>
        )}
      </div>

      {/*
        Voice as a MODE on this surface, not a fourth tab and not an overlay:
        the same message list below, with the live call's chrome above it. The
        spoken turns themselves arrive as ordinary messages in that list (the
        realtime server writes them through messageRepository, so they come down
        the same `conversation:*` socket events every other message does).
      */}
      <VoiceCallBarForConversation
        conversationId={currentConversationId}
        assistantName={assistantName}
      />

      {/* Message-load error (from the conversation cache) — shown above messages so
          it's always visible; a failed load keeps the prior snapshot. */}
      {messagesLoadState.hasError && (
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-destructive/10 text-destructive text-xs border-b border-destructive/20">
          <span className="truncate">Failed to load messages</span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs shrink-0 text-destructive hover:text-destructive hover:bg-destructive/10"
            onClick={handleRetryGlobalMessageLoad}
          >
            Retry
          </Button>
        </div>
      )}

      {/* Messages - using use-stick-to-bottom for pinned scrolling */}
      <div className="flex-1 min-h-0 min-w-0 overflow-hidden" style={{ contain: 'layout' }}>
        {/* In-place loading indicator (identity is already resolved above) — never a
            full subtree swap. */}
        {messagesAreaMode === 'skeleton' ? (
          <div data-testid="chat-loading-skeleton" className="flex h-full items-center justify-center">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <Conversation className="h-full">
            <SidebarMessagesContent
              messages={displayMessages}
              assistantName={assistantName}
              contextLabel={contextLabel}
              handleEdit={handleEdit}
              handleDelete={handleDelete}
              handleRetry={handleRetry}
              handleUndoFromHere={handleUndoFromHere}
              lastAssistantMessageId={lastAssistantMessageId}
              lastUserMessageId={lastUserMessageId}
              displayIsStreaming={displayIsStreaming}
              remoteStreams={remoteStreams}
              onScrollNearTop={handleScrollNearTop}
              isLoadingOlder={isLoadingOlder}
              hasMoreOlder={hasMoreOlder}
            />
            {/* Scroll-to-bottom button - visible when user scrolls up */}
            <ConversationScrollButton className="z-10 bottom-8" />
          </Conversation>
        )}
      </div>

      {/* Input - adds keyboard height padding on mobile to stay above keyboard */}
      <div
        className="border-t p-3 space-y-2 min-w-0 overflow-hidden transition-[padding-bottom] duration-200"
        style={{
          paddingBottom: isKeyboardOpen ? `calc(0.75rem + ${keyboardHeight}px)` : undefined,
        }}
      >
        {sideQuestion.state && (
          <SideQuestionCard state={sideQuestion.state} onDismiss={sideQuestion.dismiss} />
        )}
        <ChatErrorBanner
          cause={errorCause}
          show={showError}
          onClearError={() => {
            setShowError(false);
            dismissError();
          }}
        />

        <ChatInput
          ref={chatInputRef}
          value={input}
          onChange={setInput}
          onSend={handleSendMessage}
          onSideQuestion={handleSideQuestion}
          onStop={handleStop}
          isStreaming={displayIsStreaming}
          isStopping={isStopping}
          placeholder={`Ask about ${contextLabel ?? 'your workspace'}...`}
          driveId={locationContext?.currentDrive?.id}
          // Commands scope to the SELECTED AGENT's drive, not the route's:
          // an agent reached from another drive still has its chips resolved
          // against its own `page.driveId` server-side, so scoping the picker
          // to wherever the user happens to be standing offers commands that
          // come back `not_found`. Mirrors GlobalAssistantView. Mention search
          // (`driveId`/`crossDrive` above) is deliberately left as it was.
          commandDriveId={commandDriveIdFor(selectedAgent, locationContext?.currentDrive?.id)}
          crossDrive={true}
          variant="sidebar"
          selectedProvider={currentProvider}
          selectedModel={currentModel}
          onProviderModelChange={setProviderSettings}
          attachments={attachments}
          onAddFiles={addFiles}
          onRemoveFile={removeFile}
          hasVision={hasVisionCapability(
            (selectedAgent ? selectedAgent.aiModel : currentModel) || ''
          )}
          remoteStreamingUser={remoteStreamingUser}
          queuedMessages={queuedSends}
          onEnqueue={handleEnqueueFromComposer}
          onRemoveQueued={removeQueuedSend}
          onClearQueued={clearQueuedSends}
          onCancelQueue={cancelQueuedDrain}
          isQueueFull={isQueueFull}
        />
      </div>

      <UndoAiChangesDialog
        open={!!undoDialogMessageId}
        onOpenChange={(open) => !open && setUndoDialogMessageId(null)}
        messageId={undoDialogMessageId}
        onSuccess={handleUndoSuccess}
      />
    </div>
    </AskUserAnswerProvider>
  );
};

export default React.memo(SidebarChatTab);
