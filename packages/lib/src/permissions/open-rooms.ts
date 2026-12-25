/**
 * Which open live rooms their people may no longer be in. Asking about the rooms that are open, instead of about every page
 * a change could have touched, keeps the work as small as what people have on their screens.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { conversationRoom, isCUID2, pageActivityRoom, pageRoom } from '../realtime/rooms';
import { getUsersWhoCanViewPage } from './permissions';

export interface LostRoom {
  userId: string;
  room: string;
  pageId: string;
}

const afterPrefix = (room: string, prefix: string): string[] => {
  const id = room.startsWith(prefix) ? room.slice(prefix.length) : null;
  return isCUID2(id) ? [id] : [];
};

/**
 * Of the people in the page and conversation rooms of a drive, those who can no longer view the page. `open` may hold rooms
 * of any kind and any drive. A page in the trash is judged as if it were not there, and people stay in the conversations
 * they own. One query at a time. A page whose people could not be read is asked about once more; failing again, nobody
 * stays.
 */
export async function findLostPageRooms(driveId: string, open: ReadonlyMap<string, ReadonlySet<string>>): Promise<LostRoom[]> {
  const rooms = [...open.keys()];
  const openPageIds = rooms.flatMap((room) => [...afterPrefix(room, pageRoom('')), ...afterPrefix(room, pageActivityRoom(''))]);
  const openConversationIds = rooms.flatMap((room) => afterPrefix(room, conversationRoom('')));

  const inDrive = openPageIds.length === 0 ? [] : await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.driveId, driveId), inArray(pages.id, [...new Set(openPageIds)])));
  const about = openConversationIds.length === 0 ? [] : await db
    .select({ id: conversations.id, ownerId: conversations.userId, pageId: pages.id })
    .from(conversations)
    .innerJoin(pages, eq(pages.id, conversations.contextId))
    .where(and(eq(conversations.type, 'page'), eq(pages.driveId, driveId), inArray(conversations.id, openConversationIds)));

  const byPage = new Map<string, { userId: string; room: string }[]>();
  const add = (pageId: string, room: string, ownerId?: string) => {
    const people = [...(open.get(room) ?? [])].filter((userId) => userId !== ownerId);
    byPage.set(pageId, [...(byPage.get(pageId) ?? []), ...people.map((userId) => ({ userId, room }))]);
  };
  for (const { id } of inDrive) for (const room of [pageRoom(id), pageActivityRoom(id)]) add(id, room);
  for (const { id, ownerId, pageId } of about) add(pageId, conversationRoom(id), ownerId);

  const lost: LostRoom[] = [];
  for (const [pageId, held] of byPage) {
    const userIds = [...new Set(held.map(({ userId }) => userId))];
    const viewers = await getUsersWhoCanViewPage(pageId, userIds, { trashedToo: true, throwOnError: true })
      .catch(() => getUsersWhoCanViewPage(pageId, userIds, { trashedToo: true }));
    for (const { userId, room } of held) if (!viewers.has(userId)) lost.push({ userId, room, pageId });
  }
  return lost;
}
