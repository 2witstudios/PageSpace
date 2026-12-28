'use client';

import { useState, useEffect, useRef, useCallback, memo, useMemo, Fragment } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import { usePermissions, getPermissionErrorMessage } from '@/hooks/usePermissions';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { MessageWithUser } from '@/hooks/usePageTree';
import { RichText, addHardLineBreaks } from '@/components/messages/RichText';
import { MessageLinkPreviews } from '@/components/messages/MessageLinkPreviews';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai/ui/conversation';
import { type ChannelInputRef, type FileAttachment } from './ChannelInput';
import { MessageInput } from '@/components/shared/MessageInput';
import { AgentBadge } from '@/components/shared/AgentBadge';
import { MessageDropZone } from './MessageDropZone';
import { MessageReactions, type Reaction } from '@/components/shared/MessageReactions';
import { MessageHoverToolbar } from '@/components/shared/MessageHoverToolbar';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Lock, Check, X, MessageSquareText, Webhook } from 'lucide-react';
import { PageWebhooksDialog } from '@/components/shared/PageWebhooksDialog';
import { MessageAttachments } from '@/components/shared/MessageAttachments';
import type { MessageAttachmentLike } from '@/lib/attachment-utils';
import { createId } from '@paralleldrive/cuid2';
import { sameAttachmentBatch } from '@/lib/messages/reconcile-optimistic';
import { hideDeleted, isGone, showEdit, showStoredEdit, undoDelete, undoEdit, withoutMessage, type UnsavedMarks } from '@/lib/messages/unsaved-change';
import MessageQuoteBlock from '@/components/messages/MessageQuoteBlock';
import { ThreadOriginBadge } from '@/components/messages/ThreadOriginBadge';
import { CommandExecutionIndicator } from '@/components/messages/CommandExecutionIndicator';
import { isCommandInertForMessage } from '@/lib/commands/command-chip-model';
import { normalizeCommandExecutionList } from '@/lib/commands/execution-indicator-model';
import type { QuotedMessageSnapshot } from '@pagespace/lib/services/quote-enrichment';
import { buildThreadPreview } from '@pagespace/lib/services/preview';
import { post, del, patch } from '@/lib/auth/auth-fetch';
import { mayKeepFor } from '@/lib/auth/current-person';
import { useSocketStore } from '@/stores/useSocketStore';
import { CHANNEL_ROOM, useRoom } from '@/imago/realtime/realtime-provider';
import { refetchNotificationsIfMarkedRead } from '@/stores/useNotificationStore';
import { useThreadPanelStore } from '@/stores/useThreadPanelStore';
import { keepThreadOnEditEscape, ThreadPanel } from '@/components/layout/middle-content/page-views/thread/ThreadPanel';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useMobile } from '@/hooks/useMobile';
import {
  type AttachmentMeta,
  type FileRelation,
} from '@/lib/attachment-utils';
import { isFirstInGroup, formatMessageDate } from '@/lib/messages/grouping';
import { unreadBoundary } from './unread-boundary';
import { useMessageHistory } from '@/hooks/useMessageHistory';
import { LoadOlderMessages } from '@/components/messages/LoadOlderMessages';
import type { MessageRestoredPayload } from '@/lib/channels/message-restored';
import { MessageDateSeparator } from '@/components/messages/MessageDateSeparator';
import { cn } from '@/lib/utils';
import { useFindStore } from '@/stores/useFindStore';
import { useDraft } from '@/hooks/useDraft';
import { buildDraftKey, putBack } from '@/lib/draft/draft';

interface MessageAttachmentBearing {
  content?: string;
  fileId?: string | null;
  attachments?: Array<{ fileId?: string | null; position?: number }> | null;
}

const authorOf = (m: { userId?: string | null }) => m.userId;

/**
 * Fallback used ONLY when a confirmation carries no `clientNonce` — what a pod
 * that predates the nonce broadcasts, so it is reachable during a rolling
 * deploy. Same text, same first file, same author (checked by the reconciler).
 */
const looksLikeSameSend = (
  pending: MessageAttachmentBearing,
  confirmed: MessageAttachmentBearing,
) => pending.content === confirmed.content && sameAttachmentBatch(pending, confirmed);


/** Coalesces the re-mark-as-read POST across a burst of incoming messages. */
const MARK_READ_DEBOUNCE_MS = 1000;

interface ChannelRef {
  /** Native object data supplies the title for this conversation’s accessible name. */
  title?: string;
  id: string;
  driveId: string;
}

interface ChannelViewProps {
  page: ChannelRef;
  /**
   * Whether this view draws its own floating Webhooks button and dialog. The Files channel
   * page turns this off and puts Webhooks in its Channel tools strip instead.
   */
  floatingWebhooks?: boolean;
}

interface CommandExecutionEntry {
  label: string;
  status: 'used' | 'skipped';
  reason?: 'page_trashed' | 'no_access' | 'not_found' | 'disabled';
  entryPageTitle?: string;
}

