/** Against a real Postgres: a mention or assignment names only pages its reader can open, and the list names only drives they can open now. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, pool } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers } from '@pagespace/db/schema/members';
import { notifications } from '@pagespace/db/schema/notifications';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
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
import { GET as getBadges } from '../../sidebar/badges/route';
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

// A page save answers before it sends its notifications. An expected one is polled for, as long as a slow
// machine may need; only the absence of one is judged after a fixed wait.
const SENT_WITHIN = { timeout: 15_000 };
const SAVE_TEST_TIMEOUT_MS = 30_000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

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

    await vi.waitFor(async () => expect((await messages()).length).toBeGreaterThan(0), SENT_WITHIN);
    // The private page must have sent none
    await settle();
    expect(await messages()).toEqual([expect.stringContaining('Open page')]);
  }, SAVE_TEST_TIMEOUT_MS);

  it.each([{ from: false, to: true, notified: 0 }, { from: true, to: false, notified: 1 }])(
    'should judge the page as saved when its privacy goes from $from to $to in the same save', async ({ from, to, notified }) => {
      const page = await factories.createPage(driveId, { title: 'Page', isPrivate: from, content: '' });

      const saved = await pageService.updatePage(page.id, credentialActor(owner.id, null), { isPrivate: to, content: `Hey @[Member](${member.id}:user)` });

      expect(saved.success).toBe(true);
      if (notified > 0) await vi.waitFor(async () => expect(await messages()).toHaveLength(notified), SENT_WITHIN);
      else await settle();
      expect(await messages()).toHaveLength(notified);
    }, SAVE_TEST_TIMEOUT_MS);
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

describe('what a request shows of a stored notification', () => {
  const answer = async (route: (request: Request) => Promise<Response>, path: string) => {
    const token = await sessionService.createSession({ userId: member.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
    return (await route(new Request(`http://localhost${path}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } }))).json();
  };
  const shown = async () => {
    const [list, countOnly, badges] = [
      await answer(GET, '/api/notifications'), await answer(GET, '/api/notifications?countOnly=true'), await answer(getBadges, '/api/sidebar/badges'),
    ];
    return { listed: list.notifications.length, unread: list.unreadCount, count: countOnly.count, files: badges.files, tasks: badges.tasks };
  };
  const ALL = { listed: 2, unread: 2, count: 2, files: 1, tasks: 1 };
  const NONE = { listed: 0, unread: 0, count: 0, files: 0, tasks: 0 };
  let page: { id: string };
  let task: { id: string };

  beforeEach(async () => {
    const list = await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST' });
    page = await factories.createPage(driveId, { title: 'Task', type: 'TASK_LIST', parentId: list.id });
    [task] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id }).returning();
    await createMentionNotification(member.id, page.id, owner.id);
    await createTaskAssignedNotification(member.id, task.id, 'Task', list.id, owner.id);
  });

  it('should leave a closed page out of the list, the counts and the sidebar badges alike', async () => {
    expect(await shown()).toEqual(ALL);
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, page.id));
    expect(await shown()).toEqual(NONE);
  });

  it('should answer with an error, not with fewer notifications, when the permission check fails', async () => {
    const token = await sessionService.createSession({ userId: member.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
    const ask = (route: (request: Request) => Promise<Response>, path: string) =>
      route(new Request(`http://localhost${path}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } }));
    const status = async (...of: Parameters<typeof ask>) => (await ask(...of)).status;
    const statuses = async () => [
      await status(GET, '/api/notifications'), await status(GET, '/api/notifications?countOnly=true'), await status(getBadges, '/api/sidebar/badges'),
    ];
    expect(await statuses()).toEqual([200, 200, 200]);

    // Only the grants query of the batch check fails; every other read still works. On the class, as the lib package
    // has a pool of its own.
    const poolClass = Object.getPrototypeOf(pool) as { query: (...args: unknown[]) => unknown };
    const query = poolClass.query;
    let failed = 0;
    const spy = vi.spyOn(poolClass, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
      if (text.includes('"drive_wide_permissions"') && text.includes('"page_permissions"')) {
        failed += 1;
        return Promise.reject(new Error('database down'));
      }
      return query.apply(this, args);
    });
    try {
      // The sidebar totals leave out the two counts that need the check, and still give the others
      expect(await statuses()).toEqual([500, 500, 200]);
      expect(Object.keys(await (await ask(getBadges, '/api/sidebar/badges')).json()).sort()).toEqual(['calendar', 'channels', 'dms']);
      expect(failed).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('should leave out a trashed page, and an assignment whose task is gone', async () => {
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, page.id));
    expect(await shown()).toEqual(NONE);
    await db.update(pages).set({ isTrashed: false }).where(eq(pages.id, page.id));
    await db.delete(taskItems).where(eq(taskItems.id, task.id));
    expect(await shown()).toEqual({ listed: 1, unread: 1, count: 1, files: 1, tasks: 0 });
  });

  it('should leave out a page the organization does not open to this sign-in, and still count it on a device', async () => {
    const [org] = await db.insert(organizations).values({ name: 'Org', slug: `org-${owner.id}`, ownerId: owner.id, policies: { requireStrongSignIn: true } }).returning();
    try {
      await db.insert(orgMembers).values([{ orgId: org.id, userId: owner.id, role: 'OWNER' }, { orgId: org.id, userId: member.id, role: 'MEMBER' }]);
      await db.update(drives).set({ orgId: org.id }).where(eq(drives.id, driveId));

      expect(await shown()).toEqual(NONE);
      expect(await getUnreadNotificationCount(member.id)).toBe(2);
    } finally {
      await db.update(drives).set({ orgId: null }).where(eq(drives.id, driveId));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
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
