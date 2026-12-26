/**
 * Undoing what the AI's role tools did changes the role, never the drive. Real Postgres, session, route, tools and log.
 */
// First: the tools and what they use load each other
import '@/lib/ai/core/ai-tools';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveRoles } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { roleManagementTools } from '@/lib/ai/tools/role-management-tools';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as previewToPoint, POST as rollbackToPoint } from '@/app/api/activities/[activityId]/rollback-to-point/route';
import { POST as undo } from '../route';

// Page writes snapshot content to object storage (no credentials here): only the storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false, storedSize: 0, compressionRatio: 1 })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length, compressed: false, storedSize: content.length, compressionRatio: 1 })),
}));

const VIEW = { canView: true, canEdit: false, canShare: false };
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
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: pageId });
  await db.insert(messages).values({ id: messageId, conversationId, userId: ownerId, role: 'user', content: 'Do it', createdAt: new Date(Date.now() - 60_000) });
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

type Tools = typeof roleManagementTools;
/** Have the AI use a tool, and wait until that is in the log. */
async function aiUses<Name extends keyof Tools>(name: Name, input: object): Promise<void> {
  const before = (await logged()).length;
  await runTool(name, input);
  await vi.waitFor(async () => expect(await logged()).toHaveLength(before + 1));
}
async function runTool<Name extends keyof Tools>(name: Name, input: object): Promise<void> {
  const context = { userId: ownerId, accessActor: credentialActor(ownerId, null), conversationId } as unknown as ToolExecutionContext;
  const execute = roleManagementTools[name].execute as unknown as (input: object, options: object) => Promise<{ success: boolean; error?: string }>;
  expect(await execute({ driveId, ...input }, { toolCallId: createId(), messages: [], experimental_context: context })).toMatchObject({ success: true });
}
const logged = () => db.select().from(activityLogs).where(eq(activityLogs.userId, ownerId));
const undoAll = async () => {
  const response = await undo(new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify({ mode: 'messages_and_changes' }) }), { params: Promise.resolve({ messageId }) });
  return { status: response.status, body: await response.json() };
};
const inTrash = async () => ({
  drive: (await db.select({ is: drives.isTrashed }).from(drives).where(eq(drives.id, driveId)))[0].is,
  page: (await db.select({ is: pages.isTrashed }).from(pages).where(eq(pages.id, pageId)))[0].is,
});
const rolesNow = () => db.select({ name: driveRoles.name, permissions: driveRoles.permissions, driveWide: driveRoles.driveWidePermissions }).from(driveRoles).where(eq(driveRoles.driveId, driveId));
async function role() {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: 'Readers', permissions: { [pageId]: VIEW }, driveWidePermissions: null });
  return id;
}

