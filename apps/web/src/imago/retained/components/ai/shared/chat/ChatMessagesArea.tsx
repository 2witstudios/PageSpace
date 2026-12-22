/**
 * ChatMessagesArea - Scrollable message display area for AI chats
 * Used by both Agent engine and Global Assistant engine
 *
 * Uses use-stick-to-bottom for pinned scrolling behavior:
 * - Auto-scrolls only when user is at the bottom
 * - Shows scroll-to-bottom button when user scrolls up
 * - Smooth scroll behavior on resize and new messages
 *
 * Uses @tanstack/react-virtual for performance with large conversations:
 * - Virtualized rendering when message count exceeds threshold
 * - Dynamic height measurement for variable-height messages
 * - Overscan for smooth scrolling
 */

import React, { forwardRef, useImperativeHandle, useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { UIMessage } from 'ai';
import { SkeletonMessageBubble } from '@/imago/retained/components/ui/skeleton';
import { Loader2 } from 'lucide-react';
import { MessageRenderer } from './MessageRenderer';
import { synthesizeAssistantMessage } from '@/imago/retained/lib/ai/streams/synthesizeAssistantMessage';
import { selectMessagesAreaMode } from '@/imago/retained/lib/ai/streams/selectMessagesAreaMode';
import { StreamingIndicator } from './StreamingIndicator';
import { UndoAiChangesDialog } from './UndoAiChangesDialog';
import { VirtualizedMessageList, VirtualizedMessageListRef } from './VirtualizedMessageList';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  useConversationScrollRef
} from '@/imago/retained/components/ai/ui/conversation';
import { useStickToBottomContext } from 'use-stick-to-bottom';
import { useChatPullToRefresh } from '@/imago/retained/hooks/useChatPullToRefresh';
import { cn } from '@/imago/retained/lib/utils';
import { useChatColumnClass } from './chat-column';
import { useRovingMessageFocus } from './useRovingMessageFocus';
import type { PendingStream } from '@/imago/retained/stores/usePendingStreamsStore';
import { REVEAL_MESSAGE_EVENT } from '@/imago/retained/hooks/useScrollToMessage';

// Threshold for enabling virtualization - below this count, regular rendering is fine
const VIRTUALIZATION_THRESHOLD = 50;

interface ChatMessagesAreaProps {
  /** Messages to display */
  messages: UIMessage[];
  /** Whether the chat is loading/initializing */
  isLoading: boolean;
  /** Whether the AI is currently streaming a response */
  isStreaming: boolean;
  /** Empty state message */
  emptyMessage?: string;
  /** Edit message handler */
  onEdit?: (messageId: string, newContent: string) => Promise<void>;
  /** Delete message handler */
  onDelete?: (messageId: string) => Promise<void>;
  /** Retry/regenerate handler */
  onRetry?: () => void;
  /** Last assistant message ID (for retry button) */
  lastAssistantMessageId?: string;
  /** Last user message ID */
  lastUserMessageId?: string;
  /** Whether user has read-only access */
  isReadOnly?: boolean;
  /** Callback when undo completes successfully (to refresh messages) */
  onUndoSuccess?: () => void;
  /** Callback when scroll reaches top (for loading older messages) */
  onScrollNearTop?: () => void;
  /** Whether older messages are loading */
  isLoadingOlder?: boolean;
  /** Callback for pull-up refresh (to check for missed messages) */
  onPullUpRefresh?: () => Promise<void>;
  /** Remote in-progress streams from other users (or other tabs) — rendered as synthesized assistant messages */
  remoteStreams?: PendingStream[];
  findMatchSet?: Set<string>;
  findCurrentMessageId?: string | null;
}

export interface ChatMessagesAreaRef {
  /** Scroll to bottom of messages */
  scrollToBottom: () => void;
}

