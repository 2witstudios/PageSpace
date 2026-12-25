import { inArray } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { findLostPageRooms } from '@pagespace/lib/permissions/open-rooms';
import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { conversationRoom, pageActivityRoom, pageRoom } from '@pagespace/lib/realtime/rooms';

/** What the realtime server is told, and whom it would take out of which room. The check itself is the real one. */
export function createFakeRealtime() {
  const open = new Map<string, Set<string>>();
  const kicks: Record<string, unknown>[] = [];
  const rechecks: string[] = [];
  return {
    kicks,
    /** The drives whose open rooms were checked. */
    rechecks,
    kickedFrom: (room: string) => [...new Set(kicks.filter(({ roomPattern }) => roomPattern === room).map(({ userId }) => userId))],
    /** Everyone opens each page of the drives that they can view now, with its activity and conversations. */
    async openAll(driveIds: string[], userIds: string[]): Promise<void> {
      open.clear();
      for (const { id } of await db.select({ id: pages.id }).from(pages).where(inArray(pages.driveId, driveIds))) {
        const viewers = await getUsersWhoCanViewPage(id, userIds);
        const about = await db.select({ id: conversations.id }).from(conversations).where(inArray(conversations.contextId, [id]));
        for (const room of [pageRoom(id), pageActivityRoom(id), ...about.map((conversation) => conversationRoom(conversation.id))]) open.set(room, viewers);
      }
    },
    /** Take a request that was sent to the server. */
    async receive(path: string, body: Record<string, unknown>): Promise<void> {
      if (path === '/api/kick') kicks.push(body);
      if (path !== '/api/recheck-drive') return;
      const driveId = String(body.driveId);
      rechecks.push(driveId);
      for (const { userId, room } of await findLostPageRooms(driveId, open)) kicks.push({ userId, roomPattern: room, reason: 'permission_revoked' });
    },
  };
}
