import React from 'react';
import { cn } from '@/lib/utils';
import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolCallRenderer, ToolRunGroup } from './tool-calls';

import { MessageTextBlock } from './MessageTextBlock';
import { isOwnMessage } from './message-author';
import { wholeMessageText } from './message-actions';
import { DeleteMessageDialog } from '@/components/ai/shared/chat/DeleteMessageDialog';
import { TodoListMessage } from '@/components/ai/shared/chat/TodoListMessage';
import { ErrorBoundary } from '@/components/ai/shared/ErrorBoundary';
import { useMessageRendererState } from './useMessageRendererState';
import type { ConversationMessage } from './message-types';
import { isTextGroupPart, isProcessedToolPart, isFileGroupPart, isCommandExecutionPart, isSpendFallbackPart, isTurnErrorPart, isToolRunGroupPart } from './message-types';
import { ImageMessageContent } from './ImageMessageContent';
import { isSpokenTurn } from './SpokenTurnGlyph';
import { WakeupTurnCard, isWakeupTurn } from './WakeupTurnCard';
import { UnheardTurnNote, isUnheardTurn } from './UnheardTurnNote';
import { SpendFallbackNotice } from '@/imago/retained/components/messages/SpendFallbackNotice';
import { TurnErrorNotice } from '@/imago/retained/components/messages/TurnErrorNotice';
import { CommandExecutionIndicator } from '@/imago/retained/components/messages/CommandExecutionIndicator';

interface MessageRendererProps {
  message: ConversationMessage;
  onEdit?: (messageId: string, newContent: string) => Promise<void>;
  onDelete?: (messageId: string) => Promise<void>;
  onRetry?: (messageId: string) => void;
  /**
   * A retry is already in flight for this conversation. Passed down to the retry affordances
   * only — a second retry regenerates a second time and bills for it.
   */
  retryDisabled?: boolean;
  onUndoFromHere?: (messageId: string) => void;
  onTaskUpdate?: (taskId: string, newStatus: 'pending' | 'in_progress' | 'completed' | 'blocked') => void;
  isLastAssistantMessage?: boolean;
  isLastUserMessage?: boolean;
  /** Whether this message is currently being streamed (for progressive markdown rendering) */
  isStreaming?: boolean;
  /**
   * Find-in-conversation search highlight. Only the full renderer supports this —
   * the sidebar's compact renderer has no find-in-conversation feature, so
   * CompactMessageRenderer intentionally has no equivalent props.
   */
  isHighlighted?: boolean;
  isCurrentMatch?: boolean;
}

/**
 * Renders a UIMessage with parts in chronological order.
 * Supports both standard messages and todo_list messages with real-time socket updates.
 * Groups consecutive text parts together while preserving tool call positions.
 */
