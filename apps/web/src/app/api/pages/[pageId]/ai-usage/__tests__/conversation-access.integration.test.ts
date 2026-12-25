// @vitest-environment node
/**
 * The usage list of one agent used by several people, against a real Postgres and the real permission
 * rules. Only the credential lookup is stubbed.
 */
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(),
}));
vi.mock('@/lib/auth/principal-permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/principal-permissions')>();
  return { ...actual, canPrincipalViewPage: vi.fn(actual.canPrincipalViewPage) };
});
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn(), audit: vi.fn() }));

import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { mcpTokenDrives } from '@pagespace/db/schema/members';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { authenticateRequestWithOptions, type AuthResult } from '@/lib/auth';
import { canPrincipalViewPage } from '@/lib/auth/principal-permissions';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

type Person = { id: string };
type Log = { userId: string | null; conversationId: string | null; messageId: string | null; error: string | null; totalTokens: number };
const seeded: string[] = [];
let driveOwner: Person;
let owner: Person;
let member: Person;
let outsider: Person;
let driveId: string;
let agentId: string;
let shared: string;
let unshared: string;

beforeAll(async () => { await ensureTestDb(); });

afterAll(async () => {
  if (seeded.length === 0) return;
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const call = async (person: Person, conversationId: string | null) => {
  await db.insert(aiUsageLogs).values({
    userId: person.id, provider: 'test', model: 'test-model', inputTokens: 10, outputTokens: 5, totalTokens: 15,
    conversationId, messageId: createId(), pageId: agentId, driveId, success: false, error: 'provider error text',
  });
};

beforeEach(async () => {
  [driveOwner, owner, member, outsider] = await Promise.all([1, 2, 3, 4].map(() => factories.createUser()));
  seeded.push(driveOwner.id, owner.id, member.id, outsider.id);
  driveId = (await factories.createDrive(driveOwner.id)).id;
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT' })).id;
  for (const person of [owner, member]) {
    await factories.createDriveMember(driveId, person.id, { role: 'MEMBER', acceptedAt: new Date() });
    await factories.createPagePermission(agentId, person.id, { canView: true, canEdit: true });
  }
  [shared, unshared] = [createId(), createId()];
  for (const id of [shared, unshared]) {
    await db.insert(conversations).values({ id, userId: owner.id, type: 'page', contextId: agentId, isShared: id === shared, updatedAt: new Date() });
  }
  await call(owner, shared);
  await call(owner, unshared);
});

const session = (person: Person): AuthResult =>
  ({ userId: person.id, tokenType: 'session', sessionId: 's', role: 'user', tokenVersion: 0, adminRoleVersion: 0 });
const scopedKey = async (person: Person, allowedDriveId: string): Promise<AuthResult> => {
  const [token] = await db.insert(mcpTokens)
    .values({ userId: person.id, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true })
    .returning();
  await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId: allowedDriveId });
  return { userId: person.id, tokenType: 'mcp', tokenId: token.id, allowedDriveIds: [allowedDriveId], role: 'user', tokenVersion: 0, adminRoleVersion: 0 } as AuthResult;
};

const get = async (auth: AuthResult) => {
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue(auth);
  return GET(new Request('http://app.test/'), { params: Promise.resolve({ pageId: agentId }) });
};
const read = async (auth: AuthResult) => {
  const response = await get(auth);
  expect(response.status).toBe(200);
  const body = await response.json();
  return { logs: body.logs as Log[], totalTokens: body.summary.billing.totalTokens as number };
};
const conversationsNamed = (logs: Log[]) => logs.flatMap((log) => (log.conversationId ? [log.conversationId] : [])).sort();

describe('GET /api/pages/[pageId]/ai-usage', () => {
  it('names every call to the owner of the conversations, by session and by a key scoped to the drive', async () => {
    for (const auth of [session(owner), await scopedKey(owner, driveId)]) {
      const { logs, totalTokens } = await read(auth);
      expect(totalTokens).toBe(30);
      expect(conversationsNamed(logs)).toEqual([shared, unshared].sort());
      expect(logs.every((log) => log.userId === owner.id && log.messageId && log.error)).toBe(true);
    }
  });

  it.each(['member', 'drive owner', 'platform admin'])('counts every call for a %s, and names only those of the shared conversation', async (who) => {
    const { logs, totalTokens } = await read(
      who === 'platform admin' ? { ...session(member), role: 'admin' } as AuthResult : session(who === 'member' ? member : driveOwner));

    expect(totalTokens).toBe(30);
    expect(logs).toHaveLength(2);
    expect(conversationsNamed(logs)).toEqual([shared]);
    expect(logs.find((log) => log.conversationId === null)).toMatchObject({ userId: null, messageId: null, error: null, totalTokens: 15 });
  });

  it('names a call outside any conversation only to the person who made it', async () => {
    await call(owner, null);
    const named = async (person: Person) => (await read(session(person))).logs.filter((log) => log.userId !== null).length;
    expect(await named(owner)).toBe(3);
    expect(await named(member)).toBe(1);
  });

  it('asks about the page once however many shared conversations it has', async () => {
    const more = [createId(), createId()];
    for (const id of more) {
      await db.insert(conversations).values({ id, userId: owner.id, type: 'page', contextId: agentId, isShared: true, updatedAt: new Date() });
      await call(owner, id);
    }
    vi.mocked(canPrincipalViewPage).mockClear();

    const { logs } = await read(session(member));

    expect(conversationsNamed(logs)).toEqual([shared, ...more].sort());
    expect(vi.mocked(canPrincipalViewPage).mock.calls.map(([, id]) => id)).toEqual([agentId]);
  });

  it('refuses someone without page access and a key scoped to another drive', async () => {
    const elsewhere = await factories.createDrive(owner.id);
    expect((await get(session(outsider))).status).toBe(403);
    expect((await get(await scopedKey(owner, elsewhere.id))).status).toBe(403);
  });
});
