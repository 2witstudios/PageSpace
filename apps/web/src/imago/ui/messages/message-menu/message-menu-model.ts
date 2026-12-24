// A channel's or a DM's object menu (IMX-6.4), apart from React. apps/web has a route to mark a
// channel or a DM read but none to mark one unread, and favorites hold pages and drives only, so a
// DM offers no Favorite and neither offers Mark as unread.

import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';

export type MessageMenuState = {
  readonly kind: 'channel' | 'dm';
  readonly name: string;
  /** Imago's own path: Link makes it an address. */
  readonly href: string;
  readonly unreadCount: number;
  /** A new tab shares the session: false in the native app, where it would be Safari, signed out. */
  readonly browserTabs: boolean;
  /** A channel the viewer has favorited. */
  readonly isFavorite: boolean;
  /** A DM whose other person can be reported and blocked. */
  readonly canBlock: boolean;
  /** Void actions, run once the menu has closed. */
  readonly markRead: () => void;
  readonly toggleFavorite: () => void;
  readonly report: () => void;
  readonly block: () => void;
};

/** Open | Mark as read | Favorite (channels) | Report, Block (DMs); a group with nothing is left empty. */
export const messageMenuGroups = (state: MessageMenuState): ObjectMenuGroups => [
  [
    { kind: 'link', key: 'open', label: 'Open', href: state.href },
    ...(state.browserTabs
      ? [{ kind: 'link', key: 'open-new-tab', label: 'Open in new tab', href: state.href, newTab: true } as const]
      : []),
  ],
  state.unreadCount > 0 ? [{ kind: 'action', key: 'mark-read', label: 'Mark as read', onSelect: state.markRead }] : [],
  state.kind === 'channel'
    ? [{ kind: 'action', key: 'favorite', label: state.isFavorite ? 'Unfavorite' : 'Favorite', onSelect: state.toggleFavorite }]
    : [],
  state.kind === 'dm' && state.canBlock
    ? [
        { kind: 'action', key: 'report', label: `Report ${state.name}`, icon: 'flag', onSelect: state.report },
        { kind: 'action', key: 'block', label: `Block ${state.name}`, danger: true, onSelect: state.block },
      ]
    : [],
];