// Inner component that has access to stick-to-bottom context
const ChatMessagesAreaInner = forwardRef<ChatMessagesAreaRef, ChatMessagesAreaProps>(
  (
    {
      messages,
      isLoading,
      isStreaming,
      emptyMessage = 'Start a conversation with the AI assistant',
      onEdit,
      onDelete,
      onRetry,
      lastAssistantMessageId,
      lastUserMessageId,
      isReadOnly = false,
      onUndoSuccess,
      onScrollNearTop,
      isLoadingOlder = false,
      onPullUpRefresh,
      remoteStreams,
      findMatchSet,
      findCurrentMessageId,
    },
    ref
  ) => {
    const [undoDialogMessageId, setUndoDialogMessageId] = useState<string | null>(null);
    const { scrollToBottom } = useStickToBottomContext();
    const scrollRef = useConversationScrollRef();
    const column = useChatColumnClass();
    const roving = useRovingMessageFocus<HTMLDivElement>();
    const virtualizerRef = useRef<VirtualizedMessageListRef>(null);

    // Pull-up refresh for checking missed messages
    const {
      pullDistance,
      isRefreshing: isPullUpRefreshing,
      hasReachedThreshold,
      touchHandlers,
    } = useChatPullToRefresh({
      disabled: isStreaming || !onPullUpRefresh,
      onRefresh: onPullUpRefresh || (() => Promise.resolve()),
    });

    // Calculate spinner state for pull-up
    const showPullUpSpinner = (pullDistance > 0 || isPullUpRefreshing) && onPullUpRefresh;
    const spinnerOpacity = Math.min(pullDistance / 60, 1);
    const spinnerRotation = isPullUpRefreshing ? 0 : (pullDistance / 60) * 360;
    const spinnerScale = Math.min(0.5 + (pullDistance / 60) * 0.5, 1);

    // Whether to use virtualization based on message count
    const shouldVirtualize = messages.length >= VIRTUALIZATION_THRESHOLD;

    // Handler for undo from here button
    const handleUndoFromHere = useCallback((messageId: string) => {
      setUndoDialogMessageId(messageId);
    }, []);

    const handleUndoDialogClose = useCallback((open: boolean) => {
      if (!open) setUndoDialogMessageId(null);
    }, []);

    const handleUndoDialogSuccess = useCallback(() => {
      setUndoDialogMessageId(null);
      onUndoSuccess?.();
    }, [onUndoSuccess]);

    // Expose scrollToBottom to parent
    useImperativeHandle(ref, () => ({
      scrollToBottom: () => scrollToBottom(),
    }), [scrollToBottom]);

    // Scroll to the current find match
    useEffect(() => {
      if (!findCurrentMessageId) return;
      if (shouldVirtualize) {
        const index = messages.findIndex((m) => m.id === findCurrentMessageId);
        if (index >= 0) virtualizerRef.current?.scrollToIndex(index, { align: 'center' });
      } else {
        document.querySelector(`[data-message-id="${findCurrentMessageId}"]`)
          ?.scrollIntoView({ block: 'center' });
      }
    }, [findCurrentMessageId, messages, shouldVirtualize]);

    // A notification deep link to a message (SLP-2.1, useScrollToMessage) asks for it by id. A
    // virtualized list has no DOM row for an off-screen message, so bring it into view here; the
    // hook then finds the row and outlines it.
    useEffect(() => {
      if (!shouldVirtualize) return;
      const onReveal = (event: Event) => {
        const messageId = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
        if (!messageId) return;
        const index = messages.findIndex((m) => m.id === messageId);
        if (index >= 0) virtualizerRef.current?.scrollToIndex(index, { align: 'center' });
      };
      window.addEventListener(REVEAL_MESSAGE_EVENT, onReveal);
      return () => window.removeEventListener(REVEAL_MESSAGE_EVENT, onReveal);
    }, [messages, shouldVirtualize]);

    // Dedup remote streams whose messageId has already landed in `messages`
    // (handles the brief frame at completion when the real message has been
    // pushed but `removeStream` has not yet fired).
    const messageIds = useMemo(
      () => new Set(messages.map((m) => m.id)),
      [messages]
    );
    const visibleRemoteStreams = useMemo(
      () => (remoteStreams ?? []).filter((s) => !messageIds.has(s.messageId)),
      [remoteStreams, messageIds]
    );
    const hasRemoteStream = useMemo(
      () => (remoteStreams ?? []).some((s) => !s.isOwn),
      [remoteStreams]
    );

    const areaMode = selectMessagesAreaMode({
      isLoading,
      messageCount: messages.length,
      streamCount: visibleRemoteStreams.length,
    });

    // Memoized render function for virtualized list
    const renderMessage = useCallback((message: UIMessage, _idx: number) => (
      <MessageRenderer
        key={message.id}
        message={message}
        onEdit={!isReadOnly ? onEdit : undefined}
        onDelete={!isReadOnly ? onDelete : undefined}
        onRetry={!isReadOnly ? onRetry : undefined}
        // A retry is a send: the moment one is issued this surface's streaming flag goes true
        // (wrapSend registers the pendingSend synchronously), so this both disables the button
        // in flight and keeps it disabled for the whole generation. Without it a second click
        // fired a second, double-billed regeneration.
        retryDisabled={isStreaming}
        onUndoFromHere={!isReadOnly ? handleUndoFromHere : undefined}
        isLastAssistantMessage={message.id === lastAssistantMessageId}
        isLastUserMessage={message.id === lastUserMessageId}
        isStreaming={isStreaming && message.id === lastAssistantMessageId && message.role === 'assistant'}
        isHighlighted={findMatchSet?.has(message.id)}
        isCurrentMatch={findCurrentMessageId === message.id}
      />
    ), [
      isReadOnly,
      onEdit,
      onDelete,
      onRetry,
      handleUndoFromHere,
      lastAssistantMessageId,
      lastUserMessageId,
      isStreaming,
      findMatchSet,
      findCurrentMessageId,
    ]);

    // Loading skeleton
    const LoadingSkeleton = useMemo(() => (
      <div data-testid="chat-loading-skeleton" className="space-y-4">
        <div className="flex items-center justify-center h-32 text-muted-foreground">
          <div className="flex items-center space-x-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading conversation...</span>
          </div>
        </div>
        <div className="space-y-3">
          <SkeletonMessageBubble variant="assistant" lineWidths={["w-3/4", "w-1/2"]} />
          <SkeletonMessageBubble variant="user" lineWidths={["w-2/3", "w-1/3"]} />
        </div>
      </div>
    ), []);

    // Empty state
    const EmptyState = useMemo(() => (
      <div className="flex items-center justify-center h-32 text-muted-foreground">
        <p>{emptyMessage}</p>
      </div>
    ), [emptyMessage]);

    // Loading older messages indicator
    const LoadingOlderIndicator = useMemo(() => (
      <div className="flex items-center justify-center py-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        <span className="text-sm">Loading older messages...</span>
      </div>
    ), []);

    return (
      <>
        <ConversationContent
          data-testid="chat-messages-area"
          className={cn(column || 'max-w-4xl mx-auto w-full', 'px-4 gap-3 pt-3 pb-44 sm:pb-34')}
          onTouchStart={touchHandlers.onTouchStart}
          onTouchMove={touchHandlers.onTouchMove}
          onTouchEnd={touchHandlers.onTouchEnd}
          onTouchCancel={touchHandlers.onTouchCancel}
        >
          {/* display: contents, so the thread's gap still spaces the messages; one tab stop for them all. */}
          <div ref={roving} className="contents">
          {isLoadingOlder && LoadingOlderIndicator}

          {areaMode === 'skeleton' ? (
            LoadingSkeleton
          ) : messages.length === 0 && visibleRemoteStreams.length === 0 ? (
            EmptyState
          ) : shouldVirtualize ? (
            // Virtualized rendering for large conversations
            <VirtualizedMessageList
              ref={virtualizerRef}
              messages={messages}
              renderMessage={renderMessage}
              scrollRef={scrollRef}
              onScrollNearTop={onScrollNearTop}
              isLoadingOlder={isLoadingOlder}
              estimatedRowHeight={100}
              overscan={5}
              gap={12}
            />
          ) : (
            // Regular rendering for smaller conversations
            messages.map((message, idx) => renderMessage(message, idx))
          )}

          {areaMode !== 'skeleton' && visibleRemoteStreams.map((stream) => (
            <MessageRenderer
              key={stream.messageId}
              message={{
                ...synthesizeAssistantMessage(stream.messageId, stream.parts, stream.startedAt),
                messageType: 'standard',
              }}
              isStreaming
            />
          ))}

          {(isStreaming || hasRemoteStream) && areaMode !== 'skeleton' && (
            <StreamingIndicator />
          )}
          </div>
        </ConversationContent>

        {/* Pull-up refresh spinner indicator */}
        {showPullUpSpinner && (
          <div
            className={cn(
              'absolute inset-x-0 flex justify-center z-50 pointer-events-none',
              'transition-opacity duration-150'
            )}
            style={{
              bottom: 140,
              opacity: spinnerOpacity,
            }}
          >
            <div
              style={{
                transform: `translateY(${Math.min(0, -(pullDistance - 20))}px) scale(${spinnerScale})`,
              }}
            >
            <div
              className={cn(
                'flex items-center justify-center w-10 h-10 rounded-full',
                'bg-background/95 border shadow-lg backdrop-blur-sm',
                hasReachedThreshold && 'border-primary'
              )}
            >
              <Loader2
                className={cn(
                  'w-5 h-5 text-muted-foreground',
                  isPullUpRefreshing && 'animate-spin',
                  hasReachedThreshold && 'text-primary'
                )}
                style={{
                  transform: !isPullUpRefreshing ? `rotate(${spinnerRotation}deg)` : undefined,
                }}
              />
            </div>
            </div>
          </div>
        )}

        {/* Scroll-to-bottom button - only visible when user scrolls up */}
        {/* Positioned higher (bottom-36) to appear above floating input in middle content area */}
        <ConversationScrollButton className="z-20 bottom-44 sm:bottom-36" />

        <UndoAiChangesDialog
          open={!!undoDialogMessageId}
          onOpenChange={handleUndoDialogClose}
          messageId={undoDialogMessageId}
          onSuccess={handleUndoDialogSuccess}
        />
      </>
    );
  }
);

ChatMessagesAreaInner.displayName = 'ChatMessagesAreaInner';

/**
 * Scrollable message display area with pinned scrolling, loading skeleton and empty state
 */
export const ChatMessagesArea = forwardRef<ChatMessagesAreaRef, ChatMessagesAreaProps>(
  (props, ref) => {
    return (
      <div className="flex-1 min-h-0 overflow-hidden">
        <Conversation className="h-full">
          <ChatMessagesAreaInner ref={ref} {...props} />
        </Conversation>
      </div>
    );
  }
);

ChatMessagesArea.displayName = 'ChatMessagesArea';