export const MessageRenderer: React.FC<MessageRendererProps> = React.memo(({
  message,
  onEdit,
  onDelete,
  onRetry,
  retryDisabled = false,
  onUndoFromHere,
  onTaskUpdate,
  isLastAssistantMessage = false,
  isLastUserMessage = false,
  isStreaming = false,
  isHighlighted = false,
  isCurrentMatch = false,
}) => {
  const {
    user,
    isEditing,
    setIsEditing,
    showDeleteDialog,
    setShowDeleteDialog,
    isDeleting,
    canRetry,
    tasks,
    taskList,
    isLoadingTasks,
    handleTaskStatusUpdate,
    groupedParts,
    getToolCallOpen,
    setToolCallOpen,
    hasToolCalls,
    isInterrupted,
    hasNonEmptyTextBlock,
    createdAt,
    editedAt,
    handleSaveEdit,
    handleDelete,
    handleRetry,
  } = useMessageRendererState({
    message,
    onEdit,
    onDelete,
    onRetry,
    onTaskUpdate,
    isLastAssistantMessage,
    isLastUserMessage,
  });

  // ============================================
  // Render todo_list messages
  // ============================================
  if (message.messageType === 'todo_list') {
    if (isLoadingTasks) {
      return (
        <div className="mb-4 mr-8">
          <div className="bg-primary/5 dark:bg-primary/10 border border-primary/20 dark:border-primary/30 rounded-lg p-4">
            <div className="animate-pulse">
              <div className="h-4 bg-primary/20 dark:bg-primary/30 rounded w-1/3 mb-2"></div>
              <div className="h-2 bg-primary/15 dark:bg-primary/25 rounded w-full mb-3"></div>
              <div className="space-y-2">
                <div className="h-8 bg-white dark:bg-gray-800 rounded"></div>
                <div className="h-8 bg-white dark:bg-gray-800 rounded"></div>
                <div className="h-8 bg-white dark:bg-gray-800 rounded"></div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (!taskList || tasks.length === 0) {
      return (
        <div className="mb-4 mr-8">
          <div className="bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <div className="text-yellow-800 dark:text-yellow-200">
              No tasks found for this todo list.
            </div>
          </div>
        </div>
      );
    }

    return (
      <ErrorBoundary
        fallback={
          <div className="mb-4">
            <div className="bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
              <div className="text-yellow-800 dark:text-yellow-200">
                Failed to load TODO list. Please refresh the page.
              </div>
            </div>
          </div>
        }
      >
        <TodoListMessage
          tasks={tasks}
          taskList={taskList}
          createdAt={message.createdAt}
          onTaskUpdate={handleTaskStatusUpdate}
        />
      </ErrorBoundary>
    );
  }

  // ============================================
  // Render a scheduled wakeup the agent set for itself — labelled, never a human bubble
  // ============================================
  if (isWakeupTurn(message)) {
    return <WakeupTurnCard message={message} />;
  }
  if (isUnheardTurn(message)) return <UnheardTurnNote messageId={message.id} />;

  // ============================================
  // Render standard messages
  // ============================================
  const wholeText = wholeMessageText(groupedParts);
  return (
    <>
      <div key={message.id} data-testid="chat-message" data-role={message.role} aria-busy={isStreaming || undefined} data-message-id={message.id} className={cn("flex min-w-0 flex-col gap-1", isHighlighted && "find-highlight", isCurrentMatch && "find-highlight-current")}>
        {groupedParts.map((group, index) => {
          if (isTextGroupPart(group)) {
            return (
              <MessageTextBlock
                variant="full"
                own={isOwnMessage(message, user?.id)}
                key={`${message.id}-text-${index}`}
                parts={group.parts}
                role={message.role as 'user' | 'assistant' | 'system'}
                senderName={message.userName ?? 'Unknown'}
                senderAccountType={message.userAccountType}
                createdAt={createdAt}
                editedAt={editedAt}
                onEdit={onEdit ? () => setIsEditing(true) : undefined}
                onDelete={onDelete ? () => setShowDeleteDialog(true) : undefined}
                onRetry={canRetry ? handleRetry : undefined}
                retryDisabled={retryDisabled}
                onUndoFromHere={hasToolCalls && onUndoFromHere ? () => onUndoFromHere(message.id) : undefined}
                isEditing={isEditing}
                onSaveEdit={handleSaveEdit}
                onCancelEdit={() => setIsEditing(false)}
                isStreaming={isStreaming}
                spoken={isSpokenTurn(message)}
                copyText={wholeText}
              />
            );
          } else if (isFileGroupPart(group)) {
            return (
              <ImageMessageContent
                key={`${message.id}-file-${index}`}
                parts={group.parts}
              />
            );
          } else if (isToolRunGroupPart(group)) {
            return (
              <div key={`${message.id}-toolrun-${group.runKey}`} className="mr-2 sm:mr-8">
                <ToolRunGroup
                  parts={group.parts}
                  runKey={group.runKey}
                  getToolCallOpen={getToolCallOpen}
                  setToolCallOpen={setToolCallOpen}
                />
              </div>
            );
          } else if (isProcessedToolPart(group)) {
            return (
              <div key={`${message.id}-tool-${index}`} className="mr-2 sm:mr-8">
                <ToolCallRenderer
                  part={{
                    type: group.type,
                    toolName: group.toolName,
                    toolCallId: group.toolCallId,
                    input: group.input,
                    output: group.output,
                    state: group.state,
                  }}
                  open={getToolCallOpen(group.toolCallId)}
                  onOpenChange={(next) => setToolCallOpen(group.toolCallId, next)}
                />
              </div>
            );
          } else if (isCommandExecutionPart(group)) {
            return (
              <div key={`${message.id}-command-${index}`} className="mr-2 sm:mr-8">
                <CommandExecutionIndicator data={group.data} />
              </div>
            );
          } else if (isSpendFallbackPart(group)) {
            return (
              <div key={`${message.id}-spend-fallback-${index}`} className="mr-2 sm:mr-8">
                <SpendFallbackNotice data={group.data} />
              </div>
            );
          } else if (isTurnErrorPart(group)) {
            return (
              <div key={`${message.id}-turn-error-${index}`} className="mr-2 sm:mr-8">
                <TurnErrorNotice data={group.data} messageId={message.id} />
              </div>
            );
          }
          return null;
        })}
        {isInterrupted && (
          <div className="mr-2 sm:mr-8 mt-1 flex items-center gap-2 text-xs" data-testid="interrupted-affordance">
            <span className="rounded bg-amber-100 dark:bg-amber-950/40 px-1.5 py-0.5 font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
              Interrupted
            </span>
            {canRetry && (
              <span className="text-gray-500 dark:text-gray-400">Generation was cut short — retry to continue.</span>
            )}
            {/* An interrupted message with empty or tool-only content never renders a TextBlock
                (its right-click menu is where Retry normally lives) — this is the only retry
                control such a message gets. Gated on !hasNonEmptyTextBlock so a message that DID
                stream real text before dying doesn't show this button twice. */}
            {canRetry && !hasNonEmptyTextBlock && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleRetry}
                disabled={retryDisabled}
                className="h-5 px-1"
                title="Retry this message"
                aria-label="Retry this message"
              >
                <RotateCw className="h-2.5 w-2.5" />
              </Button>
            )}
          </div>
        )}
      </div>

      {onDelete && (
        <DeleteMessageDialog
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
          onConfirm={handleDelete}
          isDeleting={isDeleting}
        />
      )}
    </>
  );
});

MessageRenderer.displayName = 'MessageRenderer';
