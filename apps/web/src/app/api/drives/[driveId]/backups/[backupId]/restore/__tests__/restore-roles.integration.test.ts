/**
 * Who holds which role after a restore. Real Postgres, session, route and permission checks.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray, sql } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { driveShareLinks } from '@pagespace/db/schema/share-links';
import { driveBackups } from '@pagespace/db/schema/versioning';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getAgentAccessLevel } from '@pagespace/lib/permissions/agent-permissions';
import { getAppAccessLevel } from '@pagespace/lib/permissions/app-permissions';
import { driveAccessLockKey } from '@pagespace/lib/permissions/org-lapse-guard';
import { getUserAccessLevel } from '@pagespace/lib/permissions/permissions';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { createDriveBackup } from '@/services/api/drive-backup-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { createFakeRealtime } from '@/test/fake-realtime';
import { GET as preview } from '../../diff/route';
import { POST as restore } from '../route';

const blobs = vi.hoisted(() => new Map<string, string>());
// Page text is kept in object storage, which this test has none of.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async (
    input: { pageId: string; driveId: string; content: string; pageRevision: number; source: 'system' | 'restore' },
    options?: { tx?: typeof db },
  ) => {
    const { pageVersions } = await import('@pagespace/db/schema/versioning');
    const { db: pool } = await import('@pagespace/db/db');
    const contentRef = `test:${input.pageId}:${blobs.size}`;
    blobs.set(contentRef, input.content);
    const [version] = await (options?.tx ?? pool).insert(pageVersions).values({
      pageId: input.pageId, driveId: input.driveId, contentRef, contentSize: input.content.length, pageRevision: input.pageRevision, source: input.source,
    }).returning();
    return { id: version.id, contentRef, contentSize: input.content.length };
  }),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  readPageContent: vi.fn(async (ref: string) => blobs.get(ref) ?? ''),
}));

vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));

const VIEW = { canView: true, canEdit: false, canShare: false };
const NONE = { canView: false, canEdit: false, canShare: false };
const seeded: string[] = [];
let ownerId: string;
let driveId: string;
/** A private page the roles below open. */
let named: string;
/** A page every member can open, which the roles below hide. */
let other: string;

const newUser = async () => {
  const { id } = await factories.createUser();
  seeded.push(id);
  return id;
};

beforeAll(ensureTestDb);
beforeEach(async () => {
  ownerId = await newUser();
  driveId = (await factories.createDrive(ownerId)).id;
  named = (await factories.createPage(driveId, { isPrivate: true })).id;
  other = (await factories.createPage(driveId)).id;
});
afterAll(async () => {
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

type RoleValues = Partial<typeof driveRoles.$inferInsert>;
async function role(values: RoleValues = {}): Promise<string> {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: id, permissions: { [named]: VIEW, [other]: NONE }, ...values });
  return id;
}

interface Holders { person: string; agent: string; token: string; invite: string; link: string }

/** One of each kind that can hold a role. */
async function holdersOf(customRoleId: string, held: 'MEMBER' | 'ADMIN' = 'MEMBER'): Promise<Holders> {
  const person = await newUser();
  const [agent, token, invite, link] = [(await factories.createPage(driveId, { type: 'AI_CHAT' })).id, createId(), createId(), createId()];
  const holds = { driveId, role: held, customRoleId };
  await db.insert(driveMembers).values({ ...holds, userId: person, acceptedAt: new Date() });
  await db.insert(driveAgentMembers).values({ ...holds, agentPageId: agent, addedBy: ownerId });
  await db.insert(mcpTokens).values({ id: token, userId: ownerId, tokenHash: token, tokenPrefix: 'mcp', name: 'Key', isScoped: true });
  await db.insert(mcpTokenDrives).values({ ...holds, tokenId: token });
  await db.insert(pendingInvites).values({ ...holds, id: invite, tokenHash: invite, email: `${invite}@example.com`, invitedBy: ownerId });
  await db.insert(driveShareLinks).values({ ...holds, id: link, token: link, createdBy: ownerId });
  return { person, agent, token, invite, link };
}

const backup = async () => {
  const result = await createDriveBackup(driveId, credentialActor(ownerId, null), { source: 'manual' });
  if (!result.success || !result.backupId) throw new Error(result.error);
  return result.backupId;
};

async function send(backupId: string, confirmed: boolean) {
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  const headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  const context = { params: Promise.resolve({ driveId, backupId }) };
  const shown = (await (await preview(new Request('http://localhost/api/x', { headers }), context)).json()).removedRoles;
  const response = await restore(new Request(`http://localhost/api/x${confirmed ? '?confirmed=true' : ''}`, { method: 'POST', headers, body: '{}' }), context);
  return { status: response.status, body: await response.json(), shown };
}
async function restoreFrom(backupId: string) {
  const { status, body, shown } = await send(backupId, true);
  expect({ status, error: body.error }).toEqual({ status: 200, error: undefined });
  // What the preview showed is what the restore did.
  expect(body.counts.removedRoles).toEqual(shown);
  return { ...body.counts, names: body.notPutBackNames };
}

