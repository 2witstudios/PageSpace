/**
 * Deleting a task takes the pages below it to the trash with it, on both ways in: the REST route and the assistant's
 * delete_task. REAL Postgres, the real permission code and the real page mutations.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { buildTree } from '@pagespace/lib/content/tree-utils';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { DELETE as deleteTaskRoute } from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
import { POST as restoreRoute } from '@/app/api/pages/[pageId]/restore/route';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { broadcastPageEvent, broadcastTaskEvent } from '@/lib/websocket';
import { DESCENDANT_DELETE_REFUSED } from '@/services/api/page-trash-tree';
import { ensureTestDb } from '@/test/ensure-test-db';

type Mutation = typeof import('@/services/api/page-mutation-service');
const mutation = vi.hoisted(() => ({
  /** Called with each page before it is written; may throw. */
  before: null as null | ((pageId: string) => void | Promise<void>),
  /** What a page's deferred workflow trigger does. */
  fired: null as null | ((pageId: string) => void),
}));

vi.mock('@/services/api/page-mutation-service', async (load) => {
  const original = await load<Mutation>();
  return {
    ...original,
    applyPageMutation: (async (input) => {
      await mutation.before?.(input.pageId);
      const result = await original.applyPageMutation(input);
      return input.tx ? { ...result, deferredTrigger: () => mutation.fired?.(input.pageId) } : result;
    }) as Mutation['applyPageMutation'],
  };
});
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
type Task = { pageId: string; taskId: string };
const seeded: string[] = [];
let owner: Viewer;
let member: Viewer;
let driveId: string;
let listId: string;
let agentId: string;
let task: Record<'Parent' | 'Sub' | 'Deep' | 'Sibling', Task>;
let notes: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

const createTask = async (parentId: string, title: string): Promise<Task> => {
  const page = await factories.createPage(driveId, { title, type: 'TASK_LIST', parentId });
  const [row] = await db.insert(taskItems).values({ userId: owner.id, pageId: page.id }).returning();
  return { pageId: page.id, taskId: row.id };
};

beforeEach(async () => {
  mutation.before = null;
  mutation.fired = null;
  owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id)).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  listId = (await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST' })).id;
  await db.insert(taskLists).values({ userId: owner.id, pageId: listId, title: 'List' });
  await factories.createPagePermission(listId, member.id, { canView: true, canEdit: true });
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT' })).id;
  const parent = await createTask(listId, 'Parent');
  const sub = await createTask(parent.pageId, 'Sub');
  task = { Parent: parent, Sub: sub, Deep: await createTask(sub.pageId, 'Deep'), Sibling: await createTask(listId, 'Sibling') };
  notes = (await factories.createPage(driveId, { title: 'Notes', type: 'DOCUMENT', parentId: sub.pageId })).id;
  vi.mocked(broadcastTaskEvent).mockClear();
  vi.mocked(broadcastPageEvent).mockClear();
});

const requestAs = async (viewer: Viewer, method: string) => {
  const { token, hash, tokenPrefix } = generateToken('mcp');
  await db.insert(mcpTokens).values({ userId: viewer.id, tokenHash: hash, tokenPrefix, name: 'Key' });
  return new NextRequest('http://localhost/api', { method, headers: { authorization: `Bearer ${token}` } });
};

type Outcome = { ok: true; answer: string } | { ok: false; status: number | null; error: string };
const viaRoute = async (viewer: Viewer, { taskId }: Task): Promise<Outcome> => {
  const response = await deleteTaskRoute(await requestAs(viewer, 'DELETE'), { params: Promise.resolve({ pageId: listId, taskId }) });
  const body = (await response.json()) as { error?: string };
  return response.ok ? { ok: true, answer: JSON.stringify(body) } : { ok: false, status: response.status, error: body.error ?? '' };
};
const viaTool = async (viewer: Viewer, { taskId }: Task): Promise<Outcome> => {
  try {
    const answer = await pageSpaceTools.delete_task.execute!({ taskId }, {
      toolCallId: 'c',
      messages: [],
      experimental_context: { userId: viewer.id, accessActor: credentialActor(viewer.id, null) } as ToolExecutionContext,
    });
    return { ok: true, answer: JSON.stringify(answer) };
  } catch (error) {
    return { ok: false, status: null, error: (error as Error).message };
  }
};

const treePages = () => [task.Parent.pageId, task.Sub.pageId, task.Deep.pageId, notes];
const drivePages = () =>
  db.select({ id: pages.id, title: pages.title, parentId: pages.parentId, isTrashed: pages.isTrashed }).from(pages).where(eq(pages.driveId, driveId));
