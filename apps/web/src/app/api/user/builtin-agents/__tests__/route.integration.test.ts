/**
 * GET /api/user/builtin-agents against a REAL Postgres — real session tokens
 * minted by the session service and sent as the browser's session cookie,
 * real Imago provisioning, no mocks of auth or the database.
 *
 * What only a real database can show: that the route answers with the pages
 * provisioning actually created, that two users' pointers never cross, that
 * a user with no Home gets nulls without the GET writing anything, that one
 * whose Home never got its agent is given it, recorded under their own name, and that
 * a revoked session is refused.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { encryptField } from '@pagespace/lib/encryption/field-crypto';
import { BUILTIN_AGENTS } from '@pagespace/lib/agents/builtin-agents';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

const seededUserIds: string[] = [];

async function provisionedUser() {
  const user = await factories.createUser();
  seededUserIds.push(user.id);
  await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const { agents } = await provisionImagoAgents(user.id);
  return { user, agents };
}

async function bareUser() {
  const user = await factories.createUser();
  seededUserIds.push(user.id);
  return user;
}

async function sessionFor(userId: string) {
  return sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000 , authentication: null});
}

function requestAs(token: string | null, query = '', headers: Record<string, string> = {}) {
  const cookie: Record<string, string> = token ? { cookie: `${COOKIE_CONFIG.session.name}=${token}` } : {};
  return new Request(`http://localhost/api/user/builtin-agents${query}`, { headers: { ...cookie, ...headers } });
}

async function agentsOf(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { agents: Array<{ key: string; pageId: string | null; title: string }> };
  return body.agents;
}

beforeAll(async () => {
  await ensureTestDb();
});

afterAll(async () => {
  if (seededUserIds.length === 0) return;
  await db.delete(users).where(inArray(users.id, seededUserIds));
});

describe('GET /api/user/builtin-agents (integration)', () => {
  it("given a provisioned viewer, should return the pages provisioning created, titled from the registry", async () => {
    const { user, agents } = await provisionedUser();

    const result = await agentsOf(await GET(requestAs(await sessionFor(user.id))));

    expect(result).toEqual(
      BUILTIN_AGENTS.map((agent) => ({ key: agent.key, pageId: agents[agent.key], title: agent.title })),
    );
  });

  it("given another user's id anywhere in the request, should still return only the viewer's own pointers", async () => {
    const viewer = await provisionedUser();
    const other = await provisionedUser();
    const token = await sessionFor(viewer.user.id);

    const result = await agentsOf(
      await GET(requestAs(token, `?userId=${other.user.id}&id=${other.user.id}`, { 'x-user-id': other.user.id })),
    );

    const otherPageIds = Object.values(other.agents);
    expect(result.map((agent) => agent.pageId)).toEqual(BUILTIN_AGENTS.map((agent) => viewer.agents[agent.key]));
    expect(result.some((agent) => agent.pageId !== null && otherPageIds.includes(agent.pageId))).toBe(false);
  });

  it('given a Home drive with no agent, should provision it once, recorded as created by the viewer (IMX-2.4)', async () => {
    const user = await bareUser();
    // Stored encrypted, as in production: naming its owner takes ENCRYPTION_KEY.
    const encrypted = await encryptField(user.email);
    expect(encrypted).not.toBe(user.email);
    await db.update(users).set({ email: encrypted }).where(eq(users.id, user.id));
    await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const token = await sessionFor(user.id);

    const [first] = await agentsOf(await GET(requestAs(token)));
    const [second] = await agentsOf(await GET(requestAs(token)));

    expect(first.pageId).not.toBeNull();
    expect(second.pageId).toBe(first.pageId);
    const created = await db.select({ actorEmail: activityLogs.actorEmail }).from(activityLogs)
      .where(and(eq(activityLogs.pageId, first.pageId as string), eq(activityLogs.operation, 'create')));
    expect(created).toEqual([{ actorEmail: user.email }]);
  });

  it('given a viewer with no Home drive, should give them one with its Imago page', async () => {
    const user = await bareUser();

    const [imago] = await agentsOf(await GET(requestAs(await sessionFor(user.id))));

    const homes = await db.select({ id: drives.id, kind: drives.kind }).from(drives).where(eq(drives.ownerId, user.id));
    expect(homes).toEqual([{ id: expect.any(String), kind: 'HOME' }]);
    expect(await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, imago.pageId as string))).toEqual([{ driveId: homes[0].id }]);
  });

  it('given an account set up before Home environments, still signed in, should give it one when Imago opens, once', async () => {
    const { user } = await provisionedUser();
    const token = await sessionFor(user.id);
    const homeEnvs = () => db.select({ id: driveEnvs.id, isHome: driveEnvs.isHome, sandboxId: driveEnvs.sandboxId }).from(driveEnvs)
      .innerJoin(drives, eq(drives.id, driveEnvs.driveId)).where(eq(drives.ownerId, user.id));
    expect(await homeEnvs()).toEqual([]);

    await agentsOf(await GET(requestAs(token)));
    const first = await homeEnvs();
    await agentsOf(await GET(requestAs(token)));

    expect(first).toEqual([{ id: expect.any(String), isHome: true, sandboxId: null }]);
    expect(await homeEnvs()).toEqual(first);
  });

  it('given a trashed agent page, should report that key as not provisioned', async () => {
    const { user, agents } = await provisionedUser();
    await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, agents.imago));

    const result = await agentsOf(await GET(requestAs(await sessionFor(user.id))));

    expect(result).toEqual([{ key: 'imago', pageId: null, title: 'Imago' }]);
  });

  it('given no session cookie, should return 401', async () => {
    const response = await GET(requestAs(null));

    expect(response.status).toBe(401);
  });

  it('given a revoked session, should return 401', async () => {
    const { user } = await provisionedUser();
    const token = await sessionFor(user.id);
    await sessionService.revokeAllUserSessions(user.id, 'test');

    const response = await GET(requestAs(token));

    expect(response.status).toBe(401);
  });
});