const heldBy = async (h: Holders) => ({
  person: (await db.select({ held: driveMembers.customRoleId }).from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, h.person))))[0]?.held,
  agent: (await db.select({ held: driveAgentMembers.customRoleId }).from(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, h.agent)))[0]?.held,
  key: (await db.select({ held: mcpTokenDrives.customRoleId }).from(mcpTokenDrives).where(eq(mcpTokenDrives.tokenId, h.token)))[0]?.held,
  invite: (await db.select({ held: pendingInvites.customRoleId }).from(pendingInvites).where(eq(pendingInvites.id, h.invite)))[0]?.held,
  link: (await db.select({ held: driveShareLinks.customRoleId }).from(driveShareLinks).where(and(eq(driveShareLinks.id, h.link), eq(driveShareLinks.isActive, true))))[0]?.held,
});
const viewed = async (h: Holders) => {
  const canView = async (pageId: string) => ({
    person: (await getUserAccessLevel(credentialActor(h.person, null), pageId))?.canView ?? false,
    agent: (await getAgentAccessLevel(h.agent, pageId))?.canView ?? false,
    key: (await getAppAccessLevel(credentialActor(ownerId, null), h.token, pageId))?.canView ?? false,
  });
  return { named: await canView(named), other: await canView(other) };
};
const all = <T,>(value: T) => ({ person: value, agent: value, key: value });
const rolesNow = () => db.select({ id: driveRoles.id, name: driveRoles.name, isDefault: driveRoles.isDefault }).from(driveRoles).where(eq(driveRoles.driveId, driveId)).orderBy(asc(driveRoles.position));
const NOBODY = { people: 0, agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 };

describe('a role that is in the backup', () => {
  it.each<[string, (roleId: string) => Promise<unknown>]>([
    ['did not change', async () => {}],
    ['changed since', (id) => db.update(driveRoles).set({ name: 'Later', permissions: {} }).where(eq(driveRoles.id, id))],
  ])('should stay with everyone who holds it when it %s', async (_, change) => {
    const roleId = await role();
    const holders = await holdersOf(roleId);
    const taken = await backup();
    await change(roleId);

    expect((await send(taken, false)).status).toBe(200);

    expect(await heldBy(holders)).toEqual({ ...all(roleId), invite: roleId, link: roleId });
    expect(await viewed(holders)).toEqual({ named: all(true), other: all(false) });
  });

  it('should come back when it was deleted since', async () => {
    const roleId = await role({ name: 'Readers' });
    const taken = await backup();
    await db.delete(driveRoles).where(eq(driveRoles.id, roleId));
    await restoreFrom(taken);
    expect(await rolesNow()).toEqual([{ id: roleId, name: 'Readers', isDefault: false }]);
  });

  it('should get its own name and default back when two roles traded theirs', async () => {
    const [first, second] = [await role({ name: 'First', isDefault: true, position: 0 }), await role({ name: 'Second', position: 1 })];
    const before = await rolesNow();
    const taken = await backup();
    await db.update(driveRoles).set({ name: 'x', isDefault: false }).where(eq(driveRoles.id, first));
    await db.update(driveRoles).set({ name: 'First', isDefault: true }).where(eq(driveRoles.id, second));
    await db.update(driveRoles).set({ name: 'Second' }).where(eq(driveRoles.id, first));
    await restoreFrom(taken);
    expect(await rolesNow()).toEqual(before);
  });

  it('should take its name back from a role that is not in the backup', async () => {
    const roleId = await role({ name: 'Readers' });
    const taken = await backup();
    await db.update(driveRoles).set({ name: 'Old readers' }).where(eq(driveRoles.id, roleId));
    await role({ name: 'Readers', isDefault: true });
    await restoreFrom(taken);
    expect(await rolesNow()).toEqual([{ id: roleId, name: 'Readers', isDefault: false }]);
  });
});

