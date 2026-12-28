import { isPending } from './reconcile-optimistic';

/**
 * The list after the server was asked for it again: what the server has, then the sends it does not
 * have yet. A confirmed row missing from `snapshot` was deleted (or is older than the page the
 * server answers with), so it goes.
 *
 * A send can be stored while its answer is still out, or lost with the connection. The stored row
 * carries no nonce, so `looksLikeSameSend` recognises it among the rows not seen before, and each
 * such row retires one pending send. A wrong guess corrects itself: the answer adds its own message.
 */
export function mergeSnapshot<T extends { id: string }>(
  held: readonly T[],
  snapshot: readonly T[],
  authorOf: (row: T) => string | null | undefined,
  looksLikeSameSend: (pending: T, confirmed: T) => boolean,
): T[] {
  const known = new Set(held.map((row) => row.id));
  const pending = held.filter(isPending);
  for (const row of snapshot) {
    if (known.has(row.id)) continue;
    const stored = pending.findIndex((send) => authorOf(send) === authorOf(row) && looksLikeSameSend(send, row));
    if (stored !== -1) pending.splice(stored, 1);
  }
  return [...snapshot, ...pending];
}
