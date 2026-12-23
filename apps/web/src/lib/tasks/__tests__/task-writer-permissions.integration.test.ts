/**
 * Every writer of one task list against a real Postgres: a caller changes only tasks they can open,
 * a position is a place in the list they see, and nothing they cannot open is named back or broadcast.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { asc, eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { broadcastTaskEvent } from '@/lib/websocket';
import { ensureTestDb } from '@/test/ensure-test-db';
import { DELETE as deleteTask, PATCH as patchTask } from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
import { PATCH as reorderTasks } from '@/app/api/pages/[pageId]/tasks/reorder/route';
import { POST as addTask } from '@/app/api/pages/[pageId]/tasks/route';
import { GET as readTriggers, PUT as putTrigger } from '@/app/api/tasks/[taskId]/triggers/route';
import { DELETE as deleteTrigger } from '@/app/api/tasks/[taskId]/triggers/[triggerType]/route';

vi.mock('@/lib/websocket', async (load) => ({
  ...(await load<typeof import('@/lib/websocket')>()),
  broadcastTaskEvent: vi.fn(async () => undefined),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
// Page saves write to object storage, which the test has none of
vi.mock('@pagespace/lib/services/page-content-store', async (load) => ({
  ...(await load<object>()),
  writePageContent: vi.fn(async () => ({ ref: 'ref', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (load) => ({
  ...(await load<object>()),
  createPageVersion: vi.fn(async () => ({ id: 'version', contentRef: 'ref', contentSize: 0 })),
}));

type Viewer = { id: string };
const seeded: string[] = [];
let owner: Viewer;
let member: Viewer;
let driveId: string;
let listId: string;
let secretAgent: string;
let task: Record<'Hidden 1' | 'A' | 'Hidden 2' | 'B' | 'C', { pageId: string; taskId: string }>;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

const createTask = async (parentId: string, title: string, position: number, isPrivate = title.startsWith('Hidden')) => {
  const page = await factories.createPage(driveId, { title, type: 'TASK_LIST', parentId, isPrivate, position });
  const [row] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id }).returning();
  return { pageId: page.id, taskId: row.id };
};

beforeEach(async () => {
  vi.mocked(broadcastTaskEvent).mockClear();
  owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id)).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  listId = (await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST' })).id;
  await db.insert(taskLists).values({ userId: owner.id, pageId: listId, title: 'List' });
  await factories.createPagePermission(listId, member.id, { canView: true, canEdit: true });
  secretAgent = (await factories.createPage(driveId, { title: 'Secret agent', type: 'AI_CHAT', isPrivate: true })).id;
  task = {
    'Hidden 1': await createTask(listId, 'Hidden 1', 0),
    A: await createTask(listId, 'A', 1),
    'Hidden 2': await createTask(listId, 'Hidden 2', 2),
    B: await createTask(listId, 'B', 3),
    C: await createTask(listId, 'C', 4),
  };
});

/** A request carrying the viewer's own MCP key, which needs no CSRF token. */
const requestAs = async (viewer: Viewer, method: string, body?: unknown) => {
  const { token, hash, tokenPrefix } = generateToken('mcp');
  await db.insert(mcpTokens).values({ userId: viewer.id, tokenHash: hash, tokenPrefix, name: 'Key' });
  return new NextRequest('http://localhost/api', {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
};
const toolOptions = (viewer: Viewer) => ({
  toolCallId: 'c',
  messages: [],
  experimental_context: { userId: viewer.id, accessActor: credentialActor(viewer.id, null) } as ToolExecutionContext,
});
const patch = async (viewer: Viewer, taskId: string, body: unknown) =>
  patchTask(await requestAs(viewer, 'PATCH', body), { params: Promise.resolve({ pageId: listId, taskId }) });
const titlesInOrder = async () =>
  (await db.select({ title: pages.title }).from(pages).where(eq(pages.parentId, listId)).orderBy(asc(pages.position), asc(pages.id))).map((p) => p.title);

describe('a position', () => {
  const MOVERS: Record<string, (taskId: string, position: number) => Promise<unknown>> = {
    'PATCH': async (taskId, position) => expect((await patch(member, taskId, { position })).status).toBe(200),
    'reorder_task': (taskId, position) => pageSpaceTools.reorder_task.execute!({ taskId, position }, toolOptions(member)) as Promise<unknown>,
  };
  it.each(Object.entries(MOVERS))('%s should count only the tasks the caller sees', async (_name, move) => {
    await move(task.A.taskId, 2);
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'Hidden 2', 'B', 'C', 'A']);

    await move(task.C.taskId, 0);
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'Hidden 2', 'C', 'B', 'A']);
  });

  it.each(Object.entries(MOVERS))('%s should leave the list as it is when the task is already there', async (_name, move) => {
    await move(task.A.taskId, 0);
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'A', 'Hidden 2', 'B', 'C']);
    await move(task.B.taskId, 1);
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'A', 'Hidden 2', 'B', 'C']);
  });

  it.each(Object.entries(MOVERS))('%s should move a task off a position it shares', async (_name, move) => {
    // The list breaks a tie by task id, so give the later page the earlier task id
    const tied = (await Promise.all(['Tied 1', 'Tied 2'].map((title) => factories.createPage(driveId, { title, type: 'TASK_LIST', parentId: listId, position: -1 }))))
      .sort((x, y) => (x.id < y.id ? -1 : 1));
    const taskIds = [`z${tied[0].id}`, `a${tied[1].id}`];
    await db.insert(taskItems).values(tied.map((page, i) => ({ id: taskIds[i], userId: owner.id, pageId: page.id })));

    await move(taskIds[0], 0);

    const [first] = await db.select({ id: pages.id }).from(pages).where(eq(pages.parentId, listId)).orderBy(asc(pages.position)).limit(1);
    const [moved, other] = await Promise.all(tied.map((page) => db.query.pages.findFirst({ where: eq(pages.id, page.id), columns: { position: true } })));
    expect(first.id).toBe(tied[0].id);
    expect(moved!.position).toBeLessThan(other!.position);
  });

  const ADDERS: Record<string, (position: number) => Promise<unknown>> = {
    'POST': async (position) =>
      expect((await addTask(await requestAs(member, 'POST', { title: 'New', position }), { params: Promise.resolve({ pageId: listId }) })).status).toBe(201),
    'create_task': (position) => pageSpaceTools.create_task.execute!({ pageId: listId, title: 'New', position }, toolOptions(member)) as Promise<unknown>,
  };
  it.each(Object.entries(ADDERS))('%s should count only the tasks the caller sees', async (_name, add) => {
    await add(1);
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'A', 'Hidden 2', 'New', 'B', 'C']);
  });
});

