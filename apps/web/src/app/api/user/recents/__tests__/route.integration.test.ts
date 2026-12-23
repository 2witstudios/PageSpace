/**
 * GET /api/user/recents against a real Postgres, with real sessions and the real permission rules
 * (IMX-3.31): a page someone opened stays in their Recents only while they can still open it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { userPageViews } from '@pagespace/db/schema/page-views';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

const seeded: string[] = [];
let member: { id: string };
let cookie: string;
let driveId: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  const owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id, { name: 'Launch' })).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  const token = await sessionService.createSession({ userId: member.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  cookie = `${COOKIE_CONFIG.session.name}=${token}`;
});

/** A page the member was given and opened `minutesAgo`. */
const opened = async (title: string, minutesAgo: number) => {
  const page = await factories.createPage(driveId, { title, type: 'DOCUMENT', isPrivate: true });
  await factories.createPagePermission(page.id, member.id);
  await db.insert(userPageViews).values({ userId: member.id, pageId: page.id, viewedAt: new Date(Date.now() - minutesAgo * 60_000) });
  return page.id;
};
const revoke = (pageId: string) =>
  db.delete(pagePermissions).where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, member.id)));
const recents = async (limit = 8) => {
  const response = await GET(new Request(`http://localhost/api/user/recents?limit=${limit}`, { headers: { cookie } }));
  expect(response.status).toBe(200);
  return ((await response.json()) as { recents: { title: string }[] }).recents.map((page) => page.title);
};

describe('GET /api/user/recents — real Postgres', () => {
  it('given pages the viewer can open, should list them, last opened first', async () => {
    await opened('Older', 5);
    await opened('Newer', 1);
    expect(await recents()).toEqual(['Newer', 'Older']);
  });

  it('given a page whose access was removed, should leave it out, under its old name and a new one', async () => {
    const plan = await opened('Plan', 1);
    await opened('Notes', 2);
    await revoke(plan);
    expect(await recents()).toEqual(['Notes']);
    await db.update(pages).set({ title: 'Secret plan' }).where(eq(pages.id, plan));
    expect(await recents()).toEqual(['Notes']);
  });

  it('given a drive the viewer was removed from, should list only its page still shared with them', async () => {
    const open = await factories.createPage(driveId, { title: 'For every member', type: 'DOCUMENT' });
    await db.insert(userPageViews).values({ userId: member.id, pageId: open.id, viewedAt: new Date() });
    await opened('Shared directly', 1);
    const before = await recents();
    await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, member.id)));
    expect({ before, after: await recents() }).toEqual({
      before: ['For every member', 'Shared directly'],
      after: ['Shared directly'],
    });
  });

  it('given more lost pages than the first read takes, should still fill the list', async () => {
    for (let i = 0; i < 5; i++) await revoke(await opened(`Lost ${i}`, 1 + i));
    await opened('Kept', 10);
    await opened('Kept too', 11);
    expect(await recents(2)).toEqual(['Kept', 'Kept too']);
  });
});
