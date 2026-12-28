import { sentAt } from './catch-up';
import { isPending } from './reconcile-optimistic';

type Row = { id: string; createdAt: string | Date };

const isBefore = (a: Row, b: Row): boolean => sentAt(a) < sentAt(b) || (sentAt(a) === sentAt(b) && a.id < b.id);

/**
 * The list with `row` as it is now: in place of the one it has, else where it belongs by time. When
 * it is older than the whole list and more is still to be loaded, it comes with the page it is on;
 * shown now, it would hide that there is a gap after it.
 */
export function putInPlace<T extends Row>(messages: T[], row: T, whole: boolean): T[] {
  if (messages.some(({ id }) => id === row.id)) return messages.map((held) => (held.id === row.id ? row : held));
  const last = messages.findLastIndex((held) => !isPending(held) && isBefore(held, row));
  if (last === -1 && !whole) return messages;
  return [...messages.slice(0, last + 1), row, ...messages.slice(last + 1)];
}
