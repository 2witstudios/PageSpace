'use client';

/**
 * SessionChat — the ONE chat surface, rendered identically wherever an agent
 * conversation appears.
 *
 * Presentation only; all state comes from `useAgentSessionChat`. `context`
 * selects the message renderer, and nothing else changes: `'page'` gets the
 * full `MessageRenderer` (via `ChatMessagesArea`, which also owns virtualization
 * and its own undo dialog), `'console'` gets the `CompactMessageRenderer` (via
 * the sidebar's `SidebarMessagesContent`, chrome-free and narrow-width safe).
 *
 * Self-contained by design (`@container`, `h-full min-w-0 min-h-0`, identity
 * via props, no layout props) — which is exactly what lets the pane grid
 * embed it unchanged.
 *
 * The presentation itself is `SessionChatView`, split out so the GLOBAL
 * ASSISTANT (`AssistantSessionChat`, whose state comes from the other chat
 * pipeline via `useAssistantSessionChat`) renders the identical surface — one
 * view, two state hooks, per the "one chat surface" rule.
 */
import type { PresentationGrid } from '@pagespace/lib/client-safe';
import React, { useCallback, useMemo, useEffect, useRef, useState } from 'react';
import type { FileUIPart } from 'ai';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ChatInput } from '@/components/ai/chat/input';
import { UndoAiChangesDialog } from '@/components/ai/shared/chat';
import { ContinueTurnProvider } from '@/components/messages/ContinueTurnContext';
import { AskUserAnswerProvider } from '@/components/ai/shared/chat/ask-user/AskUserAnswerContext';
import { ChatErrorBanner } from '@/components/ai/shared/chat/ChatErrorBanner';
import { ChatMessagesArea } from '@/components/ai/shared/chat/ChatMessagesArea';
import { composerFootClass, useChatColumnClass } from '@/components/ai/shared/chat/chat-column';
import { cn } from '@/lib/utils';
import { CallBarInChat } from '@/imago/retained-adapters/running-call';
import { ImagoVoiceCallToggle } from './ImagoVoiceCallToggle';
import { Conversation, ConversationScrollButton } from '@/components/ai/ui/conversation';
import { SidebarMessagesContent } from '@/components/layout/right-sidebar/ai-assistant/SidebarChatTab';
import { useEffectiveAgentChatModel } from '@/imago/retained-adapters/useEffectiveAgentChatModel';
import { hasVisionCapability } from '@/lib/ai/core/vision-models';
import { useChatAttachments } from '@/imago/retained-adapters/chat-attachments';
import { useRetainedChatDraft } from '@/imago/retained-adapters/chat-draft';
import { useImageAttachments } from '@/lib/ai/shared/hooks/useImageAttachments';
import { useDraft } from '@/hooks/useDraft';
import { buildDraftKey } from '@/lib/draft/draft';
import { PAGE_OUTDATED_MESSAGE, useIsPageOutdated } from '@/lib/ai/shared/page-outdated';
import { useSideQuestion, parseSideQuestionInput } from '@/components/ai/btw/useSideQuestion';
import { useConversationSpend } from '@/hooks/useConversationSpend';
import { useSendGate } from '@/hooks/useSendGate';
import { SideQuestionCard } from '@/components/ai/btw/SideQuestionCard';
import type { AgentInfo } from '@/types/agent';
import { SpendSurfaceProvider } from '@/components/wallets/SpendSurface';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { ComposerSpendStrip } from '@/components/wallets/ComposerSpendStrip';
import { SpendStrip } from '@/imago/ui/chat/spend-strip/spend-strip';
import { useAgentSessionChat, type UseAgentSessionChatReturn } from './useAgentSessionChat';
import { PendingWakeupsChip } from '@/components/ai/shared/wakeups/PendingWakeupsChip';

export interface SessionChatProps {
  /** Set only by the grid that sends this turn. */
  presentationGrid?: PresentationGrid | null;
  /** The fixed agent this conversation belongs to. */
  agent: AgentInfo;
  /** The thread — its session (and sandbox) resolves server-side from the row's binding. */
  conversationId: string;
  /** Which renderer/chrome to use — the only thing that differs between surfaces. */
  context: 'page' | 'console';
  /** Read-only viewers get history but no send/edit/delete/retry affordances. */
  isReadOnly?: boolean;
  /** A native draft's first accepted send, after its conversation was created. */
  initialSend?: { id: string; text: string; files?: FileUIPart[] };
  onInitialSend?: (dispatched: boolean) => void;
  /** The server refused that first message after it went out, and its words should go back in the composer. */
  onInitialRefused?: (text: string) => void;
  /** Imago's column (IMC-2.2): the compact composer row, a Mention button and its own placeholder. */
  imagoComposer?: { readonly placeholder: string; readonly aboveComposer?: React.ReactNode; readonly ownsCreditsAlert?: boolean };
}

