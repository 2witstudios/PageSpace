/**
 * Undoing the entry that the AI's tools leave for a role never moves the drive to the trash, on any undo route. Real Postgres, session, route, tools and log.
 */
// First: the tools and what they use load each other
import '@/lib/ai/core/ai-tools';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { driveTools } from '@/lib/ai/tools/drive-tools';
import { roleManagementTools } from '@/lib/ai/tools/role-management-tools';
import { ROLE_CHANGE_AS_DRIVE_MESSAGE } from '@/services/api/rollback/preview-eligibility';
import { defaultRollbackDeps } from '@/services/api/rollback/deps';
import { rollbackDriveChange } from '@/services/api/rollback/rollback-executors';
import type { ActivityLogForRollback } from '@/services/api/rollback/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { NextRequest } from 'next/server';
import { POST as createDrive } from '@/app/api/drives/route';
import { POST as createDriveOverMcp } from '@/app/api/mcp/drives/route';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import { POST as rollbackToPoint } from '@/app/api/activities/[activityId]/rollback-to-point/route';
import { POST as aiUndo } from '../route';

// Page writes snapshot content to object storage (no credentials here): only the storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false, storedSize: 0, compressionRatio: 1 })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length, compressed: false, storedSize: content.length, compressionRatio: 1 })),
}));

const seeded: string[] = [];
let ownerId: string;
let driveId: string;
let pageId: string;
let conversationId: string;
let messageId: string;
let headers: Record<string, string>;

beforeAll(ensureTestDb);
beforeEach(async () => {
  ownerId = (await factories.createUser()).id;
  seeded.push(ownerId);
  driveId = (await factories.createDrive(ownerId, { name: 'A drive' })).id;
  pageId = (await factories.createPage(driveId)).id;
  conversationId = createId();
  messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'global' });
  await db.insert(messages).values({ id: messageId, conversationId, userId: ownerId, role: 'user', content: 'Do it', createdAt: new Date(Date.now() - 60_000) });
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const logged = () => db.select().from(activityLogs).where(eq(activityLogs.userId, ownerId));
/** Have the AI create a role, and wait for its entry. */
async function createRole(): Promise<string> {
  const context = { userId: ownerId, accessActor: credentialActor(ownerId, null), conversationId } as unknown as ToolExecutionContext;
  const execute = roleManagementTools.create_drive_role.execute as unknown as (input: object, options: object) => Promise<{ success: boolean }>;
  expect(await execute({ driveId, name: 'Readers' }, { toolCallId: createId(), messages: [], experimental_context: context })).toMatchObject({ success: true });
  await vi.waitFor(async () => expect(await logged()).toHaveLength(1));
  return (await logged())[0].id;
}
async function entry(row: Partial<typeof activityLogs.$inferInsert>): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({
    id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'create', resourceType: 'drive', resourceId: driveId, resourceTitle: 'A drive',
    driveId, isAiGenerated: true, aiConversationId: conversationId, ...row,
  });
  return id;
}

const post = (body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });
const params = (activityId: string) => ({ params: Promise.resolve({ activityId }) });
const undoOne = (id: string, force: boolean) => rollback(post({ context: 'drive', force }), params(id));
const routes: [string, (activityId: string, force: boolean) => Promise<Response>][] = [
  ['one undo', undoOne],
  ['a rollback to a point', (id, force) => rollbackToPoint(post({ context: 'drive', force }), params(id))],
  ['an AI undo', (_id, force) => aiUndo(post({ mode: 'messages_and_changes', force }), { params: Promise.resolve({ messageId }) })],
];
const inTrash = async () => ({
  drive: (await db.select({ is: drives.isTrashed }).from(drives).where(eq(drives.id, driveId)))[0].is,
  page: (await db.select({ is: pages.isTrashed }).from(pages).where(eq(pages.id, pageId)))[0].is,
});

