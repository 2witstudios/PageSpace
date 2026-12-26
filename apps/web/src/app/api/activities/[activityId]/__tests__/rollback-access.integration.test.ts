/**
 * The rollback routes against a real Postgres, with real sessions and the real permission rules: rollback previews
 * check access first. Someone who may not roll a change back gets, byte for byte, the answer an unknown activity id
 * gets; someone who may still previews, forces and applies it.
 */
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, desc, eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, driveRoles, pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { files } from '@pagespace/db/schema/storage';
import { taskItems } from '@pagespace/db/schema/tasks';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import type { AuditEvent, SecurityAuditService } from '@pagespace/lib/audit/security-audit';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';

// Page writes snapshot content to object storage (no credentials here): only the storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false, storedSize: 0, compressionRatio: 1 })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length, compressed: false, storedSize: content.length, compressionRatio: 1 })),
}));

import { updateDriveLastAccessed } from '@pagespace/lib/services/drive-service';
import { POST as handleDrive } from '@/app/api/account/handle-drive/route';
import { POST as rollback } from '../rollback/route';
import { GET as pointPreview, POST as rollbackToPoint } from '../rollback-to-point/route';
import { GET as activityDetail } from '../route';
import { PLACEMENT_REFUSED } from '@/services/api/page-placement';
import { executeAiUndo } from '@/services/api/ai-undo-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

// The audit delivery is lib's BUILT (CommonJS) code: this is the instance it appends to the audit chain through.
const { securityAudit } = createRequire(import.meta.url)('@pagespace/lib/audit/security-audit') as { securityAudit: SecurityAuditService };

type Context = 'page' | 'drive' | 'ai_tool' | 'user_dashboard';
interface Person { id: string; cookie: string; csrf: string }

const seeded: string[] = [];
let owner: Person;
let admin: Person;
let editor: Person;
let viewer: Person;
/** A drive member who can't open the page. */
let member: Person;
let outsider: Person;
let driveId: string;
let pageId: string;

async function person(): Promise<Person> {
  const { id } = await factories.createUser();
  seeded.push(id);
  const token = await sessionService.createSession({ userId: id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  return { id, cookie: `${COOKIE_CONFIG.session.name}=${token}`, csrf: generateCSRFToken(claims!.sessionId) };
}

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length === 0) return;
  // Log rows point at people, drives and pages at once, so they go first
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.ownerId, seeded))));
  await db.delete(organizations).where(inArray(organizations.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  [owner, admin, editor, viewer, member, outsider] = [await person(), await person(), await person(), await person(), await person(), await person()];
  driveId = (await factories.createDrive(owner.id, { name: 'Marker drive' })).id;
  await factories.createDriveMember(driveId, admin.id, { role: 'ADMIN', acceptedAt: new Date() });
  for (const { id } of [editor, viewer, member]) await factories.createDriveMember(driveId, id, { role: 'MEMBER', acceptedAt: new Date() });
  pageId = (await factories.createPage(driveId, { title: 'marker-title', content: 'marker-current', isPrivate: true })).id;
  await factories.createPagePermission(pageId, editor.id, { canEdit: true });
  await factories.createPagePermission(pageId, viewer.id);
});

/** A title change on the page, made by the owner unless told otherwise. */
async function change(overrides: Partial<typeof activityLogs.$inferInsert> = {}): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({
    id,
    userId: owner.id,
    actorEmail: 'marker-actor@example.com',
    actorDisplayName: 'marker-actor',
    operation: 'update',
    resourceType: 'page',
    resourceId: pageId,
    resourceTitle: 'marker-title',
    driveId,
    pageId,
    updatedFields: ['title'],
    previousValues: { title: 'marker-previous' },
    newValues: { title: 'marker-title' },
    ...overrides,
  });
  return id;
}

const params = (activityId: string) => ({ params: Promise.resolve({ activityId }) });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });
const post = (who: Person, body: object) => new Request('http://localhost/api/activities/x', {
  method: 'POST',
  headers: { cookie: who.cookie, 'content-type': 'application/json', 'x-csrf-token': who.csrf, origin: process.env.WEB_APP_URL ?? 'http://localhost' },
  body: JSON.stringify(body),
});
const dryRun = async (who: Person, id: string, context: Context, force = false) =>
  read(await rollback(post(who, { context, dryRun: true, force }), params(id)));
const run = async (who: Person, id: string, context: Context, force = false) =>
  read(await rollback(post(who, { context, force }), params(id)));
const preview = async (who: Person, id: string, context: Context) =>
  read(await pointPreview(new Request(`http://localhost/api/activities/x?context=${context}`, { headers: { cookie: who.cookie } }), params(id)));
const runToPoint = async (who: Person, id: string, context: Context, force = false) =>
  read(await rollbackToPoint(post(who, { context, force }), params(id)));
const detail = async (who: Person, id: string, context: Context) =>
  read(await activityDetail(new Request(`http://localhost/api/activities/x?context=${context}`, { headers: { cookie: who.cookie } }), params(id)));
const titleNow = async () => (await db.select({ title: pages.title }).from(pages).where(eq(pages.id, pageId)))[0].title;

const NOT_FOUND_PREVIEW = {
  action: 'rollback', canExecute: false, reason: 'Activity not found', warnings: [], hasConflict: false, conflictFields: [],
  requiresForce: false, isNoOp: false, currentValues: null, targetValues: null, changes: [], affectedResources: [],
};
const NOT_FOUND_RUN = {
  error: 'Activity not found',
  warnings: [],
  result: { success: false, action: 'rollback', status: 'failed', message: 'Activity not found', warnings: [], changesApplied: [] },
};
const NOT_FOUND_POINT = { error: 'Activity not found or preview failed' };

/** Everyone who may not roll the owner's page change back, in each context they could ask for. */
const refused: [string, () => Person, Context][] = [
  ['an outsider', () => outsider, 'page'],
  ['an outsider', () => outsider, 'drive'],
  ['an outsider', () => outsider, 'user_dashboard'],
  ['an outsider', () => outsider, 'ai_tool'],
  ['a member who cannot view the page', () => member, 'page'],
  ['a member who cannot view the page', () => member, 'drive'],
  ['a member who cannot view the page', () => member, 'user_dashboard'],
  ['a viewer', () => viewer, 'page'],
  ['an editor', () => editor, 'drive'],
  ['an admin', () => admin, 'user_dashboard'],
];

