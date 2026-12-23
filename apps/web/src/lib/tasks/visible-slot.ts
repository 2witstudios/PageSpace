import type { ReadViewablePages } from '@/lib/auth/viewable-pages';

/**
 * Where a caller's `index` falls in the whole list. They count only the tasks they see,
 * so the task goes just before the visible one now at that index, or just after the last.
 */
export async function resolveVisibleSlot(
  orderedPeerIds: readonly string[],
  movedId: string,
  index: number,
  readViewable: ReadViewablePages,
): Promise<{ targetIndex: number; index: number }> {
  const others = orderedPeerIds.filter((id) => id !== movedId);
  const viewable = await readViewable(others);
  const slots = others.flatMap((id, slot) => (viewable.has(id) ? [slot] : []));
  const shownIndex = Math.max(0, Math.min(Math.trunc(index), slots.length));
  const afterLast = slots.length > 0 ? slots[slots.length - 1] + 1 : others.length;
  return { targetIndex: slots[shownIndex] ?? afterLast, index: shownIndex };
}
