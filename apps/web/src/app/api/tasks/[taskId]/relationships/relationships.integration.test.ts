import { beforeAll, expect, test, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskItems, taskLists, taskPlacements, taskStatusConfigs } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { requireDbUrl } from '@pagespace/db/test/require-db';
import { GET as listTasks, POST as createTask } from '@/app/api/pages/[pageId]/tasks/route';
import { PATCH as updateTask } from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
import { DELETE as deleteStatus, PUT as updateStatuses } from '@/app/api/pages/[pageId]/tasks/statuses/route';
import { broadcastTaskEvent } from '@/lib/websocket';
import { DELETE, POST } from './route';

let userId: string;
let driveId: string;
const denied = new Set<string>();
requireDbUrl(process.env.DATABASE_URL, 'DATABASE_URL', 'relationships.integration.test.ts');

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(async () => ({ userId })),
  isAuthError: vi.fn(() => false),
  checkMCPPageScope: vi.fn(async () => null),
  checkMCPDriveScope: vi.fn(() => null),
  canPrincipalViewPage: vi.fn(async (_auth, pageId: string) => !denied.has(pageId)),
  canPrincipalEditPage: vi.fn(async (_auth, pageId: string) => !denied.has(pageId)),
  getPrincipalBatchPagePermissions: vi.fn(async (_auth: unknown, pageIds: string[]) =>
    new Map(pageIds.map((id) => [id, { canView: !denied.has(id) }]))),
}));
vi.mock('@/lib/websocket', () => ({
  broadcastTaskEvent: vi.fn(),
  broadcastPageEvent: vi.fn(),
  createPageEventPayload: vi.fn(() => ({})),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  const user = await factories.createUser();
  userId = user.id;
  const drive = await factories.createDrive(user.id);
  driveId = drive.id;
});

const request = (method: string, body?: object, includeRelationships = false, query = '') => new Request(`http://localhost/api/tasks${query}`, {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  ...(includeRelationships ? { headers: { 'x-pagespace-task-relationships': '1' } } : {}),
});

const readResponse = async (pageId: string, includeRelationships = true, query = '') => {
  const result = await listTasks(request('GET', undefined, includeRelationships, query), { params: Promise.resolve({ pageId }) });
  expect(result.status).toBe(200);
  return result.json();
};

const read = async (pageId: string, includeRelationships = true) => (await readResponse(pageId, includeRelationships)).tasks;

const add = async (pageId: string, title: string): Promise<{ id: string; pageId: string }> => {
  const page = await factories.createPage(driveId, { type: 'TASK_LIST', parentId: pageId, title });
  const [item] = await db.insert(taskItems).values({ pageId: page.id, userId }).returning();
  return item;
};

test.skipIf(!process.env.DATABASE_URL)('linked placement shares canonical task fields and subtasks and can be removed on its own', async () => {
  const home = await factories.createPage(driveId, { type: 'TASK_LIST', title: 'Marketing' });
  const destination = await factories.createPage(driveId, { type: 'TASK_LIST', title: 'Launch' });
  const task = await add(home.id, 'Approve release copy');
  const context = { params: Promise.resolve({ taskId: task.id }) };
  const placement = { kind: 'placement', listPageId: destination.id };
  const placementEvents = [
    [{ type: 'task_updated', userId, pageId: destination.id, data: {} }],
    [{ type: 'task_updated', userId, pageId: home.id, data: {} }, { pageRoomOnly: true }],
  ];
  vi.mocked(broadcastTaskEvent).mockClear();
  expect((await POST(request('POST', placement), context)).status).toBe(200);
  expect(vi.mocked(broadcastTaskEvent).mock.calls).toEqual(placementEvents);
  const duplicate = await POST(request('POST', placement), context);
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toEqual({ ok: true, alreadyLinked: true });
  expect(await read(destination.id, false)).toEqual([]);
  expect(await read(destination.id)).toMatchObject([{ id: task.id, homeList: { pageId: home.id, title: 'Marketing', canEdit: true } }]);
  expect(await read(home.id)).toMatchObject([{ id: task.id, otherPlacements: [{ pageId: destination.id, driveId, title: 'Launch' }] }]);
  expect((await read(home.id, false))[0].otherPlacements).toBeUndefined();
  denied.add(destination.id);
  try {
    expect((await read(home.id))[0].otherPlacements).toBeUndefined();
    expect((await DELETE(request('DELETE', placement), context)).status).toBe(403);
  } finally {
    denied.delete(destination.id);
  }

  const edited = await updateTask(request('PATCH', { status: 'in_progress', priority: 'high', dueDate: '2027-01-10T00:00:00.000Z' }), {
    params: Promise.resolve({ pageId: home.id, taskId: task.id }),
  });
  expect(edited.status).toBe(200);
  const subtask = await createTask(request('POST', { title: 'Check spelling' }), { params: Promise.resolve({ pageId: task.pageId }) });
  expect(subtask.status).toBe(201);
  const shared = { id: task.id, title: 'Approve release copy', status: 'in_progress', priority: 'high', dueDate: '2027-01-10T00:00:00.000Z', subTaskCount: 1 };
  expect(await read(destination.id)).toMatchObject([shared]);
  expect(await read(home.id)).toMatchObject([shared]);

  denied.add(task.pageId);
  expect(await read(destination.id)).toEqual([]);
  denied.delete(task.pageId);
  vi.mocked(broadcastTaskEvent).mockClear();
  expect((await DELETE(request('DELETE', placement), context)).status).toBe(200);
  expect(vi.mocked(broadcastTaskEvent).mock.calls).toEqual(placementEvents);
  expect(await read(destination.id)).toEqual([]);
  expect(await read(home.id)).toMatchObject([shared]);
  expect((await read(home.id))[0].otherPlacements).toBeUndefined();
});

test.skipIf(!process.env.DATABASE_URL)('cross-list prerequisite is advisory, resolves on completion, and refuses cycles', async () => {
  const engineering = await factories.createPage(driveId, { type: 'TASK_LIST', title: 'Engineering' });
  const marketing = await factories.createPage(driveId, { type: 'TASK_LIST', title: 'Marketing' });
  const dependent = await add(engineering.id, 'Publish release');
  const prerequisite = await add(marketing.id, 'Approve release copy');
  const dependentContext = { params: Promise.resolve({ taskId: dependent.id }) };
  const prerequisiteContext = { params: Promise.resolve({ taskId: prerequisite.id }) };
  const edge = { kind: 'dependency', prerequisiteId: prerequisite.id };
  expect((await POST(request('POST', edge), dependentContext)).status).toBe(200);
  expect((await POST(request('POST', { kind: 'dependency', prerequisiteId: dependent.id }), prerequisiteContext)).status).toBe(409);
  expect(await read(engineering.id)).toMatchObject([{ blockers: [{ taskId: prerequisite.id, complete: false }] }]);

  denied.add(prerequisite.pageId);
  expect(await read(engineering.id)).toMatchObject([{ id: dependent.id }]);
  expect((await read(engineering.id))[0].blockers).toBeUndefined();
  denied.delete(prerequisite.pageId);

  const complete = (pageId: string, taskId: string) => updateTask(request('PATCH', { status: 'completed' }), {
    params: Promise.resolve({ pageId, taskId }),
  });
  expect((await complete(engineering.id, dependent.id)).status).toBe(200);
  expect((await complete(marketing.id, prerequisite.id)).status).toBe(200);
  expect(await read(engineering.id)).toMatchObject([{ blockers: [{ taskId: prerequisite.id, complete: true }] }]);
  expect((await DELETE(request('DELETE', edge), dependentContext)).status).toBe(200);
  expect((await read(engineering.id))[0].blockers).toBeUndefined();
});

test.skipIf(!process.env.DATABASE_URL)('pagination skips hidden placements and classifies linked statuses by their home list', async () => {
  const home = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const board = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const local = await add(board.id, 'Local open task');
  await read(home.id);
  const [homeList] = await db.select({ id: taskLists.id }).from(taskLists).where(eq(taskLists.pageId, home.id));
  await db.insert(taskStatusConfigs).values({ taskListId: homeList.id, slug: 'shipped', group: 'done', name: 'Shipped', color: 'green' });
  const candidates = await db.insert(pages).values(Array.from({ length: 52 }, (_, position): typeof pages.$inferInsert => ({
    driveId, parentId: home.id, position, type: 'TASK_LIST', title: `Placement ${position}`,
  }))).returning({ id: pages.id, position: pages.position });
  const hidden = candidates.filter(({ position }) => position < 50);
  const items = await db.insert(taskItems).values(candidates.map(({ id }) => ({ pageId: id, userId, status: 'shipped' }))).returning();
  await db.insert(taskPlacements).values(items.map(({ id }) => ({ taskId: id, listPageId: board.id })));
  hidden.forEach(({ id }) => denied.add(id));
  try {
    for (const mode of ['', '&perStatus=true']) {
      const first = await readResponse(board.id, true, `?statusGroup=completed&limit=1${mode}`);
      expect(first).toMatchObject({ hasMore: true, tasks: [{ title: 'Placement 50', status: 'shipped' }] });
      const second = await readResponse(board.id, true, `?statusGroup=completed&limit=1&offset=1${mode}`);
      expect(second).toMatchObject({ hasMore: false, tasks: [{ title: 'Placement 51', status: 'shipped' }] });
    }
    expect((await readResponse(board.id, true, '?statusGroup=active')).tasks).toMatchObject([{ id: local.id }]);
    expect((await readResponse(board.id, true, '?statusGroup=active')).tasks).toHaveLength(1);
  } finally {
    hidden.forEach(({ id }) => denied.delete(id));
  }
});

test.skipIf(!process.env.DATABASE_URL)('migrating a prerequisite to a done status resolves the blocker', async () => {
  const home = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const board = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const dependent = await add(board.id, 'Publish');
  const prerequisite = await add(home.id, 'Review');
  await read(home.id);
  const [homeList] = await db.select({ id: taskLists.id }).from(taskLists).where(eq(taskLists.pageId, home.id));
  const [review] = await db.insert(taskStatusConfigs).values({
    taskListId: homeList.id, slug: 'review', group: 'in_progress', name: 'Review', color: 'gray',
  }).returning();
  await db.update(taskItems).set({ status: 'review' }).where(eq(taskItems.id, prerequisite.id));
  const edge = { kind: 'dependency', prerequisiteId: prerequisite.id };
  expect((await POST(request('POST', edge), { params: Promise.resolve({ taskId: dependent.id }) })).status).toBe(200);
  expect(await read(board.id)).toMatchObject([{ blockers: [{ complete: false }] }]);
  const result = await deleteStatus(request('DELETE', undefined, false, `?statusId=${review.id}&migrateToSlug=completed`), {
    params: Promise.resolve({ pageId: home.id }),
  });
  expect(result.status).toBe(200);
  expect(await read(board.id)).toMatchObject([{ blockers: [{ complete: true }] }]);
});

test.skipIf(!process.env.DATABASE_URL)('a blocker follows status-group edits independently of a completion timestamp', async () => {
  const home = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const board = await factories.createPage(driveId, { type: 'TASK_LIST' });
  const dependent = await add(board.id, 'Publish');
  const prerequisite = await add(home.id, 'Review');
  const { statusConfigs } = await readResponse(home.id);
  const pending = statusConfigs.find((status: { slug: string }) => status.slug === 'pending');
  const edge = { kind: 'dependency', prerequisiteId: prerequisite.id };
  expect((await POST(request('POST', edge), { params: Promise.resolve({ taskId: dependent.id }) })).status).toBe(200);
  const setGroup = (group: 'done' | 'todo') => updateStatuses(request('PUT', { statuses: [{ ...pending, group }] }), {
    params: Promise.resolve({ pageId: home.id }),
  });
  expect((await setGroup('done')).status).toBe(200);
  expect(await read(board.id)).toMatchObject([{ blockers: [{ complete: true }] }]);

  await db.update(taskItems).set({ completedAt: new Date() }).where(eq(taskItems.id, prerequisite.id));
  expect((await setGroup('todo')).status).toBe(200);
  expect(await read(board.id)).toMatchObject([{ blockers: [{ complete: false }] }]);
});
