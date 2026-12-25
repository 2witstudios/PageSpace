'use client';

import { useState, type ReactNode } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'sonner';
import { ApiError } from '@/imago/api/errors';
import { useApiClient } from '@/imago/api/swr-provider';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { UserSafetyDialogs, type UserSafetyDialog } from '@/imago/retained/components/moderation/UserSafetyMenu';
import { isNativeApp } from '@/lib/capacitor-bridge';
import { FAVORITES } from '../../files/favorites/favorites';
import { addFavorite, favoriteIdOf, removeFavorite, type FavoriteTarget } from '../../files/page-actions/page-actions-api';
import { withScope } from '../../frame/drives/section-scope';
import { markChannelRead, markChannelUnread, markDmRead, markDmUnread } from './message-menu-api';
import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import type { MessageRowView } from '../messages-pane/messages-pane.render';
import { messageMenuGroups } from './message-menu-model';

/** The messages lists' SWR entries (use-messages): a drive's channels, every drive's, the DMs. */
const isThreadList = (key: unknown): boolean =>
  Array.isArray(key) && ['imago:drive-channels', 'imago:channels', 'imago:direct-threads'].includes(String(key[0]));

/** What the menu needs of a row: a Messages row, or a favorite, whose unread count is not known. */
export type MessageMenuRow = Pick<MessageRowView, 'id' | 'kind' | 'name' | 'href' | 'otherUserId'> & {
  readonly unreadCount: number | null;
};

/** A channel is favorited as the page it is. */
const favoriteTarget = (row: MessageMenuRow): FavoriteTarget => (row.kind === 'dm' ? 'dm' : 'page');

/** The retained Report and Block dialogs for one DM row; mounted only while one is open. */
function SafetyDialogs({
  row,
  userId,
  dialog,
  onDialogChange,
  onBlocked,
  backTo,
}: {
  readonly row: MessageMenuRow;
  readonly userId: string;
  readonly dialog: UserSafetyDialog;
  readonly onDialogChange: (dialog: UserSafetyDialog) => void;
  readonly onBlocked: () => void;
  /** Where to go once blocked, when the blocked DM is the one open. */
  readonly backTo: string | null;
}) {
  const router = useRouter();
  return (
    <RetainedSurface fill={false}>
      <UserSafetyDialogs
        userId={userId}
        displayName={row.name}
        conversationId={row.id}
        dialog={dialog}
        onDialogChange={onDialogChange}
        onBlocked={() => {
          onBlocked();
          if (backTo !== null) router.push(backTo);
        }}
      />
    </RetainedSurface>
  );
}

type SafetyTarget = { readonly row: MessageMenuRow; readonly dialog: UserSafetyDialog };

export type MessageMenu = {
  readonly menuFor: (row: MessageMenuRow) => ObjectMenuGroups;
  /** The Report and Block dialogs a DM row's menu opens, rendered beside the list. */
  readonly dialogs: ReactNode;
};

/**
 * The channel and DM rows' menus (IMX-6.4): Open, Open in new tab, Mark as read (POST
 * /api/channels/[id]/read, PATCH /api/messages/[id]) or unread (POST …/unread), Favorite and, for a
 * DM, the retained Report and Block dialogs. Opening a DM after blocking it goes back to /dm.
 */
export function useMessageMenu({
  driveId,
  selectedConversationId,
}: {
  readonly driveId: string | null;
  readonly selectedConversationId: string | null;
}): MessageMenu {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const favorites = useSWR<unknown>(FAVORITES).data;
  const [safety, setSafety] = useState<SafetyTarget | null>(null);

  const refreshLists = () => void mutate(isThreadList);

  const markRead = async (row: MessageMenuRow) => {
    try {
      if (row.kind === 'channel') await markChannelRead(client, row.id);
      else await markDmRead(client, row.id);
      refreshLists();
    } catch {
      toast.error('Could not mark it as read.');
    }
  };

  const markUnread = async (row: MessageMenuRow) => {
    try {
      if (row.kind === 'channel') await markChannelUnread(client, row.id);
      else await markDmUnread(client, row.id);
      refreshLists();
    } catch (error) {
      const nothingToMark = error instanceof ApiError && error.status === 409;
      toast.error(nothingToMark ? 'There is nothing to mark as unread.' : 'Could not mark it as unread.');
    }
  };

  const toggleFavorite = async (row: MessageMenuRow, isFavorite: boolean) => {
    try {
      if (isFavorite) await removeFavorite(client, row.id, favoriteTarget(row));
      else await addFavorite(client, row.id, favoriteTarget(row));
      await mutate(FAVORITES);
      toast.success(isFavorite ? 'Removed from favorites.' : 'Added to favorites.');
    } catch {
      toast.error('Error updating favorites.');
    }
  };

  const menuFor = (row: MessageMenuRow) => {
    const isFavorite = favoriteIdOf(favorites, row.id, favoriteTarget(row)) !== undefined;
    return messageMenuGroups({
      kind: row.kind,
      name: row.name,
      href: row.href,
      unreadCount: row.unreadCount,
      browserTabs: !isNativeApp(),
      isFavorite,
      canBlock: row.kind === 'dm' && typeof row.otherUserId === 'string',
      markRead: () => void markRead(row),
      markUnread: () => void markUnread(row),
      toggleFavorite: () => void toggleFavorite(row, isFavorite),
      report: () => setSafety({ row, dialog: 'report' }),
      block: () => setSafety({ row, dialog: 'block' }),
    });
  };

  const dialogs =
    safety === null || typeof safety.row.otherUserId !== 'string' ? null : (
      <SafetyDialogs
        row={safety.row}
        userId={safety.row.otherUserId}
        dialog={safety.dialog}
        onDialogChange={(dialog) => setSafety(dialog === null ? null : { row: safety.row, dialog })}
        onBlocked={refreshLists}
        backTo={safety.row.id === selectedConversationId ? withScope('/dm', driveId) : null}
      />
    );

  return { menuFor, dialogs };
}