describe('undoing what the AI did to roles', () => {
  it('should remove a role it created and leave the drive alone', async () => {
    await aiUses('create_drive_role', { name: 'Readers' });
    expect(await undoAll()).toMatchObject({ status: 200, body: { success: true } });
    expect(await inTrash()).toEqual({ drive: false, page: false });
    expect(await rolesNow()).toEqual([]);
  });

  it.each<[keyof Tools, (roleId: string) => object]>([
    ['update_drive_role', () => ({ name: 'Writers' })],
    ['delete_drive_role', () => ({})],
    ['set_role_page_permissions', () => ({ pageId, canView: true, canEdit: true, canShare: false })],
    ['set_role_drive_wide_permissions', () => ({ canView: true, canEdit: true, canShare: false })],
    ['remove_role_page_permissions', () => ({ pageId })],
  ])('should put the role back as it was before %s', async (name, input) => {
    const roleId = await role();
    const before = await rolesNow();
    await aiUses(name, { roleId, ...input(roleId) });
    expect(await rolesNow()).not.toEqual(before);
    expect(await undoAll()).toMatchObject({ status: 200, body: { success: true } });
    expect(await rolesNow()).toEqual(before);
    expect(await inTrash()).toEqual({ drive: false, page: false });
  });

  it('should put back every permission when the AI made several changes at once, whichever took longer afterwards', async () => {
    const roleId = await role();
    const others = [(await factories.createPage(driveId)).id, (await factories.createPage(driveId)).id, (await factories.createPage(driveId)).id];
    const before = await rolesNow();
    // Telling the drive about the first change takes the longest
    vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
    let delay = 160;
    vi.stubGlobal('fetch', vi.fn(async () => {
      delay /= 2;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return Response.json({ success: true });
    }));
    await Promise.all(others.map((id) => runTool('set_role_page_permissions', { roleId, pageId: id, ...VIEW })));
    // Each entry starts from what the one before it left
    const entries = (await logged()).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.chainSeq - b.chainSeq);
    expect(entries.map(({ previousValues }) => Object.keys((previousValues as { permissions: object }).permissions).length)).toEqual([1, 2, 3]);
    expect(await undoAll()).toMatchObject({ status: 200, body: { success: true } });
    expect(await rolesNow()).toEqual(before);
  });

  const madeAndGone = async () => {
    await aiUses('create_drive_role', { name: 'Readers' });
    const [{ id }] = await db.select({ id: driveRoles.id }).from(driveRoles).where(eq(driveRoles.driveId, driveId));
    await aiUses('set_role_page_permissions', { roleId: id, pageId, ...VIEW });
    await aiUses('delete_drive_role', { roleId: id });
  };

  it('should leave no role behind that it created, changed and deleted', async () => {
    await madeAndGone();
    expect(await undoAll()).toMatchObject({ status: 200, body: { success: true } });
    expect(await rolesNow()).toEqual([]);
  });

  it('should leave none behind after a rollback to the point it was created either', async () => {
    await madeAndGone();
    const [first] = (await logged()).filter((entry) => entry.operation === 'create');
    const response = await rollbackToPoint(new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify({ context: 'drive' }) }), { params: Promise.resolve({ activityId: first.id }) });
    expect(response.status).toBe(200);
    expect(await rolesNow()).toEqual([]);
  });

  it.each([[true, 1], [false, 0]])('should say before a rollback to a point that the default role is not set again, when a role that is gone replaced it: %s', async (replaced, count) => {
    const former = await role();
    const gone = createId();
    const [made] = await db.insert(activityLogs).values((['create', 'delete'] as const).map((operation, i) => ({
      userId: ownerId, actorEmail: 'actor@example.com', operation, resourceType: 'role' as const, resourceId: gone, driveId, timestamp: new Date(Date.now() - 2_000 + i * 1_000),
      metadata: replaced && operation === 'create' ? { replacedDefaultRoleId: former } : null,
    }))).returning({ id: activityLogs.id });
    const notes = async () => {
      const response = await previewToPoint(new Request('http://localhost/api/x?context=drive', { headers }), { params: Promise.resolve({ activityId: made.id }) });
      return ((await response.json()) as { notes: string[] }).notes;
    };
    expect(await notes()).toEqual(Array(count).fill(expect.stringContaining('“Readers” was the default role before.')));
    await db.update(driveRoles).set({ isDefault: true }).where(eq(driveRoles.id, former));
    expect(await notes()).toEqual([]);
  });

  it('should bring back a role that was there before when it changed and deleted that', async () => {
    const roleId = await role();
    const before = await rolesNow();
    await aiUses('set_role_page_permissions', { roleId, pageId, ...VIEW, canEdit: true });
    await aiUses('delete_drive_role', { roleId });
    expect(await undoAll()).toMatchObject({ status: 200, body: { success: true } });
    expect(await rolesNow()).toEqual(before);
  });

  it('should undo nothing at all when a role it changed is gone', async () => {
    const gone = await role();
    await aiUses('update_drive_role', { roleId: gone, description: 'They write' });
    await db.delete(driveRoles).where(eq(driveRoles.id, gone));
    const kept = await role();
    await aiUses('update_drive_role', { roleId: kept, name: 'Editors' });
    const { body } = await undoAll();
    expect(JSON.stringify(body)).toContain('This role no longer exists.');
    expect(await rolesNow()).toMatchObject([{ name: 'Editors' }]);
  });
});