// AI sender metadata for messages posted by AI tools
interface AiMeta {
  senderType: 'global_assistant' | 'agent' | 'webhook';
  senderName: string;
  agentPageId?: string;
  // Universal Commands execution feedback (UX spec §7) on agent replies —
  // one entry per resolved command in the triggering message, in order.
  // Rows persisted before multi-command support shipped still carry a
  // single object (no data migration for the jsonb column) — always read
  // this through normalizeCommandExecutionList, never assume the array shape.
  commandExecution?: CommandExecutionEntry[] | CommandExecutionEntry;
}


// Extended message type with reactions and file attachment
interface MessageWithReactions extends MessageWithUser, UnsavedMarks {
  reactions?: Reaction[];
  fileId?: string | null;
  attachmentMeta?: AttachmentMeta | null;
  attachments?: MessageAttachmentLike[] | null;
  file?: FileRelation | null;
  aiMeta?: AiMeta | null;
  editedAt?: string | null;
  quotedMessageId?: string | null;
  quotedMessage?: QuotedMessageSnapshot | null;
  replyCount?: number;
  lastReplyAt?: string | null;
  mirroredFromId?: string | null;
  mirroredFrom?: { parentId: string | null } | null;
  /**
   * Correlation id for an in-flight send. Set on the optimistic row and echoed
   * by the server on the POST response and the socket broadcast; never stored.
   */
  clientNonce?: string;
}

/** What the messages route answers a channel's list with. */
interface ChannelAnswer {
  messages?: MessageWithReactions[];
  nextCursor?: string | null;
  lastReadAt?: string | null;
}

