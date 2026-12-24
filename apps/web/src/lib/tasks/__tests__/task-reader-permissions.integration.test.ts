/**
 * Every reader of one task list against a real Postgres: a task, its parent list, its agent's title
 * and its sub-task counts show only pages the reader can open.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { taskAssignees, taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST as postDocument } from '@/app/api/mcp/documents/route';
import { GET as getOwnTask } from '@/app/api/pages/[pageId]/task/route';
import { GET as getListTasks } from '@/app/api/pages/[pageId]/tasks/route';
import { GET as getAllTasks } from '@/app/api/tasks/route';

type ReadTask = {
  title: string;
  subTaskCount: number;
  subTaskCompletedCount: number;
  assigneeAgent?: { title: string } | null;
  assignees?: { agentPage: { title: string } | null }[];
};

const seeded: string[] = [];
let owner: { id: string };
let member: { id: string };
let driveId: string;
let listId: string;
let visibleTask: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

const task = async (parentId: string, title: string, isPrivate = false, values: Partial<typeof taskItems.$inferInsert> = {}) => {
  const page = await factories.createPage(driveId, { title, type: 'TASK_LIST', parentId, isPrivate });
  const [row] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id, ...values }).returning();
  return { pageId: page.id, taskId: row.id };
};

beforeEach(async () => {
  owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id)).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  listId = (await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST' })).id;
  const secretAgent = (await factories.createPage(driveId, { title: 'Secret agent', type: 'AI_CHAT', isPrivate: true })).id;

  const visible = await task(listId, 'Visible', false, { assigneeAgentId: secretAgent });
  visibleTask = visible.pageId;
  await db.insert(taskAssignees).values({ taskId: visible.taskId, agentPageId: secretAgent });
  await task(listId, 'Hidden', true);
  await task(visibleTask, 'Open sub-task');
  await task(visibleTask, 'Private sub-task', true, { completedAt: new Date(), status: 'completed' });
});

const requestAs = async (viewer: { id: string }, path: string) => {
  const token = await sessionService.createSession({ userId: viewer.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  return new NextRequest(`http://localhost${path}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } });
};
const toolOptions = (viewer: { id: string }) => ({
  toolCallId: 'c',
  messages: [],
  experimental_context: { userId: viewer.id, accessActor: credentialActor(viewer.id, null) } as ToolExecutionContext,
});

const READERS: Record<string, (viewer: { id: string }) => Promise<ReadTask[]>> = {
  'GET /api/pages/[pageId]/tasks': async (viewer) => {
    const response = await getListTasks(await requestAs(viewer, `/api/pages/${listId}/tasks`), { params: Promise.resolve({ pageId: listId }) });
    return ((await response.json()) as { tasks: ReadTask[] }).tasks;
  },
  'GET /api/tasks': async (viewer) => {
    const response = await getAllTasks(await requestAs(viewer, `/api/tasks?context=drive&driveId=${driveId}&showAllAssignees=true`));
    const { tasks } = (await response.json()) as { tasks: (ReadTask & { taskListPageId: string })[] };
    return tasks.filter((t) => t.taskListPageId === listId);
  },
  'POST /api/mcp/documents': async (viewer) => {
    const { token, hash, tokenPrefix } = generateToken('mcp');
    await db.insert(mcpTokens).values({ userId: viewer.id, tokenHash: hash, tokenPrefix, name: 'Key' });
    const response = await postDocument(new NextRequest('http://localhost/api/mcp/documents', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ operation: 'read', pageId: listId }),
    }));
    return ((await response.json()) as { tasks: ReadTask[] }).tasks;
  },
  'read_page': async (viewer) => {
    const result = await pageSpaceTools.read_page.execute!({ title: 'List', pageId: listId }, toolOptions(viewer)) as { tasks: ReadTask[]; progress: { total: number } };
    expect(result.progress.total).toBe(result.tasks.length);
    return result.tasks;
  },
};

describe.each(Object.entries(READERS))('%s', (_name, read) => {
  it('should show a member only the tasks, sub-tasks and agent names they can open', async () => {
    const tasks = await read(member);

    expect(tasks.map((t) => t.title)).toEqual(['Visible']);
    expect(tasks[0]).toMatchObject({ subTaskCount: 1, subTaskCompletedCount: 0 });
    expect(JSON.stringify(tasks)).not.toContain('Secret agent');
  });

  it('should show the drive owner everything', async () => {
    const tasks = await read(owner);

    expect(tasks.map((t) => t.title).sort()).toEqual(['Hidden', 'Visible']);
    expect(tasks.find((t) => t.title === 'Visible')).toMatchObject({ subTaskCount: 2, subTaskCompletedCount: 1 });
  });
});

it('GET /api/pages/[pageId]/task should count only sub-tasks the reader can open', async () => {
  const counts = async (viewer: { id: string }) => {
    const response = await getOwnTask(await requestAs(viewer, `/api/pages/${visibleTask}/task`), { params: Promise.resolve({ pageId: visibleTask }) });
    return ((await response.json()) as { task: ReadTask }).task;
  };

  expect(await counts(member)).toMatchObject({ subTaskCount: 1, subTaskCompletedCount: 0 });
  expect(await counts(owner)).toMatchObject({ subTaskCount: 2, subTaskCompletedCount: 1 });
});

it('read_page should name the parent list only to a reader who can open it', async () => {
  await db.insert(taskLists).values({ userId: owner.id, pageId: listId, title: 'List' });
  await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, listId));
  const parent = async (viewer: { id: string }) =>
    (await pageSpaceTools.read_page.execute!({ title: 'Visible', pageId: visibleTask }, toolOptions(viewer)) as { parentTaskList: { title: string } | null }).parentTaskList;

  expect(await parent(member)).toBeNull();
  expect(await parent(owner)).toMatchObject({ title: 'List' });
});

it('create_task should answer with only the tasks the caller can open', async () => {
  await factories.createPagePermission(listId, member.id, { canView: true, canEdit: true });

  const result = await pageSpaceTools.create_task.execute!({ pageId: listId, title: 'New' }, toolOptions(member)) as { tasks: ReadTask[] };

  expect(result.tasks.map((t) => t.title).sort()).toEqual(['New', 'Visible']);
  expect(JSON.stringify(result)).not.toContain('Secret agent');
});
