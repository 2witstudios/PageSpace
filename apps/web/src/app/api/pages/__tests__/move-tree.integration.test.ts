// @vitest-environment node
/**
 * Moving a page to another drive needs edit on every page below it, trash included — REAL Postgres, the real permission
 * code, the route and the move_page tool.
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

const move = (over: object = {}) => bulkMove(new Request('http://localhost/api/pages/bulk-move', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ pageIds: [w.root], targetDriveId: w.own, targetParentId: null, ...over }),
}));
const canEdit = (pageId: string) => factories.createPagePermission(pageId, w.member, { canView: true, canEdit: true });
const REFUSED = 'Some pages below this one can only be moved by a drive admin';

async function cleanup() {
  if (created.driveIds.length) await db.delete(drives).where(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('move-tree.integration.test.ts', error);
  }
});

beforeEach(async () => {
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
  await canEdit(w.root);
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

describe('moving a page to another drive', () => {
  it.each([
    ['one the caller can only view', {}],
    ['a private one', { isPrivate: true }],
    ['one in the trash', { isTrashed: true }],
    ['a private one in the trash', { isPrivate: true, isTrashed: true }],
  ])('refuses the whole move when a page below is %s', async (_name, over) => {
    if (!dbAvailable) return;
    const editable = await page('Editable', w.root);
    await canEdit(editable);
    await page('Child title', editable, over);

    const response = await move();

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: REFUSED });
    expect(await titlesIn(w.own)).toEqual([]);
    expect(await titlesIn(w.team)).toEqual(['Child title', 'Editable', 'Root']);
  });

  it('moves the whole tree, trash included, when the caller may edit every page', async () => {
    if (!dbAvailable) return;
    const editable = await page('Editable', w.root, { isPrivate: true });
    await canEdit(editable);
    await canEdit(await page('Trashed', editable, { isTrashed: true }));

    expect((await move()).status).toBe(200);
    expect(await titlesIn(w.own)).toEqual(['Editable', 'Root', 'Trashed']);
  });

  it('moves every page for a drive admin', async () => {
    if (!dbAvailable) return;
    const priv = await page('Private', w.root, { isPrivate: true });
    await page('Trashed', priv, { isTrashed: true });
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);
    caller.auth = session(w.owner);

    expect((await move({ targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['Private', 'Root', 'Trashed']);
  });

  it("holds a scoped key to its own role, not its owner's", async () => {
    if (!dbAvailable) return;
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);
    const child = await page('Child', w.root);
    const edit = { canView: true, canEdit: true, canShare: false };
    const [role] = await db.insert(driveRoles).values({ driveId: w.team, name: 'Root only', permissions: { [w.root]: edit } }).returning();
    const [token] = await db.insert(mcpTokens).values({
      userId: w.owner, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true,
    }).returning();
    await db.insert(mcpTokenDrives).values([
      { tokenId: token.id, driveId: w.team, role: 'MEMBER', customRoleId: role.id },
      { tokenId: token.id, driveId: target, role: 'ADMIN' },
    ]);
    caller.auth = {
      tokenType: 'mcp', tokenId: token.id, userId: w.owner, allowedDriveIds: [w.team, target], role: 'user', tokenVersion: 0, adminRoleVersion: 0,
    } satisfies AuthResult;

    expect((await move({ targetDriveId: target })).status).toBe(403);
    expect(await titlesIn(target)).toEqual([]);

    await db.update(driveRoles).set({ permissions: { [w.root]: edit, [child]: edit } }).where(eq(driveRoles.id, role.id));
    expect((await move({ targetDriveId: target })).status).toBe(200);
    expect(await titlesIn(target)).toEqual(['Child', 'Root']);
  });

  it('holds the move_page tool to the same rule', async () => {
    if (!dbAvailable) return;
    const child = await page('Child title', w.root);
    const toolMove = () => pageWriteTools.move_page.execute!(
      { title: 'Root', pageId: w.root, targetDriveId: w.own, position: 1 },
      { toolCallId: 'call', messages: [], experimental_context: { userId: w.member, accessActor: credentialActor(w.member, null) } as ToolExecutionContext },
    );

    await expect(toolMove()).rejects.toThrow(REFUSED);
    expect(await titlesIn(w.own)).toEqual([]);

    await canEdit(child);
    await toolMove();
    expect(await titlesIn(w.own)).toEqual(['Child title', 'Root']);
  });
});