describe('a role that is not in the backup', () => {
  it('should be removed, and nobody who held it should be able to view more', async () => {
    const taken = await backup();
    const holders = await holdersOf(await role({ name: 'Later' }));
    expect(await viewed(holders)).toEqual({ named: all(true), other: all(false) });

    const counts = await restoreFrom(taken);

    expect(await rolesNow()).toEqual([]);
    expect(await viewed(holders)).toEqual({ named: all(false), other: all(false) });
    expect(await heldBy(holders)).toEqual({ ...all(undefined), invite: undefined, link: undefined });
    expect(counts.removedRoles).toEqual([{ name: 'Later', holders: { people: 1, agents: 1, apiKeys: 1, invites: 1, shareLinks: 1 } }]);
    const audited = vi.mocked(auditRequest).mock.lastCall?.[1];
    expect(audited).toMatchObject({ details: { removedRoles: counts.removedRoles } });
  });

  it('should not change what an admin or a key with its owner\'s access reaches, or a used invite and a closed link', async () => {
    const taken = await backup();
    const roleId = await role();
    const admins = await holdersOf(roleId, 'ADMIN');
    const others = await holdersOf(roleId);
    await db.update(mcpTokenDrives).set({ role: null }).where(eq(mcpTokenDrives.tokenId, others.token));
    await db.update(pendingInvites).set({ consumedAt: new Date() }).where(eq(pendingInvites.id, others.invite));
    await db.update(driveShareLinks).set({ isActive: false }).where(eq(driveShareLinks.id, others.link));

    const counts = await restoreFrom(taken);

    expect(counts.removedRoles).toEqual([{ name: roleId, holders: { ...NOBODY, people: 1, agents: 1 } }]);
    expect(await heldBy(admins)).toEqual({ person: undefined, agent: null, key: null, invite: null, link: null });
    expect((await viewed(admins)).other).toEqual({ person: false, agent: true, key: true });
    expect((await viewed(others)).other).toEqual({ person: false, agent: false, key: true });
  });

  it('should not be removed before someone confirmed it, and nothing else restored either', async () => {
    const taken = await backup();
    const roleId = await role({ name: 'Later' });
    const holders = await holdersOf(roleId);
    const backups = async () => (await db.select({ id: driveBackups.id }).from(driveBackups).where(eq(driveBackups.driveId, driveId))).length;
    const before = await backups();

    const { status, body, shown } = await send(taken, false);

    expect({ status, body, shown }).toEqual({
      status: 409,
      body: { code: 'role_in_use', roles: shown, error: expect.stringContaining('Later (1 person, 1 agent, 1 API key, 1 open invite and 1 share link)') },
      shown: [{ name: 'Later', holders: { people: 1, agents: 1, apiKeys: 1, invites: 1, shareLinks: 1 } }],
    });
    expect(await heldBy(holders)).toEqual({ ...all(roleId), invite: roleId, link: roleId });
    expect(await backups()).toBe(before);
  });

  it('should also go from someone who is given it while the restore is running', async () => {
    const taken = await backup();
    const roleId = await role();
    const person = await newUser();
    const theirAgent = (await factories.createPage((await factories.createDrive(person)).id, { type: 'AI_CHAT' })).id;
    const waiting = async () => (await db.execute(sql`
      SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${driveAccessLockKey(driveId)}, 0)`)).rows.length > 0;
    let restoring: ReturnType<typeof send> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${driveAccessLockKey(driveId)}, 0))`);
      restoring = send(taken, true);
      // It has read the members by now, and waits to write.
      await vi.waitFor(async () => { if (!(await waiting())) throw new Error('Not waiting yet'); }, { timeout: 5000 });
      await tx.insert(driveMembers).values({ driveId, userId: person, role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
      await tx.insert(driveMembers).values({ driveId, userId: ownerId, role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
      await tx.insert(driveAgentMembers).values({ driveId, agentPageId: theirAgent, role: 'MEMBER', addedBy: person });
    });

    const { status, body } = await restoring!;

    expect([status, body.counts.removedRoles]).toEqual([200, [{ name: roleId, holders: { ...NOBODY, people: 1 } }]]);
    expect(body.counts.notPutBack).toEqual([person]);
    // Not the person, and not the agent they brought in; the owner's row stays.
    expect(await db.select({ userId: driveMembers.userId }).from(driveMembers).where(eq(driveMembers.driveId, driveId))).toEqual([{ userId: ownerId }]);
    expect(await db.select({ id: driveAgentMembers.id }).from(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, theirAgent))).toEqual([]);
    expect((await getUserAccessLevel(credentialActor(person, null), other))?.canView ?? false).toBe(false);
  });

  it('should be shown in the order of the drive settings', async () => {
    const taken = await backup();
    for (const [id, position] of [['b', 0], ['c', 1], ['a', 2]] as const) {
      const roleId = `${id}${createId()}`;
      await db.insert(driveRoles).values({ id: roleId, driveId, name: id, permissions: {}, position });
      await db.insert(driveMembers).values({ driveId, userId: await newUser(), role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
    }
    expect((await send(taken, false)).shown.map(({ name }: { name: string }) => name)).toEqual(['b', 'c', 'a']);
  });

  it('should be removed without asking when nobody holds it', async () => {
    const taken = await backup();
    await role();
    expect((await send(taken, false)).status).toBe(200);
    expect(await rolesNow()).toEqual([]);
  });

  it.each<[string, () => Promise<Partial<typeof driveMembers.$inferInsert>>, boolean]>([
    ['a normal member', async () => ({}), false],
    ['an admin', async () => ({ role: 'ADMIN' }), false],
    ['someone with a wider role', async () => ({ customRoleId: await role({ driveWidePermissions: VIEW }) }), false],
    ['someone with a role that opens the same pages', async () => ({ customRoleId: await role() }), true],
    ['someone with a role that does not list a page', async () => ({ customRoleId: await role({ permissions: { [named]: VIEW } }) }), false],
  ])('should give a person who was %s in the backup their membership back only when that is no more', async (_who, was, back) => {
    const person = await newUser();
    await db.update(users).set({ name: 'Morgan' }).where(eq(users.id, person));
    await db.insert(driveMembers).values({ driveId, userId: person, role: 'MEMBER', acceptedAt: new Date(), ...(await was()) });
    const taken = await backup();
    const narrower = await role({ permissions: { [named]: VIEW, [other]: NONE } });
    await db.update(driveMembers).set({ role: 'MEMBER', customRoleId: narrower }).where(eq(driveMembers.userId, person));

    const counts = await restoreFrom(taken);

    const rows = await db.select({ id: driveMembers.id }).from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, person)));
    expect([rows.length, counts.notPutBack, counts.names]).toEqual(back ? [1, [], []] : [0, [person], ['Morgan']]);
    expect((await getUserAccessLevel(credentialActor(person, null), other))?.canView ?? false).toBe(false);
  });

  it('should give a person their membership back when only a private page is not listed any more', async () => {
    const person = await newUser();
    const before = await role({ permissions: { [other]: NONE } });
    await db.insert(driveMembers).values({ driveId, userId: person, role: 'MEMBER', acceptedAt: new Date(), customRoleId: before });
    const taken = await backup();
    const later = await role({ permissions: { [named]: NONE, [other]: NONE } });
    await db.update(driveMembers).set({ customRoleId: later }).where(eq(driveMembers.userId, person));

    expect((await restoreFrom(taken)).notPutBack).toEqual([]);

    expect(await db.select({ held: driveMembers.customRoleId }).from(driveMembers).where(eq(driveMembers.userId, person))).toEqual([{ held: before }]);
    for (const id of [named, other]) expect((await getUserAccessLevel(credentialActor(person, null), id))?.canView ?? false).toBe(false);
  });

  it('should leave the holders of other roles alone', async () => {
    const kept = await role();
    const holders = await holdersOf(kept);
    const taken = await backup();
    await holdersOf(await role());
    await restoreFrom(taken);
    expect(await heldBy(holders)).toEqual({ ...all(kept), invite: kept, link: kept });
  });
});

describe('people who are no longer on the drive', () => {
  const REALTIME = 'http://realtime.test';
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function setUp(send: (realtime: ReturnType<typeof createFakeRealtime>, path: string, body: Record<string, unknown>) => Promise<Response>) {
    const kept = await newUser();
    await factories.createDriveMember(driveId, kept, { role: 'MEMBER', acceptedAt: new Date() });
    const taken = await backup();
    const [first, second] = [await newUser(), await newUser()];
    for (const id of [first, second]) await factories.createDriveMember(driveId, id, { role: 'MEMBER', acceptedAt: new Date() });
    const realtime = createFakeRealtime();
    await realtime.openAll([driveId], [ownerId, kept, first, second]);
    vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin !== new URL(REALTIME).origin) throw new Error(`Unexpected request to ${url.href}`);
      return send(realtime, url.pathname, JSON.parse(String(init?.body)));
    }));
    return { realtime, taken, first, second };
  }

  it('should leave its rooms, and the open pages are checked once after that', async () => {
    const { realtime, taken, first, second } = await setUp(async (server, path, body) => {
      await server.receive(path, body);
      return Response.json({ success: true, kickedCount: 0, rooms: [] });
    });
    await restoreFrom(taken);
    expect(realtime.kickedFrom(`drive:${driveId}`).sort()).toEqual([first, second].sort());
    expect(realtime.kickedFrom(other).sort()).toEqual([first, second].sort());
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it('should not keep the restore from standing when the server cannot be reached', async () => {
    const { taken } = await setUp(async () => { throw new Error('unreachable'); });
    await restoreFrom(taken);
    expect(await db.select({ id: driveMembers.id }).from(driveMembers).where(eq(driveMembers.driveId, driveId))).toHaveLength(1);
  });
});
