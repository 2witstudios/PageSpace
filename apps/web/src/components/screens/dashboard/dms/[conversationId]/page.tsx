'use client';

import { useEffect, useState, useRef, useCallback, useMemo, Fragment } from 'react';
import { useParams } from '@/imago/retained-adapters/navigation';
import { useAuth } from '@/hooks/useAuth';
import { useDraft } from '@/hooks/useDraft';
import { buildDraftKey, putBack } from '@/lib/draft/draft';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai/ui/conversation';
import { type ChannelInputRef } from '@/components/layout/middle-content/page-views/channel/ChannelInput';
import { MessageInput } from '@/components/shared/MessageInput';
import { MessageDropZone } from '@/components/layout/middle-content/page-views/channel/MessageDropZone';
import type { FileAttachment } from '@/hooks/useAttachmentUpload';
import { MessageAttachments } from '@/components/shared/MessageAttachments';
import type { MessageAttachmentLike } from '@/lib/attachment-utils';
import { createId } from '@paralleldrive/cuid2';
import { reconcileOptimistic, sameAttachmentBatch } from '@/lib/messages/reconcile-optimistic';
import { mergeSnapshot } from '@/lib/messages/merge-snapshot';
import { hideDeleted, isGone, isOnScreen, showEdit, showStoredEdit, undoDelete, undoEdit, withoutMessage, type UnsavedMarks } from '@/lib/messages/unsaved-change';
import { MessageReactions, type Reaction } from '@/components/shared/MessageReactions';
import { MessageHoverToolbar } from '@/components/shared/MessageHoverToolbar';
import { RichText, addHardLineBreaks } from '@/components/messages/RichText';
import { MessageLinkPreviews } from '@/components/messages/MessageLinkPreviews';
import type { AttachmentMeta } from '@/lib/attachment-utils';
import useSWR from 'swr';
import { toast } from 'sonner';
import { useSocket } from '@/hooks/useSocket';
import { DM_ROOM, useRoom, useSocketEvent } from '@/imago/realtime/realtime-provider';
import { post, patch, del, fetchWithAuth } from '@/lib/auth/auth-fetch';
import { mayKeepFor } from '@/lib/auth/current-person';
import { refetchNotificationsIfMarkedRead } from '@/stores/useNotificationStore';
import { Check, MessageSquareText, X } from 'lucide-react';
import MessageQuoteBlock from '@/components/messages/MessageQuoteBlock';
import { ThreadOriginBadge } from '@/components/messages/ThreadOriginBadge';
import type { QuotedMessageSnapshot } from '@pagespace/lib/services/quote-enrichment';
import { buildThreadPreview } from '@pagespace/lib/services/preview';
import { useThreadPanelStore } from '@/stores/useThreadPanelStore';
import { keepThreadOnEditEscape, ThreadPanel } from '@/components/layout/middle-content/page-views/thread/ThreadPanel';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useMobile } from '@/hooks/useMobile';
import { formatDistanceToNow } from 'date-fns';
import { isFirstInGroup, formatMessageDate } from '@/lib/messages/grouping';
import { MessageDateSeparator } from '@/components/messages/MessageDateSeparator';
import { cn } from '@/lib/utils';
import { ToolbarStrip } from '@/imago/ui/frame/toolbar-strip/toolbar-strip';
import { unreadMarkerOf, type UnreadMarker } from '@/lib/messages/unread-divider';
import { AgentBadge } from '@/components/shared/AgentBadge';

interface MessageAttachmentBearing {
  conversationId?: string;
  content?: string;
  fileId?: string | null;
  attachments?: Array<{ fileId?: string | null; position?: number }> | null;
}

const senderOf = (m: { senderId?: string | null }) => m.senderId;

/**
 * Fallback used ONLY when a confirmation carries no `clientNonce` — which is
 * what a pod that predates the nonce broadcasts, so it is reachable during a
 * rolling deploy. Same conversation, same text, same first file: the matcher
 * this surface used before the nonce existed.
 */
const looksLikeSameSend = (
  pending: MessageAttachmentBearing,
  confirmed: MessageAttachmentBearing,
) =>
  pending.conversationId === confirmed.conversationId &&
  pending.content === confirmed.content &&
  sameAttachmentBatch(pending, confirmed);