function ChannelView({ page, floatingWebhooks = true }: ChannelViewProps) {
  const { user } = useAuth();
  const { draft: inputValue, setDraft: setInputValue, clearDraft: clearInputDraft } = useDraft(
    buildDraftKey('channel', page.id),
  );

  const markChannelRead = useCallback(() => {
    post<{ success: boolean; notificationsMarkedRead: number }>(`/api/channels/${page.id}/read`, {})
      .then((res) => refetchNotificationsIfMarkedRead(res.notificationsMarkedRead))
      .catch(() => {
        // Silently ignore errors - marking as read is not critical
      });
  }, [page.id]);

  // Advancing the watermark only on open left every message that arrived while
  // you sat reading the channel counted as unread, inflating the sidebar badge
  // until you navigated away and back. Re-mark as messages land, debounced so a
  // busy channel does not POST per message, and only while the tab is actually
  // visible — a backgrounded tab must not silently clear unread you never saw.
  const markReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleMarkChannelRead = useCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (markReadTimerRef.current) clearTimeout(markReadTimerRef.current);
    markReadTimerRef.current = setTimeout(() => {
      markReadTimerRef.current = null;
      markChannelRead();
    }, MARK_READ_DEBOUNCE_MS);
  }, [markChannelRead]);

  // Keyed on page.id, not [], because CenterPanel reuses this component across
  // channels: a timer left pending from the channel you just left would post a
  // read for it a second after it stopped being on screen.
  useEffect(() => () => {
    if (markReadTimerRef.current) {
      clearTimeout(markReadTimerRef.current);
      markReadTimerRef.current = null;
    }
  }, [page.id]);

  // Coming back to a tab that was hidden while messages arrived: those are on
  // screen now, so clear them rather than waiting for the next message.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') markChannelRead();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [markChannelRead]);

  // Before the messages: the join has to be out when they ask for what was missed.
  useRoom(CHANNEL_ROOM, user ? page.id : null);
  const {
    messages,
    opened,
    hasMore,
    loadingOlder,
    loadOlder,
    changeMessages,
    changeWhile,
    addPending,
    confirm,
    receive,
    restore,
  } = useMessageHistory<MessageWithReactions, ChannelAnswer>(`/api/channels/${page.id}/messages`, {
    authorOf,
    looksLikeSameSend,
    messageUrl: (messageId) => `/api/channels/${page.id}/messages/${messageId}`,
    onOpened: markChannelRead,
    onMissedShown: scheduleMarkChannelRead,
  });
  // The viewer's read watermark as the channel opened; it drives the "<n> new" divider.
  const lastReadAt = opened?.lastReadAt ?? null;

  // Find in page
  const findQuery = useFindStore((s) => s.query);
  const findIndex = useFindStore((s) => s.currentIndex);
  const isFindOpen = useFindStore((s) => s.isOpen);
  const reportMatches = useFindStore((s) => s.reportMatches);
  // Worked out while rendering, so closing find or changing the query never pairs a new index with the old matches.
  const findMatchIds = useMemo(() => {
    if (!isFindOpen || !findQuery) return [];
    const q = findQuery.toLowerCase();
    return messages
      .filter((m) => m.content?.toLowerCase().includes(q))
      .map((m) => m.id);
  }, [isFindOpen, findQuery, messages]);
  useEffect(() => { reportMatches(findMatchIds.length); }, [findMatchIds, reportMatches]);

  const findMatchSet = useMemo(() => new Set(findMatchIds), [findMatchIds]);
  const currentFindMsgId = findMatchIds[findIndex] ?? null;

  // Only when the match itself changes: a new post or reaction must not pull the reader back to it.
  useEffect(() => {
    if (!currentFindMsgId) return;
    document.querySelector(`[data-message-id="${currentFindMsgId}"]`)?.scrollIntoView({ block: 'center' });
  }, [currentFindMsgId]);
  const channelInputRef = useRef<ChannelInputRef>(null);
  // Which channel the composer belongs to now, for a send that fails after the viewer has moved on.
  const composingIn = useRef(page.id);
  useEffect(() => { composingIn.current = page.id; }, [page.id]);

  // Use centralized socket store for proper authentication
  const socket = useSocketStore((state) => state.socket);
  const connectionStatus = useSocketStore((state) => state.connectionStatus);
  const connect = useSocketStore((state) => state.connect);
  const threadPanelOpen = useThreadPanelStore((state) => state.open);
  const threadPanelSource = useThreadPanelStore((state) => state.source);
  const threadPanelContextId = useThreadPanelStore((state) => state.contextId);
  const threadPanelParentId = useThreadPanelStore((state) => state.parentId);
  const openThread = useThreadPanelStore((state) => state.openThread);
  const closeThread = useThreadPanelStore((state) => state.close);
  const isMobile = useMobile();

  const isThreadVisible =
    threadPanelOpen &&
    threadPanelSource === 'channel' &&
    threadPanelContextId === page.id &&
    !!threadPanelParentId;

  // Use the centralized permissions hook
  const { permissions } = usePermissions(page.id);
  const canEdit = permissions?.canEdit || false;
  const [webhooksOpen, setWebhooksOpen] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  // Active inline quote-reply target. Set when the user picks "Quote reply" from
  // the message hover menu; cleared on successful send or via the chip's X.
  // The snapshot is captured at quote-start time so the optimistic insert can render the
  // embed immediately, before the server's enriched response arrives.
  const [quotedMessageId, setQuotedMessageId] = useState<string | null>(null);
  const [activeQuotedSnapshot, setActiveQuotedSnapshot] = useState<QuotedMessageSnapshot | null>(null);
  const quotedPreview = activeQuotedSnapshot
    ? {
        authorName: activeQuotedSnapshot.authorName ?? 'Member',
        snippet: activeQuotedSnapshot.contentSnippet,
        authorAccountType: activeQuotedSnapshot.authorAccountType,
      }
    : null;

  // Close any open thread when navigating between channels — `useThreadPanelStore`
  // is global, so a stale parentId from a previous page would otherwise reappear
  // when CenterPanel reuses ChannelView without a per-page key.
  useEffect(() => {
    closeThread();
    setQuotedMessageId(null);
    setActiveQuotedSnapshot(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  // Connect to socket store when user is available
  useEffect(() => {
    if (!user) return;

    // Ensure socket is connected
    if (connectionStatus === 'disconnected') {
      connect();
    }
  }, [user, connectionStatus, connect]);

  // Live messages from the room
  useEffect(() => {
    if (!socket) return;

    const handleNewMessage = (message: MessageWithUser & { parentId?: string | null }) => {
      // Thread replies belong to the panel; the main channel stream renders
      // only top-level messages. PR 4 will surface parentId-bearing rows in
      // the ThreadPanel; until then, drop them here so the thread API does
      // not pollute the live channel view of older clients.
      if (message.parentId) return;
      // One socket carries every channel open in this tab (an agent pane beside the page).
      if (message.pageId !== page.id) return;
      receive(message);
      // It is on screen now, so it is not unread.
      scheduleMarkChannelRead();
    };

    const handleThreadCountUpdated = (data: {
      rootId: string;
      replyCount: number;
      lastReplyAt: string | null;
    }) => {
      changeMessages((prev) =>
        prev.map((m) =>
          m.id === data.rootId
            ? { ...m, replyCount: data.replyCount, lastReplyAt: data.lastReplyAt }
            : m,
        ),
      );
    };

    socket.on('new_message', handleNewMessage);
    socket.on('thread_reply_count_updated', handleThreadCountUpdated);

    return () => {
      socket.off('new_message', handleNewMessage);
      socket.off('thread_reply_count_updated', handleThreadCountUpdated);
    };
  }, [socket, page.id, receive, changeMessages, scheduleMarkChannelRead]);

  const handleStartQuote = useCallback((m: MessageWithReactions) => {
    if (m.id.startsWith('temp-')) return;
    setQuotedMessageId(m.id);
    setActiveQuotedSnapshot({
      id: m.id,
      authorId: m.user?.id ?? m.userId ?? null,
      authorName: m.aiMeta?.senderName || m.user?.name || 'Member',
      // An AI-page persona is not a user account, so it carries no marker.
      authorAccountType: m.aiMeta?.senderName ? null : m.user?.accountType ?? null,
      authorImage: m.user?.image ?? null,
      contentSnippet: buildThreadPreview(m.content),
      createdAt: m.createdAt instanceof Date ? m.createdAt : new Date(m.createdAt),
      isActive: true,
    });
    channelInputRef.current?.focus();
  }, []);

  const clearQuote = useCallback(() => {
    setQuotedMessageId(null);
    setActiveQuotedSnapshot(null);
  }, []);

  const handleSubmit = async (
    content: string,
    attachments: FileAttachment[],
    activeQuoteId?: string | null,
    activeQuoteSnapshot?: QuotedMessageSnapshot | null,
  ) => {
    if (!user) return;

    if (!canEdit) {
      toast.error(getPermissionErrorMessage('send', 'channel'));
      return;
    }

    const messageContent = typeof content === 'string' ? content : JSON.stringify(content);

    const attachmentPayload = attachments.map((attachment) => ({
      fileId: attachment.id,
      attachmentMeta: {
        originalName: attachment.originalName,
        size: attachment.size,
        mimeType: attachment.mimeType,
        contentHash: attachment.contentHash,
      },
    }));

    // createId(), not Date.now(): several sends can start inside one
    // millisecond, and a duplicate id here is a duplicate React key, which
    // strands the extra rows on screen until the list remounts.
    const clientNonce = createId();
    const tempId = `temp-${clientNonce}`;
    const optimisticMessage: MessageWithReactions = {
      id: tempId,
      pageId: page.id,
      content: messageContent,
      userId: user.id,
      createdAt: new Date(),
      role: 'user',
      toolCalls: {},
      toolResults: {},
      user: {
        id: user.id,
        name: user.name || 'You',
        image: user.image ?? null,
      },
      // Render the whole batch optimistically, and keep the legacy singular
      // fields pointing at the first file so anything still reading them
      // agrees with the gallery.
      fileId: attachmentPayload[0]?.fileId ?? null,
      attachmentMeta: attachmentPayload[0]?.attachmentMeta ?? null,
      // Carry position on the optimistic rows too, so the gallery's ordering
      // never has to lean on sort stability to look right before the server
      // echo replaces them.
      attachments: attachmentPayload.map(({ fileId, attachmentMeta }, position) => ({
        fileId,
        attachmentMeta,
        position,
      })),
      clientNonce,
      quotedMessageId: activeQuoteId ?? null,
      // Carry the snapshot through the optimistic phase so the embed renders
      // immediately; the server's enriched payload will replace it.
      quotedMessage: activeQuoteSnapshot ?? null,
    };

    addPending(optimisticMessage);

    try {
      const persistedMessage = await post<MessageWithReactions | null>(
        `/api/channels/${page.id}/messages`,
        {
          content: messageContent,
          attachments: attachmentPayload,
          quotedMessageId: activeQuoteId ?? undefined,
          clientNonce,
        },
      );

      // Normally the socket echo retires the optimistic row. But the send does
      // not require a live socket — it only checks `canEdit` — so on a dropped
      // connection no echo ever arrives and the pending row would sit there
      // looking unsent until a refetch. The POST response is the same enriched
      // message the broadcast carries, nonce included, so reconcile with it
      // too; whichever lands second is deduped by id.
      if (persistedMessage?.id) {
        confirm(persistedMessage);
      }
    } catch (error) {
      // If the API call fails, remove the optimistic message
      changeMessages((prev) => prev.filter((m) => m.id !== tempId));
      console.error('Error sending message:', error);
      toast.error('Failed to send message. Please try again.');
      // Someone else's field now.
      if (!mayKeepFor(user.id)) return;
      // To this channel's draft, wherever the viewer is by now.
      setInputValue(putBack(content));
      // The files and the quote are kept by the composer only, which may show another channel now.
      if (composingIn.current !== page.id) return;
      // Put the files back too. They are already in S3, but the composer
      // cleared on send, so without this a failed ten-photo send would make the
      // user pick and re-upload all ten.
      channelInputRef.current?.restoreAttachments(attachments);
      // Restore the quote chip so the user's retry still carries the quote
      // they originally selected; without this the failed-send recovery would
      // silently strip the quote context.
      if (activeQuoteId) {
        setQuotedMessageId(activeQuoteId);
        setActiveQuotedSnapshot(activeQuoteSnapshot ?? null);
      }
    }
  };

  const handleTopLevelSubmit = ({
    content,
    attachments,
  }: {
    content: string;
    attachments: FileAttachment[];
  }) => {
    if (!content.trim() && attachments.length === 0) return;
    if (!canEdit) {
      toast.error(getPermissionErrorMessage('send', 'channel'));
      return;
    }
    const activeQuoteId = quotedMessageId;
    const activeQuoteSnapshot = activeQuotedSnapshot;
    clearInputDraft();
    channelInputRef.current?.clear();
    clearQuote();
    handleSubmit(content, attachments, activeQuoteId, activeQuoteSnapshot);
  };

  // Reaction handlers
  const handleAddReaction = useCallback(async (messageId: string, emoji: string) => {
    if (!user) return;

    const optimisticReaction: Reaction = {
      id: `temp-${createId()}`,
      emoji,
      userId: user.id,
      user: { id: user.id, name: user.name || 'You' },
    };

    try {
      await changeWhile(
        (prev) =>
          prev.map((m) => {
            if (m.id !== messageId) return m;
            // Made again over a refresh, the server's list may already have it.
            if (m.reactions?.some((r) => r.emoji === emoji && r.userId === user.id)) return m;
            return {
              ...m,
              reactions: [...(m.reactions || []), optimisticReaction],
            };
          }),
        () => post(`/api/channels/${page.id}/messages/${messageId}/reactions`, { emoji }),
      );
    } catch {
      // Revert optimistic update on error
      changeMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          return {
            ...m,
            reactions: (m.reactions || []).filter(
              (r) => !(r.emoji === emoji && r.userId === user.id)
            ),
          };
        })
      );
      toast.error('Failed to add reaction');
    }
  }, [page.id, user, changeMessages, changeWhile]);

  const handleRemoveReaction = useCallback(async (messageId: string, emoji: string) => {
    if (!user) return;

    // Capture removedReaction inside the updater so messages isn't a dependency
    let removedReaction: Reaction | undefined;
    try {
      await changeWhile(
        (prev) =>
          prev.map((m) => {
            if (m.id !== messageId) return m;
            removedReaction ??= m.reactions?.find(
              (r) => r.emoji === emoji && r.userId === user.id
            );
            return {
              ...m,
              reactions: (m.reactions || []).filter(
                (r) => !(r.emoji === emoji && r.userId === user.id)
              ),
            };
          }),
        () => del(`/api/channels/${page.id}/messages/${messageId}/reactions`, { emoji }),
      );
    } catch {
      // Revert optimistic update on error
      if (removedReaction) {
        const reactionToRestore = removedReaction;
        changeMessages((prev) =>
          prev.map((m) => {
            if (m.id !== messageId) return m;
            if (m.reactions?.some((r) => r.id === reactionToRestore.id)) return m;
            return {
              ...m,
              reactions: [...(m.reactions || []), reactionToRestore],
            };
          })
        );
      }
      toast.error('Failed to remove reaction');
    }
  }, [page.id, user, changeMessages, changeWhile]);

  // Handle real-time reaction updates
  useEffect(() => {
    if (!socket) return;

    const handleReactionAdded = (data: { messageId: string; reaction: Reaction }) => {
      changeMessages((prev) =>
        prev.map((m) => {
          if (m.id !== data.messageId) return m;
          // Avoid duplicates - check if this exact reaction already exists
          const exists = m.reactions?.some((r) => r.id === data.reaction.id);
          if (exists) return m;
          // Only remove the specific temp reaction that matches this confirmed reaction
          // (same emoji and userId), keep other temp reactions intact
          const filteredReactions = (m.reactions || []).filter((r) => {
            if (!r.id.startsWith('temp-')) return true;
            // Remove temp reaction only if it matches the confirmed reaction
            return !(r.emoji === data.reaction.emoji && r.userId === data.reaction.userId);
          });
          return {
            ...m,
            reactions: [...filteredReactions, data.reaction],
          };
        })
      );
    };

    const handleReactionRemoved = (data: { messageId: string; emoji: string; userId: string }) => {
      changeMessages((prev) =>
        prev.map((m) => {
          if (m.id !== data.messageId) return m;
          return {
            ...m,
            reactions: (m.reactions || []).filter(
              (r) => !(r.emoji === data.emoji && r.userId === data.userId)
            ),
          };
        })
      );
    };

    socket.on('reaction_added', handleReactionAdded);
    socket.on('reaction_removed', handleReactionRemoved);

    return () => {
      socket.off('reaction_added', handleReactionAdded);
      socket.off('reaction_removed', handleReactionRemoved);
    };
  }, [socket, changeMessages]);

  // Handle real-time edit/delete events
  useEffect(() => {
    if (!socket) return;

    const handleMessageEdited = (data: { messageId: string; content: string; editedAt: string }) => {
      changeMessages((prev) => showStoredEdit(prev, data.messageId, { content: data.content, editedAt: data.editedAt }));
    };

    const handleMessageDeleted = (data: { messageId: string }) => {
      changeMessages((prev) => withoutMessage(prev, data.messageId));
    };

    // A reply is the thread panel's.
    const handleMessageRestored = (data: MessageRestoredPayload) => {
      if (data.channelId === page.id && data.parentId === null) void restore(data.messageId);
    };

    socket.on('message_edited', handleMessageEdited);
    socket.on('message_deleted', handleMessageDeleted);
    socket.on('message_restored', handleMessageRestored);

    return () => {
      socket.off('message_edited', handleMessageEdited);
      socket.off('message_deleted', handleMessageDeleted);
      socket.off('message_restored', handleMessageRestored);
    };
  }, [socket, page.id, changeMessages, restore]);

  const handleEditMessage = useCallback(async (messageId: string, content: string) => {
    const edit = createId();
    const editedAt = new Date().toISOString();
    setEditingMessageId(null);
    try {
      await changeWhile(
        (prev) => showEdit(prev, messageId, edit, { content, editedAt }),
        () => patch(`/api/channels/${page.id}/messages/${messageId}`, { content }),
      );
    } catch {
      changeMessages((prev) => undoEdit(prev, messageId, edit));
      toast.error('Failed to edit message');
    }
  }, [page.id, changeMessages, changeWhile]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    try {
      await changeWhile(
        (prev) => hideDeleted(prev, messageId),
        () => del(`/api/channels/${page.id}/messages/${messageId}`, {}),
      );
      changeMessages((prev) => withoutMessage(prev, messageId));
    } catch (error) {
      if (isGone(error)) {
        changeMessages((prev) => withoutMessage(prev, messageId));
        return;
      }
      changeMessages((prev) => undoDelete(prev, messageId));
      toast.error('Failed to delete message');
    }
  }, [page.id, changeMessages, changeWhile]);

  const unread = useMemo(
    () => unreadBoundary(messages, lastReadAt, user?.id ?? null),
    [messages, lastReadAt, user?.id],
  );

  const threadParent = isThreadVisible
    ? messages.find((mm) => mm.id === threadPanelParentId) ?? null
    : null;

  const renderParentSlot = () => {
    if (!threadParent) {
      return (
        <div className="text-sm text-muted-foreground italic">
          Original message unavailable
        </div>
      );
    }
    const m = threadParent;
    const isAi = !!m.aiMeta;
    const displayName = isAi ? m.aiMeta!.senderName : m.user?.name;
    const avatarFallback = isAi
      ? m.aiMeta!.senderType === 'agent'
        ? 'A'
        : m.aiMeta!.senderName?.[0]
      : m.user?.name?.[0];
    return (
      <div className="flex items-start gap-3">
        {m.aiMeta?.senderType === 'agent' && m.aiMeta.agentPageId ? (
          <AgentOrb agentId={m.aiMeta.agentPageId} size="glyph" className="size-8 shrink-0" />
        ) : (
          <Avatar className="shrink-0">
            {!isAi && <AvatarImage src={m.user?.image || ''} />}
            <AvatarFallback>{avatarFallback}</AvatarFallback>
          </Avatar>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm">{displayName}</span>
            {!isAi && <AgentBadge accountType={m.user?.accountType} />}
            <span className="text-xs text-muted-foreground">
              {new Date(m.createdAt).toLocaleTimeString()}
            </span>
          </div>
          {normalizeCommandExecutionList(m.aiMeta?.commandExecution).map((execution, index) => (
            <CommandExecutionIndicator key={index} data={execution} />
          ))}
          {m.content && (
            <div className="max-w-none">
              <RichText
                content={isAi ? m.content : addHardLineBreaks(m.content)}
                isStreaming={false}
                commandChipInert={isCommandInertForMessage(m.content, isAi)}
              />
            </div>
          )}
          {m.content && <MessageLinkPreviews content={m.content} />}
          <MessageAttachments message={m} />
        </div>
      </div>
    );
  };

  const resolveThreadAuthor = (authorId: string | null | undefined, fallbackName?: string | null) => {
    const fromList = messages.find((mm) => mm.userId === authorId);
    if (fromList?.user) {
      return { name: fromList.user.name ?? fallbackName ?? 'Member', image: fromList.user.image };
    }
    if (authorId === user?.id) {
      return { name: user?.name ?? 'You', image: user?.image ?? null };
    }
    return { name: fallbackName ?? 'Member', image: null };
  };

  const threadPanel = isThreadVisible && threadPanelParentId ? (
    <ThreadPanel
      source="channel"
      contextId={page.id}
      parentId={threadPanelParentId}
      currentUserId={user?.id ?? null}
      driveId={page.driveId}
      parentSlot={renderParentSlot()}
      resolveAuthor={resolveThreadAuthor}
      replyCountHint={threadParent?.replyCount}
      contextLabel={`#${page.title || 'channel'}`}
      alsoSendToParentLabel={`Also send to #${page.title || 'channel'}`}
      onClose={closeThread}
    />
  ) : null;

  return (
    <div role="region" aria-label={page.title ? `# ${page.title}` : "Channel"} className="flex h-full w-full">
    <MessageDropZone inputRef={channelInputRef} enabled={canEdit} className="flex flex-col h-full flex-1 min-w-0">
        <div className="flex-grow overflow-hidden relative">
          {floatingWebhooks && (
            <>
              {/* Deliberately not permission-gated: the dialog itself explains the
                  owner/admin requirement, so the feature stays discoverable. */}
              <button
                type="button"
                onClick={() => setWebhooksOpen(true)}
                title="Incoming Webhooks"
                aria-label="Incoming Webhooks"
                className="absolute top-2 right-4 z-10 flex items-center justify-center size-7 rounded-full bg-background/80 backdrop-blur border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                <Webhook size={14} aria-hidden />
              </button>
              <PageWebhooksDialog
                open={webhooksOpen}
                onOpenChange={setWebhooksOpen}
                pageId={page.id}
                pageType="CHANNEL"
              />
            </>
          )}
          <Conversation className="h-full">
            <ConversationContent role="log" aria-label="Posts" className="max-w-4xl mx-auto p-4">
                    <LoadOlderMessages hasMore={hasMore} loading={loadingOlder} onLoad={loadOlder} />
                    {messages.map((m, i) => {
                        const isAi = !!m.aiMeta;
                        const displayName = isAi ? m.aiMeta!.senderName : m.user?.name;
                        const aiLabel = isAi
                          ? m.aiMeta!.senderType === 'global_assistant'
                            ? 'Imago'
                            : m.aiMeta!.senderType === 'webhook'
                              ? 'Webhook'
                              : 'Agent'
                          : null;
                        const avatarFallback = isAi
                          ? m.aiMeta!.senderType === 'agent' ? 'A' : m.aiMeta!.senderName?.[0]
                          : m.user?.name?.[0];
                        const isOwnMessage = !isAi && m.userId === user?.id;
                        const authorKey = isAi ? `ai:${m.aiMeta!.senderName}` : m.userId ?? '';
                        const previous = messages[i - 1];
                        const isFirst = isFirstInGroup(
                          { authorKey, createdAt: m.createdAt },
                          previous
                            ? {
                                authorKey: previous.aiMeta
                                  ? `ai:${previous.aiMeta.senderName}`
                                  : previous.userId ?? '',
                                createdAt: previous.createdAt,
                              }
                            : undefined,
                        );
                        const rowSpacing = i === 0 ? '' : isFirst ? 'mt-4' : 'mt-0.5';
                        const isRealMessage = !m.id.startsWith('temp-') && editingMessageId !== m.id;
                        const showOwnerActions = isOwnMessage && isRealMessage;
                        const replyCount = m.replyCount ?? 0;
                        const currentDateStr = new Date(m.createdAt).toDateString();
                        const previousDateStr = previous ? new Date(previous.createdAt).toDateString() : null;
                        const showDateSeparator = currentDateStr !== previousDateStr;
                        const isPending = m.id.startsWith("temp-");
                        const showNewDivider = unread?.id === m.id;
                        return (
                        <Fragment key={m.id}>
                        {showDateSeparator && <MessageDateSeparator label={formatMessageDate(m.createdAt)} />}
                        {showNewDivider && unread && (
                          <div
                            role="separator"
                            aria-label="New messages"
                            className="my-2 flex items-center gap-2.5 text-[11.5px] font-semibold text-orange-600 dark:text-orange-400"
                          >
                            <span className="h-px flex-1 bg-orange-400/60" />
                            {unread.count} new
                          </div>
                        )}
                        <div
                          role="article"
                          aria-label="Channel message"
                          aria-busy={isPending || undefined}
                          data-message-id={m.id}
                          className={cn(
                            `group/msg flex items-start gap-4 ${rowSpacing} relative rounded`,
                            isPending && 'opacity-60',
                            findMatchSet.has(m.id) && 'find-highlight',
                            currentFindMsgId === m.id && 'find-highlight-current',
                          )}
                        >
                            {isFirst && m.aiMeta?.senderType === 'agent' && m.aiMeta.agentPageId ? (
                              // An agent posts as its orb (Imago maintained edit).
                              <AgentOrb agentId={m.aiMeta.agentPageId} size="glyph" className="size-8 shrink-0" />
                            ) : isFirst ? (
                              <Avatar className="shrink-0">
                                  {!isAi && <AvatarImage src={m.user?.image || ''} />}
                                  <AvatarFallback>{avatarFallback}</AvatarFallback>
                              </Avatar>
                            ) : (
                              <div className="size-8 shrink-0 relative" aria-hidden>
                                <span data-hover-only="" className="absolute inset-y-0 right-2 flex items-center text-[10px] text-muted-foreground opacity-0 group-hover/msg:opacity-100 transition-opacity tabular-nums">
                                  {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                            )}
                            <div className={cn("flex flex-col min-w-0 flex-1", !isFirst && "[@media(hover:none)]:pr-28 touch:pr-28")}>
                                {isFirst && (
                                  <div className="flex items-center gap-2">
                                      <span className="font-semibold text-sm">{displayName}</span>
                                      {!isAi && <AgentBadge accountType={m.user?.accountType} />}
                                      {aiLabel && (
                                        <span className="text-xs px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300 font-medium">
                                          {aiLabel}
                                        </span>
                                      )}
                                      <span className="text-xs text-muted-foreground">
                                          {new Date(m.createdAt).toLocaleTimeString()}
                                      </span>
                                      {m.editedAt && (
                                        <span className="text-xs text-muted-foreground italic">(edited)</span>
                                      )}
                                      {isPending && (
                                        <span className="text-xs text-muted-foreground">Sending…</span>
                                      )}
                                  </div>
                                )}
                                {!isFirst && isPending && (
                                  <span className="text-xs text-muted-foreground">Sending…</span>
                                )}
                                {editingMessageId === m.id ? (
                                  <div className="mt-1 flex flex-col gap-2">
                                    <textarea
                                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring"
                                      rows={3}
                                      value={editContent}
                                      onChange={(e) => setEditContent(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey) {
                                          e.preventDefault();
                                          if (editContent.trim()) handleEditMessage(m.id, editContent.trim());
                                        }
                                        if (e.key === 'Escape') setEditingMessageId(null);
                                      }}
                                      autoFocus
                                    />
                                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                      <button
                                        onClick={() => { if (editContent.trim()) handleEditMessage(m.id, editContent.trim()); }}
                                        className="flex items-center gap-1 px-2 py-1 rounded bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                                        type="button"
                                      >
                                        <Check size={12} /> Save
                                      </button>
                                      <button
                                        onClick={() => setEditingMessageId(null)}
                                        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-muted transition-colors"
                                        type="button"
                                      >
                                        <X size={12} /> Cancel
                                      </button>
                                      <span className="opacity-60">Enter to save · Esc to cancel</span>
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    {m.mirroredFromId && (
                                      <ThreadOriginBadge
                                        onOpenThread={m.mirroredFrom?.parentId
                                          ? () => openThread({ source: 'channel', contextId: page.id, parentId: m.mirroredFrom!.parentId! })
                                          : undefined}
                                      />
                                    )}
                                    {(m.quotedMessage || m.quotedMessageId) && (
                                      <MessageQuoteBlock quoted={m.quotedMessage ?? null} />
                                    )}
                                    {normalizeCommandExecutionList(m.aiMeta?.commandExecution).map((execution, index) => (
                                      <CommandExecutionIndicator key={index} data={execution} />
                                    ))}
                                    {m.content && (
                                      <div className="max-w-none break-words [overflow-wrap:anywhere] min-w-0">
                                        <RichText
                                          content={isAi ? m.content : addHardLineBreaks(m.content)}
                                          isStreaming={false}
                                          commandChipInert={isCommandInertForMessage(m.content, isAi)}
                                        />
                                      </div>
                                    )}
                                    {m.content && <MessageLinkPreviews content={m.content} />}
                                    {!isFirst && m.editedAt && (
                                      <span className="text-xs text-muted-foreground italic">(edited)</span>
                                    )}
                                  </>
                                )}
                                <MessageAttachments message={m} />
                                {replyCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openThread({ source: 'channel', contextId: page.id, parentId: m.id })
                                    }
                                    data-testid={`thread-footer-${m.id}`}
                                    className="mt-1 self-start flex items-center gap-1 text-xs font-medium text-primary rounded px-1.5 py-0.5 -ml-1.5 hover:bg-primary/10 transition-colors"
                                  >
                                    <MessageSquareText size={12} aria-hidden />
                                    {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
                                    {m.lastReplyAt
                                      ? ` · Last reply ${new Date(m.lastReplyAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                                      : ''}
                                  </button>
                                )}
                                {user && !m.id.startsWith('temp-') && (
                                  <MessageReactions
                                    reactions={m.reactions || []}
                                    currentUserId={user.id}
                                    onAddReaction={(emoji) => handleAddReaction(m.id, emoji)}
                                    onRemoveReaction={(emoji) => handleRemoveReaction(m.id, emoji)}
                                    canReact={permissions?.canView || false}
                                  />
                                )}
                            </div>
                            {isRealMessage && (
                              <MessageHoverToolbar
                                canReact={permissions?.canView || false}
                                canEdit={showOwnerActions}
                                canDelete={showOwnerActions}
                                canReplyInThread={!m.id.startsWith('temp-')}
                                canQuoteReply={true}
                                reactions={m.reactions}
                                currentUserId={user?.id}
                                onAddReaction={(emoji) => handleAddReaction(m.id, emoji)}
                                onRemoveReaction={(emoji) => handleRemoveReaction(m.id, emoji)}
                                onQuoteReply={() => handleStartQuote(m)}
                                onEdit={() => { setEditingMessageId(m.id); setEditContent(m.content); }}
                                onDelete={() => handleDeleteMessage(m.id)}
                                onReplyInThread={() =>
                                  openThread({ source: 'channel', contextId: page.id, parentId: m.id })
                                }
                              />
                            )}
                        </div>
                        </Fragment>
                        );
                    })}
            </ConversationContent>
            <ConversationScrollButton className="z-20 bottom-6" />
          </Conversation>
        </div>
        <div data-keyboard-foot="" className="flex-shrink-0 border-t border-border p-4">
          <div className="max-w-4xl mx-auto">
            {canEdit ? (
              <MessageInput
                ref={channelInputRef}
                source="channel"
                contextId={page.id}
                value={inputValue}
                onChange={setInputValue}
                onSubmit={handleTopLevelSubmit}
                placeholder={`Message #${page.title} — @ to mention a person, page or agent`}
                driveId={page.driveId}
                attachmentsEnabled
                quotedPreview={quotedPreview}
                onClearQuote={clearQuote}
              />
            ) : (
              <Alert className="border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/20">
                <Lock className="h-4 w-4" />
                <AlertDescription className="text-yellow-800 dark:text-yellow-200">
                  View-only access: {getPermissionErrorMessage('send', 'channel')}
                </AlertDescription>
              </Alert>
            )}
          </div>
        </div>
    </MessageDropZone>
    {threadPanel && !isMobile && (
      <div className="hidden md:flex w-[360px] shrink-0 h-full">
        {threadPanel}
      </div>
    )}
    {threadPanel && isMobile && (
      <Sheet open onOpenChange={(o) => { if (!o) closeThread(); }}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className="w-full sm:max-w-full p-0"
          onEscapeKeyDown={keepThreadOnEditEscape}
        >
          <SheetTitle className="sr-only">Thread</SheetTitle>
          {threadPanel}
        </SheetContent>
      </Sheet>
    )}
    </div>
  );
}

// Only re-render when the channel identity changes.
// Update this comparator if additional page fields are consumed.
export default memo(
  ChannelView,
  (prevProps, nextProps) =>
    prevProps.page.id === nextProps.page.id &&
    prevProps.page.driveId === nextProps.page.driveId
);
