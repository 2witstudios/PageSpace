import React from 'react';
import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CompactToolCallRenderer, CompactToolRunGroup } from './tool-calls';
import { MessageTextBlock } from './MessageTextBlock';
import { isOwnMessage } from './message-author';
import { wholeMessageText } from './message-actions';
import { DeleteMessageDialog } from '@/components/ai/shared/chat/DeleteMessageDialog';
import { CompactTodoListMessage } from '@/components/ai/shared/chat/CompactTodoListMessage';
import { ErrorBoundary } from '@/components/ai/shared/ErrorBoundary';
import { useMessageRendererState } from './useMessageRendererState';
import type { ConversationMessage } from './message-types';
import { isTextGroupPart, isProcessedToolPart, isFileGroupPart, isCommandExecutionPart, isSpendFallbackPart, isTurnErrorPart, isToolRunGroupPart } from './message-types';
import { SpendFallbackNotice } from '@/imago/retained/components/messages/SpendFallbackNotice';
import { TurnErrorNotice } from '@/imago/retained/components/messages/TurnErrorNotice';
import { CommandExecutionIndicator } from '@/imago/retained/components/messages/CommandExecutionIndicator';
import { ImageMessageContent } from './ImageMessageContent';
import { isSpokenTurn } from './SpokenTurnGlyph';
import { WakeupTurnCard, isWakeupTurn } from './WakeupTurnCard';
import { UnheardTurnNote, isUnheardTurn } from './UnheardTurnNote';

interface CompactMessageRendererProps {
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
}

/**
 * Compact message renderer for sidebar - optimized for narrow width.
 * Supports both standard messages and todo_list messages with real-time socket updates.
 *
 * No find-in-conversation highlighting here by design — that feature only exists in
 * the full MessageRenderer (main chat view); the sidebar has no find-in-conversation
 * UI, so there is no isHighlighted/isCurrentMatch prop to plumb through.
 */
export const CompactMessageRenderer: React.FC<CompactMessageRendererProps> = React.memo(({
  message,
  onEdit,
  onDelete,
  onRetry,
  retryDisabled = false,
  onUndoFromHere,
  onTaskUpdate,
  isLastAssistantMessage = false,
  isLastUserMessage = false,
  isStreaming = false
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
        <div className="mb-3">
          <div className="bg-primary/10 dark:bg-primary/20 border border-primary/20 dark:border-primary/30 rounded-md p-2">
            <div className="animate-pulse">
              <div className="h-3 bg-primary/30 dark:bg-primary/50 rounded w-2/3 mb-1"></div>
              <div className="h-1.5 bg-primary/20 dark:bg-primary/40 rounded w-full mb-2"></div>
              <div className="space-y-1">
                <div className="h-6 bg-white dark:bg-gray-800 rounded"></div>
                <div className="h-6 bg-white dark:bg-gray-800 rounded"></div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (!taskList || tasks.length === 0) {
      return (
        <div className="mb-3">
          <div className="bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-md p-2">
            <div className="text-sm text-yellow-700 dark:text-yellow-300">
              No tasks found for this todo list.
            </div>
          </div>
        </div>
      );
    }

    return (
      <ErrorBoundary
        fallback={
          <div className="mb-3">
            <div className="bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-md p-2">
              <div className="text-sm text-yellow-700 dark:text-yellow-300">
                Failed to load TODO list. Please refresh the page.
              </div>
            </div>
          </div>
        }
      >
        <CompactTodoListMessage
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
    return <WakeupTurnCard message={message} compact />;
  }
  if (isUnheardTurn(message)) return <UnheardTurnNote messageId={message.id} />;

  // ============================================
  // Render standard messages
  // ============================================
  const wholeText = wholeMessageText(groupedParts);
  return (
    <>
      <div key={message.id} data-testid="chat-message" data-role={message.role} aria-busy={isStreaming || undefined} data-message-id={message.id} className="flex min-w-0 max-w-full flex-col gap-1">
        {groupedParts.map((group, index) => {
          if (isTextGroupPart(group)) {
            return (
              <MessageTextBlock
                variant="compact"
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
                compact
              />
            );
          } else if (isToolRunGroupPart(group)) {
            return (
              <div key={`${message.id}-toolrun-${group.runKey}`}>
                <CompactToolRunGroup
                  parts={group.parts}
                  runKey={group.runKey}
                  getToolCallOpen={getToolCallOpen}
                  setToolCallOpen={setToolCallOpen}
                />
              </div>
            );
          } else if (isProcessedToolPart(group)) {
            return (
              <div key={`${message.id}-tool-${index}`}>
                <CompactToolCallRenderer
                  part={{
                    type: group.type,
                    toolName: group.toolName,
                    toolCallId: group.toolCallId,
                    input: group.input,
                    output: group.output,
                    state: group.state,
                  }}
                  expanded={getToolCallOpen(group.toolCallId)}
                  onExpandedChange={(next) => setToolCallOpen(group.toolCallId, next)}
                />
              </div>
            );
          } else if (isCommandExecutionPart(group)) {
            return (
              <div key={`${message.id}-command-${index}`}>
                <CommandExecutionIndicator data={group.data} />
              </div>
            );
          } else if (isSpendFallbackPart(group)) {
            return (
              <div key={`${message.id}-spend-fallback-${index}`}>
                <SpendFallbackNotice data={group.data} />
              </div>
            );
          } else if (isTurnErrorPart(group)) {
            return (
              <div key={`${message.id}-turn-error-${index}`}>
                <TurnErrorNotice data={group.data} messageId={message.id} />
              </div>
            );
          }
          return null;
        })}
        {isInterrupted && (
          <div className="mt-1 flex items-center gap-1.5 text-2xs" data-testid="interrupted-affordance">
            <span className="rounded bg-amber-100 dark:bg-amber-950/40 px-1 py-0.5 font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
              Interrupted
            </span>
            {canRetry && (
              <span className="text-gray-500 dark:text-gray-400">Cut short — retry to continue.</span>
            )}
            {/* The text block's right-click menu is the only other place Retry lives, and it
                only renders for non-empty content — this is the sole retry control for an
                empty/tool-only interrupted message. Gated on !hasNonEmptyTextBlock so a message
                that DID stream real text doesn't show the button twice. */}
            {canRetry && !hasNonEmptyTextBlock && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleRetry}
                disabled={retryDisabled}
                className="h-4 px-0.5"
                title="Retry this message"
                aria-label="Retry this message"
              >
                <RotateCw className="h-2 w-2" />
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

CompactMessageRenderer.displayName = 'CompactMessageRenderer';
