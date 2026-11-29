import React from 'react';
import { StreamingMarkdown } from './StreamingMarkdown';
import { MessageEditor } from './MessageEditor';
import { MessageActionsMenu } from './MessageActionsMenu';
import { AgentBadge } from '@/retained/components/shared/AgentBadge';
import type { TextPart } from './message-types';
import { senderNameClass, userBubbleClass, userBubbleProseClass } from './message-bubble-class';
import styles from './CompactMessageRenderer.module.css';

export interface MessageTextBlockProps {
  parts: TextPart[];
  role: 'user' | 'assistant' | 'system';
  /** The full renderer (main chat) or the compact one (Imago's column, the sidebar, a console pane). */
  variant: 'full' | 'compact';
  /** The viewer wrote this (see `isOwnMessage`): a primary bubble with no name over it. */
  own: boolean;
  /** Shown over someone else's message only. */
  senderName?: string;
  /** `users.accountType` of the sender; an agent gets an AgentBadge. */
  senderAccountType?: string | null;
  createdAt?: Date;
  editedAt?: Date | null;
  onEdit?: () => void;
  onDelete?: () => void;
  onRetry?: () => void;
  /** A retry is already in flight — see MessageActionsMenu.retryDisabled. */
  retryDisabled?: boolean;
  onUndoFromHere?: () => void;
  isEditing?: boolean;
  onSaveEdit?: (newContent: string) => Promise<void>;
  onCancelEdit?: () => void;
  /** Whether this message is currently being streamed (for progressive markdown rendering) */
  isStreaming?: boolean;
  /** Turn was spoken into a live voice call, not typed. */
  spoken?: boolean;
  /** The whole message's text (every text part), which Copy takes when nothing is selected. */
  copyText?: string;
}

/** An assistant reply's reading style, per renderer; the user bubble is the same in both. */
const replyBlockClass = { full: 'mr-2 sm:mr-8 rounded-md', compact: 'min-w-0 max-w-full rounded-md' } as const;
const replyProseClass = {
  full: 'text-chat text-gray-900 dark:text-gray-100 prose prose-chat dark:prose-invert max-w-full prose-pre:bg-gray-100 dark:prose-pre:bg-gray-800 [overflow-wrap:break-word] [hyphens:auto] [text-wrap:pretty]',
  compact: `text-chat text-gray-900 dark:text-gray-100 prose prose-chat dark:prose-invert min-w-0 max-w-full break-words ${styles.compactProseContent}`,
} as const;

/**
 * A run of a message's text: the viewer's (or someone's) words in a bubble, or the reply as prose.
 * Its time and actions are in its right-click menu, not on screen.
 */
export const MessageTextBlock: React.FC<MessageTextBlockProps> = React.memo(({
  parts,
  role,
  variant,
  own,
  senderName,
  senderAccountType,
  createdAt,
  editedAt,
  onEdit,
  onDelete,
  onRetry,
  retryDisabled = false,
  onUndoFromHere,
  isEditing = false,
  onSaveEdit,
  onCancelEdit,
  isStreaming = false,
  spoken = false,
  copyText,
}) => {
  const content = parts.map(part => part.text).join('');

  if (!content.trim() && !isEditing) return null;

  const user = role === 'user';
  const editing = isEditing && onSaveEdit !== undefined && onCancelEdit !== undefined;
  const body = editing ? (
    <MessageEditor initialContent={content} onSave={onSaveEdit} onCancel={onCancelEdit} />
  ) : (
    <div className={user ? userBubbleProseClass : replyProseClass[variant]}>
      <StreamingMarkdown content={content} isStreaming={isStreaming} renderHtmlAsText={user} />
    </div>
  );
  const block = (
    <MessageActionsMenu
      // While editing there is no menu: the editor's own Save and Cancel are the actions.
      plain={editing}
      onEdit={onEdit}
      onDelete={onDelete}
      onRetry={onRetry}
      onUndoFromHere={onUndoFromHere}
      text={copyText ?? content}
      createdAt={createdAt}
      editedAt={editedAt}
      spoken={spoken}
      retryDisabled={retryDisabled}
      className={user ? userBubbleClass({ own, editing }) : replyBlockClass[variant]}
    >
      {body}
    </MessageActionsMenu>
  );

  if (!user) return block;
  return (
    <div className="flex min-w-0 max-w-full flex-col items-end" data-own={own || undefined}>
      {!own && (
        <div className={senderNameClass} data-testid="message-sender">
          <span className="truncate">{senderName}</span>
          <AgentBadge accountType={senderAccountType} />
        </div>
      )}
      {block}
    </div>
  );
});

MessageTextBlock.displayName = 'MessageTextBlock';