export default function SessionChat({
  presentationGrid = null,
  agent,
  conversationId,
  context,
  isReadOnly = false,
  initialSend,
  onInitialSend,
  onInitialRefused,
  imagoComposer,
}: SessionChatProps) {
  const chat = useAgentSessionChat({ agent, conversationId, presentationGrid });
  const visionModel = useEffectiveAgentChatModel(agent.id, agent.aiModel);
  const firstSend = useRef<string | null>(null);
  useEffect(() => {
    if (!initialSend || firstSend.current === initialSend.id || isReadOnly) return;
    firstSend.current = initialSend.id;
    void chat.handleSend(initialSend.text, initialSend.files, () => onInitialRefused?.(initialSend.text)).then(
      dispatched => onInitialSend?.(dispatched),
      () => onInitialSend?.(false),
    );
  }, [initialSend, chat, isReadOnly, onInitialSend, onInitialRefused]);
  return (
    <SessionChatView
      conversationId={conversationId}
      chat={chat}
      // The AGENT's own drive — deliberately not the pane-hosting session's,
      // which can legitimately be a different one. The server resolves this
      // turn's command chips against the agent page's `page.driveId`, so any
      // other scope would offer commands that fail as `not_found` on send.
      agentId={agent.id}
      spendScope={{ driveId: agent.driveId, isGlobal: false }}
      commandDriveId={agent.driveId}
      name={agent.title}
      visionModel={visionModel}
      context={context}
      isReadOnly={isReadOnly}
      imagoComposer={imagoComposer}
    />
  );
}

export interface SessionChatViewProps {
  conversationId: string;
  chat: UseAgentSessionChatReturn;
  /** The agent page this conversation belongs to: the voice call's target. Absent on the global assistant. */
  agentId?: string;
  /** The counterpart's display name (composer placeholder, compact-renderer label). */
  name: string;
  /** The model whose vision capability gates image attachment — '' = none. */
  visionModel: string;
  /**
   * Drive scope for the `/` command picker — the drive whose commands the
   * SERVER will resolve this conversation's chips against. `null` when the
   * turn resolves no drive at all (a driveless global-assistant session on a
   * non-drive route), which is correct: picker and execution then agree that
   * there are none. Required, not optional, so a future caller of this shared
   * view cannot silently reintroduce the unscoped-picker bug.
   */
  commandDriveId: string | null;
  /** `isResolving`: the drive is not known yet, so no source is named and sending waits. `retry`: that read failed. `isOutdated`: only a reload helps. */
  spendScope?: { driveId: string | null; isGlobal: boolean; isResolving?: boolean; retry?: () => void; isOutdated?: boolean };
  /** In a global chat, where the person is: a side question spends there, as a typed message does. */
  contextRef?: ContextRef;
  context: 'page' | 'console';
  isReadOnly?: boolean;
  imagoComposer?: { readonly placeholder: string; readonly aboveComposer?: React.ReactNode; readonly ownsCreditsAlert?: boolean };
}

/** An element's rendered height, kept current while `enabled`; 0 until it has been measured. */
function useElementHeight(ref: React.RefObject<HTMLElement | null>, enabled: boolean): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element || typeof ResizeObserver === 'undefined') return;
    const sync = () => setHeight(element.offsetHeight);
    sync();
    const observer = new ResizeObserver(sync);
    // The border box: the composer's foot padding changes with the keyboard, its content does not.
    observer.observe(element, { box: 'border-box' });
    return () => observer.disconnect();
  }, [ref, enabled]);
  return height;
}