describe('POST /api/activities/[activityId]/rollback — access', () => {
  it.each(refused)('given %s (%#), should answer as for an unknown activity', async (_who, who, context) => {
    const id = await change();
    for (const force of [false, true]) {
      expect(await dryRun(who(), id, context, force)).toEqual({ status: 200, body: { preview: NOT_FOUND_PREVIEW } });
      expect(await run(who(), id, context, force)).toEqual({ status: 400, body: NOT_FOUND_RUN });
    }
    expect(await dryRun(who(), createId(), context)).toEqual({ status: 200, body: { preview: NOT_FOUND_PREVIEW } });
    expect(await run(who(), createId(), context)).toEqual({ status: 400, body: NOT_FOUND_RUN });
    expect(await titleNow()).toBe('marker-title');
  });

  it.each<[string, () => Promise<string>]>([
    ['an operation that cannot be undone', () => change({ operation: 'convert' })],
    ['nothing to restore', () => change({ previousValues: null })],
    ['a page that is gone', () => change({ pageId: null })],
    ['a drive in the trash', async () => {
      await db.update(drives).set({ isTrashed: true }).where(eq(drives.id, driveId));
      return change();
    }],
    ['a newer edit', () => change({ newValues: { title: 'marker-other' } })],
    ['a message', () => change({ operation: 'message_update', resourceType: 'message', resourceId: createId(), previousValues: { content: 'marker-text' } })],
    ['a member change', () => change({ operation: 'member_role_change', resourceType: 'member', resourceId: owner.id, pageId: null })],
    ['a stored snapshot', () => change({ contentSnapshot: 'marker-snapshot' })],
  ])('given an outsider and %s, should answer as for an unknown activity', async (_what, seed) => {
    const id = await seed();
    for (const context of ['page', 'drive', 'user_dashboard', 'ai_tool'] as const) {
      expect(await dryRun(outsider, id, context)).toEqual({ status: 200, body: { preview: NOT_FOUND_PREVIEW } });
      expect(await run(outsider, id, context)).toEqual({ status: 400, body: NOT_FOUND_RUN });
    }
  });

  it.each<[string, string, () => Promise<string>]>([
    ['an operation that cannot be undone', "Cannot rollback 'convert' operations", () => change({ operation: 'convert' })],
    ['nothing to restore', 'No values to restore', () => change({ previousValues: null })],
    ['a drive in the trash', 'Parent drive is in trash. Restore the drive first.', async () => {
      await db.update(drives).set({ isTrashed: true }).where(eq(drives.id, driveId));
      return change();
    }],
  ])('given the owner and %s, should say why and carry nothing else', async (_what, reason, seed) => {
    const id = await seed();
    expect(await dryRun(owner, id, 'user_dashboard')).toEqual({ status: 200, body: { preview: { ...NOT_FOUND_PREVIEW, reason } } });
    expect(await run(owner, id, 'user_dashboard')).toEqual({
      status: 400,
      body: { ...NOT_FOUND_RUN, error: reason, result: { ...NOT_FOUND_RUN.result, message: reason } },
    });
  });

  it.each<[string, () => Person, Context]>([
    ['an editor', () => editor, 'page'],
    ['an admin', () => admin, 'drive'],
    ['the person who made the change', () => owner, 'user_dashboard'],
  ])('given %s, should preview the change and apply it', async (_who, who, context) => {
    const id = await change();
    const previewed = await dryRun(who(), id, context);
    expect(previewed.body.preview).toMatchObject({ canExecute: true, targetValues: { title: 'marker-previous' } });
    expect((await run(who(), id, context)).status).toBe(200);
    expect(await titleNow()).toBe('marker-previous');
  });

  it.each<[string, () => Promise<string>, () => Promise<unknown>]>([
    ['a page change after page access ended', () => change({ userId: editor.id, isAiGenerated: true }),
      () => db.delete(pagePermissions).where(eq(pagePermissions.userId, editor.id))],
    ['a page change after edit became view', () => change({ userId: editor.id, isAiGenerated: true }),
      () => db.update(pagePermissions).set({ canEdit: false }).where(eq(pagePermissions.userId, editor.id))],
    ['a sharing change without share', () => change({ userId: editor.id, isAiGenerated: true, operation: 'permission_grant', resourceType: 'permission', metadata: { targetUserId: viewer.id } }),
      async () => undefined],
    ['a member change without an admin role', () => change({ userId: editor.id, isAiGenerated: true, operation: 'member_add', resourceType: 'member', resourceId: viewer.id, pageId: null, metadata: { targetUserId: viewer.id } }),
      async () => undefined],
  ])('given their own change, %s, should answer as for an unknown activity', async (_what, seed, then) => {
    const id = await seed();
    await then();
    for (const context of ['page', 'user_dashboard', 'ai_tool'] as const) {
      expect(await dryRun(editor, id, context)).toEqual({ status: 200, body: { preview: NOT_FOUND_PREVIEW } });
      expect(await run(editor, id, context, true)).toEqual({ status: 400, body: NOT_FOUND_RUN });
    }
  });

  it('given a page that moved to another drive, should no longer let the old drive roll it back', async () => {
    const id = await change();
    const elsewhere = await factories.createDrive(owner.id);
    await db.update(pages).set({ driveId: elsewhere.id }).where(eq(pages.id, pageId));
    expect(await dryRun(admin, id, 'drive')).toEqual({ status: 200, body: { preview: NOT_FOUND_PREVIEW } });
  });

  it('given a sharing change and share on the page, should let an editor undo it', async () => {
    await db.update(pagePermissions).set({ canShare: true }).where(eq(pagePermissions.userId, editor.id));
    const id = await change({ operation: 'permission_grant', resourceType: 'permission', metadata: { targetUserId: viewer.id } });
    expect((await run(editor, id, 'page')).status).toBe(200);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.userId, viewer.id))).toEqual([]);
  });

  it('given a newer edit, should offer an editor to force it', async () => {
    const id = await change({ newValues: { title: 'marker-other' } });
    const { preview: conflicted } = (await dryRun(editor, id, 'page')).body;
    expect(conflicted).toMatchObject({ canExecute: false, requiresForce: true, conflictFields: ['title'], targetValues: null, currentValues: null });
    expect(conflicted.changes).toHaveLength(1);
    expect((await run(editor, id, 'page', true)).status).toBe(200);
    expect(await titleNow()).toBe('marker-previous');
  });

  it('given a page whose visibility changed again, should ask to force it', async () => {
    const id = await change({ updatedFields: ['isPrivate'], previousValues: { isPrivate: true }, newValues: { isPrivate: false } });
    expect((await dryRun(owner, id, 'page')).body.preview).toMatchObject({ canExecute: false, requiresForce: true, conflictFields: ['isPrivate'] });
  });

  it('given a rollback, should let an editor undo it again', async () => {
    const id = await change();
    await run(editor, id, 'page');
    const undone = await vi.waitFor(async () => {
      const [row] = await db.select().from(activityLogs).where(eq(activityLogs.rollbackFromActivityId, id));
      expect(row).toBeDefined();
      return row;
    });
    expect((await run(editor, undone.id, 'page')).status).toBe(200);
    expect(await titleNow()).toBe('marker-title');
  });
});

