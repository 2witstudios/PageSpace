/** Who leaves which open room after a change, decided by the real permission rules on a real Postgres. */
import { afterAll, beforeEach, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { Server } from 'socket.io';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { conversationRoom, driveRoom, pageActivityRoom, userDrivesRoom } from '@pagespace/lib/realtime/rooms';
import { recheckDrive } from '../drive-recheck';
import { socketRegistry } from '../socket-registry';

const seeded: string[] = [];
let ownerId: string;
let memberId: string;
let driveId: string;
let left: string[];
let told: { room: string; event: string; body: object }[];
let revoked: object[];
const sockets = new Map<string, object>();
const io = {
  sockets: { sockets },
  to: (room: string) => ({ emit: (event: string, body: object) => { told.push({ room, event, body }); } }),
} as unknown as Server;

/** A person opens the rooms on a new device. */
function opens(userId: string, ...rooms: string[]) {
  const id = createId();
  sockets.set(id, {
    data: { user: { id: userId } },
    leave: (room: string) => { left.push(`${userId} ${room}`); },
    emit: (event: string, body: object) => { if (event === 'access_revoked') revoked.push(body); },
  });
  socketRegistry.registerSocket(userId, id);
  for (const room of rooms) socketRegistry.trackRoomJoin(id, room);
}
const page = async (isPrivate: boolean, inDrive = driveId) => (await factories.createPage(inDrive, { isPrivate })).id;
const conversation = async (userId: string, contextId: string, type: 'page' | 'drive' = 'page') => {
  const id = createId();
  await db.insert(conversations).values({ id, userId, type, contextId, isShared: true });
  return id;
};

beforeEach(async () => {
  for (const id of sockets.keys()) socketRegistry.unregisterSocket(id);
  sockets.clear();
  [left, told, revoked] = [[], [], []];
  [ownerId, memberId] = [(await factories.createUser()).id, (await factories.createUser()).id];
  seeded.push(ownerId, memberId);
  driveId = (await factories.createDrive(ownerId)).id;
  await factories.createDriveMember(driveId, memberId, { role: 'MEMBER', acceptedAt: new Date() });
});
afterAll(async () => {
  await db.delete(users).where(inArray(users.id, seeded));
});

it('should take a person out of the rooms of a page they cannot view, on every device, and leave the others', async () => {
  const [hidden, visible] = [await page(true), await page(false)];
  const [theirs, others] = [await conversation(memberId, hidden), await conversation(ownerId, hidden)];
  opens(memberId, hidden, pageActivityRoom(hidden), conversationRoom(theirs), conversationRoom(others), visible, driveRoom(driveId));
  opens(memberId, hidden);
  opens(ownerId, hidden, conversationRoom(theirs), conversationRoom(others));
  await recheckDrive(io, driveId);
  expect(left.sort()).toEqual([hidden, hidden, pageActivityRoom(hidden), conversationRoom(others)].map((room) => `${memberId} ${room}`).sort());
  expect(revoked).toContainEqual({ room: conversationRoom(others), reason: 'permission_revoked', metadata: { pageId: hidden } });
});

it('should leave the rooms of other drives, and of a page in the trash that they could view', async () => {
  const elsewhere = await page(true, (await factories.createDrive(ownerId)).id);
  const trashed = await page(false);
  await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, trashed));
  opens(memberId, elsewhere, conversationRoom(await conversation(ownerId, elsewhere)), trashed);
  await recheckDrive(io, driveId);
  expect(left).toEqual([]);
});

it('should have everyone who has the drive open, or left a page, reload its page tree once', async () => {
  const hidden = await page(true);
  const guest = (await factories.createUser()).id;
  seeded.push(guest);
  opens(ownerId, driveRoom(driveId));
  opens(ownerId, driveRoom(driveId));
  opens(guest, hidden);
  opens(memberId, notInDrive());
  await recheckDrive(io, driveId);
  expect(told.sort((a, b) => a.room.localeCompare(b.room))).toEqual([ownerId, guest].map((id) => (
    { room: userDrivesRoom(id), event: 'page:updated', body: { driveId, operation: 'updated' } }
  )).sort((a, b) => a.room.localeCompare(b.room)));
});

const notInDrive = () => driveRoom(createId());