describe.each(routes)('%s', (_name, undo) => {
  it.each([false, true])('should leave the drive alone when the AI created a role in it (force: %s)', async (force) => {
    const response = await undo(await createRole(), force);
    expect(response.ok).toBe(false);
    expect(JSON.stringify(await response.json())).toContain(ROLE_CHANGE_AS_DRIVE_MESSAGE);
    expect(await inTrash()).toEqual({ drive: false, page: false });
  });

  it.each([false, true])('should leave the drive alone when the title of that entry was removed since (force: %s)', async (force) => {
    await db.update(drives).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(drives.id, driveId));
    const id = await createRole();
    await db.update(activityLogs).set({ resourceTitle: null }).where(eq(activityLogs.id, id));
    const response = await undo(id, force);
    expect(response.ok).toBe(false);
    expect(JSON.stringify(await response.json())).toContain(ROLE_CHANGE_AS_DRIVE_MESSAGE);
    expect(await inTrash()).toEqual({ drive: false, page: false });
  });

  it.each(['A drive', null])('should still move a drive to the trash that the AI created (title: %s)', async (resourceTitle) => {
    // Logged a moment after the drive was made
    await db.update(drives).set({ createdAt: new Date(Date.now() - 20_000) }).where(eq(drives.id, driveId));
    expect((await undo(await entry({ resourceTitle }), false)).status).toBe(200);
    expect(await inTrash()).toEqual({ drive: true, page: true });
  });
});

describe('the write itself, without a preview before it', () => {
  const write = async (row: Partial<typeof activityLogs.$inferInsert>) => {
    await db.update(drives).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(drives.id, driveId));
    const [activity] = await db.select().from(activityLogs).where(eq(activityLogs.id, await entry(row)));
    const deps = defaultRollbackDeps();
    return db.transaction((tx) => rollbackDriveChange({ ...deps, db: tx as unknown as typeof db }, activity as unknown as ActivityLogForRollback, {
      userId: ownerId, changeGroupId: createId(), changeGroupType: 'user', source: 'restore', metadata: {},
    }));
  };

  it.each(['A drive — role "Readers"', null])('should leave the drive alone for a role change (title: %s)', async (resourceTitle) => {
    await expect(write({ resourceTitle })).rejects.toThrow(ROLE_CHANGE_AS_DRIVE_MESSAGE);
    expect(await inTrash()).toEqual({ drive: false, page: false });
  });

  it('should still move a drive to the trash that the AI created', async () => {
    await write({ timestamp: new Date(Date.now() - 3_590_000) });
    expect(await inTrash()).toEqual({ drive: true, page: true });
  });
});

it('should still put back a drive that such an undo moved to the trash', async () => {
  await db.update(drives).set({ isTrashed: true, trashedAt: new Date() }).where(eq(drives.id, driveId));
  await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, pageId));
  const undone = await entry({ operation: 'rollback', resourceTitle: 'A drive — role "Readers"', rollbackSourceOperation: 'create', previousValues: { isTrashed: false }, newValues: { trashed: true } });
  expect((await undoOne(undone, true)).status).toBe(200);
  expect(await inTrash()).toEqual({ drive: false, page: false });
});

it.each<[string, () => Promise<unknown>]>([
  ["the AI's tool", () => (driveTools.create_drive.execute as unknown as (input: object, options: object) => Promise<unknown>)(
    { name: 'A new drive' },
    { toolCallId: createId(), messages: [], experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null), conversationId } },
  )],
  ['the drive route', () => createDrive(post({ name: 'A new drive' }))],
  ['the MCP route', async () => {
    const { token, hash, tokenPrefix } = generateToken('mcp');
    await db.insert(mcpTokens).values({ userId: ownerId, tokenHash: hash, tokenPrefix, name: 'Key' });
    const response = await createDriveOverMcp(new NextRequest('http://localhost/api/mcp/drives', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A new drive' }),
    }));
    expect(response.status).toBe(201);
  }],
])('should still undo the creation of a drive by %s', async (_by, create) => {
  await create();
  const [row] = await vi.waitFor(async () => {
    const rows = await logged();
    expect(rows).toHaveLength(1);
    return rows;
  });
  expect(row).toMatchObject({ operation: 'create', resourceType: 'drive' });
  expect(row.driveId).not.toBe(driveId);
  expect((await undoOne(row.id, false)).status).toBe(200);
  expect((await db.select({ is: drives.isTrashed }).from(drives).where(eq(drives.id, row.driveId!)))[0].is).toBe(true);
});
