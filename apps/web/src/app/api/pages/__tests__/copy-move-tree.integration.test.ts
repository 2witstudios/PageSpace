// @vitest-environment node
/**
 * Copying a page with its children copies the pages the caller can open, and moving a page to another drive needs view
 * on every page under it — REAL Postgres, the real permission code, both routes.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { users, mcpTokens } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import type { AuthResult } from '@/lib/auth';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
// Written fire-and-forget after the response; they would race this file's cleanup.
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPageActivity: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));
// The copy asks the blocklist after its view check and before its transaction: the place to change the tree in between.
const between = vi.hoisted(() => ({ run: async (): Promise<void> => undefined }));
vi.mock('@pagespace/lib/content-safety/upload-gate', () => ({
  findBlockedUploads: vi.fn(async () => {
    await between.run();
    return new Set<string>();
  }),
}));

import { POST as bulkCopy } from '../bulk-copy/route';
import { POST as bulkMove } from '../bulk-move/route';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;

interface World { owner: string; member: string; team: string; own: string; root: string }
let w: World;

const page = async (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
  (await factories.createPage(w.team, { title, parentId, content: `<p>${title}</p>`, ...over })).id;
const titlesIn = async (driveId: string) =>
  (await db.select({ title: pages.title }).from(pages).where(eq(pages.driveId, driveId)).limit(100)).map((p) => p.title).sort();

const post = (route: (r: Request) => Promise<Response>, name: string, body: object) => route(new Request(`http://localhost/api/pages/${name}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ targetDriveId: w.own, targetParentId: null, ...body }),
}));
const copy = (pageIds = [w.root], extra: object = {}) => post(bulkCopy, 'bulk-copy', { pageIds, ...extra });
const move = (pageIds = [w.root]) => post(bulkMove, 'bulk-move', { pageIds });

async function cleanup() {
  if (created.driveIds.length) await db.delete(drives).where(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('copy-move-tree.integration.test.ts', error);
  }
});

beforeEach(async () => {
  between.run = async () => undefined;
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const team = (await factories.createDrive(owner)).id;
  const own = (await factories.createDrive(member)).id;
  created.driveIds.push(team, own);
  await factories.createDriveMember(team, member, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, member, team, own, root: '' };
  w.root = await page('Root', null, { type: 'FOLDER' });
  caller.auth = session(member);
});

afterEach(async () => {
  if (dbAvailable) await cleanup();
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

describe('POST /api/pages/bulk-copy with children', () => {
  it('copies the pages the caller can open, and nothing below a page they cannot', async () => {
    if (!dbAvailable) return;
    const open = await page('Open', w.root);
    await page('Open grandchild', open);
    const priv = await page('Private', w.root, { isPrivate: true });
    await page('Below private', priv);
    const trashed = await page('Trashed', w.root, { isTrashed: true });
    await page('Below trashed', trashed);

    const response = await copy();

    expect(response.status).toBe(200);
    // The count is of pages copied; nothing in the answer speaks of the others.
    expect(await response.json()).toEqual({ success: true, copiedCount: 3 });
    expect(await titlesIn(w.own)).toEqual(['Open', 'Open grandchild', 'Root (Copy)']);
  });

  it('copies the whole tree for the drive owner', async () => {
    if (!dbAvailable) return;
    const priv = await page('Private', w.root, { isPrivate: true });
    await page('Below private', priv);
    caller.auth = session(w.owner);
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);

    expect((await copy([w.root], { targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['Below private', 'Private', 'Root (Copy)']);
  });

  it('copies a private page shared with the caller, with the open pages below it', async () => {
    if (!dbAvailable) return;
    const priv = await page('Shared private', w.root, { isPrivate: true });
    await page('Below shared', priv);
    await factories.createPagePermission(priv, w.member, { canView: true });

    expect((await copy()).status).toBe(200);
    expect(await titlesIn(w.own)).toEqual(['Below shared', 'Root (Copy)', 'Shared private']);
  });

  it("follows the caller's custom role", async () => {
    if (!dbAvailable) return;
    const seen = await page('In role', w.root);
    const unseen = await page('Out of role', w.root);
    await page('In role below', unseen);
    const view = { canView: true, canEdit: false, canShare: false };
    const none = { canView: false, canEdit: false, canShare: false };
    const [role] = await db.insert(driveRoles).values({
      driveId: w.team, name: 'Reader', permissions: { [w.root]: view, [seen]: view, [unseen]: none }, driveWidePermissions: view,
    }).returning();
    const joined = (await factories.createUser()).id;
    created.userIds.push(joined);
    await factories.createDriveMember(w.team, joined, { role: 'MEMBER', acceptedAt: new Date(), customRoleId: role.id });
    const target = (await factories.createDrive(joined)).id;
    created.driveIds.push(target);
    caller.auth = session(joined);

    expect((await copy([w.root], { targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['In role', 'Root (Copy)']);
  });

  it("counts a scoped key with its own role, not its owner's", async () => {
    if (!dbAvailable) return;
    await page('Open', w.root);
    const priv = await page('Private', w.root, { isPrivate: true });
    await page('Below private', priv);
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);
    const [token] = await db.insert(mcpTokens).values({
      userId: w.owner, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true,
    }).returning();
    await db.insert(mcpTokenDrives).values([
      { tokenId: token.id, driveId: w.team, role: 'MEMBER' },
      { tokenId: token.id, driveId: target, role: 'ADMIN' },
    ]);
    caller.auth = {
      tokenType: 'mcp', tokenId: token.id, userId: w.owner, allowedDriveIds: [w.team, target], role: 'user', tokenVersion: 0, adminRoleVersion: 0,
    } satisfies AuthResult;

    expect((await copy([w.root], { targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['Open', 'Root (Copy)']);
  });

  it('leaves out a page moved into the tree while the copy runs', async () => {
    if (!dbAvailable) return;
    await page('Open', w.root, { contentHash: 'ab'.repeat(32) });
    const elsewhere = await page('Elsewhere', null);
    between.run = async () => { await db.update(pages).set({ parentId: w.root }).where(eq(pages.id, elsewhere)); };

    expect((await copy()).status).toBe(200);
    expect(await titlesIn(w.own)).toEqual(['Open', 'Root (Copy)']);
  });

  it.each([
    ['a child', () => page('Open', w.root, { contentHash: 'ab'.repeat(32) })],
    ['the page itself', async () => { await db.update(pages).set({ contentHash: 'ab'.repeat(32) }).where(eq(pages.id, w.root)); return w.root; }],
  ])('copies nothing when %s is made private while the copy runs', async (_name, setUp) => {
    if (!dbAvailable) return;
    const changed = await setUp();
    between.run = async () => { await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, changed)); };

    expect((await copy()).status).toBe(409);
    expect(await titlesIn(w.own)).toEqual([]);
  });

  it('names a page the caller cannot open by its id', async () => {
    if (!dbAvailable) return;
    const priv = await page('Private title', null, { isPrivate: true });

    const response = await copy([priv]);

    expect(response.status).toBe(403);
    const body = JSON.stringify(await response.json());
    expect(body).toContain(priv);
    expect(body).not.toContain('Private title');
  });

  it('answers not found for a page in the trash', async () => {
    if (!dbAvailable) return;
    const trashed = await page('Trashed title', null, { isTrashed: true });

    const response = await copy([trashed]);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Some pages not found' });
  });
});

describe('POST /api/pages/bulk-move to another drive', () => {
  beforeEach(async () => {
    if (dbAvailable) await factories.createPagePermission(w.root, w.member, { canView: true, canEdit: true });
  });

  it.each([
    ['a private child', { isPrivate: true }],
    ['a private child in the trash', { isPrivate: true, isTrashed: true }],
  ])('refuses a page with %s the caller cannot open, and moves nothing', async (_name, over) => {
    if (!dbAvailable) return;
    const open = await page('Open', w.root);
    await page('Child title', open, over);

    const response = await move();

    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain('Child title');
    expect(await titlesIn(w.own)).toEqual([]);
    expect(await titlesIn(w.team)).toEqual(['Child title', 'Open', 'Root']);
  });

  it('moves the whole tree, trash included, when the caller can open every page', async () => {
    if (!dbAvailable) return;
    const open = await page('Open', w.root);
    await page('Trashed', open, { isTrashed: true });

    expect((await move()).status).toBe(200);
    expect(await titlesIn(w.own)).toEqual(['Open', 'Root', 'Trashed']);
  });

  it('holds the move_page tool to the same rule', async () => {
    if (!dbAvailable) return;
    const child = await page('Child title', w.root, { isPrivate: true });
    const toolMove = () => pageWriteTools.move_page.execute!(
      { title: 'Root', pageId: w.root, targetDriveId: w.own, position: 1 },
      { toolCallId: 'call', messages: [], experimental_context: { userId: w.member, accessActor: credentialActor(w.member, null) } as ToolExecutionContext },
    );

    await expect(toolMove()).rejects.toThrow('you need to be able to open every page under it');
    expect(await titlesIn(w.own)).toEqual([]);

    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, child));
    await toolMove();
    expect(await titlesIn(w.own)).toEqual(['Child title', 'Root']);
  });

  it('moves private pages for the drive owner', async () => {
    if (!dbAvailable) return;
    await page('Private', w.root, { isPrivate: true });
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);
    caller.auth = session(w.owner);

    expect((await post(bulkMove, 'bulk-move', { pageIds: [w.root], targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['Private', 'Root']);
  });
});