export function SessionChatView({
  conversationId,
  chat,
  agentId,
  name,
  visionModel,
  commandDriveId,
  spendScope,
  contextRef,
  context,
  isReadOnly = false,
  imagoComposer,
}: SessionChatViewProps) {
  // Retained hosts provide the same draft and attachments before and after conversation creation.
  const [retainedDraft, setRetainedDraft] = useRetainedChatDraft(Boolean(imagoComposer));
  // Keyed by conversation, so it outlives the pane's History and Settings tabs and a session switch.
  const { draft: ownDraft, setDraft: setOwnDraft } = useDraft(imagoComposer ? '' : buildDraftKey('ai', conversationId));
  const input = imagoComposer ? retainedDraft : ownDraft;
  const setInput = imagoComposer ? setRetainedDraft : setOwnDraft;
  const retainedAttachments = useChatAttachments();
  const ownAttachments = useImageAttachments();
  const { attachments, addFiles, removeFile, restoreFiles, getFilesForSend } = imagoComposer ? retainedAttachments : ownAttachments;
  const isPageOutdated = useIsPageOutdated();
  const [showError, setShowError] = useState(true);
  const [undoMessageId, setUndoMessageId] = useState<string | null>(null);
  const sideQuestion = useSideQuestion(conversationId);
  const column = useChatColumnClass();
  // Imago's composer floats over the thread, as classic's main chat does (InputPositioner): no
  // strip and no rule above it, and the thread scrolls under it. The thread's end clears it by
  // its measured height, so the last message never hides behind the card.
  const floats = imagoComposer !== undefined;
  const composerRef = useRef<HTMLDivElement>(null);
  const composerClear = useElementHeight(composerRef, floats);


  // JOURNEYS-2: the first send in a drive (multi-source) context waits for a RESOLVED,
  // displayed source — an unresolved preview must not charge an undisclosed wallet. The
  // strip above the composer shows the loading/retry state; SWR dedupes this read.
  const isResolvingSpend = spendScope?.isResolving ?? false;
  const spendPreview = useConversationSpend(
    spendScope && !isResolvingSpend ? conversationId : null,
    { driveId: spendScope?.driveId ?? null, isGlobal: spendScope?.isGlobal ?? false },
  );
  // On the dashboard the place names no drive, but a chat on the Imago page still spends in one.
  const paysInDrive = Boolean(spendScope?.driveId ?? spendPreview.payerDriveId);
  const sendPausedBySpend = isResolvingSpend || (paysInDrive && spendPreview.spend === null);
  // While the drive itself is being found nothing can be read yet; `retry` says that finding it failed.
  const sendGate = useSendGate(
    isResolvingSpend || paysInDrive ? conversationId : null,
    isResolvingSpend ? { spend: null, isPending: spendScope?.retry === undefined && !spendScope?.isOutdated, error: null } : spendPreview,
  );

  const handleSendClick = useCallback(async () => {
    const text = input;
    const files = getFilesForSend();
    if (!text.trim() && files.length === 0) return;
    if (sendPausedBySpend) return; // the strip shows loading/retry; no reservation, no charge
    const sentAttachments = attachments.filter(attachment => !attachment.processing && attachment.dataUrl);
    const sentIds = sentAttachments.map(attachment => attachment.id);
    // CHAT-4: refused by the server as too large, or this page as outdated → the draft comes back.
    const restoreDraft = () => {
      setInput((current) => (current === '' ? text : current));
      restoreFiles(sentAttachments);
    };
    // Clear immediately — typing during the handoff wait must not merge into
    // the old draft; restore only if the composer is still empty on refusal.
    setInput('');
    const dispatched = await chat.handleSend(text, files.length ? files : undefined, restoreDraft);
    if (dispatched) sentIds.forEach(id => removeFile(id));
    if (!dispatched) {
      setInput((current) => (current === '' ? text : current));
    }
  }, [input, chat, attachments, getFilesForSend, removeFile, restoreFiles, setInput, sendPausedBySpend]);

  // A turn cut short at the step cap is continued by the next message (#3317): only the thread's
  // last reply, only while nothing runs, and under the same spend gate as a typed send.
  const lastMessage = chat.messages.at(-1);
  const continuableId =
    lastMessage?.role === 'assistant' && !isReadOnly && !sendPausedBySpend && !chat.displayIsStreaming && chat.remoteStreams.length === 0
      ? lastMessage.id
      : null;
  const { handleSend } = chat;
  const continueTurn = useMemo(
    () => (continuableId === null ? null : { messageId: continuableId, onContinue: () => void handleSend('Continue') }),
    [continuableId, handleSend],
  );

  const handleSideQuestion = useCallback(() => {
    const question = parseSideQuestionInput(input) ?? '';
    if (!question) return;
    setInput('');
    void sideQuestion.ask(question, contextRef, () => setInput((current) => (current === '' ? input : current)));
  }, [input, sideQuestion, contextRef, setInput]);

  // Queue-send (issue #2676): the composer enqueues during a stream; the
  // composer text clears only when the enqueue succeeded (full queue, empty
  // text → nothing to clear). Read-only surfaces never offer it.
  const handleEnqueue = useCallback(() => {
    if (chat.enqueueQueuedSend(input)) setInput('');
  }, [input, chat, setInput]);

  const handleUndoSuccess = useCallback(async () => {
    setUndoMessageId(null);
    await chat.reloadConversation();
  }, [chat]);

  const remoteStreamingUser = !chat.displayIsStreaming
    ? chat.remoteStreams.find((s) => !s.isOwn)?.triggeredBy ?? null
    : null;

  const showLoading =
    chat.isMessagesLoading && chat.messages.length === 0 && chat.remoteStreams.length === 0;

  const composer = (
    <>
      {sideQuestion.state && <SideQuestionCard state={sideQuestion.state} onDismiss={sideQuestion.dismiss} />}
      <ChatErrorBanner
        cause={chat.errorCause}
        show={showError && !(imagoComposer?.ownsCreditsAlert === true && chat.errorCause?.code === 'out_of_credits')}
        onClearError={() => {
          setShowError(false);
          chat.dismissError();
        }}
      />
      {imagoComposer?.aboveComposer}
      {/* A host with its own composer row (Imago's chips row) shows the wakeups there; otherwise they sit here. */}
      {!imagoComposer && !isReadOnly && (
        <PendingWakeupsChip conversationId={conversationId} agentName={name} revalidateOn={chat.messages.length} />
      )}
      {spendScope && !isReadOnly && (imagoComposer
        ? <SpendStrip conversationId={conversationId} {...spendScope} hasMessages={chat.messages.length > 0 || chat.messagesLoadStatus !== 'loaded'} />
        : <ComposerSpendStrip conversationId={conversationId} {...spendScope} hasMessages={chat.messages.length > 0} persistentBelowLg />)}
      <ChatInput
        value={input}
        onChange={setInput}
        onSend={() => void handleSendClick()}
        onSideQuestion={handleSideQuestion}
        onStop={() => void chat.handleStop()}
        isStreaming={chat.displayIsStreaming}
        isStopping={chat.isStopping}
        disabled={isReadOnly}
        {...sendGate}
        sendTarget={conversationId}
        placeholder={isReadOnly ? 'View only' : imagoComposer?.placeholder ?? `Message ${name}...`}
        inputLabel={imagoComposer ? `Message ${name}` : undefined}
        hideModelSelector
        variant={context === 'console' || imagoComposer ? 'sidebar' : 'main'}
        showMention={imagoComposer !== undefined && !isReadOnly}
        voiceCall={imagoComposer !== undefined && !isReadOnly && agentId !== undefined ? <ImagoVoiceCallToggle agentId={agentId} conversationId={conversationId} /> : undefined}
        hasVision={hasVisionCapability(visionModel)}
        attachments={attachments}
        onAddFiles={addFiles}
        onRemoveFile={removeFile}
        driveId={commandDriveId ?? undefined}
        crossDrive
        commandDriveId={commandDriveId ?? undefined}
        remoteStreamingUser={remoteStreamingUser}
        queuedMessages={chat.queuedSends}
        onEnqueue={isReadOnly ? undefined : handleEnqueue}
        onRemoveQueued={chat.removeQueuedSend}
        onClearQueued={chat.clearQueuedSends}
        onCancelQueue={chat.cancelQueuedDrain}
        isQueueFull={chat.isQueueFull}
        {...chat.mcpComposer}
      />
    </>
  );

  return (
    // isReadOnly viewers get no answer plumbing at all — same as rendering
    // outside a chat surface entirely — so AskUserQuestionCard's options and
    // Submit stay disabled instead of letting a viewer attempt a 403'd resume.
    <SpendSurfaceProvider conversationId={spendScope ? conversationId : null} driveId={spendScope?.driveId ?? null} isGlobal={spendScope?.isGlobal ?? false} isResolving={isResolvingSpend}>
    <AskUserAnswerProvider value={isReadOnly ? null : chat.askUserAnswering}>
    <ContinueTurnProvider value={continueTurn}>
    <div
      data-testid="session-chat"
      className="@container flex h-full min-w-0 min-h-0 flex-col bg-background"
      style={floats ? ({ '--composer-clear': `${composerClear}px` } as React.CSSProperties) : undefined}
    >
      {/* In a roomy chat every bar in the thread reads in its column, as the messages do. */}
      {imagoComposer && <CallBarInChat conversationId={conversationId} assistantName={name} className={column} />}
      {chat.hasLoadError && (
        <div data-testid="session-chat-load-error" className={cn('flex items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-xs text-destructive', column)}>
          <span className="truncate">{isPageOutdated ? PAGE_OUTDATED_MESSAGE : 'Failed to load messages'}</span>
          {!isPageOutdated && <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => void chat.reloadConversation()}
          >
            Retry
          </Button>}
        </div>
      )}

      <div className={cn('min-h-0 min-w-0 flex-1 overflow-hidden flex flex-col', floats && 'relative')}>
        {showLoading ? (
          <div data-testid="session-chat-loading" className={cn('flex h-full items-center justify-center', column)}>
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : context === 'page' && !imagoComposer ? (
          <ChatMessagesArea
            messages={chat.messages}
            isLoading={chat.isMessagesLoading}
            isStreaming={chat.displayIsStreaming}
            onEdit={!isReadOnly ? chat.handleEdit : undefined}
            onDelete={!isReadOnly ? chat.handleDelete : undefined}
            onRetry={!isReadOnly ? chat.handleRetry : undefined}
            lastAssistantMessageId={chat.lastAssistantMessageId}
            lastUserMessageId={chat.lastUserMessageId}
            isReadOnly={isReadOnly}
            onUndoSuccess={() => void chat.reloadConversation()}
            onScrollNearTop={chat.handleScrollNearTop}
            isLoadingOlder={chat.isLoadingOlder}
            remoteStreams={chat.remoteStreams}
          />
        ) : (
          <Conversation className="h-full" readingConversationId={floats ? conversationId : undefined}>
            <SidebarMessagesContent
              messages={chat.messages}
              assistantName={name}
              contextLabel={null}
              handleEdit={!isReadOnly ? chat.handleEdit : undefined}
              handleDelete={!isReadOnly ? chat.handleDelete : undefined}
              handleRetry={!isReadOnly ? chat.handleRetry : undefined}
              handleUndoFromHere={!isReadOnly ? (messageId) => setUndoMessageId(messageId) : undefined}
              lastAssistantMessageId={chat.lastAssistantMessageId}
              lastUserMessageId={chat.lastUserMessageId}
              displayIsStreaming={chat.displayIsStreaming}
              remoteStreams={chat.remoteStreams}
              onScrollNearTop={chat.handleScrollNearTop}
              isLoadingOlder={chat.isLoadingOlder}
              hasMoreOlder={chat.hasMoreOlder}
              contentClassName={floats ? 'pb-[calc(var(--composer-clear)+0.75rem)]' : undefined}
            />
            <ConversationScrollButton className={floats ? 'bottom-[calc(var(--composer-clear)+0.5rem)] z-20' : 'bottom-6 z-10'} />
          </Conversation>
        )}
        {/* The fade blends in sRGB: in oklab, Tailwind's default, Safari greys a fade to transparent. */}
        {floats && (
          <div ref={composerRef} data-testid="session-chat-composer" data-clears-home-indicator="" className={cn('pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-linear-to-t/srgb from-background from-50% to-transparent px-3 pt-6', composerFootClass)}>
            <div className={cn('pointer-events-auto space-y-1.5', column)}>{composer}</div>
          </div>
        )}
      </div>

      {!floats && <div data-keyboard-foot="" className={cn('shrink-0 space-y-1.5 border-t border-border p-2', column)}>{composer}</div>}

      {/* Only the console path renders this itself — ChatMessagesArea (page
          context) already owns its own UndoAiChangesDialog internally. */}
      {context === 'console' && (
        <UndoAiChangesDialog
          open={!!undoMessageId}
          onOpenChange={(open) => !open && setUndoMessageId(null)}
          messageId={undoMessageId}
          onSuccess={() => void handleUndoSuccess()}
        />
      )}
    </div>
    </ContinueTurnProvider>
    </AskUserAnswerProvider>
    </SpendSurfaceProvider>
  );
}
