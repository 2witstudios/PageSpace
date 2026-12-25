/**
 * The rollback routes against a real Postgres, with real sessions and the real permission rules: rollback previews
 * check access first. Someone who may not roll a change back gets, byte for byte, the answer an unknown activity id
 * gets; someone who may still previews, forces and applies it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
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

import { POST as rollback } from '../rollback/route';
import { GET as pointPreview, POST as rollbackToPoint } from '../rollback-to-point/route';
import { GET as activityDetail } from '../route';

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
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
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

  it('given a change they no longer have access to, should keep the row undescribed and stop the whole rollback', async () => {
    const own = await factories.createPage(driveId, { title: 'marker-title', isPrivate: true });
    await factories.createPagePermission(own.id, editor.id, { canEdit: true });
    const first = await change({ userId: editor.id, timestamp: new Date(Date.now() - 2000) });
    const second = await change({ userId: editor.id, pageId: own.id, resourceId: own.id });
    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, own.id));
    const { body } = await preview(editor, first, 'user_dashboard');
    expect(body.activitiesAffected.map((row: { id: string }) => row.id)).toEqual([second, first]);
    expect(body.activitiesAffected[0]).toMatchObject({
      resourceTitle: null, actorEmail: null, actorDisplayName: null,
      preview: { ...NOT_FOUND_PREVIEW, reason: 'You no longer have the access this change needs' },
    });
    expect(body.warnings).toEqual(['Cannot undo update on page: You no longer have the access this change needs']);
    expect((await runToPoint(editor, first, 'user_dashboard', true)).status).toBe(400);
    expect(await titleNow()).toBe('marker-title');
  });

  it("given someone else's AI change on the page, should name the reason and stop the whole rollback", async () => {
    const id = await change({ isAiGenerated: true });
    const { body } = await preview(editor, id, 'page');
    expect(body.activitiesAffected).toHaveLength(1);
    expect(body.activitiesAffected[0].preview).toEqual({ ...NOT_FOUND_PREVIEW, reason: 'Can only rollback your own changes in AI chat context' });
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
    const response = await read(await activityDetail(new Request('http://localhost/api/activities/x?context=page', { headers: { cookie: viewer.cookie } }), params(id)));
    expect(response.status).toBe(200);
    expect(response.body.preview).toEqual({ ...NOT_FOUND_PREVIEW, reason: 'You cannot undo this change' });
  });
});