describe('a task the caller cannot open', () => {
  const hidden = () => task['Hidden 1'].taskId;
  const params = () => Promise.resolve({ taskId: hidden(), triggerType: 'completion' });
  const trigger = () => ({ triggerType: 'completion', agentPageId: secretAgent, prompt: 'Go' }) as const;
  const ROUTES: Record<string, () => Promise<Response>> = {
    'PATCH': () => patch(member, hidden(), { title: 'Renamed' }),
    'DELETE': async () => deleteTask(await requestAs(member, 'DELETE'), { params: Promise.resolve({ pageId: listId, taskId: hidden() }) }),
    'GET triggers': async () => readTriggers(await requestAs(member, 'GET'), { params: params() }),
    'PUT triggers': async () => putTrigger(await requestAs(member, 'PUT', trigger()), { params: params() }),
    'DELETE triggers': async () => deleteTrigger(await requestAs(member, 'DELETE'), { params: params() }),
  };
  it.each(Object.entries(ROUTES))('%s should answer that it does not exist', async (_name, call) => {
    const response = await call();

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Task not found' });
    expect(await titlesInOrder()).toContain('Hidden 1');
  });

  const TOOLS: Record<string, () => Promise<unknown>> = {
    'update_task': async () => pageSpaceTools.update_task.execute!({ taskId: hidden(), title: 'Renamed' }, toolOptions(member)),
    'delete_task': async () => pageSpaceTools.delete_task.execute!({ taskId: hidden() }, toolOptions(member)),
    'reorder_task': async () => pageSpaceTools.reorder_task.execute!({ taskId: hidden(), position: 2 }, toolOptions(member)),
    'set_task_trigger': async () => pageSpaceTools.set_task_trigger.execute!({ taskId: hidden(), ...trigger() }, toolOptions(member)),
    'delete_task_trigger': async () => pageSpaceTools.delete_task_trigger.execute!({ taskId: hidden(), triggerType: 'completion' }, toolOptions(member)),
  };
  it.each(Object.entries(TOOLS))('%s should answer that it does not exist', async (_name, call) => {
    const answer = await call().then((result) => JSON.stringify(result), (error: Error) => error.message);

    expect(answer).toContain('Task not found');
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'A', 'Hidden 2', 'B', 'C']);
  });
});

