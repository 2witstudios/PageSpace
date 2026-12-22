// A conversation's object menu (IMX-6.5), on a chat history row and in the chat's head: Rename
// and Delete, through apps/web's page-agent conversation route (PATCH title, DELETE).

import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';

/** The chat head's ⋯, for the chat it shows. */
export const conversationMenuLabel = 'Chat actions';

/** Rename | Delete. Each void action runs once the menu has closed and opens its dialog. */
export const conversationMenuGroups = ({
  rename,
  remove,
}: {
  readonly rename: () => void;
  readonly remove: () => void;
}): ObjectMenuGroups => [
  [{ kind: 'action', key: 'rename', label: 'Rename', onSelect: rename }],
  [{ kind: 'action', key: 'delete', label: 'Delete', icon: 'trash', danger: true, onSelect: remove }],
];