const trashedIds = async () => (await drivePages()).filter((page) => page.isTrashed).map((page) => page.id).sort();
const taskRow = ({ taskId }: Task) => db.query.taskItems.findFirst({ where: eq(taskItems.id, taskId) });
const triggerOf = ({ taskId }: Task) => db.query.taskTriggers.findFirst({ where: eq(taskTriggers.taskItemId, taskId) });
const workflowExists = async (id: string) => (await db.select({ id: workflows.id }).from(workflows).where(eq(workflows.id, id))).length === 1;
const addTrigger = async ({ taskId }: Task) => {
  const [workflow] = await db.insert(workflows)
    .values({ driveId, createdBy: owner.id, name: 'Run', agentPageId: agentId, prompt: 'Go', triggerType: 'cron', timezone: 'UTC' })
    .returning();
  await db.insert(taskTriggers).values({ taskItemId: taskId, workflowId: workflow.id, triggerType: 'due_date', nextRunAt: new Date('2030-01-01') });
  await db.update(taskItems).set({ metadata: { kept: 1, triggerTypes: ['due_date'], hasTrigger: true } }).where(eq(taskItems.id, taskId));
  return workflow.id;
};
const pageEvents = () => vi.mocked(broadcastPageEvent).mock.calls.map(([event]) => event);

const expectNothingHappened = async () => {
  expect(await trashedIds()).toEqual([]);
  expect(await taskRow(task.Parent)).toBeDefined();
  expect(broadcastPageEvent).not.toHaveBeenCalled();
  expect(broadcastTaskEvent).not.toHaveBeenCalled();
};

