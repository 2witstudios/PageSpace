/** Against a real Postgres: a mention or assignment names only pages its reader can open, and the list names only drives they can open now. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { driveMembers } from '@pagespace/db/schema/members';
import { notifications } from '@pagespace/db/schema/notifications';
import { taskItems } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import {
  createMentionNotification,
  createNotification,
  createTaskAssignedNotification,
  getUnreadNotificationCount,
  getUserNotifications,
  markAllNotificationsAsRead,
} from '@pagespace/lib/notifications/notifications';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { pageService } from '@/services/api';
import { applyPageMutation } from '@/services/api/page-mutation-service';
import { GET } from '../route';

// A page save keeps its old and new content in object storage, which this test does not run
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test' })),
}));

const seeded: string[] = [];
let owner: { id: string };
let member: { id: string };
let driveId: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id, { name: 'Drive name' })).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
});

const messages = async () =>
  (await db.select().from(notifications).where(eq(notifications.userId, member.id))).map((n) => n.message);

describe('a mention', () => {
  it('should notify only someone who can open the page', async () => {
    const open = await factories.createPage(driveId, { title: 'Open page' });
    const closed = await factories.createPage(driveId, { title: 'Private page', isPrivate: true });

    await createMentionNotification(member.id, closed.id, owner.id);
    await createMentionNotification(member.id, open.id, owner.id);

    expect(await messages()).toEqual([expect.stringContaining('Open page')]);
  });

  it('should follow the same rule when it is saved in a page', async () => {
    const save = async (title: string, isPrivate: boolean) => {
      const page = await factories.createPage(driveId, { title, isPrivate, content: '' });
      await applyPageMutation({
        pageId: page.id, operation: 'update', updatedFields: ['content'], context: { userId: owner.id },
        updates: { content: `Hey @[Member](${member.id}:user)` },
      });
    };

    await save('Private page', true);
    await save('Open page', false);

    // Sent after the save answers
    await vi.waitFor(async () => expect((await messages()).length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await messages()).toEqual([expect.stringContaining('Open page')]);
  });

  it.each([{ from: false, to: true, notified: 0 }, { from: true, to: false, notified: 1 }])(
    'should judge the page as saved when its privacy goes from $from to $to in the same save', async ({ from, to, notified }) => {
      const page = await factories.createPage(driveId, { title: 'Page', isPrivate: from, content: '' });

      const saved = await pageService.updatePage(page.id, credentialActor(owner.id, null), { isPrivate: to, content: `Hey @[Member](${member.id}:user)` });

      expect(saved.success).toBe(true);
      // Sent after the save answers
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await messages()).toHaveLength(notified);
    });
});

describe('a task assignment', () => {
  const assign = async (options: { listPrivate?: boolean; taskPrivate?: boolean }) => {
    const list = await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST', isPrivate: options.listPrivate ?? false });
    const page = await factories.createPage(driveId, { title: 'Task', type: 'TASK_LIST', parentId: list.id, isPrivate: options.taskPrivate ?? false });
    const [task] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id, assigneeId: member.id }).returning();
    await createTaskAssignedNotification(member.id, task.id, 'Task', list.id, owner.id);
    return messages();
  };

  it('should notify an assignee who can open the task and its list', async () => {
    expect(await assign({})).toEqual([expect.stringContaining('"Task"')]);
  });

  it.each([['task', { taskPrivate: true }], ['list', { listPrivate: true }]])('should not notify an assignee who cannot open the %s', async (_what, options) => {
    expect(await assign(options)).toEqual([]);
  });
});

describe('a stored notification for a page that has closed', () => {
  const read = async () => {
    const [listed, unread] = await Promise.all([getUserNotifications(member.id), getUnreadNotificationCount(member.id)]);
    return { listed: listed.map((n) => n.type).sort(), unread };
  };
  const setPrivate = (pageId: string, isPrivate: boolean) => db.update(pages).set({ isPrivate }).where(eq(pages.id, pageId));

  beforeEach(async () => {
    await createNotification({ userId: member.id, type: 'DRIVE_JOINED', title: 'Joined', message: 'Joined', driveId });
  });

  it.each(['MENTION', 'TASK_ASSIGNED'])('should leave a %s out of the list and the count until access returns', async (type) => {
    const list = await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST' });
    const page = await factories.createPage(driveId, { title: 'Task', type: 'TASK_LIST', parentId: list.id });
    const [task] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id }).returning();
    await (type === 'MENTION'
      ? createMentionNotification(member.id, page.id, owner.id)
      : createTaskAssignedNotification(member.id, task.id, 'Task', list.id, owner.id));
    const shown = { listed: ['DRIVE_JOINED', type].sort(), unread: 2 };
    const hidden = { listed: ['DRIVE_JOINED'], unread: 1 };

    expect(await read()).toEqual(shown);
    await setPrivate(page.id, true);
    expect(await read()).toEqual(hidden);
    await setPrivate(page.id, false);
    expect(await read()).toEqual(shown);
  });

  it('should be marked read with the rest', async () => {
    const page = await factories.createPage(driveId, { title: 'Page' });
    await createMentionNotification(member.id, page.id, owner.id);
    await setPrivate(page.id, true);

    await markAllNotificationsAsRead(member.id);
    await setPrivate(page.id, false);

    expect(await read()).toEqual({ listed: ['DRIVE_JOINED', 'MENTION'], unread: 0 });
  });

  it('should not shorten the list below its limit', async () => {
    const closed = await factories.createPage(driveId, { title: 'Closed' });
    await createMentionNotification(member.id, closed.id, owner.id);
    await setPrivate(closed.id, true);

    expect(await getUserNotifications(member.id, 1)).toMatchObject([{ type: 'DRIVE_JOINED' }]);
  });
});

describe('GET /api/notifications', () => {
  it('should name a drive only while the reader can open it', async () => {
    await createNotification({ userId: member.id, type: 'DRIVE_JOINED', title: 'Joined drive', message: 'Joined', driveId, metadata: { driveName: 'Drive name', driveSlug: 'drive-slug', role: 'MEMBER' } });
    const read = async () => {
      const token = await sessionService.createSession({ userId: member.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
      const response = await GET(new Request('http://localhost/api/notifications', { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } }));
      return ((await response.json()) as { notifications: { drive: { name: string } | null; metadata: unknown }[] }).notifications
        .map((n) => ({ drive: n.drive?.name ?? null, metadata: n.metadata }));
    };

    expect(await read()).toEqual([{ drive: 'Drive name', metadata: { driveName: 'Drive name', driveSlug: 'drive-slug', role: 'MEMBER' } }]);
    await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, member.id)));
    expect(await read()).toEqual([{ drive: null, metadata: { role: 'MEMBER' } }]);
  });
});
