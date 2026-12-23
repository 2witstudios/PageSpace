'use client';

import { useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useApiClient } from '@/imago/api/swr-provider';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { RenameDialog } from '@/imago/retained/components/dialogs/RenameDialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/imago/retained/components/ui/alert-dialog';
import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { getUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { deleteConversation, renameConversation } from '../chat-api/chat-api';
import { useAgentConversations } from '../use-chat-data/use-chat-data';
import { conversationMenuGroups } from './conversation-menu-model';

/** The conversation a menu acts on: its id and the title it shows. */
export type MenuConversation = { readonly id: string; readonly title: string };

type Target = { readonly conversation: MenuConversation; readonly dialog: 'rename' | 'delete' };

export type ConversationMenu = {
  /** A conversation's entries; none while no agent is chosen. */
  readonly menuFor: (conversation: MenuConversation) => ObjectMenuGroups;
  /** Asks to confirm, then deletes: for a list with its own Delete button. */
  readonly askDelete: (conversation: MenuConversation) => void;
  /** The Rename and Delete dialogs, rendered once beside the list or the head. */
  readonly dialogs: ReactNode;
};

/**
 * Rename and Delete for the chat agent's conversations (IMX-6.5): Rename asks for the title,
 * Delete asks to confirm. Either refreshes the history; deleting the pane's chat opens a new one.
 */
export function useConversationMenu({
  agentId,
  activeId,
}: {
  readonly agentId: string | null;
  /** The pane's own chat, if any; a conversation from the Console may be shown over it. */
  readonly activeId: string | null;
}): ConversationMenu {
  const client = useApiClient();
  const { revalidate } = useAgentConversations(agentId);
  const [target, setTarget] = useState<Target | null>(null);
  const close = () => setTarget(null);
  // Read after a delete is answered: the viewer may have picked another chat meanwhile.
  const active = useRef(activeId);
  active.current = activeId;

  const rename = async (conversation: MenuConversation, title: string) => {
    close();
    if (agentId === null) return;
    try {
      await renameConversation(client, agentId, conversation.id, title.trim());
      await revalidate();
      toast.success('Chat renamed.');
    } catch {
      toast.error('Could not rename this chat.');
    }
  };

  const remove = async (conversation: MenuConversation) => {
    close();
    if (agentId === null) return;
    try {
      await deleteConversation(client, agentId, conversation.id);
      // A conversation opened from the Console may be shown over the pane's own chat: only
      // deleting that one takes it away.
      const { selection, select } = useRetainedChatSelection.getState();
      if (selection?.conversationId === conversation.id) select(null);
      // The store knows of a chat picked after this menu's list was closed; `active` no longer does.
      const { chatConversationId } = getUiState().resources;
      if (conversation.id === active.current && (chatConversationId ?? conversation.id) === conversation.id) dispatch(transactions.startNewChat, undefined);
      await revalidate();
      toast.success('Chat deleted.');
    } catch {
      toast.error('Could not delete this chat.');
    }
  };

  const askDelete = (conversation: MenuConversation) => setTarget({ conversation, dialog: 'delete' });

  const menuFor = (conversation: MenuConversation): ObjectMenuGroups =>
    agentId === null
      ? []
      : conversationMenuGroups({
          rename: () => setTarget({ conversation, dialog: 'rename' }),
          remove: () => askDelete(conversation),
        });

  const conversation = target?.conversation;
  const dialogs =
    conversation === undefined ? null : (
      <RetainedSurface fill={false}>
        <RenameDialog
          isOpen={target?.dialog === 'rename'}
          onClose={close}
          onRename={(title) => void rename(conversation, title)}
          initialName={conversation.title}
          title="Rename chat"
          description="Enter a new name for this chat."
        />
        <AlertDialog
          open={target?.dialog === 'delete'}
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this chat?</AlertDialogTitle>
              <AlertDialogDescription>{`"${conversation.title}" and its messages will be deleted.`}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void remove(conversation)}>Delete</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </RetainedSurface>
    );

  return { menuFor, askDelete, dialogs };
}