describe.each([
  ['DELETE route', viaRoute],
  ['delete_task tool', viaTool],
])('%s', (name, remove) => {
  it('should trash every page below the task and leave none at the top of the drive', async () => {
    expect(await remove(owner, task.Parent)).toMatchObject({ ok: true });

    expect(await trashedIds()).toEqual(treePages().sort());
    const live = (await drivePages()).filter((page) => !page.isTrashed);
    expect(buildTree(live).map((page) => page.title).sort()).toEqual(['Agent', 'List']);
  });

  it('should delete only the row of the task itself, as deleting a page keeps the rows of the tasks in it', async () => {
    await remove(owner, task.Parent);

    expect(await taskRow(task.Parent)).toBeUndefined();
    for (const kept of [task.Sub, task.Deep, task.Sibling]) expect(await taskRow(kept)).toBeDefined();
  });

  it('should tell open clients about the task and every page that went', async () => {
    await remove(owner, task.Parent);

    expect(vi.mocked(broadcastTaskEvent).mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ type: 'task_deleted', taskId: task.Parent.taskId, pageId: listId }),
    ]);
    expect(pageEvents()).toHaveLength(4);
    expect(pageEvents()).toEqual(expect.arrayContaining([
      expect.objectContaining({ driveId, operation: 'trashed', pageId: task.Parent.pageId, parentId: listId }),
      expect.objectContaining({ driveId, operation: 'trashed', pageId: task.Sub.pageId, parentId: task.Parent.pageId }),
      expect.objectContaining({ driveId, operation: 'trashed', pageId: task.Deep.pageId, parentId: task.Sub.pageId }),
      expect.objectContaining({ driveId, operation: 'trashed', pageId: notes, parentId: task.Sub.pageId }),
    ]));
  });

  it('should refuse the whole when the caller may not delete one page below', async () => {
    const workflowId = await addTrigger(task.Deep);
    await factories.createPagePermission(task.Sub.pageId, member.id, { canView: true, canEdit: true, canDelete: true });
    await factories.createPagePermission(notes, member.id, { canView: true, canEdit: true, canDelete: true });

    const outcome = await remove(member, task.Parent);

    expect(outcome).toMatchObject({ ok: false, status: name === 'DELETE route' ? 403 : null, error: expect.stringContaining(DESCENDANT_DELETE_REFUSED) });
    await expectNothingHappened();
    expect(await triggerOf(task.Deep)).toMatchObject({ isEnabled: true, workflowId });
  });

  it('should let the caller delete a task with sub-tasks when they may delete every page below', async () => {
    for (const id of [task.Sub.pageId, task.Deep.pageId, notes]) {
      await factories.createPagePermission(id, member.id, { canView: true, canDelete: true });
    }
    expect(await remove(member, task.Parent)).toMatchObject({ ok: true });
    expect(await trashedIds()).toEqual(treePages().sort());
  });

  it('should ask only for edit on the list when the task has nothing live below it', async () => {
    const gone = await createTask(task.Sibling.pageId, 'Trashed before');
    await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, gone.pageId));

    expect(await remove(member, task.Sibling)).toMatchObject({ ok: true });

    expect(await trashedIds()).toEqual([task.Sibling.pageId, gone.pageId].sort());
    expect(await taskRow(task.Sibling)).toBeUndefined();
    expect(pageEvents().map((event) => event.pageId)).toEqual([task.Sibling.pageId]);
  });

  it('should undo everything when the last page fails', async () => {
    const parentWorkflow = await addTrigger(task.Parent);
    await addTrigger(task.Sub);
    const fired: string[] = [];
    mutation.fired = (pageId) => fired.push(pageId);
    const written: string[] = [];
    mutation.before = (pageId) => {
      if (pageId === task.Parent.pageId) throw new Error('storage is down');
      written.push(pageId);
    };

    const outcome = await remove(owner, task.Parent).catch((error: Error) => ({ ok: false, error: error.message }));

    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('storage is down') });
    expect(written).toHaveLength(3);
    await expectNothingHappened();
    expect(await workflowExists(parentWorkflow)).toBe(true);
    expect(await triggerOf(task.Parent)).toMatchObject({ isEnabled: true });
    expect(await triggerOf(task.Sub)).toMatchObject({ isEnabled: true });
    expect(fired).toEqual([]);
  });

  it('should change nothing and say to try again when a page below is edited meanwhile', async () => {
    await addTrigger(task.Deep);
    mutation.before = async (pageId) => {
      if (pageId === task.Sub.pageId) await db.update(pages).set({ revision: 7 }).where(eq(pages.id, pageId));
    };

    expect(await remove(owner, task.Parent)).toMatchObject(name === 'DELETE route'
      ? { ok: false, status: 409, error: 'Page was modified since your last read' }
      : { ok: false, error: expect.stringContaining('retry the delete') });

    await expectNothingHappened();
    expect(await triggerOf(task.Deep)).toMatchObject({ isEnabled: true });
  });

  it('should have the task row and triggers settled before the first page write takes the activity log lock', async () => {
    // Inside the open transaction another connection cannot see the delete, but it cannot lock the row either.
    let rowLocked: boolean | null = null;
    mutation.before = async () => {
      rowLocked ??= await db.select({ id: taskItems.id }).from(taskItems).where(eq(taskItems.id, task.Parent.taskId)).for('update', { noWait: true })
        .then(() => false, () => true);
    };
    await remove(owner, task.Parent);
    expect(rowLocked).toBe(true);
  });

  it('should fire the deferred workflow triggers of every page only once the delete has committed', async () => {
    const seen: Array<Promise<string[]>> = [];
    mutation.fired = () => seen.push(trashedIds());

    await remove(owner, task.Parent);

    expect(await Promise.all(seen)).toEqual(Array(4).fill(treePages().sort()));
  });

  it('should record the pages that went as one change', async () => {
    await remove(owner, task.Parent);

    const logged = await db.select({ pageId: activityLogs.pageId, group: activityLogs.changeGroupId, isAi: activityLogs.isAiGenerated })
      .from(activityLogs).where(and(eq(activityLogs.driveId, driveId), eq(activityLogs.operation, 'trash')));
    expect(logged.map((entry) => entry.pageId).sort()).toEqual(treePages().sort());
    expect(new Set(logged.map((entry) => entry.group)).size).toBe(1);
    expect(logged.every((entry) => entry.isAi === (name !== 'DELETE route'))).toBe(true);
  });

  it('should delete the triggers of the task and switch off those below it', async () => {
    const parentWorkflow = await addTrigger(task.Parent);
    const deepWorkflow = await addTrigger(task.Deep);
    await addTrigger(task.Sibling);

    await remove(owner, task.Parent);

    expect(await workflowExists(parentWorkflow)).toBe(false);
    expect(await triggerOf(task.Parent)).toBeUndefined();
    expect(await workflowExists(deepWorkflow)).toBe(true);
    expect(await triggerOf(task.Deep)).toMatchObject({ isEnabled: false, lastFireError: 'Task moved to trash' });
    expect((await taskRow(task.Deep))?.metadata).toEqual({ kept: 1, triggerTypes: [], hasTrigger: false });
    expect(await triggerOf(task.Sibling)).toMatchObject({ isEnabled: true });
  });

  it('should bring the sub-tasks back with their details, triggers off, when the page is restored', async () => {
    await addTrigger(task.Sub);
    await db.update(taskItems).set({ status: 'in_progress', priority: 'high' }).where(eq(taskItems.id, task.Sub.taskId));
    await remove(owner, task.Parent);

    const restored = await restoreRoute(await requestAs(owner, 'POST'), { params: Promise.resolve({ pageId: task.Parent.pageId }) });

    expect(restored.status).toBe(200);
    expect(await trashedIds()).toEqual([]);
    expect(await taskRow(task.Parent)).toBeUndefined();
    expect(await taskRow(task.Sub)).toMatchObject({ status: 'in_progress', priority: 'high' });
    expect(await triggerOf(task.Sub)).toMatchObject({ isEnabled: false });
  });
});
