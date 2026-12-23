import type { ReadViewablePages } from '@/lib/auth/viewable-pages';

type EventLinks = { page?: { id: string } | null; drive?: { id: string } | null };

/**
 * The events, without the linked page or drive the reader cannot open. An attendee can see an event
 * whose page or drive is closed to them. `driveIds` is needed only when the events carry their drive.
 */
export async function hideEventLinks<T extends EventLinks>(
  events: T[],
  readViewable: ReadViewablePages,
  driveIds: readonly string[] = [],
): Promise<T[]> {
  const pageIds = [...new Set(events.flatMap((event) => (event.page ? [event.page.id] : [])))];
  const viewable = pageIds.length > 0 ? await readViewable(pageIds) : new Set<string>();
  const openDrives = new Set(driveIds);

  return events.map((event) => ({
    ...event,
    ...(event.page && !viewable.has(event.page.id) ? { page: null } : {}),
    ...(event.drive && !openDrives.has(event.drive.id) ? { drive: null } : {}),
  }));
}
