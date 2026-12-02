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
import React, { useCallback, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ChatInput } from '@/components/ai/chat/input';
import { UndoAiChangesDialog } from '@/components/ai/shared/chat';
import { AskUserAnswerProvider } from '@/components/ai/shared/chat/ask-user/AskUserAnswerContext';
import { ChatErrorBanner } from '@/components/ai/shared/chat/ChatErrorBanner';
import { ChatMessagesArea } from '@/components/ai/shared/chat/ChatMessagesArea';
import { Conversation, ConversationScrollButton } from '@/components/ai/ui/conversation';
import { SidebarMessagesContent } from '@/components/layout/right-sidebar/ai-assistant/SidebarChatTab';
import { hasVisionCapability } from '@/lib/ai/core/vision-models';
import { useOpenPagePane } from '@/lib/ai/shared/hooks/useOpenPagePane';
import { useConversationSpend } from '@/hooks/useConversationSpend';
import { useSideQuestion, parseSideQuestionInput } from '@/components/ai/btw/useSideQuestion';
import { SideQuestionCard } from '@/components/ai/btw/SideQuestionCard';
import type { AgentInfo } from '@/types/agent';
import { useAgentSessionChat, type UseAgentSessionChatReturn } from './useAgentSessionChat';
import { ComposerSpendStrip } from '@/components/wallets/ComposerSpendStrip';
import { SpendSurfaceProvider } from '@/components/wallets/SpendSurface';
import { PendingWakeupsChip } from '@/components/ai/shared/wakeups/PendingWakeupsChip';

export interface SessionChatProps {
  /** This conversation's pane-hosting session — null (the default) for a plain, session-less conversation. See `SessionChatViewProps.sessionId`. */
  sessionId?: string | null;
  /** The fixed agent this conversation belongs to. */
  agent: AgentInfo;
  /** The thread — its session (and sandbox) resolves server-side from the row's binding. */
  conversationId: string;
  /** Which renderer/chrome to use — the only thing that differs between surfaces. */
  context: 'page' | 'console';
  /** Read-only viewers get history but no send/edit/delete/retry affordances. */
  isReadOnly?: boolean;
}

export default function SessionChat({
  sessionId = null,
  agent,
  conversationId,
  context,
  isReadOnly = false,
}: SessionChatProps) {
  const chat = useAgentSessionChat({ agent, conversationId });
  return (
    <SessionChatView
      sessionId={sessionId}
      conversationId={conversationId}
      chat={chat}
      // The AGENT's own drive — deliberately not the pane-hosting session's,
      // which can legitimately be a different one. The server resolves this
      // turn's command chips against the agent page's `page.driveId`, so any
      // other scope would offer commands that fail as `not_found` on send.
      commandDriveId={agent.driveId}
      spendScope={{ driveId: agent.driveId, isGlobal: false }}
      name={agent.title}
      visionModel={agent.aiModel || ''}
      context={context}
      isReadOnly={isReadOnly}
    />
  );
}

export interface SessionChatViewProps {
  /**
   * This conversation's pane-hosting session, or null for a plain
   * session-less conversation — used only to react to `open_page_pane` tool
   * calls by opening a pane in THIS session's grid (`useOpenPagePane`, itself
   * a no-op when null). Not part of `chat`'s own state since it's a fact
   * about where this surface is mounted, not about the conversation itself.
   */
  sessionId: string | null;
  /** This conversation's own id — see `useOpenPagePane`'s `excludeTargetId` doc. */
  conversationId: string;
  /** The chat's whole state — from either pipeline's hook. */
  chat: UseAgentSessionChatReturn;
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
  /**
   * Where this conversation spends (Spec SPEND-2): the drive its turns resolve and whether it is
   * a global conversation, which names that drive on the spend preview. Omitted: no strip.
   */
  spendScope?: { driveId: string | null; isGlobal: boolean };
  context: 'page' | 'console';
  isReadOnly?: boolean;
}

