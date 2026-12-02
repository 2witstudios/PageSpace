import { beforeAll, expect, test, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { taskItems } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { requireDbUrl } from '@pagespace/db/test/require-db';
import { GET as listTasks, POST as createTask } from '@/app/api/pages/[pageId]/tasks/route';
import { PATCH as updateTask } from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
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

const request = (method: string, body?: object, includeRelationships = false) => new Request('http://localhost/api/tasks', {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  ...(includeRelationships ? { headers: { 'x-pagespace-task-relationships': '1' } } : {}),
});

const read = async (pageId: string, includeRelationships = true) => {
  const result = await listTasks(request('GET', undefined, includeRelationships), { params: Promise.resolve({ pageId }) });
  expect(result.status).toBe(200);
  return (await result.json()).tasks;
};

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
  expect((await POST(request('POST', placement), context)).status).toBe(200);
  expect((await POST(request('POST', placement), context)).status).toBe(200);
  expect(await read(destination.id, false)).toEqual([]);
  expect(await read(destination.id)).toMatchObject([{ id: task.id, homeList: { pageId: home.id, title: 'Marketing', canEdit: true } }]);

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
  expect((await DELETE(request('DELETE', placement), context)).status).toBe(200);
  expect(await read(destination.id)).toEqual([]);
  expect(await read(home.id)).toMatchObject([shared]);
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