describe('/api/activities/[activityId]/rollback-to-point — access', () => {
  it.each(refused.filter(([, , context]) => context !== 'ai_tool'))('given %s (%#), should answer as for an unknown activity', async (_who, who, context) => {
    const id = await change();
    await change();
    for (const target of [id, createId()]) {
      expect(await preview(who(), target, context)).toEqual({ status: 404, body: NOT_FOUND_POINT });
      expect(await runToPoint(who(), target, context, true)).toEqual({ status: 404, body: NOT_FOUND_POINT });
    }
    expect(await titleNow()).toBe('marker-title');
  });

  it('given an activity outside the asked context, should answer as for an unknown activity', async () => {
    const id = await change({ pageId: null, driveId: null });
    for (const context of ['page', 'drive'] as const) {
      expect(await preview(owner, id, context)).toEqual({ status: 404, body: NOT_FOUND_POINT });
    }
  });

  it('given an editor, should list the changes to that page only and apply them', async () => {
    const first = await change({ timestamp: new Date(Date.now() - 2000), previousValues: { title: 'marker-first' }, newValues: { title: 'marker-previous' } });
    const second = await change({ timestamp: new Date(Date.now() - 1000) });
    const other = await factories.createPage(driveId, { title: 'marker-elsewhere', isPrivate: true });
    await change({ pageId: other.id, resourceId: other.id, resourceTitle: 'marker-elsewhere' });
    const { status, body } = await preview(editor, first, 'page');
    expect(status).toBe(200);
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([second, first]);
    expect(JSON.stringify(body)).not.toContain('marker-elsewhere');
    expect((await runToPoint(editor, first, 'page')).body).toMatchObject({ success: true, activitiesRolledBack: 2 });
    expect(await titleNow()).toBe('marker-first');
  });

  it('given an admin, should list the changes in that drive only', async () => {
    const id = await change();
    const elsewhere = await factories.createDrive(owner.id);
    await change({ driveId: elsewhere.id, pageId: null, resourceTitle: 'marker-elsewhere' });
    const { body } = await preview(admin, id, 'drive');
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([id]);
  });

  it('given their own dashboard, should list only their own changes that can be rolled back', async () => {
    const id = await change({ userId: editor.id });
    await change();
    await change({ userId: editor.id, operation: 'login', resourceType: 'user', resourceId: editor.id, pageId: null, driveId: null });
    const { body } = await preview(editor, id, 'user_dashboard');
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([id]);
  });

  it("given changes to other people's private chat messages on the page, should tell only how many", async () => {
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: owner.id, type: 'page', contextId: pageId, isShared: false });
    const first = await change({ timestamp: new Date(Date.now() - 2000) });
    const messageIds = [createId(), createId()];
    for (const id of messageIds) {
      await db.insert(messages).values({ id, conversationId, userId: owner.id, role: 'user', content: 'marker-chat' });
      await change({ resourceType: 'message', resourceId: id, resourceTitle: null, operation: 'message_delete', updatedFields: null, previousValues: null, newValues: null, metadata: { conversationType: 'ai_chat' } });
    }
    const { body } = await preview(editor, first, 'page');
    expect(body).toMatchObject({ refusedCount: 2, warnings: ['There are 2 changes you cannot undo'] });
    for (const text of [...messageIds, 'message', 'marker-chat']) expect(JSON.stringify(body)).not.toContain(text);
  });

  it('given a change they no longer have access to, should count it and stop the whole rollback', async () => {
    const own = await factories.createPage(driveId, { title: 'marker-title', isPrivate: true });
    await factories.createPagePermission(own.id, editor.id, { canEdit: true });
    const first = await change({ userId: editor.id, timestamp: new Date(Date.now() - 2000) });
    const second = await change({ userId: editor.id, pageId: own.id, resourceId: own.id });
    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, own.id));
    const { body } = await preview(editor, first, 'user_dashboard');
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([first]);
    expect(body).toMatchObject({ refusedCount: 1, warnings: ['There is 1 change you cannot undo'] });
    for (const id of [second, own.id]) expect(JSON.stringify(body)).not.toContain(id);
    const refusal = await runToPoint(editor, first, 'user_dashboard', true);
    expect(refusal).toMatchObject({ status: 400, body: { error: 'There is 1 change you cannot undo' } });
    expect(await titleNow()).toBe('marker-title');
  });

  it("given someone else's AI change on the page, should count it and stop the whole rollback", async () => {
    const id = await change({ isAiGenerated: true });
    const { body } = await preview(editor, id, 'page');
    expect(body).toMatchObject({ activitiesAffected: [], refusedCount: 1 });
    expect((await runToPoint(editor, id, 'page')).status).toBe(400);
    expect(await titleNow()).toBe('marker-title');
  });

  it('given access that ended, should answer as for an unknown activity', async () => {
    const id = await change();
    expect((await preview(admin, id, 'drive')).status).toBe(200);
    await db.delete(driveMembers).where(eq(driveMembers.userId, admin.id));
    expect(await preview(admin, id, 'drive')).toEqual({ status: 404, body: NOT_FOUND_POINT });
  });
});

describe('GET /api/activities/[activityId] — rollback preview', () => {
  it('given a viewer who cannot roll back, should say so and carry nothing else', async () => {
    const id = await change();
    const response = await detail(viewer, id, 'page');
    expect(response.status).toBe(200);
    expect(response.body.preview).toEqual({ ...NOT_FOUND_PREVIEW, reason: 'You cannot undo this change' });
  });
});

type Row = Partial<typeof activityLogs.$inferInsert>;

/** A change and, as a second row, the undo of the opposite change: both write `previousValues` back. */
const undoAndRedo = (operation: string, redone: string, row: Row): [string, Row][] => [
  ['undo', { ...row, operation }],
  ['redo', { ...row, operation: 'rollback', rollbackSourceOperation: redone }],
];

/** Preview and run, forced or not, answer as for an unknown activity. */
async function expectRefused(who: Person, id: string, context: Context) {
  for (const force of [false, true]) {
    expect(await dryRun(who, id, context, force)).toEqual(await dryRun(who, createId(), context, force));
    expect(await run(who, id, context, force)).toEqual(await run(who, createId(), context, force));
  }
}
async function expectApplied(who: Person, id: string, context: Context, force = false) {
  const { status, body } = await run(who, id, context, force);
  expect(body).toMatchObject({ success: true });
  expect(status).toBe(200);
}
const pageNow = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];
const driveNow = async () => (await db.select().from(drives).where(eq(drives.id, driveId)))[0];

