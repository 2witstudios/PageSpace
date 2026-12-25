/**
 * Who in a drive-wide room receives an event about one page: the people who can view that page. Being in
 * the room says only that someone can open the drive.
 */
import type { Server } from 'socket.io';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { isDriveWideRoom } from '@pagespace/lib/realtime/rooms';

type Payload = Record<string, unknown>;
type AudienceServer = Pick<Server, 'sockets'>;

const socketsByUser = (io: AudienceServer, room: string): Map<string, string[]> => {
  const byUser = new Map<string, string[]>();
  for (const socketId of io.sockets.adapter.rooms.get(room) ?? []) {
    const userId: unknown = io.sockets.sockets.get(socketId)?.data?.user?.id;
    if (typeof userId === 'string') byUser.set(userId, [...(byUser.get(userId) ?? []), socketId]);
  }
  return byUser;
};

/** The page an event in a drive-wide room is about; null when it goes to the whole room. */
export const pageOfDriveEvent = (room: string, payload: unknown): string | null => {
  if (!isDriveWideRoom(room) || typeof payload !== 'object' || payload === null) return null;
  const { pageId } = payload as Payload;
  return typeof pageId === 'string' && pageId.length > 0 ? pageId : null;
};

/**
 * Send an event about `pageId` to the sockets in `room` whose person can view the page. A trashed page counts
 * as it did before it was trashed, so the event that says so arrives. `parentId` is left out for a person who
 * cannot view the parent. `payload` is read once the audience is known, so it is never older than the send.
 * Never throws: when the audience cannot be resolved nothing is sent.
 */
export async function emitToPageViewers(
  io: AudienceServer,
  room: string,
  event: string,
  pageId: string,
  payload: () => object,
): Promise<void> {
  try {
    const present = [...socketsByUser(io, room).keys()];
    if (present.length === 0) return;
    const viewers = await getUsersWhoCanViewPage(pageId, present, { trashedToo: true });
    if (viewers.size === 0) return;

    const { parentId } = payload() as Payload;
    const parentViewers = typeof parentId === 'string'
      ? await getUsersWhoCanViewPage(parentId, [...viewers], { trashedToo: true })
      : viewers;

    const full = payload();
    const { parentId: _parentId, ...withoutParent } = full as Payload;
    // Read again: someone may have left the room meanwhile.
    for (const [userId, socketIds] of socketsByUser(io, room)) {
      if (!viewers.has(userId)) continue;
      const body = parentViewers.has(userId) ? full : withoutParent;
      for (const socketId of socketIds) io.sockets.sockets.get(socketId)?.emit(event, body);
    }
  } catch (error) {
    loggers.realtime.error('Could not send a page event to its viewers', error as Error, { event, pageId });
  }
}