const fetcher = async (url: string) => {
  const response = await fetchWithAuth(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch: ${response.status}`);
  }
  return response.json();
};

interface Message extends UnsavedMarks {
  id: string;
  conversationId: string;
  senderId: string;
  content: string;
  isRead: boolean;
  readAt: string | null;
  isEdited: boolean;
  editedAt: string | null;
  createdAt: string;
  fileId?: string | null;
  attachmentMeta?: AttachmentMeta | null;
  attachments?: MessageAttachmentLike[] | null;
  /**
   * Correlation id for an in-flight send — set on the optimistic row, echoed
   * by the server on the response and broadcast, never persisted.
   */
  clientNonce?: string;
  reactions?: Reaction[];
  parentId?: string | null;
  replyCount?: number;
  lastReplyAt?: string | null;
  quotedMessageId?: string | null;
  quotedMessage?: QuotedMessageSnapshot | null;
  mirroredFromId?: string | null;
  mirroredFrom?: { parentId: string | null } | null;
}

interface MessagesResponse {
  messages: Message[];
  notificationsMarkedRead?: number;
}

type MessagesChange = (messages: Message[]) => Message[];

interface DmConversation {
  id: string;
  participant1Id: string;
  participant2Id: string;
  otherUser: {
    id: string;
    name: string;
    email: string;
    image: string | null;
    /** `agent` renders the AgentBadge: the name is self-chosen (Phase 2b). */
    accountType?: 'human' | 'agent';
    username: string | null;
    displayName: string | null;
    avatarUrl: string | null;
  };
}

export default function InboxDMPage() {
  const params = useParams();
  const conversationId = params.conversationId as string;
  const { user } = useAuth();
  const [held, setMessages] = useState<Message[]>([]);
  // This conversation's only: until its own are loaded, or when a send answers late, `held` has another's.
  const messages = useMemo(
    () => held.filter((m) => m.conversationId === conversationId && isOnScreen(m)),
    [held, conversationId],
  );
  const { draft: inputValue, setDraft: setInputValue, clearDraft: clearInputDraft } = useDraft(
    conversationId ? buildDraftKey('dm', conversationId) : '',
  );
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  // Active inline quote-reply target. The snapshot is captured at quote-start time
  // so the optimistic insert can render the embed immediately, before the server's
  // enriched payload arrives.
  const [quotedMessageId, setQuotedMessageId] = useState<string | null>(null);
  const [activeQuotedSnapshot, setActiveQuotedSnapshot] = useState<QuotedMessageSnapshot | null>(null);
  const quotedPreview = activeQuotedSnapshot
    ? {
        authorName: activeQuotedSnapshot.authorName ?? 'Member',
        snippet: activeQuotedSnapshot.contentSnippet,
        authorAccountType: activeQuotedSnapshot.authorAccountType,
      }
    : null;
  const chatInputRef = useRef<ChannelInputRef>(null);
  // Which conversation the composer belongs to now, for a send that fails after the viewer has moved on.
  const composingIn = useRef(conversationId);
  useEffect(() => { composingIn.current = conversationId; }, [conversationId]);
  const socket = useSocket();
  const isMobile = useMobile();

  const threadPanelOpen = useThreadPanelStore((state) => state.open);
  const threadPanelSource = useThreadPanelStore((state) => state.source);
  const threadPanelContextId = useThreadPanelStore((state) => state.contextId);
  const threadPanelParentId = useThreadPanelStore((state) => state.parentId);
  const openThread = useThreadPanelStore((state) => state.openThread);
  const closeThread = useThreadPanelStore((state) => state.close);

  // Close any open thread when navigating between conversations.
  useEffect(() => {
    closeThread();
    // Also drop any active quote so a chip composed against a previous DM
    // cannot leak its messageId into the next conversation's POST.
    setQuotedMessageId(null);
    setActiveQuotedSnapshot(null);
    unreadTaken.current = false;
    setUnreadMarker(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  const isThreadVisible =
    threadPanelOpen &&
    threadPanelSource === 'dm' &&
    threadPanelContextId === conversationId &&
    !!threadPanelParentId;

  // Fetch conversation details (single conversation, not the full list)
  const { data: conversationData } = useSWR<{ conversation: DmConversation }>(
    conversationId ? `/api/messages/conversations/${conversationId}` : null,
    fetcher
  );

  const conversation = conversationData?.conversation;

  // Fetch messages
  const messagesUrl = conversationId ? `/api/messages/${conversationId}` : null;
  const { data: messagesData, mutate: mutateMessages } = useSWR<MessagesResponse>(
    messagesUrl,
    fetcher,
    {
      refreshInterval: 0,
    }
  );

  // The changes made to the list since a refresh went out. Its answer may predate them, so they are
  // made again on top of it; each one is safe to make twice. Null while no refresh is out.
  const changesSinceRefresh = useRef<MessagesChange[] | null>(null);
  const changeMessages = useCallback((change: MessagesChange) => {
    changesSinceRefresh.current?.push(change);
    setMessages(change);
  }, []);

  /** Puts the server's list on screen, keeping this conversation's unfinished sends. */
  const showSnapshot = useCallback((snapshot: Message[], since: readonly MessagesChange[] = []) => {
    setMessages((prev) => since.reduce(
      (list, change) => change(list),
      mergeSnapshot(prev.filter((m) => m.conversationId === conversationId), snapshot, senderOf, looksLikeSameSend),
    ));
  }, [conversationId]);

  // The answer a refresh has already put on screen, with what happened since.
  const shownRefresh = useRef<MessagesResponse | null>(null);
  useEffect(() => {
    if (messagesData?.messages && messagesData !== shownRefresh.current) showSnapshot(messagesData.messages);
  }, [messagesData, showSnapshot]);

  // A refresh still out belongs to the conversation it was asked for.
  useEffect(() => () => { changesSinceRefresh.current = null; }, [conversationId]);

  // The join goes out before the refresh below asks, but realtime enters the room only after its own
  // access check and does not say when. A message stored after the refresh has read the list and before
  // that check ends is in neither; the next refetch (focus, reconnect, reopening) shows it.
  useRoom(DM_ROOM, user ? conversationId : null);

  // Whatever was sent, edited or deleted while the socket was down is never sent again: ask for the list.
  const refreshMessages = async () => {
    // The load still in flight is the server's answer.
    if (!messagesUrl || !messagesData) return;
    const since: MessagesChange[] = [];
    changesSinceRefresh.current = since;
    try {
      const fresh: MessagesResponse = await fetcher(messagesUrl);
      if (changesSinceRefresh.current !== since) return;
      shownRefresh.current = fresh;
      showSnapshot(fresh.messages, since);
      refetchNotificationsIfMarkedRead(fresh.notificationsMarkedRead);
      // Also drops a focus refetch that is still out and would bring back an older list.
      void mutateMessages(fresh, { revalidate: false });
    } catch {
      // SWR asks again, with its own retries.
      if (changesSinceRefresh.current === since) void mutateMessages();
    } finally {
      if (changesSinceRefresh.current === since) changesSinceRefresh.current = null;
    }
  };
  useSocketEvent('connect', () => void refreshMessages());

  // The "N new" divider marks what was unread when the conversation opened. The GET
  // reports messages as they were before it marked them read, so the first load is
  // taken once; a later revalidation would read them all as read.
  const [unreadMarker, setUnreadMarker] = useState<UnreadMarker | null>(null);
  const unreadTaken = useRef(false);
  useEffect(() => {
    if (unreadTaken.current || !messagesData?.messages || !user?.id) return;
    unreadTaken.current = true;
    setUnreadMarker(unreadMarkerOf(messagesData.messages, user.id));
  }, [messagesData, user?.id]);

  // The GET above marks the conversation read server-side; when it actually
  // cleared unread notifications, refetch so the bell/nav badge correct
  // without a page reload (useSidebarBadges watches unreadCount for this).
  useEffect(() => {
    refetchNotificationsIfMarkedRead(messagesData?.notificationsMarkedRead);
  }, [messagesData?.notificationsMarkedRead]);

  // Live updates from the room
  useEffect(() => {
    if (!user || !conversationId || !socket) return;

    const handleNewMessage = (message: Message) => {
      // Thread replies belong to the panel; the main DM stream renders only
      // top-level messages. PR 4 will surface parentId-bearing rows in the
      // ThreadPanel; until then, drop them here so the thread API does not
      // pollute the live DM view of older clients.
      if (message.parentId) return;
      if (message.conversationId === conversationId) {
        changeMessages((prev) =>
          reconcileOptimistic(prev, message, senderOf, looksLikeSameSend),
        );

        if (message.senderId !== user.id) {
          patch<{ success: boolean; notificationsMarkedRead: number }>(`/api/messages/${conversationId}`)
            .then((res) => refetchNotificationsIfMarkedRead(res.notificationsMarkedRead))
            .catch(() => {
              // Silently ignore errors - marking as read is not critical
            });
        }
      }
    };

    const handleReactionAdded = (data: { messageId: string; reaction: Reaction }) => {
      changeMessages((prev) =>
        prev.map((m) => {
          if (m.id !== data.messageId) return m;
          const exists = m.reactions?.some((r) => r.id === data.reaction.id);
          if (exists) return m;
          // Drop any optimistic temp reaction the local user wrote for this same
          // (emoji, userId) so the broadcast row replaces it without duplicating.
          const filteredReactions = (m.reactions || []).filter((r) => {
            if (!r.id.startsWith('temp-')) return true;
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

    const handleThreadCountUpdated = (data: {
      rootId: string;
      replyCount: number;
      lastReplyAt: string;
    }) => {
      changeMessages((prev) =>
        prev.map((m) =>
          m.id === data.rootId
            ? { ...m, replyCount: data.replyCount, lastReplyAt: data.lastReplyAt }
            : m,
        ),
      );
    };

    const handleMessageEdited = (data: { messageId: string; content: string; editedAt: string }) => {
      changeMessages((prev) =>
        showStoredEdit(prev, data.messageId, { content: data.content, isEdited: true, editedAt: data.editedAt }),
      );
    };

    const handleMessageDeleted = (data: { messageId: string }) => {
      changeMessages((prev) => withoutMessage(prev, data.messageId));
    };

    socket.on('new_dm_message', handleNewMessage);
    socket.on('reaction_added', handleReactionAdded);
    socket.on('reaction_removed', handleReactionRemoved);
    socket.on('thread_reply_count_updated', handleThreadCountUpdated);
    socket.on('message_edited', handleMessageEdited);
    socket.on('message_deleted', handleMessageDeleted);

    return () => {
      socket.off('new_dm_message', handleNewMessage);
      socket.off('reaction_added', handleReactionAdded);
      socket.off('reaction_removed', handleReactionRemoved);
      socket.off('thread_reply_count_updated', handleThreadCountUpdated);
      socket.off('message_edited', handleMessageEdited);
      socket.off('message_deleted', handleMessageDeleted);
    };
  }, [conversationId, user, socket, changeMessages]);

  const handleAddReaction = useCallback(async (messageId: string, emoji: string) => {
    if (!user) return;

    // Track this request's temp id so a rollback after a 409 race can't remove
    // a confirmed reaction that already arrived via reaction_added.
    const tempReactionId = `temp-${createId()}`;
    const optimisticReaction: Reaction = {
      id: tempReactionId,
      emoji,
      userId: user.id,
      user: { id: user.id, name: user.name || 'You' },
    };

    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        return {
          ...m,
          reactions: [...(m.reactions || []), optimisticReaction],
        };
      })
    );

    try {
      await post(`/api/messages/${conversationId}/${messageId}/reactions`, { emoji });
    } catch {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          return {
            ...m,
            reactions: (m.reactions || []).filter((r) => r.id !== tempReactionId),
          };
        })
      );
      toast.error('Failed to add reaction');
    }
  }, [conversationId, user]);

  const handleRemoveReaction = useCallback(async (messageId: string, emoji: string) => {
    if (!user) return;

    let removed: Reaction | undefined;
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        const next = (m.reactions || []).filter((r) => {
          if (r.emoji === emoji && r.userId === user.id) {
            removed = r;
            return false;
          }
          return true;
        });
        return { ...m, reactions: next };
      })
    );

    try {
      await del(`/api/messages/${conversationId}/${messageId}/reactions`, { emoji });
    } catch {
      if (removed) {
        const restored = removed;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, reactions: [...(m.reactions || []), restored] }
              : m
          )
        );
      }
      toast.error('Failed to remove reaction');
    }
  }, [conversationId, user]);

  const handleEditMessage = useCallback(async (messageId: string, content: string) => {
    const edit = createId();
    const editedAt = new Date().toISOString();
    changeMessages((prev) => showEdit(prev, messageId, edit, { content, isEdited: true, editedAt }));
    setEditingMessageId(null);
    try {
      await patch(`/api/messages/${conversationId}/${messageId}`, { content });
    } catch {
      changeMessages((prev) => undoEdit(prev, messageId, edit));
      toast.error('Failed to edit message');
    }
  }, [conversationId, changeMessages]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    changeMessages((prev) => hideDeleted(prev, messageId));
    try {
      await del(`/api/messages/${conversationId}/${messageId}`, {});
      changeMessages((prev) => withoutMessage(prev, messageId));
    } catch (error) {
      if (isGone(error)) {
        changeMessages((prev) => withoutMessage(prev, messageId));
        return;
      }
      changeMessages((prev) => undoDelete(prev, messageId));
      toast.error('Failed to delete message');
    }
  }, [conversationId, changeMessages]);

  const handleStartQuote = useCallback((m: Message) => {
    if (m.id.startsWith('temp-')) return;
    const isOwn = m.senderId === user?.id;
    const authorName = isOwn
      ? user?.name ?? 'You'
      : conversation?.otherUser?.displayName ?? conversation?.otherUser?.name ?? 'Member';
    const authorImage = isOwn ? user?.image ?? null : conversation?.otherUser?.image ?? conversation?.otherUser?.avatarUrl ?? null;
    setQuotedMessageId(m.id);
    setActiveQuotedSnapshot({
      id: m.id,
      authorId: m.senderId,
      authorName,
      authorAccountType: isOwn ? null : conversation?.otherUser?.accountType ?? null,
      authorImage,
      contentSnippet: buildThreadPreview(m.content),
      createdAt: typeof m.createdAt === 'string' ? new Date(m.createdAt) : m.createdAt,
      isActive: true,
    });
    chatInputRef.current?.focus();
  }, [user, conversation]);

  const clearQuote = useCallback(() => {
    setQuotedMessageId(null);
    setActiveQuotedSnapshot(null);
  }, []);

  const handleTopLevelSubmit = async ({
    content,
    attachments,
  }: {
    content: string;
    attachments: FileAttachment[];
  }) => {
    if (!user || !conversationId) return;

    const activeQuoteId = quotedMessageId;
    const activeQuoteSnapshot = activeQuotedSnapshot;
    clearInputDraft();
    clearQuote();

    const attachmentPayload = attachments.map((attachment) => ({
      fileId: attachment.id,
      attachmentMeta: {
        originalName: attachment.originalName,
        size: attachment.size,
        mimeType: attachment.mimeType,
        contentHash: attachment.contentHash,
      },
    }));

    // createId(), not Date.now(): two sends can start in the same millisecond,
    // and a duplicate id here is a duplicate React key.
    const clientNonce = createId();
    const tempId = `temp-${clientNonce}`;
    const optimistic: Message = {
      id: tempId,
      conversationId,
      senderId: user.id,
      content,
      isRead: false,
      readAt: null,
      isEdited: false,
      editedAt: null,
      createdAt: new Date().toISOString(),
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
      quotedMessageId: activeQuoteId,
      // Carry the snapshot through the optimistic phase so the embed renders
      // immediately; the server's enriched payload will replace it.
      quotedMessage: activeQuoteSnapshot ?? null,
    };
    setMessages((prev) => [...prev, optimistic]);

    try {
      const body: {
        content: string;
        attachments: Array<{ fileId: string; attachmentMeta: AttachmentMeta }>;
        quotedMessageId?: string;
        clientNonce: string;
      } = {
        content,
        attachments: attachmentPayload,
        clientNonce,
      };
      if (activeQuoteId) {
        body.quotedMessageId = activeQuoteId;
      }
      const response = await post<{ message?: Message }>(`/api/messages/${conversationId}`, body);
      const persistedMessage = response.message;
      if (persistedMessage) {
        changeMessages((prev) =>
          reconcileOptimistic(prev, persistedMessage, senderOf, looksLikeSameSend),
        );
      }
    } catch (error) {
      toast.error('Failed to send message');
      console.error('Error sending message:', error);
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      // Someone else's field now.
      if (!mayKeepFor(user.id)) return;
      // To this conversation's draft, wherever the viewer is by now.
      setInputValue(putBack(content));
      // The files and the quote are kept by the composer only, which may show another conversation now.
      if (composingIn.current !== conversationId) return;
      // Put the files back too — the composer cleared them on send, and they
      // would otherwise have to be picked and re-uploaded.
      chatInputRef.current?.restoreAttachments(attachments);
      // Restore the quote chip so the user's retry still carries the quote
      // they originally selected; without this the failed-send recovery would
      // silently strip the quote context.
      if (activeQuoteId) {
        setQuotedMessageId(activeQuoteId);
        setActiveQuotedSnapshot(activeQuoteSnapshot);
      }
    }
  };

  if (!conversation) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="text-center">
          <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-muted-foreground">Loading conversation...</p>
        </div>
      </div>
    );
  }

  const otherUser = conversation.otherUser;
  const displayName = otherUser.displayName || otherUser.name;

  const threadParent = isThreadVisible
    ? messages.find((m) => m.id === threadPanelParentId) ?? null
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
    const isOwn = m.senderId === user?.id;
    const name = isOwn ? user?.name ?? 'You' : displayName;
    const image = isOwn ? user?.image ?? null : otherUser.image || otherUser.avatarUrl;
    const initial = (name?.charAt(0) ?? '?').toUpperCase();
    return (
      <div className="flex items-start gap-3">
        <Avatar className="h-8 w-8 shrink-0">
          {image && <AvatarImage src={image} />}
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm">{name}</span>
            {!isOwn && <AgentBadge accountType={otherUser.accountType} />}
            <span className="text-xs text-muted-foreground">
              {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>
          {m.content && (
            <div className="max-w-none break-words [overflow-wrap:anywhere]">
              {/* DMs have no AI participant, so command chips are always inert (UX spec §6). */}
              {<RichText content={addHardLineBreaks(m.content)} commandChipInert />}
            </div>
          )}
          {m.content && <MessageLinkPreviews content={m.content} />}
          <MessageAttachments message={m} />
        </div>
      </div>
    );
  };

  const resolveThreadAuthor = (authorId: string | null | undefined, fallbackName?: string | null) => {
    if (authorId === user?.id) {
      return { name: user?.name ?? 'You', image: user?.image ?? null };
    }
    if (authorId === otherUser.id) {
      return { name: displayName, image: otherUser.image || otherUser.avatarUrl };
    }
    return { name: fallbackName ?? displayName, image: null };
  };

  const threadPanel = isThreadVisible && threadPanelParentId ? (
    <ThreadPanel
      source="dm"
      contextId={conversationId}
      parentId={threadPanelParentId}
      currentUserId={user?.id ?? null}
      parentSlot={renderParentSlot()}
      resolveAuthor={resolveThreadAuthor}
      replyCountHint={threadParent?.replyCount}
      contextLabel={`${displayName} · DM`}
      alsoSendToParentLabel={`Also send to ${displayName.split(' ')[0] || displayName}`}
      onClose={closeThread}
    />
  ) : null;

  let lastReadOwnIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.senderId === user?.id && m.isRead) {
      lastReadOwnIndex = i;
      break;
    }
  }

  return (
    <div role="region" aria-label={displayName} className="flex h-full w-full">
    <MessageDropZone inputRef={chatInputRef} enabled className="flex flex-col h-full flex-1 min-w-0">
      {/* The 48px DM head is the column's (ui/messages/dm-head/conversation-head.tsx); this is the
          conversation strip under it (C-DM-Conversation). The shared-drives line waits on an API
          that reports the other person's drives. */}
      <ToolbarStrip label="Conversation">
        <Avatar className="h-[22px] w-[22px]">
          <AvatarImage src={otherUser.image || otherUser.avatarUrl || ''} />
          <AvatarFallback className="text-[9.5px]">{displayName.charAt(0).toUpperCase()}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground">
          <span className="font-semibold text-foreground">{displayName}</span>
          <AgentBadge accountType={otherUser.accountType} className="ml-1" />
          {otherUser.username && <span className="ml-1 font-mono">@{otherUser.username}</span>}
        </span>
      </ToolbarStrip>

      {/* Messages */}
      <div className="flex-grow overflow-hidden relative">
        <Conversation className="h-full">
          <ConversationContent className="max-w-4xl mx-auto p-4">
            {messages.map((message, i) => {
              const isOwnMessage = message.senderId === user?.id;
              const senderName = isOwnMessage ? 'You' : displayName;
              const senderAvatar = isOwnMessage ? user?.name : displayName;
              const previous = messages[i - 1];
              const isFirst = isFirstInGroup(
                { authorKey: message.senderId, createdAt: message.createdAt },
                previous ? { authorKey: previous.senderId, createdAt: previous.createdAt } : undefined,
              );
              const rowSpacing = i === 0 ? '' : isFirst ? 'mt-4' : 'mt-0.5';
              const isRealMessage = !message.id.startsWith('temp-') && editingMessageId !== message.id;
              const showOwnerActions = isOwnMessage && isRealMessage;
              const replyCount = message.replyCount ?? 0;
              const showReplyInThread = !message.id.startsWith('temp-');
              const isLastRead = i === lastReadOwnIndex;
              const currentDateStr = new Date(message.createdAt).toDateString();
              const previousDateStr = previous ? new Date(previous.createdAt).toDateString() : null;
              const showDateSeparator = currentDateStr !== previousDateStr;

              return (
                <Fragment key={message.id}>
                {unreadMarker?.messageId === message.id && (
                  <div role="separator" aria-label="New messages" className="mb-1 flex items-center gap-2.5 text-xs font-semibold text-status-warning">
                    <span className="h-px flex-1 bg-status-warning/60" />
                    {unreadMarker.count} new
                  </div>
                )}
                {showDateSeparator && <MessageDateSeparator label={formatMessageDate(message.createdAt)} />}
                <div role="article" aria-label={`Message from ${senderName}`} aria-busy={message.id.startsWith("temp-") || undefined} data-message-id={message.id} className={`group/msg flex items-start gap-4 ${rowSpacing} relative`}>
                  {isFirst ? (
                    <Avatar className="h-10 w-10 flex-shrink-0">
                      {isOwnMessage ? (
                        <>
                          {user?.image && <AvatarImage src={user.image} />}
                          <AvatarFallback className="bg-primary text-primary-foreground">
                            {senderAvatar?.charAt(0).toUpperCase()}
                          </AvatarFallback>
                        </>
                      ) : (
                        <>
                          <AvatarImage src={otherUser.image || otherUser.avatarUrl || ''} />
                          <AvatarFallback>{senderAvatar?.charAt(0).toUpperCase()}</AvatarFallback>
                        </>
                      )}
                    </Avatar>
                  ) : (
                    <div className="h-10 w-10 flex-shrink-0 relative" aria-hidden>
                      <span data-hover-only="" className="absolute inset-y-0 right-2 flex items-center text-[10px] text-muted-foreground opacity-0 group-hover/msg:opacity-100 transition-opacity tabular-nums">
                        {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  )}

                  <div className={cn("flex-1 min-w-0", !isFirst && "[@media(hover:none)]:pr-28 touch:pr-28")}>
                    {isFirst && (
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-semibold text-sm">{senderName}</span>
                        {!isOwnMessage && <AgentBadge accountType={otherUser.accountType} />}
                        <span className="text-xs text-muted-foreground">
                          {new Date(message.createdAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit'
                          })}
                        </span>
                        {message.isEdited && (
                          <span className="text-xs text-muted-foreground italic">· edited</span>
                        )}
                        {isLastRead && isOwnMessage && (
                          <span className="text-xs text-muted-foreground">Read</span>
                        )}
                      </div>
                    )}

                    {editingMessageId === message.id ? (
                      <div className="mt-1 flex flex-col gap-2">
                        <textarea
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring"
                          rows={3}
                          value={editContent}
                          onChange={(e) => setEditContent(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              if (editContent.trim()) handleEditMessage(message.id, editContent.trim());
                            }
                            if (e.key === 'Escape') setEditingMessageId(null);
                          }}
                          autoFocus
                        />
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <button
                            onClick={() => { if (editContent.trim()) handleEditMessage(message.id, editContent.trim()); }}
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
                        {message.mirroredFromId && (
                          <ThreadOriginBadge
                            onOpenThread={message.mirroredFrom?.parentId
                              ? () => openThread({ source: 'dm', contextId: conversationId, parentId: message.mirroredFrom!.parentId! })
                              : undefined}
                          />
                        )}
                        {(message.quotedMessage || message.quotedMessageId) && (
                          <MessageQuoteBlock quoted={message.quotedMessage ?? null} />
                        )}
                        {message.content && (
                          <div className="max-w-none break-words [overflow-wrap:anywhere] min-w-0">
                            {/* DMs have no AI participant, so command chips are always inert (UX spec §6). */}
                            {<RichText content={addHardLineBreaks(message.content)} commandChipInert />}
                          </div>
                        )}
                        {message.content && <MessageLinkPreviews content={message.content} />}
                        <MessageAttachments message={message} />
                        {!isFirst && (message.isEdited || (isLastRead && isOwnMessage)) && (
                          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                            {message.isEdited && (
                              <span className="italic">· edited</span>
                            )}
                            {isLastRead && isOwnMessage && (
                              <span>Read</span>
                            )}
                          </div>
                        )}
                      </>
                    )}
                    {replyCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          openThread({ source: 'dm', contextId: conversationId, parentId: message.id })
                        }
                        data-testid={`thread-footer-${message.id}`}
                        className="mt-1 self-start flex items-center gap-1 text-xs font-medium text-primary rounded px-1.5 py-0.5 -ml-1.5 hover:bg-primary/10 transition-colors"
                      >
                        <MessageSquareText size={12} aria-hidden />
                        {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
                        {message.lastReplyAt
                          ? ` · ${formatDistanceToNow(new Date(message.lastReplyAt), { addSuffix: true })}`
                          : ''}
                      </button>
                    )}
                    {user && !message.id.startsWith('temp-') && (
                      <MessageReactions
                        reactions={message.reactions || []}
                        currentUserId={user.id}
                        onAddReaction={(emoji) => handleAddReaction(message.id, emoji)}
                        onRemoveReaction={(emoji) => handleRemoveReaction(message.id, emoji)}
                      />
                    )}
                  </div>
                  {isRealMessage && (
                    <MessageHoverToolbar
                      canReact={true}
                      canEdit={showOwnerActions}
                      canDelete={showOwnerActions}
                      canReplyInThread={showReplyInThread}
                      canQuoteReply={true}
                      reactions={message.reactions}
                      currentUserId={user?.id}
                      onAddReaction={(emoji) => handleAddReaction(message.id, emoji)}
                      onRemoveReaction={(emoji) => handleRemoveReaction(message.id, emoji)}
                      onQuoteReply={() => handleStartQuote(message)}
                      onEdit={() => { setEditingMessageId(message.id); setEditContent(message.content); }}
                      onDelete={() => handleDeleteMessage(message.id)}
                      onReplyInThread={() =>
                        openThread({ source: 'dm', contextId: conversationId, parentId: message.id })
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

      {/* Input. In the app it rises with the keyboard (keyboard-lift.ts). */}
      <div data-keyboard-foot="" className="flex-shrink-0 border-t border-border p-4">
        <div className="max-w-4xl mx-auto">
          <MessageInput
            ref={chatInputRef}
            source="dm"
            contextId={conversationId}
            value={inputValue}
            onChange={setInputValue}
            onSubmit={handleTopLevelSubmit}
            attachmentsEnabled
            quotedPreview={quotedPreview}
            onClearQuote={clearQuote}
          />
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