describe('a rollback needs the access its change needs', () => {
  describe.each(undoAndRedo('update', 'update', { updatedFields: ['isPrivate'], previousValues: { isPrivate: false }, newValues: { isPrivate: true } }))('page visibility, %s', (_kind, row) => {
    it('should need share on the page', async () => {
      const id = await change(row);
      await expectRefused(editor, id, 'page');
      expect((await pageNow(pageId)).isPrivate).toBe(true);
      await db.update(pagePermissions).set({ canShare: true }).where(eq(pagePermissions.userId, editor.id));
      await expectApplied(editor, id, 'page');
      expect((await pageNow(pageId)).isPrivate).toBe(false);
    });
  });

  describe.each(undoAndRedo('agent_config_update', 'agent_config_update', {
    resourceType: 'agent', updatedFields: ['userScopedAccess'], previousValues: { userScopedAccess: true }, newValues: { userScopedAccess: false },
  }))('agent reach, %s', (_kind, row) => {
    it('should need the owner of the drive', async () => {
      const agent = await factories.createPage(driveId, { type: 'AI_CHAT' });
      await factories.createPagePermission(agent.id, editor.id, { canEdit: true, canShare: true, canDelete: true });
      const id = await change({ ...row, pageId: agent.id, resourceId: agent.id });
      await expectRefused(editor, id, 'page');
      await expectRefused(admin, id, 'drive');
      expect((await pageNow(agent.id)).userScopedAccess).toBe(false);
      await expectApplied(owner, id, 'page');
      expect((await pageNow(agent.id)).userScopedAccess).toBe(true);
    });

    it('should leave other settings to an editor', async () => {
      const agent = await factories.createPage(driveId, { type: 'AI_CHAT', systemPrompt: 'after' });
      await factories.createPagePermission(agent.id, editor.id, { canEdit: true });
      const id = await change({
        ...row, pageId: agent.id, resourceId: agent.id, updatedFields: ['systemPrompt'],
        previousValues: { systemPrompt: 'before', userScopedAccess: false }, newValues: { systemPrompt: 'after', userScopedAccess: false },
      });
      await expectApplied(editor, id, 'page');
      expect((await pageNow(agent.id)).systemPrompt).toBe('before');
    });
  });

  describe.each<[string, Row]>([
    ['undo of a create', { operation: 'create', previousValues: null, newValues: null, updatedFields: null }],
    ['redo of a trash', { operation: 'rollback', rollbackSourceOperation: 'trash', updatedFields: ['isTrashed'], previousValues: { isTrashed: true }, newValues: { isTrashed: false } }],
  ])('page trash, %s', (_kind, row) => {
    it('should need delete on a page someone else created', async () => {
      // Every member may post in an open channel, which takes edit on it
      const channel = await factories.createPage(driveId, { type: 'CHANNEL' });
      const id = await change({ ...row, pageId: channel.id, resourceId: channel.id });
      await expectRefused(member, id, 'page');
      expect((await pageNow(channel.id)).isTrashed).toBe(false);
      await expectApplied(admin, id, 'page');
      expect((await pageNow(channel.id)).isTrashed).toBe(true);
    });
  });

  it.each(undoAndRedo('trash', 'create', { updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true } }))(
    '%s should need delete to take a page out of the trash',
    async (_kind, row) => {
      await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, pageId));
      const id = await change(row);
      await expectRefused(editor, id, 'page');
      expect((await pageNow(pageId)).isTrashed).toBe(true);
      await db.update(pagePermissions).set({ canDelete: true }).where(eq(pagePermissions.userId, editor.id));
      await expectApplied(editor, id, 'page');
      expect((await pageNow(pageId)).isTrashed).toBe(false);
    },
  );

  describe.each(undoAndRedo('trash', 'create', { resourceType: 'drive', pageId: null, updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true } }))('drive restore, %s', (_kind, row) => {
    it('should need the authority a restore needs', async () => {
      await db.update(drives).set({ isTrashed: true, trashedAt: new Date() }).where(eq(drives.id, driveId));
      const id = await change({ ...row, resourceId: driveId });
      const own = await change({ ...row, resourceId: driveId, userId: admin.id });
      await expectRefused(admin, id, 'drive');
      await expectRefused(admin, own, 'user_dashboard');
      expect((await driveNow()).isTrashed).toBe(true);
      await expectApplied(owner, id, 'drive');
      expect((await driveNow()).isTrashed).toBe(false);
    });
  });

  describe.each(undoAndRedo('ownership_transfer', 'ownership_transfer', { resourceType: 'drive', pageId: null, updatedFields: ['ownerId'] }))('drive ownership, %s', (_kind, row) => {
    it('should need the present owner, in every context', async () => {
      // The admin owned the drive before and handed it over
      const id = await change({ ...row, resourceId: driveId, userId: admin.id, isAiGenerated: true, previousValues: { ownerId: admin.id }, newValues: { ownerId: owner.id } });
      for (const context of ['drive', 'user_dashboard', 'ai_tool'] as const) await expectRefused(admin, id, context);
      expect((await driveNow()).ownerId).toBe(owner.id);
      await expectApplied(owner, id, 'drive');
      expect((await driveNow()).ownerId).toBe(admin.id);
    });
  });
});

describe('a rollback of a message', () => {
  async function chatMessage(options: { isShared?: boolean; isActive?: boolean; global?: boolean } = {}) {
    const conversationId = createId();
    const messageId = createId();
    await db.insert(conversations).values({
      id: conversationId, userId: owner.id, type: options.global ? 'global' : 'page', contextId: options.global ? null : pageId, isShared: options.isShared ?? false, isActive: options.isActive ?? true,
    });
    await db.insert(messages).values({ id: messageId, conversationId, userId: owner.id, role: 'user', content: 'marker-now' });
    return messageId;
  }
  const contentNow = async (id: string) => (await db.select({ content: messages.content }).from(messages).where(eq(messages.id, id)))[0].content;
  const edits = (messageId: string, conversationType: string, overrides: Row = {}) => undoAndRedo('message_update', 'message_update', {
    resourceType: 'message', resourceId: messageId, resourceTitle: null, updatedFields: null,
    previousValues: { content: 'marker-before' }, newValues: { content: 'marker-now' }, metadata: { conversationType }, ...overrides,
  });

  it('should need access to the conversation of an AI chat message', async () => {
    const messageId = await chatMessage();
    for (const [, row] of edits(messageId, 'ai_chat')) {
      const id = await change(row);
      await expectRefused(editor, id, 'page');
      await expectRefused(admin, id, 'drive');
      expect(await contentNow(messageId)).toBe('marker-now');
      await expectApplied(owner, id, 'page');
      expect(await contentNow(messageId)).toBe('marker-before');
      await db.update(messages).set({ content: 'marker-now' }).where(eq(messages.id, messageId));
    }
  });

  it('should be open to an editor of the page once the conversation is shared, and not to a viewer', async () => {
    const messageId = await chatMessage({ isShared: true });
    const id = await change(edits(messageId, 'ai_chat')[0][1]);
    await expectRefused(viewer, id, 'page');
    await expectApplied(editor, id, 'page');
    expect(await contentNow(messageId)).toBe('marker-before');
  });

  it('should be open only to the owner of a shared conversation that was deleted', async () => {
    const messageId = await chatMessage({ isShared: true, isActive: false });
    for (const [, row] of edits(messageId, 'ai_chat')) {
      const id = await change(row);
      await expectRefused(editor, id, 'page');
      await expectRefused(admin, id, 'drive');
      const own = await change({ ...row, userId: editor.id });
      await expectRefused(editor, own, 'user_dashboard');
      expect(await contentNow(messageId)).toBe('marker-now');
      expect((await dryRun(owner, id, 'page')).body.preview).toMatchObject({ canExecute: true });
      await expectApplied(owner, id, 'page');
      expect(await contentNow(messageId)).toBe('marker-before');
      await db.update(messages).set({ content: 'marker-now' }).where(eq(messages.id, messageId));
    }
  });

  it('should stop a rollback to a point for an editor when its shared conversation was deleted, and not for the owner', async () => {
    const messageId = await chatMessage({ isShared: true, isActive: false });
    const first = await change({ timestamp: new Date(Date.now() - 2000) });
    const edit = await change(edits(messageId, 'ai_chat')[0][1]);
    const { body } = await preview(editor, first, 'page');
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([first]);
    expect(body).toMatchObject({ refusedCount: 1, warnings: ['There is 1 change you cannot undo'] });
    for (const text of [edit, messageId, 'marker-before', 'marker-now']) expect(JSON.stringify(body)).not.toContain(text);
    expect(await runToPoint(editor, first, 'page', true)).toMatchObject({ status: 400, body: { error: 'There is 1 change you cannot undo' } });
    expect([await titleNow(), await contentNow(messageId)]).toEqual(['marker-title', 'marker-now']);

    expect((await preview(owner, first, 'page')).body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([edit, first]);
    expect((await runToPoint(owner, first, 'page')).body).toMatchObject({ success: true, activitiesRolledBack: 2 });
    expect([await titleNow(), await contentNow(messageId)]).toEqual(['marker-previous', 'marker-before']);
  });

  it('should be refused once the message is gone', async () => {
    await expectRefused(owner, await change(edits(createId(), 'ai_chat')[0][1]), 'page');
  });

  it('should let the owner of a global assistant chat undo an edit', async () => {
    const messageId = await chatMessage({ global: true });
    await expectApplied(owner, await change(edits(messageId, 'global', { pageId: null, driveId: null })[0][1]), 'user_dashboard');
    expect(await contentNow(messageId)).toBe('marker-before');
  });

  it('should need the author of a channel message', async () => {
    const channel = await factories.createPage(driveId, { type: 'CHANNEL' });
    const resourceId = createId();
    await db.insert(channelMessages).values({ id: resourceId, content: 'marker-text', pageId: channel.id, userId: editor.id, isActive: false });
    const activeNow = async () => (await db.select({ isActive: channelMessages.isActive }).from(channelMessages).where(eq(channelMessages.id, resourceId)))[0].isActive;
    for (const [, row] of undoAndRedo('message_delete', 'create', {
      resourceType: 'message', resourceId, resourceTitle: null, pageId: channel.id, updatedFields: null, previousValues: null, newValues: null, metadata: { conversationType: 'channel' },
    })) {
      const id = await change({ ...row, previousValues: row.operation === 'rollback' ? { isActive: true } : null });
      await expectRefused(member, id, 'page');
      await expectRefused(admin, id, 'drive');
      for (const [who, context] of [[member, 'page'], [admin, 'drive']] as const) {
        const { body } = await detail(who, id, context);
        expect(body.preview).toEqual({ ...NOT_FOUND_PREVIEW, reason: 'You cannot undo this change' });
        expect(JSON.stringify(body)).not.toContain('marker-text');
      }
      expect(await activeNow()).toBe(false);
      await expectApplied(editor, id, 'page');
      expect(await activeNow()).toBe(true);
      await db.update(channelMessages).set({ isActive: false }).where(eq(channelMessages.id, resourceId));
    }
  });
});

describe('undoing your own new page', () => {
  /** A page at the top of the drive, made by a plain member, who can view but not edit it. */
  async function ownPage(overrides: Row = {}) {
    const page = await factories.createPage(driveId, { title: 'Mine' });
    const id = await change({
      operation: 'create', userId: member.id, pageId: page.id, resourceId: page.id, isAiGenerated: true, previousValues: null, newValues: null, updatedFields: null, ...overrides,
    });
    return { page, id };
  }

  it.each(['ai_tool', 'user_dashboard'] as const)('should work for a plain member in the %s context, and so should redoing it', async (context) => {
    const { page, id } = await ownPage();
    await expectApplied(member, id, context);
    expect((await pageNow(page.id)).isTrashed).toBe(true);
    const [undo] = await db.select({ id: activityLogs.id }).from(activityLogs)
      .where(and(eq(activityLogs.pageId, page.id), eq(activityLogs.operation, 'rollback'))).orderBy(desc(activityLogs.timestamp)).limit(1);
    await expectApplied(member, undo.id, 'user_dashboard');
    expect((await pageNow(page.id)).isTrashed).toBe(false);
  });

  it('should work as part of a full AI undo', async () => {
    const conversationId = createId();
    const messageId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: member.id, type: 'page', contextId: pageId });
    await db.insert(messages).values({ id: messageId, conversationId, userId: member.id, role: 'user', content: 'Make a page', createdAt: new Date(Date.now() - 5000) });
    const { page } = await ownPage({ aiConversationId: conversationId });
    const result = await executeAiUndo(messageId, credentialActor(member.id, null), 'messages_and_changes');
    expect(result).toMatchObject({ success: true, activitiesRolledBack: 1 });
    expect((await pageNow(page.id)).isTrashed).toBe(true);
  });

  it('should be refused after leaving the drive, or once the page is private', async () => {
    const { page, id } = await ownPage();
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, page.id));
    for (const context of ['ai_tool', 'user_dashboard'] as const) await expectRefused(member, id, context);
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, page.id));
    await db.delete(driveMembers).where(eq(driveMembers.userId, member.id));
    for (const context of ['ai_tool', 'user_dashboard'] as const) await expectRefused(member, id, context);
    expect((await pageNow(page.id)).isTrashed).toBe(false);
  });

  it('should not extend to a page someone else created', async () => {
    const { id } = await ownPage({ userId: owner.id });
    const undoOfIt = await change({ operation: 'rollback', rollbackSourceOperation: 'create', userId: member.id, pageId, resourceId: pageId, previousValues: { isTrashed: true } });
    await expectRefused(member, id, 'user_dashboard');
    await expectRefused(member, undoOfIt, 'user_dashboard');
  });
});

