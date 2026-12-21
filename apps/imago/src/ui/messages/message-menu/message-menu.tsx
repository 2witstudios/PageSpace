'use client';

import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'sonner';
import { useApiClient } from '@/api/swr-provider';
import { RetainedSurface } from '@/retained-adapters/retained-provider';
import { UserSafetyDialogs, type UserSafetyDialog } from '@/retained/components/moderation/UserSafetyMenu';
import { isNativeApp } from '@/retained/lib/capacitor-bridge';
import { FAVORITES, favoritesOf } from '../../files/favorites/favorites';
import { addFavorite, removeFavorite } from '../../files/page-actions/page-actions-api';
import { withDmScope } from '../../frame/drives/section-scope';
import { markChannelRead } from '../channel-thread/channel-api';
import { markDmRead } from '../dm-thread/dm-api';
import type { MessageMenuFor, MessageRowView } from '../messages-pane/messages-pane.render';
import { messageMenuGroups } from './message-menu-model';

/** The messages lists' SWR entries (use-messages): a drive's channels, every drive's, the DMs. */
const isThreadList = (key: unknown): boolean =>
  Array.isArray(key) && ['imago:drive-channels', 'imago:channels', 'imago:direct-threads'].includes(String(key[0]));

/** The retained Report and Block dialogs for one DM row; mounted only while one is open. */
function SafetyDialogs({
  row,
  userId,
  dialog,
  onDialogChange,
  onBlocked,
  backTo,
}: {
  readonly row: MessageRowView;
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

type SafetyTarget = { readonly row: MessageRowView; readonly dialog: UserSafetyDialog };

export type MessageMenu = {
  readonly menuFor: MessageMenuFor;
  /** The Report and Block dialogs a DM row's menu opens, rendered beside the list. */
  readonly dialogs: ReactNode;
};

/**
 * The channel and DM rows' menus (IMX-6.4): Open, Open in new tab, Mark as read (POST
 * /api/channels/[id]/read, PATCH /api/messages/[id]), Favorite for a channel (a page) and, for a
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
  const favorites = favoritesOf(useSWR<unknown>(FAVORITES).data, null);
  const [safety, setSafety] = useState<SafetyTarget | null>(null);

  const refreshLists = () => void mutate(isThreadList);

  const markRead = async (row: MessageRowView) => {
    try {
      if (row.kind === 'channel') await markChannelRead(client, row.id);
      else await markDmRead(client, row.id);
      refreshLists();
    } catch {
      toast.error('Could not mark it as read.');
    }
  };

  const toggleFavorite = async (row: MessageRowView, isFavorite: boolean) => {
    try {
      if (isFavorite) await removeFavorite(client, row.id);
      else await addFavorite(client, row.id);
      await mutate(FAVORITES);
      toast.success(isFavorite ? 'Removed from favorites.' : 'Added to favorites.');
    } catch {
      toast.error('Error updating favorites.');
    }
  };

  const menuFor: MessageMenuFor = (row) => {
    const isFavorite = favorites.some((favorite) => favorite.id === row.id);
    return messageMenuGroups({
      kind: row.kind,
      name: row.name,
      href: row.href,
      unreadCount: row.unreadCount,
      browserTabs: !isNativeApp(),
      isFavorite,
      canBlock: row.kind === 'dm' && typeof row.otherUserId === 'string',
      markRead: () => void markRead(row),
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
        backTo={safety.row.id === selectedConversationId ? withDmScope('/dm', driveId) : null}
      />
    );

  return { menuFor, dialogs };
}