describe('a bulk reorder', () => {
  const reorder = async (viewer: Viewer, titles: (keyof typeof task)[]) => reorderTasks(
    await requestAs(viewer, 'PATCH', { tasks: titles.map((title, position) => ({ id: task[title].taskId, position })) }),
    { params: Promise.resolve({ pageId: listId }) });

  it('should refuse a task the caller cannot open, as it does one that is not in the list', async () => {
    const response = await reorder(member, ['A', 'Hidden 2']);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid task IDs' });
    expect(await titlesInOrder()).toEqual(['Hidden 1', 'A', 'Hidden 2', 'B', 'C']);
  });

  it('should move tasks the caller can open', async () => {
    expect((await reorder(member, ['C', 'B', 'A'])).status).toBe(200);
    expect((await titlesInOrder()).filter((title) => !title.startsWith('Hidden'))).toEqual(['C', 'B', 'A']);
  });
});

describe('completing a task', () => {
  const complete = async (viewer: Viewer) => {
    const response = await patch(viewer, task.A.taskId, { status: 'completed' });
    return { status: response.status, body: (await response.json()) as { error: string; pending: number; total: number } };
  };

  it('should be refused for a sub-task the caller cannot open, without counting it', async () => {
    await createTask(task.A.pageId, 'Hidden sub-task', 0);

    expect(await complete(member)).toMatchObject({
      status: 422,
      body: { pending: 0, total: 0, error: 'Complete all sub-tasks first (some are on pages you cannot open)' },
    });
    expect(await complete(owner)).toMatchObject({ status: 422, body: { pending: 1, total: 1 } });
  });
});

describe('an assigned agent', () => {
  const update = async (viewer: Viewer) => (await patch(viewer, task.A.taskId, { priority: 'low' })).text();
  const assign = () => db.update(taskItems).set({ assigneeAgentId: secretAgent }).where(eq(taskItems.id, task.A.taskId));

  it('should be named in the answer only to a caller who can open it', async () => {
    await assign();

    expect(await update(member)).not.toContain('Secret agent');
    expect(await update(owner)).toContain('Secret agent');
  });

  it('should be named in the answer to a new task only to a caller who can open it', async () => {
    const add = async (viewer: Viewer) => (await addTask(
      await requestAs(viewer, 'POST', { title: 'New', assigneeAgentId: secretAgent }), { params: Promise.resolve({ pageId: listId }) })).text();

    expect(await add(member)).not.toContain('Secret agent');
    expect(await add(owner)).toContain('Secret agent');
  });

  it('should not be named, nor the task, in what everyone with the list open receives', async () => {
    await assign();
    await update(owner);
    await pageSpaceTools.update_task.execute!({ taskId: task['Hidden 1'].taskId, note: 'Private note' }, toolOptions(owner));
    await addTask(await requestAs(owner, 'POST', { title: 'Hidden new' }), { params: Promise.resolve({ pageId: listId }) });
    await pageSpaceTools.create_task.execute!({ pageId: listId, title: 'Hidden tool task' }, toolOptions(owner));
    await pageSpaceTools.delete_task.execute!({ taskId: task['Hidden 1'].taskId }, toolOptions(owner));

    const sent = JSON.stringify(vi.mocked(broadcastTaskEvent).mock.calls);
    expect(vi.mocked(broadcastTaskEvent).mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(sent).not.toMatch(/Secret agent|Hidden|Private note/);
  });
});
