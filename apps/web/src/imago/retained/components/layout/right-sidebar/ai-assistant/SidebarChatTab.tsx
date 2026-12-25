import React, { useMemo, useCallback, useRef } from 'react';
import type { UIMessage } from 'ai';
import { Loader2 } from 'lucide-react';
import { CompactMessageRenderer } from '@/imago/retained/components/ai/shared';
import { VirtualizedMessageList } from '@/imago/retained/components/ai/shared/chat';
import type { VirtualizedMessageListRef } from '@/components/ai/shared/chat/VirtualizedMessageList';
import { useAnswerRevealMessage } from '@/hooks/useScrollToMessage';
import { useChatColumnClass } from '@/imago/retained/components/ai/shared/chat/chat-column';
import { useRovingMessageFocus } from '@/imago/retained/components/ai/shared/chat/useRovingMessageFocus';
import { cn } from '@/lib/utils';
import { ConversationContent, useConversationScrollRef } from '@/imago/retained/components/ai/ui/conversation';
import { type PendingStream } from '@/stores/usePendingStreamsStore';
import { dedupRemoteStreams } from '@/lib/ai/streams/dedupRemoteStreams';
import { synthesizeAssistantMessage } from '@/lib/ai/streams/synthesizeAssistantMessage';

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
  const listRef = useRef<VirtualizedMessageListRef>(null);
  useAnswerRevealMessage(messages, shouldVirtualize, (index) => listRef.current?.scrollToIndex(index, { align: 'center' }));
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
    <ConversationContent data-testid="chat-messages-area" data-keyboard-thread="gap-3" className={cn('p-3 min-w-0 gap-3', column, contentClassName)}>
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
          ref={listRef}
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
