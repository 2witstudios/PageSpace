/** Who receives an event about a page in the drive's room, decided by the real permission rules on a real Postgres. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'socket.io';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { driveRoom } from '@pagespace/lib/realtime/rooms';
import { emitToPageViewers } from '../page-audience';

type Name = 'owner' | 'admin' | 'member' | 'granted' | 'outsider';
const NAMES: Name[] = ['owner', 'admin', 'member', 'granted', 'outsider'];
const seeded: string[] = [];
let people: Record<Name, string>;
let driveId: string;

afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

beforeEach(async () => {
  const created = await Promise.all(NAMES.map(() => factories.createUser()));
  people = Object.fromEntries(NAMES.map((name, i) => [name, created[i].id])) as Record<Name, string>;
  seeded.push(...Object.values(people));
  driveId = (await factories.createDrive(people.owner)).id;
  await factories.createDriveMember(driveId, people.admin, { role: 'ADMIN', acceptedAt: new Date() });
  for (const name of ['member', 'granted'] as const) {
    await factories.createDriveMember(driveId, people[name], { role: 'MEMBER', acceptedAt: new Date() });
  }
});

const page = async (isPrivate: boolean) => {
  const created = await factories.createPage(driveId, { isPrivate });
  if (isPrivate) await factories.createPagePermission(created.id, people.granted, { canView: true });
  return created.id;
};

/** Everyone is in the drive's room; who got the event, with what. */
const send = async (pageId: string, extra: object = {}) => {
  const got: Partial<Record<Name, object>> = {};
  const sockets = new Map(NAMES.map((name) => [name, { data: { user: { id: people[name] } }, emit: (_event: string, body: object) => { got[name] = body; } }]));
  const io = { sockets: { sockets, adapter: { rooms: new Map([[driveRoom(driveId), new Set(NAMES)]]) } } } as unknown as Server;
  await emitToPageViewers(io, driveRoom(driveId), 'page:updated', pageId, () => ({ pageId, ...extra }));
  return got;
};
const names = (got: object) => Object.keys(got).sort();

describe('an event about a page in the drive room', () => {
  it('reaches every member for a page the drive can view', async () => {
    expect(names(await send(await page(false)))).toEqual(['admin', 'granted', 'member', 'owner']);
  });

  it('reaches only its viewers for a private page', async () => {
    expect(names(await send(await page(true)))).toEqual(['admin', 'granted', 'owner']);
  });

  it('reaches the same people once the page is in the trash', async () => {
    for (const [isPrivate, expected] of [[false, ['admin', 'granted', 'member', 'owner']], [true, ['admin', 'granted', 'owner']]] as const) {
      const pageId = await page(isPrivate);
      await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, pageId));
      expect(names(await send(pageId))).toEqual(expected);
    }
  });

  it('names a private parent only to its viewers', async () => {
    const parentId = await page(true);
    const pageId = await page(false);
    const got = await send(pageId, { parentId });
    expect(got.granted).toEqual({ pageId, parentId });
    expect(got.member).toEqual({ pageId });
  });
});
