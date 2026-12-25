/**
 * GET and PATCH /api/pages/[pageId] against a real Postgres, with real sessions and access keys: a
 * page's details list the same child pages as the page tree, without their content.
 */
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as getTreeChildren } from '../children/route';
import { GET, PATCH } from '../route';

vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length })),
}));

const ORIGIN = 'http://localhost:3000';
const CHILD_TEXT = 'the body of a child page';

type Headers = Record<string, string>;
type Child = { title: string; content: null; systemPrompt: null; enabledTools: null };

const previousOrigin = process.env.WEB_APP_URL;
const seeded: string[] = [];
let owner: Headers;
let member: Headers;
let ownerId: string;
let driveId: string;
let parentId: string;
let roleId: string;

const person = async (): Promise<{ id: string; headers: Headers }> => {
  const { id } = await factories.createUser();
  seeded.push(id);
  const token = await sessionService.createSession({ userId: id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('session did not validate');
  return { id, headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}`, origin: ORIGIN, 'x-csrf-token': generateCSRFToken(claims.sessionId) } };
};

/** One of the owner's access keys for the drive: with the owner's own access there, or a role that edits the parent and views one child. */
const key = async (access: 'owner' | 'role'): Promise<Headers> => {
  const secret = `mcp_${createId()}${createId()}`;
  const [token] = await db.insert(mcpTokens)
    .values({ userId: ownerId, tokenHash: hashToken(secret), tokenPrefix: secret.slice(0, 12), name: 'Key', isScoped: true })
    .returning();
  await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId, ...(access === 'role' && { role: 'MEMBER' as const, customRoleId: roleId }) });
  return { authorization: `Bearer ${secret}` };
};

const params = () => ({ params: Promise.resolve({ pageId: parentId }) });
const url = () => `${ORIGIN}/api/pages/${parentId}`;

const read = async (response: Response): Promise<{ titles: string[]; children: Child[]; text: string }> => {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const { children } = JSON.parse(text) as { children: Child[] };
  return { titles: children.map((child) => child.title), children, text };
};
const open = async (headers: Headers) => read(await GET(new Request(url(), { headers }), params()));
const save = async (headers: Headers) => read(await PATCH(
  new Request(url(), { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Parent' }) }),
  params(),
));
const tree = async (headers: Headers) => {
  const response = await getTreeChildren(new Request(`${url()}/children`, { headers }), params());
  expect(response.status).toBe(200);
  return ((await response.json()) as { title: string }[]).map((child) => child.title);
};

beforeAll(async () => {
  await ensureTestDb();
  process.env.WEB_APP_URL = ORIGIN;
  const [first, second] = [await person(), await person()];
  ownerId = first.id;
  owner = first.headers;
  member = second.headers;
  driveId = (await factories.createDrive(ownerId)).id;
  await factories.createDriveMember(driveId, second.id, { role: 'MEMBER', acceptedAt: new Date() });
  parentId = (await factories.createPage(driveId, { title: 'Parent', type: 'FOLDER' })).id;
  await factories.createPagePermission(parentId, second.id, { canView: true, canEdit: true });
  const child = { parentId, type: 'AI_CHAT' as const, content: CHILD_TEXT, systemPrompt: CHILD_TEXT, enabledTools: [CHILD_TEXT] };
  await factories.createPage(driveId, { ...child, title: 'Protected', isPrivate: true, position: 2 });
  const openId = (await factories.createPage(driveId, { ...child, title: 'Open', position: 1 })).id;
  await factories.createPage(driveId, { ...child, title: 'Trashed', isTrashed: true, position: 3 });
  const [role] = await db.insert(driveRoles).values({
    driveId,
    name: 'Parent editor',
    permissions: {
      [parentId]: { canView: true, canEdit: true, canShare: false },
      [openId]: { canView: true, canEdit: false, canShare: false },
    },
  }).returning();
  roleId = role.id;
});

afterAll(async () => {
  if (previousOrigin === undefined) delete process.env.WEB_APP_URL;
  else process.env.WEB_APP_URL = previousOrigin;
  await db.delete(users).where(inArray(users.id, seeded));
});

describe.each([['opened', open], ['saved', save]] as const)('the details of a page that is %s', (_how, details) => {
  it('list the same child pages as the page tree, in its order', async () => {
    expect((await details(owner)).titles).toEqual(['Open', 'Protected']);
    expect((await details(member)).titles).toEqual(['Open']);
    expect([await tree(owner), await tree(member)]).toEqual([['Open', 'Protected'], ['Open']]);
  });

  it('go by the access key’s own role', async () => {
    expect((await details(await key('owner'))).titles).toEqual(['Open', 'Protected']);
    expect((await details(await key('role'))).titles).toEqual(['Open']);
  });

  it('leave out what the children hold', async () => {
    const { children, text } = await details(owner);
    expect(children.map(({ content, systemPrompt, enabledTools }) => [content, systemPrompt, enabledTools])).toEqual([[null, null, null], [null, null, null]]);
    expect(text).not.toContain(CHILD_TEXT);
  });
});
