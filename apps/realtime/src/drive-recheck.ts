/**
 * After a change of who can view pages of a drive: people leave the page and conversation rooms they have open and can no
 * longer view, and everyone who has the drive open reloads its page tree. One drive after another, one query at a time, so
 * however many changes arrive, this takes one database connection.
 */
import type { Server } from 'socket.io';
import { findLostPageRooms } from '@pagespace/lib/permissions/open-rooms';
import { driveRoom, isCUID2, userDrivesRoom } from '@pagespace/lib/realtime/rooms';
import { executeKick } from './kick-handler';
import { socketRegistry } from './socket-registry';

export async function recheckDrive(io: Server, driveId: string): Promise<void> {
  const open = socketRegistry.getPeopleByRoom();
  const reload = new Set(open.get(driveRoom(driveId)));
  for (const { userId, room, pageId } of await findLostPageRooms(driveId, open)) {
    executeKick(io, { userId, roomPattern: room, reason: 'permission_revoked', metadata: { pageId } });
    reload.add(userId);
  }
  for (const userId of reload) io.to(userDrivesRoom(userId)).emit('page:updated', { driveId, operation: 'updated' });
}

/**
 * Run `check` for one drive at a time, in order of arrival. A request for a drive that is still waiting shares that turn,
 * which reads everything after both changes; one that arrives while its drive is being checked gets a turn of its own.
 */
export function createDriveQueue(check: (driveId: string) => Promise<void>): (driveId: string) => Promise<void> {
  const waiting = new Map<string, Promise<void>>();
  let last: Promise<unknown> = Promise.resolve();
  return (driveId) => {
    const shared = waiting.get(driveId);
    if (shared) return shared;
    const turn = last.then(() => {
      waiting.delete(driveId);
      return check(driveId);
    });
    waiting.set(driveId, turn);
    last = turn.catch(() => {});
    return turn;
  };
}

/** The drive a request is about, or null when it names none. */
export function parseRecheckRequest(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const driveId = typeof parsed === 'object' && parsed !== null && 'driveId' in parsed ? parsed.driveId : null;
    return isCUID2(driveId) ? driveId : null;
  } catch {
    return null;
  }
}