export function SessionChatView({
  sessionId,
  conversationId,
  chat,
  name,
  visionModel,
  commandDriveId,
  spendScope,
  context,
  isReadOnly = false,
}: SessionChatViewProps) {
  const [input, setInput] = useState('');
  const [showError, setShowError] = useState(true);
  const [undoMessageId, setUndoMessageId] = useState<string | null>(null);
  const sideQuestion = useSideQuestion(conversationId);

  // JOURNEYS-2: the first send in a drive (multi-source) context waits for a RESOLVED,
  // displayed source. An unresolved preview must not charge the drive on an undisclosed
  // wallet — submission is paused, and the strip above the composer says why (with a retry
  // on failure). SWR dedupes this read with the strip's.
  const spendPreview = useConversationSpend(
    spendScope ? conversationId : null,
    { driveId: spendScope?.driveId ?? null, isGlobal: spendScope?.isGlobal ?? false },
  );
  const sendPausedBySpend = Boolean(spendScope?.driveId) && spendPreview.spend === null;

  useOpenPagePane({ sessionId, conversationId, messages: chat.messages });

  const handleSendClick = useCallback(async () => {
    const text = input;
    if (!text.trim()) return;
    if (sendPausedBySpend) return; // the strip shows loading/retry; no reservation, no charge
    // Clear immediately — typing during the handoff wait must not merge into
    // the old draft; restore only if the composer is still empty on refusal.
    setInput('');
    const dispatched = await chat.handleSend(text);
    if (!dispatched) {
      setInput((current) => (current === '' ? text : current));
    }
  }, [input, chat, sendPausedBySpend]);

  const handleSideQuestion = useCallback(() => {
    const question = parseSideQuestionInput(input) ?? '';
    if (!question) return;
    setInput('');
    void sideQuestion.ask(question);
  }, [input, sideQuestion]);

  // Queue-send (issue #2676): the composer enqueues during a stream; the
  // composer text clears only when the enqueue succeeded (full queue, empty
  // text → nothing to clear). Read-only surfaces never offer it.
  const handleEnqueue = useCallback(() => {
    if (chat.enqueueQueuedSend(input)) setInput('');
  }, [input, chat]);

  const handleUndoSuccess = useCallback(async () => {
    setUndoMessageId(null);
    await chat.reloadConversation();
  }, [chat]);

  const remoteStreamingUser = !chat.displayIsStreaming
    ? chat.remoteStreams.find((s) => !s.isOwn)?.triggeredBy ?? null
    : null;

  const showLoading =
    chat.isMessagesLoading && chat.messages.length === 0 && chat.remoteStreams.length === 0;

  return (
    // isReadOnly viewers get no answer plumbing at all — same as rendering
    // outside a chat surface entirely — so AskUserQuestionCard's options and
    // Submit stay disabled instead of letting a viewer attempt a 403'd resume.
    // SpendSurfaceProvider: every spend control inside acts on THIS conversation (SPEND-3).
    <SpendSurfaceProvider conversationId={spendScope ? conversationId : null} driveId={spendScope?.driveId ?? null} isGlobal={spendScope?.isGlobal ?? false}>
    <AskUserAnswerProvider value={isReadOnly ? null : chat.askUserAnswering}>
    <div
      data-testid="session-chat"
      className="@container flex h-full min-w-0 min-h-0 flex-col bg-background"
    >
      {chat.hasLoadError && (
        <div className="flex items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="truncate">Failed to load messages</span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => void chat.reloadConversation()}
          >
            Retry
          </Button>
        </div>
      )}

      <div className="min-h-0 min-w-0 flex-1 overflow-hidden flex flex-col">
        {showLoading ? (
          <div data-testid="session-chat-loading" className="flex h-full items-center justify-center">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : context === 'page' ? (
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
          <Conversation className="h-full">
            <SidebarMessagesContent
              messages={chat.messages}
              assistantName={name}
              contextLabel={null}
              handleEdit={!isReadOnly ? chat.handleEdit : undefined}
              handleDelete={!isReadOnly ? chat.handleDelete : undefined}
              handleRetry={!isReadOnly ? chat.handleRetry : undefined}
              handleUndoFromHere={(messageId) => setUndoMessageId(messageId)}
              lastAssistantMessageId={chat.lastAssistantMessageId}
              lastUserMessageId={chat.lastUserMessageId}
              displayIsStreaming={chat.displayIsStreaming}
              remoteStreams={chat.remoteStreams}
              onScrollNearTop={chat.handleScrollNearTop}
              isLoadingOlder={chat.isLoadingOlder}
              hasMoreOlder={chat.hasMoreOlder}
            />
            <ConversationScrollButton className="bottom-6 z-10" />
          </Conversation>
        )}
      </div>

      <div className="shrink-0 space-y-1.5 border-t border-border p-2">
        {sideQuestion.state && <SideQuestionCard state={sideQuestion.state} onDismiss={sideQuestion.dismiss} />}
        {!isReadOnly && (
          <PendingWakeupsChip conversationId={conversationId} agentName={name} revalidateOn={chat.messages.length} />
        )}
        {spendScope && !isReadOnly && (
          <ComposerSpendStrip
            conversationId={conversationId}
            driveId={spendScope.driveId}
            isGlobal={spendScope.isGlobal}
            hasMessages={chat.messages.length > 0}
            sendPausedBySpend={sendPausedBySpend}
          />
        )}
        <ChatErrorBanner
          cause={chat.errorCause}
          show={showError}
          onClearError={() => {
            setShowError(false);
            chat.dismissError();
          }}
        />
        <ChatInput
          value={input}
          onChange={setInput}
          onSend={() => void handleSendClick()}
          onSideQuestion={handleSideQuestion}
          onStop={() => void chat.handleStop()}
          isStreaming={chat.displayIsStreaming}
          isStopping={chat.isStopping}
          disabled={isReadOnly}
          sendDisabled={sendPausedBySpend}
          placeholder={isReadOnly ? 'View only' : `Message ${name}...`}
          hideModelSelector
          variant={context === 'console' ? 'sidebar' : 'main'}
          hasVision={hasVisionCapability(visionModel)}
          commandDriveId={commandDriveId ?? undefined}
          remoteStreamingUser={remoteStreamingUser}
          queuedMessages={chat.queuedSends}
          onEnqueue={isReadOnly ? undefined : handleEnqueue}
          onRemoveQueued={chat.removeQueuedSend}
          onClearQueued={chat.clearQueuedSends}
          onCancelQueue={chat.cancelQueuedDrain}
          isQueueFull={chat.isQueueFull}
        />
      </div>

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
    </AskUserAnswerProvider>
    </SpendSurfaceProvider>
  );
}
