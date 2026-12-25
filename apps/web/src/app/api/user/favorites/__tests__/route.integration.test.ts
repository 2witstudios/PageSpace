/**
 * /api/user/favorites against a real Postgres, with real sessions, CSRF tokens and the real
 * permission rules (IMX-3.32): favorites hold only what the viewer can open.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, favorites, pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions, userProfiles } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { dmConversations } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET, POST } from '../route';

const APP_ORIGIN = 'http://localhost:3000';
const URL = `${APP_ORIGIN}/api/user/favorites`;
type Person = { id: string; headers: Record<string, string> };

const seeded: string[] = [];
let member: Person;
let outsider: Person;
let driveId: string;

const person = async (): Promise<Person> => {
  const user = await factories.createUser();
  seeded.push(user.id);
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('no session');
  return {
    id: user.id,
    headers: {
      cookie: `${COOKIE_CONFIG.session.name}=${token}`,
      origin: APP_ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': generateCSRFToken(claims.sessionId),
    },
  };
};

beforeAll(async () => {
  process.env.WEB_APP_URL = APP_ORIGIN;
  await ensureTestDb();
});
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  const owner = await factories.createUser();
  seeded.push(owner.id);
  member = await person();
  outsider = await person();
  driveId = (await factories.createDrive(owner.id, { name: 'Launch' })).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
});

const page = (title: string, isPrivate = false) => factories.createPage(driveId, { title, type: 'DOCUMENT', isPrivate });
const send = async (who: Person, body: unknown) => {
  const response = await POST(new Request(URL, { method: 'POST', headers: who.headers, body: JSON.stringify(body) }));
  return { status: response.status, body: (await response.json()) as { error?: string; code?: string } };
};
const add = (who: Person, itemType: 'page' | 'drive' | 'dm', itemId: string) => send(who, { itemType, itemId });
const listed = async (who: Person) => {
  const response = await GET(new Request(URL, { headers: who.headers }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { favorites: { page?: { title: string }; drive?: { name: string } }[] };
  return body.favorites.map((favorite) => favorite.page?.title ?? favorite.drive?.name);
};
const leaveDrive = () =>
  db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, member.id)));

describe('/api/user/favorites — real Postgres', () => {
  it('given a page and a drive the viewer can open, should add and list both', async () => {
    const plan = await page('Plan');
    expect([(await add(member, 'page', plan.id)).status, (await add(member, 'drive', driveId)).status]).toEqual([201, 201]);
    expect(await listed(member)).toEqual(['Plan', 'Launch']);
    expect((await add(member, 'page', plan.id)).status).toBe(409);
  });

  it('given an item the viewer cannot open, should answer as for one that does not exist, and add nothing', async () => {
    const plan = await page('Plan');
    const hidden = await page('Hidden', true);
    expect(await add(outsider, 'page', plan.id)).toEqual(await add(outsider, 'page', 'no-such-page'));
    expect(await add(outsider, 'drive', driveId)).toEqual(await add(outsider, 'drive', 'no-such-drive'));
    expect((await add(member, 'page', hidden.id)).status).toBe(404);
    expect(await db.select().from(favorites).where(inArray(favorites.userId, [member.id, outsider.id]))).toEqual([]);
  });

  it('given a DM the viewer is in, should add and list it once, and refuse someone who is not in it', async () => {
    const friend = await person();
    const [conversation] = await db.insert(dmConversations).values({ participant1Id: friend.id, participant2Id: member.id }).returning();

    expect(await add(outsider, 'dm', conversation.id)).toEqual(await add(outsider, 'dm', 'no-such-conversation'));
    expect((await add(outsider, 'dm', conversation.id)).status).toBe(404);
    expect((await add(member, 'dm', conversation.id)).status).toBe(201);
    expect((await add(member, 'dm', conversation.id)).status).toBe(409);

    const list = async (who: Person) => ((await (await GET(new Request(URL, { headers: who.headers }))).json()) as { favorites: unknown[] }).favorites;
    expect(await list(member)).toMatchObject([{ itemType: 'dm', dm: { id: conversation.id, userId: friend.id } }]);
    expect(await list(friend)).toEqual([]);

    await db.delete(dmConversations).where(eq(dmConversations.id, conversation.id));
    expect(await db.select().from(favorites).where(eq(favorites.userId, member.id))).toEqual([]);
  });

  it('given favorited DMs among pages, should name and picture the other person as the DM list does, in the order set', async () => {
    const [plain, profiled] = [await person(), await person()];
    await db.update(users).set({ name: 'Plain Name', image: null }).where(eq(users.id, plain.id));
    await db.update(users).set({ name: 'Account Name', image: null }).where(eq(users.id, profiled.id));
    await db.insert(userProfiles).values({ userId: profiled.id, displayName: 'Display Name', avatarUrl: '/avatar.png' });
    const [first, second] = await db.insert(dmConversations).values([
      { participant1Id: member.id, participant2Id: plain.id },
      { participant1Id: profiled.id, participant2Id: member.id },
    ]).returning();
    await add(member, 'dm', second.id);
    await add(member, 'page', (await page('Plan')).id);
    await add(member, 'dm', first.id);

    const response = await GET(new Request(URL, { headers: member.headers }));
    const body = (await response.json()) as { favorites: { page?: { title: string }; dm?: object }[] };
    expect(body.favorites.map((favorite) => favorite.dm ?? favorite.page?.title)).toEqual([
      { id: second.id, userId: profiled.id, name: 'Display Name', avatarUrl: '/avatar.png', accountType: 'human' },
      'Plan',
      { id: first.id, userId: plain.id, name: 'Plain Name', avatarUrl: null, accountType: 'human' },
    ]);
  });

  it('given a favorited DM the viewer is no longer in, should leave it out', async () => {
    const [friend, replacement] = [await person(), await person()];
    const [conversation] = await db.insert(dmConversations).values({ participant1Id: friend.id, participant2Id: member.id }).returning();
    await add(member, 'dm', conversation.id);
    await db.update(dmConversations).set({ participant2Id: replacement.id }).where(eq(dmConversations.id, conversation.id));
    expect(((await (await GET(new Request(URL, { headers: member.headers }))).json()) as { favorites: unknown[] }).favorites).toEqual([]);
  });

  it('given an organization that wants a fresh sign-in first, should ask its member for one, and tell an outsider nothing', async () => {
    const owner = await factories.createUser();
    seeded.push(owner.id);
    const [org] = await db.insert(organizations)
      .values({ name: 'Favorites test', slug: `favorites-${owner.id}`, ownerId: owner.id, policies: { requireStrongSignIn: true } })
      .returning();
    try {
      await db.insert(orgMembers).values([{ orgId: org.id, userId: owner.id, role: 'OWNER' }, { orgId: org.id, userId: member.id, role: 'MEMBER' }]);
      const orgDrive = await factories.createDrive(owner.id, { name: 'Org drive', orgId: org.id, orgVisibility: 'OPEN' });
      await factories.createDriveMember(orgDrive.id, member.id, { role: 'MEMBER', acceptedAt: new Date() });
      const plan = await factories.createPage(orgDrive.id, { title: 'Org plan', type: 'DOCUMENT' });
      for (const [itemType, itemId] of [['page', plan.id], ['drive', orgDrive.id]] as const) {
        expect(await add(member, itemType, itemId)).toMatchObject({ status: 403, body: { code: 'org_strong_sign_in_required' } });
        expect(await add(outsider, itemType, itemId)).toEqual(await add(outsider, itemType, 'no-such-item'));
      }
      expect(await db.select().from(favorites).where(inArray(favorites.userId, [member.id, outsider.id]))).toEqual([]);
    } finally {
      await deleteDrives(eq(drives.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('given a request that names no item properly, should refuse it with 400 and add nothing', async () => {
    const plan = await page('Plan');
    const itemIds = [undefined, '', 7, [plan.id], { id: plan.id }, 'x'.repeat(300)];
    for (const body of [...itemIds.map((itemId) => ({ itemType: 'page', itemId })), { itemType: 'folder', itemId: plan.id }, { itemId: plan.id }, null]) {
      expect([body, (await send(member, body)).status]).toEqual([body, 400]);
    }
    expect(await db.select().from(favorites).where(eq(favorites.userId, member.id))).toEqual([]);
  });

  it('given a favorite page whose access was removed, should leave it out, renamed or not', async () => {
    const plan = await page('Plan', true);
    await factories.createPagePermission(plan.id, member.id);
    await add(member, 'page', plan.id);
    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, plan.id));
    await db.update(pages).set({ title: 'Renamed' }).where(eq(pages.id, plan.id));
    expect(await listed(member)).toEqual([]);
    expect((await add(member, 'page', plan.id)).status).toBe(404);
  });

  it('given a drive the viewer left, should leave out the drive and its pages, and list them again on return', async () => {
    await add(member, 'page', (await page('Plan')).id);
    await add(member, 'drive', driveId);
    await leaveDrive();
    expect(await listed(member)).toEqual([]);
    await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
    expect(await listed(member)).toEqual(['Plan', 'Launch']);
  });

  it('given a page still shared after the viewer left its drive, should keep that page and the drive', async () => {
    const shared = await page('Shared');
    await factories.createPagePermission(shared.id, member.id);
    await add(member, 'page', shared.id);
    await add(member, 'page', (await page('Plan')).id);
    await add(member, 'drive', driveId);
    await leaveDrive();
    expect(await listed(member)).toEqual(['Shared', 'Launch']);
  });
});
