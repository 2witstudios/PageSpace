// A drive's object menu (IMX-6.2), as classic's DriveContextMenu offers it (Open, Rename,
// Favorite, Move to Trash, the managing items for owners and admins), with Open in new tab,
// Drive settings and Members besides.

import type { ObjectMenuEntry, ObjectMenuGroups } from '../../components/object-menu/object-menu-model';

export type DriveMenuState = {
  readonly driveId: string;
  /** The viewer owns or administers the drive: only they rename, configure or trash it. */
  readonly canManage: boolean;
  readonly isFavorite: boolean;
  /** False in the native app, where a new tab is Safari without the session. */
  readonly browserTabs: boolean;
  /** Where Open goes: the section the row opens in that drive. */
  readonly openHref: string;
};

/** Void actions the menu runs; each one's container owns its dialog or request. */
export type DriveMenuHandlers = {
  readonly rename: () => void;
  readonly toggleFavorite: () => void;
  readonly trash: () => void;
};

const driveHref = (driveId: string, section: string): string => `/${encodeURIComponent(driveId)}/${section}`;

export const driveMenuGroups = (state: DriveMenuState, handlers: DriveMenuHandlers): ObjectMenuGroups => {
  const { driveId, canManage, openHref } = state;
  const groups: readonly (readonly ObjectMenuEntry[])[] = [
    [
      { kind: 'link', key: 'open', label: 'Open', icon: 'folder', href: openHref },
      ...(state.browserTabs
        ? [{ kind: 'link', key: 'open-new-tab', label: 'Open in new tab', icon: 'arrowUpRight', href: openHref, newTab: true } as const]
        : []),
    ],
    [
      ...(canManage ? [{ kind: 'action', key: 'rename', label: 'Rename', onSelect: handlers.rename } as const] : []),
      { kind: 'action', key: 'favorite', label: state.isFavorite ? 'Unfavorite' : 'Favorite', onSelect: handlers.toggleFavorite },
    ],
    [
      ...(canManage
        ? [{ kind: 'link', key: 'settings', label: 'Drive settings', icon: 'settings', href: driveHref(driveId, 'settings') } as const]
        : []),
      { kind: 'link', key: 'members', label: 'Members', icon: 'members', href: driveHref(driveId, 'members') },
    ],
    canManage ? [{ kind: 'action', key: 'trash', label: 'Move to Trash', icon: 'trash', danger: true, onSelect: handlers.trash }] : [],
  ];
  return groups.filter((group) => group.length > 0);
};

/** Whether a GET /api/user/favorites body holds this drive. */
export const driveFavoriteOf = (body: unknown, driveId: string): boolean => {
  if (typeof body !== 'object' || body === null) return false;
  const { favorites } = body as { readonly favorites?: unknown };
  if (!Array.isArray(favorites)) return false;
  return favorites.some((item: unknown) => {
    if (typeof item !== 'object' || item === null) return false;
    const { itemType, drive } = item as { readonly itemType?: unknown; readonly drive?: unknown };
    return itemType === 'drive' && typeof drive === 'object' && drive !== null && (drive as { readonly id?: unknown }).id === driveId;
  });
};