describe('access that has ended', () => {
  it('should stop a former admin undoing their own role and member changes', async () => {
    const [role] = await db.insert(driveRoles).values({ driveId, name: 'After', permissions: {}, updatedAt: new Date() }).returning();
    const roleChange = await change({ userId: admin.id, resourceType: 'role', resourceId: role.id, pageId: null, updatedFields: ['name'], previousValues: { name: 'Before' }, newValues: { name: 'After' } });
    const memberChange = await change({
      userId: admin.id, operation: 'member_role_change', resourceType: 'member', resourceId: member.id, pageId: null, updatedFields: ['role'],
      previousValues: { role: 'ADMIN' }, newValues: { role: 'MEMBER' }, metadata: { targetUserId: member.id },
    });
    await db.update(driveMembers).set({ role: 'MEMBER' }).where(eq(driveMembers.userId, admin.id));
    for (const id of [roleChange, memberChange]) await expectRefused(admin, id, 'user_dashboard');
    await db.update(driveMembers).set({ role: 'ADMIN' }).where(eq(driveMembers.userId, admin.id));
    for (const id of [roleChange, memberChange]) await expectApplied(admin, id, 'user_dashboard');
  });

  it('should be noticed when it ends while the rollback is running', async () => {
    const id = await change({ userId: editor.id });
    let running: ReturnType<typeof run> | undefined;
    await db.transaction(async (tx) => {
      await tx.delete(pagePermissions).where(eq(pagePermissions.userId, editor.id));
      running = run(editor, id, 'page');
      // The rollback passed its first check and now waits for this transaction
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%page_permissions%'`);
        expect(rows).toHaveLength(1);
      }, { timeout: 5000 });
    });
    expect(await running).toEqual(await run(editor, createId(), 'page'));
    expect(await titleNow()).toBe('marker-title');
  });
});

