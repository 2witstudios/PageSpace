// A channel's or a DM's object menu (IMX-6.4, IMX-6.15, IMX-6.16), apart from React.

import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';

export type MessageMenuState = {
  readonly kind: 'channel' | 'dm';
  readonly name: string;
  /** Imago's own path: Link makes it an address. */
  readonly href: string;
  /** Null where the list does not know it (a favorite): then the menu offers neither read nor unread. */
  readonly unreadCount: number | null;
  /** A new tab shares the session: false in the native app, where it would be Safari, signed out. */
  readonly browserTabs: boolean;
  /** Whether the viewer has favorited it. */
  readonly isFavorite: boolean;
  /** A DM whose other person can be reported and blocked. */
  readonly canBlock: boolean;
  /** Void actions, run once the menu has closed. */
  readonly markRead: () => void;
  readonly markUnread: () => void;
  readonly toggleFavorite: () => void;
  readonly report: () => void;
  readonly block: () => void;
};

/** Open | Mark as read or unread | Favorite | Report, Block (DMs); a group with nothing is left empty. */
export const messageMenuGroups = (state: MessageMenuState): ObjectMenuGroups => [
  [
    { kind: 'link', key: 'open', label: 'Open', href: state.href },
    ...(state.browserTabs
      ? [{ kind: 'link', key: 'open-new-tab', label: 'Open in new tab', href: state.href, newTab: true } as const]
      : []),
  ],
  state.unreadCount === null
    ? []
    : [
        state.unreadCount > 0
          ? { kind: 'action', key: 'mark-read', label: 'Mark as read', onSelect: state.markRead }
          : { kind: 'action', key: 'mark-unread', label: 'Mark as unread', onSelect: state.markUnread },
      ],
  [{ kind: 'action', key: 'favorite', label: state.isFavorite ? 'Unfavorite' : 'Favorite', onSelect: state.toggleFavorite }],
  state.kind === 'dm' && state.canBlock
    ? [
        { kind: 'action', key: 'report', label: `Report ${state.name}`, icon: 'flag', onSelect: state.report },
        { kind: 'action', key: 'block', label: `Block ${state.name}`, danger: true, onSelect: state.block },
      ]
    : [],
];
