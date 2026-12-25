/**
 * Who holds which role after a restore. Real Postgres, session, route and permission checks.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { driveShareLinks } from '@pagespace/db/schema/share-links';
import { factories } from '@pagespace/db/test/factories';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getAgentAccessLevel } from '@pagespace/lib/permissions/agent-permissions';
import { getAppAccessLevel } from '@pagespace/lib/permissions/app-permissions';
import { getUserAccessLevel } from '@pagespace/lib/permissions/permissions';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { createDriveBackup } from '@/services/api/drive-backup-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { createFakeRealtime } from '@/test/fake-realtime';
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
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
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

async function restoreFrom(backupId: string) {
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  const response = await restore(new Request('http://localhost/api/x', {
    method: 'POST',
    headers: {
      cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
      'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
    },
    body: '{}',
  }), { params: Promise.resolve({ driveId, backupId }) });
  const body = await response.json();
  expect({ status: response.status, error: body.error }).toEqual({ status: 200, error: undefined });
  return body.counts;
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
const NOTHING_CLOSED = { agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 };

describe('a role that is in the backup', () => {
  it.each<[string, (roleId: string) => Promise<unknown>]>([
    ['did not change', async () => {}],
    ['changed since', (id) => db.update(driveRoles).set({ name: 'Later', permissions: {} }).where(eq(driveRoles.id, id))],
  ])('should stay with everyone who holds it when it %s', async (_, change) => {
    const roleId = await role();
    const holders = await holdersOf(roleId);
    const taken = await backup();
    await change(roleId);

    expect((await restoreFrom(taken)).closedWithRemovedRoles).toEqual(NOTHING_CLOSED);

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
    const holders = await holdersOf(await role());
    expect(await viewed(holders)).toEqual({ named: all(true), other: all(false) });

    const counts = await restoreFrom(taken);

    expect(await rolesNow()).toEqual([]);
    expect(await viewed(holders)).toEqual({ named: all(false), other: all(false) });
    expect(await heldBy(holders)).toEqual({ ...all(undefined), invite: undefined, link: undefined });
    expect(counts.closedWithRemovedRoles).toEqual({ agents: 1, apiKeys: 1, invites: 1, shareLinks: 1 });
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

    expect(counts.closedWithRemovedRoles).toEqual({ ...NOTHING_CLOSED, agents: 1 });
    expect(await heldBy(admins)).toEqual({ person: undefined, agent: null, key: null, invite: null, link: null });
    expect((await viewed(admins)).other).toEqual({ person: false, agent: true, key: true });
    expect((await viewed(others)).other).toEqual({ person: false, agent: false, key: true });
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
      const url = String(input);
      if (!url.startsWith(REALTIME)) throw new Error(`Unexpected request to ${url}`);
      return send(realtime, url.slice(REALTIME.length), JSON.parse(String(init?.body)));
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