describe('undo and redo keep the rules of the direct routes', () => {
  /** Refused with the rule's own message, forced or not, in the preview and in the run, and without any value. */
  async function expectBlocked(who: Person, id: string, context: Context, reason: string) {
    for (const force of [false, true]) {
      expect((await dryRun(who, id, context, force)).body).toEqual({ preview: { ...NOT_FOUND_PREVIEW, reason } });
      const { status, body } = await run(who, id, context, force);
      expect(status).toBe(400);
      expect(body).toEqual({ ...NOT_FOUND_RUN, error: reason, result: { ...NOT_FOUND_RUN.result, message: reason } });
    }
  }
  const memberRow = async (userId: string) => (await db.select().from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId))))[0];
  const memberChange = (target: Person): Row => ({ resourceType: 'member', resourceId: target.id, pageId: null, updatedFields: ['role'], metadata: { targetUserId: target.id } });

  it.each(undoAndRedo('member_role_change', 'member_role_change', {}))("%s should leave the drive owner's membership alone", async (_kind, row) => {
    await factories.createDriveMember(driveId, owner.id, { role: 'ADMIN', acceptedAt: new Date() });
    const demote = await change({ ...memberChange(owner), ...row, previousValues: { role: 'MEMBER' }, newValues: { role: 'ADMIN' } });
    const remove = await change({ ...memberChange(owner), operation: 'member_add', previousValues: null, newValues: { role: 'ADMIN' } });
    for (const id of [demote, remove]) await expectBlocked(admin, id, 'drive', "The drive owner's membership cannot be changed.");
    expect((await memberRow(owner.id)).role).toBe('ADMIN');
  });

  it.each(undoAndRedo('member_role_change', 'member_role_change', {}))('%s should not give the owner role back', async (_kind, row) => {
    const id = await change({ ...memberChange(member), ...row, previousValues: { role: 'OWNER' }, newValues: { role: 'MEMBER' } });
    await expectBlocked(owner, id, 'drive', 'The owner role cannot be given back by undoing a change. Transfer the drive instead.');
    expect((await memberRow(member.id)).role).toBe('MEMBER');
  });

  it.each(undoAndRedo('permission_update', 'permission_update', { resourceType: 'permission', updatedFields: ['canDelete'], previousValues: { canDelete: true }, newValues: { canDelete: false } }))(
    "%s should not change the person's own permissions",
    async (_kind, row) => {
      await db.update(pagePermissions).set({ canShare: true }).where(eq(pagePermissions.userId, editor.id));
      const mine = await change({ ...row, metadata: { targetUserId: editor.id } });
      const theirs = await change({ ...row, metadata: { targetUserId: viewer.id } });
      await expectBlocked(editor, mine, 'page', 'Cannot modify your own permissions');
      await expectApplied(editor, theirs, 'page');
      const granted = await db.select({ userId: pagePermissions.userId }).from(pagePermissions).where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.canDelete, true)));
      expect(granted).toEqual([{ userId: viewer.id }]);
    },
  );

  it('should keep a memory page where it is', async () => {
    const folder = await factories.createPage(driveId, { type: 'FOLDER' });
    await db.insert(userPersonalization).values({ userId: owner.id, rulesPageId: pageId });
    const trash = await change({ operation: 'create', previousValues: null, newValues: null, updatedFields: null });
    await expectBlocked(owner, trash, 'page', (await import('@pagespace/lib/memory/memory-pages')).MEMORY_PAGE_DELETE_ERROR);
    for (const [, row] of undoAndRedo('move', 'move', { updatedFields: ['parentId'], previousValues: { parentId: folder.id }, newValues: { parentId: null } })) {
      await expectBlocked(owner, await change(row), 'page', (await import('@pagespace/lib/memory/memory-pages')).MEMORY_PAGE_MOVE_ERROR);
    }
    expect(await pageNow(pageId)).toMatchObject({ isTrashed: false, parentId: null });
    await expectApplied(owner, await change(), 'page');
  });

  it('should keep the rules of a Home drive', async () => {
    await db.update(drives).set({ kind: 'HOME', name: 'Home', drivePrompt: 'after' }).where(eq(drives.id, driveId));
    const drive: Row = { resourceType: 'drive', resourceId: driveId, pageId: null };
    for (const [, row] of undoAndRedo('update', 'update', { ...drive, updatedFields: ['name'], previousValues: { name: 'Before' }, newValues: { name: 'Home' } })) {
      await expectBlocked(owner, await change(row), 'drive', 'Your Home drive cannot be renamed.');
    }
    await expectBlocked(owner, await change({ ...drive, operation: 'create', previousValues: null, newValues: null, updatedFields: null }), 'drive', 'Your Home drive cannot be moved to trash or deleted.');
    const share = await change({ operation: 'permission_revoke', resourceType: 'permission', updatedFields: null, previousValues: { canView: true }, metadata: { targetUserId: outsider.id } });
    const invite = await change({ ...memberChange(outsider), operation: 'member_remove', previousValues: { role: 'MEMBER' }, newValues: null });
    for (const id of [share, invite]) await expectBlocked(owner, id, 'drive', 'Your Home drive is private and cannot be shared.');
    expect(await driveNow()).toMatchObject({ name: 'Home', isTrashed: false });
    await expectApplied(owner, await change({ ...drive, updatedFields: ['drivePrompt'], previousValues: { drivePrompt: 'before' }, newValues: { drivePrompt: 'after' } }), 'drive');
    expect((await driveNow()).drivePrompt).toBe('before');
  });

  describe('handing a drive back', () => {
    const transfer = (from: Person, to: Person): Row => ({ operation: 'ownership_transfer', resourceType: 'drive', resourceId: driveId, pageId: null, updatedFields: ['ownerId'], previousValues: { ownerId: from.id }, newValues: { ownerId: to.id } });
    const usedBytes = async (who: Person) => Math.round((await db.select({ used: users.storageUsedBytes }).from(users).where(eq(users.id, who.id)))[0].used ?? 0);

    it('should go only to an admin of a personal drive', async () => {
      const id = await change(transfer(member, owner));
      await expectBlocked(owner, id, 'drive', 'The person this drive would go back to must be an admin of it. Add them as an admin first.');
      await db.update(driveMembers).set({ role: 'ADMIN', acceptedAt: null }).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, member.id)));
      await expectBlocked(owner, id, 'drive', 'The person this drive would go back to must be an admin of it. Add them as an admin first.');
      expect((await driveNow()).ownerId).toBe(owner.id);
    });

    it("should move a personal drive's stored bytes with its owner", async () => {
      await db.insert(files).values({ id: createId(), driveId, createdBy: editor.id, sizeBytes: 5000, storagePath: createId() });
      await db.update(users).set({ storageUsedBytes: 5000 }).where(eq(users.id, owner.id));
      await expectApplied(owner, await change(transfer(admin, owner)), 'drive');
      expect((await driveNow()).ownerId).toBe(admin.id);
      expect([await usedBytes(owner), await usedBytes(admin)]).toEqual([0, 5000]);
    });

    /** The owner has opened the drive, which gives them a member row as its owner, and hands it to the admin. */
    async function handOver(): Promise<string> {
      await db.insert(files).values({ id: createId(), driveId, createdBy: editor.id, sizeBytes: 5000, storagePath: createId() });
      await db.update(users).set({ storageUsedBytes: 5000 }).where(eq(users.id, owner.id));
      await updateDriveLastAccessed(owner.id, driveId);
      expect((await handleDrive(post(owner, { driveId, action: 'transfer', newOwnerId: admin.id }))).status).toBe(200);
      expect((await driveNow()).ownerId).toBe(admin.id);
      return vi.waitFor(async () => {
        const [logged] = await db.select({ id: activityLogs.id }).from(activityLogs).where(and(eq(activityLogs.driveId, driveId), eq(activityLogs.operation, 'ownership_transfer')));
        expect(logged).toBeDefined();
        return logged.id;
      }, { timeout: 5000 });
    }

    it('should go to the former owner, who is still on the drive, and be redone', async () => {
      const id = await handOver();
      await expectApplied(admin, id, 'drive');
      expect((await driveNow()).ownerId).toBe(owner.id);
      expect([await usedBytes(owner), await usedBytes(admin)]).toEqual([5000, 0]);

      const [undone] = await db.select({ id: activityLogs.id }).from(activityLogs).where(eq(activityLogs.rollbackFromActivityId, id));
      await expectApplied(owner, undone.id, 'drive');
      expect((await driveNow()).ownerId).toBe(admin.id);
      expect([await usedBytes(owner), await usedBytes(admin)]).toEqual([0, 5000]);
    });

    it('should not go to a former owner who was removed from the drive', async () => {
      const id = await handOver();
      await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, owner.id)));
      await expectBlocked(admin, id, 'drive', 'The person this drive would go back to must be an admin of it. Add them as an admin first.');
      expect((await driveNow()).ownerId).toBe(admin.id);
    });

    it('should count what the later steps of the same rollback put back first', async () => {
      // The admin has handed the drive to the owner, who has removed them since
      const id = await change({ ...transfer(admin, owner), timestamp: new Date(Date.now() - 5000) });
      await change({ ...memberChange(admin), operation: 'member_remove', previousValues: { role: 'ADMIN' }, newValues: null, timestamp: new Date(Date.now() - 2000) });
      await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, admin.id)));
      expect((await runToPoint(owner, id, 'drive')).body).toMatchObject({ success: true });
      expect((await driveNow()).ownerId).toBe(admin.id);
    });

    it("should follow the rules of an organization's lead change", async () => {
      const orgId = createId();
      await db.insert(organizations).values({ id: orgId, name: 'Marker org', slug: `mo-${createId()}`, ownerId: admin.id });
      await db.insert(orgMembers).values([{ orgId, userId: admin.id, role: 'OWNER' }, { orgId, userId: owner.id, role: 'MEMBER' }, { orgId, userId: editor.id, role: 'MEMBER' }]);
      await factories.createOrgSubscription(orgId, { status: 'active' });
      await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, driveId));
      await factories.createDriveMember(driveId, owner.id, { role: 'OWNER', acceptedAt: new Date() });
      await db.insert(files).values({ id: createId(), driveId, createdBy: editor.id, sizeBytes: 5000, storagePath: createId() });

      await expectBlocked(owner, await change(transfer(outsider, owner)), 'drive', 'This drive belongs to an organization, and the person it would hand back to is no longer a member of it, so they cannot lead it again.');
      await expectRefused(editor, await change(transfer(editor, owner)), 'drive');

      const logged = async () => (await db.select({ id: activityLogs.id }).from(activityLogs).where(eq(activityLogs.driveId, driveId))).length;
      const id = await change(transfer(editor, owner));
      const before = await logged();
      const appended: AuditEvent[] = [];
      const chain = vi.spyOn(securityAudit, 'logEvent').mockImplementation(async (event) => { appended.push(event); });
      try {
        await expectApplied(owner, id, 'drive');
        // The organization's audit event is handed to the audit chain once the undo has committed
        await vi.waitFor(() => {
          const events = appended.filter((event) => event.eventType === 'org.drive.lead_changed' && event.resourceId === driveId);
          expect(events.map(({ userId }) => userId)).toEqual([owner.id]);
        }, { timeout: 5000 });
      } finally {
        chain.mockRestore();
      }
      expect((await driveNow()).ownerId).toBe(editor.id);
      // The former lead stays as the organization's member, not through a leftover owner row; no bytes move between people
      expect(await memberRow(owner.id)).toMatchObject({ role: 'MEMBER', source: 'org' });
      expect([await usedBytes(owner), await usedBytes(editor)]).toEqual([0, 0]);
      expect(await logged()).toBe(before + 1);
    });

    it('should leave a drive in the trash with its lead', async () => {
      const orgId = createId();
      await db.insert(organizations).values({ id: orgId, name: 'Marker org', slug: `mo-${createId()}`, ownerId: owner.id });
      await db.insert(orgMembers).values([{ orgId, userId: owner.id, role: 'OWNER' }, { orgId, userId: admin.id, role: 'MEMBER' }]);
      await factories.createOrgSubscription(orgId, { status: 'active' });
      await db.update(drives).set({ orgId, orgVisibility: 'OPEN', isTrashed: true }).where(eq(drives.id, driveId));
      await expectBlocked(owner, await change(transfer(admin, owner)), 'drive', 'Restore this drive from trash before changing its lead.');
    });
  });

  it('should set only the drive settings that are known to be undoable', async () => {
    const id = await change({ resourceType: 'drive', resourceId: driveId, pageId: null, updatedFields: ['orgVisibility'], previousValues: { orgVisibility: 'PRIVATE' }, newValues: { orgVisibility: 'OPEN' } });
    const { orgVisibility } = await driveNow();
    await expectBlocked(owner, id, 'drive', 'This drive setting cannot be changed by undoing.');
    expect((await driveNow()).orgVisibility).toBe(orgVisibility);
  });

  it("should keep to the AI models the drive's organization allows", async () => {
    const orgId = createId();
    await db.insert(organizations).values({ id: orgId, name: 'Marker org', slug: `mo-${createId()}`, ownerId: owner.id, policies: { modelAllowlist: ['model-allowed'] } });
    await db.insert(orgMembers).values({ orgId, userId: owner.id, role: 'OWNER' });
    await factories.createOrgSubscription(orgId, { status: 'active' });
    const orgDrive = await factories.createDrive(owner.id, { orgId, orgVisibility: 'RESTRICTED' });
    const agent = await factories.createPage(orgDrive.id, { type: 'AI_CHAT', aiProvider: 'vendor', aiModel: 'model-now', systemPrompt: 'after' });
    const config: Row = { driveId: orgDrive.id, pageId: agent.id, resourceId: agent.id, resourceType: 'agent', newValues: null };
    for (const [, row] of undoAndRedo('agent_config_update', 'agent_config_update', { ...config, updatedFields: ['aiModel'], previousValues: { aiModel: 'model-refused' } })) {
      await expectBlocked(owner, await change(row), 'page', "This organization doesn't allow that AI model. Choose one of the models it allows.");
    }
    // A model the undo leaves as it is does not stand in its way
    await expectApplied(owner, await change({ ...config, operation: 'agent_config_update', updatedFields: ['systemPrompt'], previousValues: { systemPrompt: 'before', aiModel: 'model-now' } }), 'page');
    await expectApplied(owner, await change({ ...config, operation: 'agent_config_update', updatedFields: ['aiModel'], previousValues: { aiModel: 'model-allowed' } }), 'page');
    expect(await pageNow(agent.id)).toMatchObject({ aiModel: 'model-allowed', systemPrompt: 'before' });
  });

  it('should not carry a page to another drive', async () => {
    const before = await factories.createDrive(owner.id);
    const folder = await factories.createPage(before.id, { type: 'FOLDER' });
    for (const [, row] of undoAndRedo('move', 'move', { updatedFields: ['driveId', 'parentId'], previousValues: { driveId: before.id, parentId: null }, newValues: { driveId, parentId: null } })) {
      const id = await change(row);
      for (const who of [editor, owner]) await expectBlocked(who, id, 'page', 'A move to another drive cannot be undone. Move the page back instead.');
    }
    const intoFolder = await change({ operation: 'move', updatedFields: ['parentId'], previousValues: { parentId: folder.id }, newValues: { parentId: null } });
    await expectBlocked(owner, intoFolder, 'page', PLACEMENT_REFUSED);
    const here = await factories.createPage(driveId, { type: 'FOLDER' });
    await expectApplied(owner, await change({ operation: 'move', updatedFields: ['parentId'], previousValues: { parentId: here.id }, newValues: { parentId: null } }), 'page');
    expect(await pageNow(pageId)).toMatchObject({ driveId, parentId: here.id });
  });

  const move = (id: string, from: string | null, to: string | null, seconds: number): Row => ({
    operation: 'move', pageId: id, resourceId: id, updatedFields: ['parentId'], previousValues: { parentId: from }, newValues: { parentId: to }, timestamp: new Date(Date.now() - seconds * 1000),
  });

  it('should put a page only where the person may put one directly', async () => {
    const folder = await factories.createPage(driveId, { type: 'FOLDER', isPrivate: true });
    await db.update(pages).set({ parentId: folder.id }).where(eq(pages.id, pageId));
    for (const [, row] of undoAndRedo('move', 'move', {})) {
      await db.update(pages).set({ parentId: null }).where(eq(pages.id, pageId));
      await db.delete(pagePermissions).where(eq(pagePermissions.pageId, folder.id));
      const intoFolder = await change({ ...move(pageId, folder.id, null, 2), ...row });
      await expectBlocked(editor, intoFolder, 'page', PLACEMENT_REFUSED);
      await factories.createPagePermission(folder.id, editor.id, { canEdit: true });
      await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, folder.id));
      await expectBlocked(editor, intoFolder, 'page', PLACEMENT_REFUSED);
      await db.update(pages).set({ isTrashed: false }).where(eq(pages.id, folder.id));
      await expectApplied(editor, intoFolder, 'page');
      expect((await pageNow(pageId)).parentId).toBe(folder.id);

      const toRoot = await change({ ...move(pageId, null, folder.id, 1), ...row });
      await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, editor.id)));
      await expectBlocked(editor, toRoot, 'page', PLACEMENT_REFUSED);
      await factories.createDriveMember(driveId, editor.id, { role: 'MEMBER', acceptedAt: new Date() });
      await expectApplied(owner, toRoot, 'page');
      expect((await pageNow(pageId)).parentId).toBeNull();
    }
  });

  it('should put a page back into a folder that the same rollback takes out of the trash', async () => {
    const folder = await factories.createPage(driveId, { type: 'FOLDER', isTrashed: true, trashedAt: new Date() });
    const first = await change(move(pageId, folder.id, null, 5));
    await change({ operation: 'trash', pageId: folder.id, resourceId: folder.id, updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true }, timestamp: new Date(Date.now() - 2000) });
    expect((await runToPoint(owner, first, 'drive')).body).toMatchObject({ success: true });
    expect((await pageNow(pageId)).parentId).toBe(folder.id);
  });

  it('should not put a page below itself, and should undo both moves together', async () => {
    const [folder, page] = [await factories.createPage(driveId, { type: 'FOLDER' }), await factories.createPage(driveId, { type: 'FOLDER' })];
    // The page left the folder, then the folder went into the page
    await db.update(pages).set({ parentId: page.id }).where(eq(pages.id, folder.id));
    const first = await change(move(page.id, folder.id, null, 5));
    await change(move(folder.id, null, page.id, 2));
    await expectBlocked(owner, first, 'drive', 'The folder this page was in is now below the page itself. Move the page instead.');
    expect((await pageNow(page.id)).parentId).toBeNull();

    expect((await runToPoint(owner, first, 'drive')).body).toMatchObject({ success: true });
    expect([(await pageNow(folder.id)).parentId, (await pageNow(page.id)).parentId]).toEqual([null, folder.id]);
  });

  it('should set only a home page that is still in the drive', async () => {
    const home = await factories.createPage(driveId);
    const elsewhere = await factories.createPage((await factories.createDrive(owner.id)).id);
    const homeChange = (id: string) => change({ resourceType: 'drive', resourceId: driveId, pageId: null, updatedFields: ['homePageId'], previousValues: { homePageId: id }, newValues: { homePageId: null } });
    const message = 'The former home page is in the trash or no longer in this drive. Choose a home page instead.';
    const id = await homeChange(home.id);
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, home.id));
    await expectBlocked(admin, id, 'drive', message);
    await expectBlocked(admin, await homeChange(elsewhere.id), 'drive', message);
    await db.update(pages).set({ isTrashed: false }).where(eq(pages.id, home.id));
    await expectApplied(admin, id, 'drive');
    expect((await driveNow()).homePageId).toBe(home.id);
  });

  it.each(undoAndRedo('trash', 'create', { updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true } }))(
    '%s of a trash should bring back only the pages that are still where the trash left them',
    async (_kind, row) => {
      const other = await factories.createDrive(owner.id);
      const [above, folder] = [await factories.createPage(driveId, { type: 'FOLDER' }), await factories.createPage(driveId, { type: 'FOLDER' })];
      for (const parentId of [null, above.id]) {
        const page = await factories.createPage(driveId, { parentId, isTrashed: true, trashedAt: new Date() });
        const movedUp = { originalParentId: page.id };
        const stayed = await factories.createPage(driveId, { ...movedUp, parentId });
        const moved = await factories.createPage(driveId, { ...movedUp, parentId: folder.id });
        const elsewhere = await factories.createPage(other.id, { ...movedUp, parentId: null });
        await expectApplied(owner, await change({ ...row, pageId: page.id, resourceId: page.id }), 'drive');
        expect(await pageNow(page.id)).toMatchObject({ isTrashed: false, parentId });
        expect((await pageNow(stayed.id)).parentId).toBe(page.id);
        expect((await pageNow(moved.id)).parentId).toBe(folder.id);
        expect(await pageNow(elsewhere.id)).toMatchObject({ driveId: other.id, parentId: null });
      }
    },
  );

  it.each(undoAndRedo('trash', 'create', { updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true } }))(
    '%s of a trash should give a task list that comes back under a task list its task row',
    async (_kind, row) => {
      const list = await factories.createPage(driveId, { type: 'TASK_LIST', isTrashed: true, trashedAt: new Date() });
      const task = await factories.createPage(driveId, { type: 'TASK_LIST', originalParentId: list.id });
      const note = await factories.createPage(driveId, { originalParentId: list.id });
      await expectApplied(owner, await change({ ...row, pageId: list.id, resourceId: list.id }), 'drive');
      expect([(await pageNow(task.id)).parentId, (await pageNow(note.id)).parentId]).toEqual([list.id, list.id]);
      const rows = await db.select({ pageId: taskItems.pageId }).from(taskItems).where(inArray(taskItems.pageId, [task.id, note.id]));
      expect(rows).toEqual([{ pageId: task.id }]);
    },
  );

  it('given a move to another drive among several changes, should stop with the reason and keep every change', async () => {
    const before = await factories.createDrive(owner.id);
    const conversationId = createId();
    const messageId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: owner.id, type: 'page', contextId: pageId });
    await db.insert(messages).values({ id: messageId, conversationId, userId: owner.id, role: 'user', content: 'Move it', createdAt: new Date(Date.now() - 9000) });
    const ai: Row = { isAiGenerated: true, aiConversationId: conversationId };
    const move = await change({ ...ai, operation: 'move', updatedFields: ['driveId'], previousValues: { driveId: before.id }, newValues: { driveId }, timestamp: new Date(Date.now() - 5000) });
    // Newer than the move, so its turn comes first
    await change({ ...ai, timestamp: new Date(Date.now() - 2000) });
    const reason = 'A move to another drive cannot be undone. Move the page back instead.';

    for (const force of [false, true]) {
      const point = await runToPoint(owner, move, 'page', force);
      expect(point.status).toBe(400);
      expect(point.body.error).toContain(reason);
      const undo = await executeAiUndo(messageId, credentialActor(owner.id, null), 'messages_and_changes', undefined, { force });
      expect(undo).toMatchObject({ success: false, errors: [expect.stringContaining(reason)] });
    }
    expect(await pageNow(pageId)).toMatchObject({ title: 'marker-title', driveId });
    expect((await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, messageId)))[0].isActive).toBe(true);
    expect(await db.select({ id: activityLogs.id }).from(activityLogs).where(and(eq(activityLogs.pageId, pageId), eq(activityLogs.operation, 'rollback')))).toEqual([]);
  });
});
