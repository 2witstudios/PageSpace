/**
 * Trashing a page or a drive switches off the triggers of the tasks in it, whichever route trashed it, and restoring
 * leaves them off. A drive's schedules and calendar triggers stay on instead, and pass over what they missed. REAL Postgres, the real routes, tools, permission code and page mutations. The workflow executor is
 * faked, so a trigger that fires is only counted. What the cron does with one still armed is in
 * lib/workflows/__tests__/automation-executors-spend.integration.test.ts, the one file that runs that cron.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { factories } from '@pagespace/db/test/factories';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { restoreDrive } from '@pagespace/lib/services/drive-service';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

type Mutation = typeof import('@/services/api/page-mutation-service');
const caller = vi.hoisted(() => ({ auth: null as unknown }));
/** Called with each page before it is written; may throw. */
const mutation = vi.hoisted(() => ({ before: null as null | ((pageId: string) => void | Promise<void>) }));

vi.mock('@/lib/auth', async (load) => ({
  ...(await load<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/services/api/page-mutation-service', async (load) => {
  const original = await load<Mutation>();
  return {
    ...original,
    applyPageMutation: (async (input) => {
      await mutation.before?.(input.pageId);
      return original.applyPageMutation(input);
    }) as Mutation['applyPageMutation'],
  };
});
vi.mock('@/lib/workflows/workflow-executor', async (load) => ({
  ...(await load<typeof import('@/lib/workflows/workflow-executor')>()),
  executeWorkflow: vi.fn(async () => ({ success: true, durationMs: 1 })),
}));
vi.mock('@/lib/websocket', async (load) => {
  const actual = await load<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => undefined) : value]));
});
// Page saves write to object storage, which the test has none of
vi.mock('@pagespace/lib/services/page-content-store', async (load) => ({
  ...(await load<object>()),
  writePageContent: vi.fn(async () => ({ ref: 'ref', size: 0 })),
  readPageContent: vi.fn(async () => ''),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (load) => ({
  ...(await load<object>()),
  createPageVersion: vi.fn(async (input: { pageId: string; driveId: string }, options?: { tx?: typeof db }) => {
    const { pageVersions } = await import('@pagespace/db/schema/versioning');
    const { db: pool } = await import('@pagespace/db/db');
    const [version] = await (options?.tx ?? pool).insert(pageVersions)
      .values({ pageId: input.pageId, driveId: input.driveId, source: 'system', contentRef: 'ref', contentSize: 0, pageRevision: 0 }).returning({ id: pageVersions.id });
    return { id: version.id, contentRef: 'ref', contentSize: 0 };
  }),
}));

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { POST as rollbackRoute } from '@/app/api/activities/[activityId]/rollback/route';
import { POST as restoreBackupRoute } from '@/app/api/drives/[driveId]/backups/[backupId]/restore/route';
import { DELETE as deleteDriveRoute } from '@/app/api/drives/[driveId]/route';
import { POST as restoreDriveRoute } from '@/app/api/drives/[driveId]/restore/route';
import { DELETE as deletePageRoute } from '@/app/api/pages/[pageId]/route';
import { POST as restorePageRoute } from '@/app/api/pages/[pageId]/restore/route';
import { DELETE as bulkDeleteRoute } from '@/app/api/pages/bulk-delete/route';
import { GET as getTriggersRoute, PUT as putTriggerRoute } from '@/app/api/tasks/[taskId]/triggers/route';
import { fireCompletionTrigger } from '@/lib/workflows/task-trigger-helpers';
import { executeWorkflow } from '@/lib/workflows/workflow-executor';
import { createDriveBackup } from '@/services/api/drive-backup-service';
import { ensureTestDb } from '@/test/ensure-test-db';

const DUE = new Date('2040-01-01');
const PAGE_REASON = 'Task moved to trash';
const DRIVE_REASON = 'Drive moved to trash';

type Task = { pageId: string; taskId: string };
type Name = 'Parent' | 'Sub' | 'Sibling';
const seeded: string[] = [];
let owner: string;
let driveId: string;
let driveName: string;
let listId: string;
let agentId: string;
let task: Record<Name, Task>;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length === 0) return;
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const createTask = async (parentId: string, title: string): Promise<Task> => {
  const page = await factories.createPage(driveId, { title, type: 'TASK_LIST', parentId, content: '' });
  const [row] = await db.insert(taskItems).values({ userId: owner, pageId: page.id, dueDate: DUE, metadata: { kept: 1, triggerTypes: ['due_date'], hasTrigger: true } }).returning();
  return { pageId: page.id, taskId: row.id };
};
const addTrigger = async ({ taskId }: Task, triggerType: 'due_date' | 'completion' = 'due_date') => {
  const [workflow] = await db.insert(workflows)
    .values({ driveId, createdBy: owner, name: 'Run', agentPageId: agentId, prompt: 'Go', triggerType: 'cron', timezone: 'UTC' }).returning();
  await db.insert(taskTriggers).values({ taskItemId: taskId, workflowId: workflow.id, triggerType, nextRunAt: triggerType === 'due_date' ? DUE : null });
};

beforeEach(async () => {
  mutation.before = null;
  vi.mocked(executeWorkflow).mockClear();
  owner = (await factories.createUser()).id;
  seeded.push(owner);
  caller.auth = { tokenType: 'session', userId: owner, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 } satisfies AuthResult;
  ({ id: driveId, name: driveName } = await factories.createDrive(owner));
  listId = (await factories.createPage(driveId, { title: 'List', type: 'TASK_LIST', content: '' })).id;
  await db.insert(taskLists).values({ userId: owner, pageId: listId, title: 'List' });
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT', content: '' })).id;
  const parent = await createTask(listId, 'Parent');
  task = { Parent: parent, Sub: await createTask(parent.pageId, 'Sub'), Sibling: await createTask(listId, 'Sibling') };
  for (const each of Object.values(task)) await addTrigger(each);
});

const request = (method: string, body?: object) =>
  new Request('http://localhost/api', { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
const ok = async (response: Response) => {
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response;
};
const callTool = async (name: 'trash_page' | 'restore_page' | 'trash_drive' | 'restore_drive', input: object) => {
  await (pageSpaceTools[name].execute as (input: object, options: object) => Promise<unknown>)(input, {
    toolCallId: 'call', messages: [], experimental_context: { userId: owner, accessActor: credentialActor(owner, null) } as ToolExecutionContext,
  });
};
/** Undo a recorded change, through the route. */
const undo = async (row: Partial<typeof activityLogs.$inferInsert>) => {
  const [{ id }] = await db.insert(activityLogs).values({
    id: createId(), userId: owner, actorEmail: 'someone@example.com', operation: 'create', resourceType: 'page', resourceId: driveId, driveId, ...row,
  }).returning({ id: activityLogs.id });
  const { status, message } = await (await ok(await rollbackRoute(
    request('POST', { context: row.resourceType === 'drive' ? 'drive' : 'page', force: true }), params({ activityId: id }),
  ))).json() as { status?: string; message?: string };
  if (status === 'failed') throw new Error(message);
};
const trashedRow = { updatedFields: ['isTrashed'], previousValues: { isTrashed: false }, newValues: { isTrashed: true } };
const restoredRow = { updatedFields: ['isTrashed'], previousValues: { isTrashed: true }, newValues: { isTrashed: false } };
const redoOfTrash = { ...restoredRow, operation: 'rollback' as const, rollbackSourceOperation: 'trash' as const };
const ofPage = (pageId: string) => ({ resourceType: 'page' as const, resourceId: pageId, pageId });
const ofDrive = () => ({ resourceType: 'drive' as const, resourceId: driveId });

const isTrashed = async (pageId: string) => (await db.select({ is: pages.isTrashed }).from(pages).where(eq(pages.id, pageId)))[0]?.is;
const driveTrashed = async () => (await db.select({ is: drives.isTrashed }).from(drives).where(eq(drives.id, driveId)))[0]?.is;
const triggerOf = ({ taskId }: Task) => db.query.taskTriggers.findFirst({ where: eq(taskTriggers.taskItemId, taskId) });
/** Each task's trigger: 'on', or the reason it is off. */
const triggers = async () => Object.fromEntries(await Promise.all((Object.keys(task) as Name[]).map(async (name) => {
  const row = await triggerOf(task[name]);
  return [name, !row ? 'gone' : row.isEnabled ? 'on' : row.lastFireError];
})));
const metadataOf = async ({ taskId }: Task) => (await db.query.taskItems.findFirst({ where: eq(taskItems.id, taskId) }))?.metadata;

const pageRoute = async (pageId: string, trashChildren: boolean) => { await ok(await deletePageRoute(request('DELETE', { trash_children: trashChildren }), params({ pageId }))); };
const bulkRoute = async (pageId: string, trashChildren: boolean) => { await ok(await bulkDeleteRoute(request('DELETE', { pageIds: [pageId], trashChildren }))); };
const pageTool = (id: string, withChildren: boolean) => callTool('trash_page', { id, withChildren });
const PAGE_ROUTES = [['DELETE page', pageRoute], ['bulk delete', bulkRoute], ['trash_page tool', pageTool]] as const;

describe.each(PAGE_ROUTES)('%s', (_name, trash) => {
  it('with what is below it switches off the triggers of every task that went, and no other', async () => {
    await addTrigger(task.Sub, 'completion');
    await trash(task.Parent.pageId, true);

    expect([await isTrashed(task.Parent.pageId), await isTrashed(task.Sub.pageId), await isTrashed(task.Sibling.pageId)]).toEqual([true, true, false]);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: PAGE_REASON, Sibling: 'on' });
    const ofSub = await db.select().from(taskTriggers).where(eq(taskTriggers.taskItemId, task.Sub.taskId));
    expect(ofSub.map((row) => row.isEnabled)).toEqual([false, false]);
    expect(await metadataOf(task.Sub)).toEqual({ kept: 1, triggerTypes: [], hasTrigger: false });
    expect(await metadataOf(task.Sibling)).toEqual({ kept: 1, triggerTypes: ['due_date'], hasTrigger: true });
  });

  it('switches off the triggers of tasks below a page that is no task itself', async () => {
    await trash(listId, true);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: PAGE_REASON, Sibling: PAGE_REASON });
  });

  it('alone switches off only its own task, not those of the pages that move up', async () => {
    await trash(task.Parent.pageId, false);

    expect([await isTrashed(task.Parent.pageId), await isTrashed(task.Sub.pageId)]).toEqual([true, false]);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: 'on', Sibling: 'on' });
  });
});

describe.each([
  ['DELETE page', pageRoute],
  ['trash_page tool', pageTool],
] as const)('%s, in one transaction', (_name, trash) => {
  it.each([true, false])('leaves every trigger on when the trash fails (children too: %s)', async (withChildren) => {
    mutation.before = (pageId) => { if (pageId === task.Parent.pageId) throw new Error('storage is down'); };
    await expect(trash(task.Parent.pageId, withChildren)).rejects.toThrow();

    expect(await isTrashed(task.Parent.pageId)).toBe(false);
    expect(await triggers()).toEqual({ Parent: 'on', Sub: 'on', Sibling: 'on' });
  });

  it.each([true, false])('settles the triggers before the first page write takes the activity log lock (children too: %s)', async (withChildren) => {
    let rowLocked: boolean | null = null;
    mutation.before = async () => {
      rowLocked ??= await db.select({ id: taskTriggers.id }).from(taskTriggers).where(eq(taskTriggers.taskItemId, task.Parent.taskId)).for('update', { noWait: true })
        .then(() => false, () => true);
    };
    await trash(task.Parent.pageId, withChildren);
    expect(rowLocked).toBe(true);
  });
});

describe('undo and redo', () => {
  it.each([
    ['undoing the creation of a page', { operation: 'create' as const }],
    ['redoing the trash of a page', redoOfTrash],
    ['undoing the restore of a page', { ...restoredRow, operation: 'update' as const }],
  ])('%s switches off its own task only', async (_name, row) => {
    await undo({ ...ofPage(task.Parent.pageId), ...row });

    expect([await isTrashed(task.Parent.pageId), await isTrashed(task.Sub.pageId)]).toEqual([true, false]);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: 'on', Sibling: 'on' });
  });

  it('undoing the trash of a page leaves its triggers off', async () => {
    await pageRoute(task.Parent.pageId, false);
    await undo({ ...ofPage(task.Parent.pageId), ...trashedRow, operation: 'trash' });

    expect(await isTrashed(task.Parent.pageId)).toBe(false);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: 'on', Sibling: 'on' });
  });
});

const DRIVE_ROUTES: [string, () => Promise<unknown>][] = [
  ['DELETE drive', async () => ok(await deleteDriveRoute(request('DELETE'), params({ driveId })))],
  ['trash_drive tool', () => callTool('trash_drive', { id: driveId, confirmDriveName: driveName })],
  ['undoing the creation of a drive', () => undo({ ...ofDrive(), operation: 'create' })],
  ['redoing the trash of a drive', () => undo({ ...ofDrive(), ...redoOfTrash })],
  ['undoing the restore of a drive', () => undo({ ...ofDrive(), ...restoredRow, operation: 'update' })],
];
it.each(DRIVE_ROUTES)('%s switches off the triggers of every task in it, and of no other drive', async (_name, trash) => {
  const here = driveId;
  driveId = (await factories.createDrive(owner)).id;
  const elsewhere = await createTask((await factories.createPage(driveId, { type: 'TASK_LIST', content: '' })).id, 'Elsewhere');
  await addTrigger(elsewhere);
  driveId = here;

  await trash();

  expect(await driveTrashed()).toBe(true);
  expect(await triggers()).toEqual({ Parent: DRIVE_REASON, Sub: DRIVE_REASON, Sibling: DRIVE_REASON });
  expect(await metadataOf(task.Sub)).toEqual({ kept: 1, triggerTypes: [], hasTrigger: false });
  expect(await triggerOf(elsewhere)).toMatchObject({ isEnabled: true });
});

it('restoring a backup switches off the tasks it puts in the trash: those it has in the trash, and those it does not have', async () => {
  await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, task.Sibling.pageId));
  const { backupId } = await createDriveBackup(driveId, credentialActor(owner, null), {}) as { backupId: string };
  await db.update(pages).set({ isTrashed: false, trashedAt: null, stateHash: 'later' }).where(eq(pages.id, task.Sibling.pageId));
  const added = await createTask(listId, 'Added');
  await addTrigger(added);

  await ok(await restoreBackupRoute(request('POST'), params({ driveId, backupId })));

  expect([await isTrashed(task.Sibling.pageId), await isTrashed(added.pageId), await isTrashed(task.Parent.pageId)]).toEqual([true, true, false]);
  expect(await triggers()).toEqual({ Parent: 'on', Sub: 'on', Sibling: PAGE_REASON });
  expect(await triggerOf(added)).toMatchObject({ isEnabled: false, lastFireError: PAGE_REASON });
});

describe('restoring', () => {
  const shown = async ({ taskId }: Task) => {
    const body = await (await ok(await getTriggersRoute(request('GET'), params({ taskId })))).json() as { triggers: { isEnabled: boolean; lastFireError: string | null }[] };
    return body.triggers.map(({ isEnabled, lastFireError }) => ({ isEnabled, lastFireError }));
  };
  const saveAgain = async ({ taskId }: Task) =>
    ok(await putTriggerRoute(request('PUT', { triggerType: 'due_date', agentPageId: agentId, prompt: 'Go' }), params({ taskId })));

  it.each([
    ['restore route', async () => ok(await restorePageRoute(request('POST'), params({ pageId: task.Parent.pageId })))],
    ['restore_page tool', () => callTool('restore_page', { id: task.Parent.pageId })],
  ] as [string, () => Promise<unknown>][])('a page (%s) leaves its triggers off, says why, and saving one again arms it', async (_name, restore) => {
    await pageRoute(task.Parent.pageId, true);
    await restore();

    expect([await isTrashed(task.Parent.pageId), await isTrashed(task.Sub.pageId)]).toEqual([false, false]);
    expect(await triggers()).toEqual({ Parent: PAGE_REASON, Sub: PAGE_REASON, Sibling: 'on' });
    expect(await shown(task.Parent)).toEqual([{ isEnabled: false, lastFireError: PAGE_REASON }]);

    await saveAgain(task.Parent);
    expect(await triggers()).toEqual({ Parent: 'on', Sub: PAGE_REASON, Sibling: 'on' });
  });

  it.each([
    ['restore route', async () => ok(await restoreDriveRoute(request('POST'), params({ driveId })))],
    ['restore_drive tool', () => callTool('restore_drive', { id: driveId })],
  ] as [string, () => Promise<unknown>][])('a drive (%s) leaves its triggers off, says why, and saving one again arms it', async (_name, restore) => {
    await ok(await deleteDriveRoute(request('DELETE'), params({ driveId })));
    await restore();

    expect(await driveTrashed()).toBe(false);
    expect(await triggers()).toEqual({ Parent: DRIVE_REASON, Sub: DRIVE_REASON, Sibling: DRIVE_REASON });
    expect(await shown(task.Parent)).toEqual([{ isEnabled: false, lastFireError: DRIVE_REASON }]);

    await saveAgain(task.Parent);
    expect(await triggers()).toMatchObject({ Parent: 'on', Sub: DRIVE_REASON });
  });
});

describe('the schedules and calendar triggers of a drive that comes back', () => {
  const PAST = new Date(Date.now() - 3 * 86_400_000);
  const LATER = new Date('2040-01-01');
  const schedule = async (nextRunAt: Date | null, extra: Partial<typeof workflows.$inferInsert> = {}) =>
    (await db.insert(workflows).values({ driveId, createdBy: owner, name: 'Digest', agentPageId: agentId, prompt: 'Go', cronExpression: '0 9 * * *', timezone: 'Europe/Oslo', nextRunAt, ...extra }).returning())[0].id;
  const scheduleOf = async (id: string) => (await db.select({ isEnabled: workflows.isEnabled, nextRunAt: workflows.nextRunAt }).from(workflows).where(eq(workflows.id, id)))[0];
  const occurrence = async (triggerAt: Date) => {
    const workflowId = await schedule(null, { cronExpression: null });
    const [event] = await db.insert(calendarEvents).values({ driveId, createdById: owner, title: 'Standup', startAt: triggerAt, endAt: triggerAt }).returning();
    return (await db.insert(calendarTriggers).values({ workflowId, calendarEventId: event.id, driveId, scheduledById: owner, triggerAt }).returning())[0].id;
  };
  const runsOf = (triggerId: string) =>
    db.select({ status: workflowRuns.status, error: workflowRuns.error }).from(workflowRuns).where(eq(workflowRuns.sourceId, triggerId));

  it.each([
    ['restore route', async () => ok(await restoreDriveRoute(request('POST'), params({ driveId })))],
    ['restore_drive tool', () => callTool('restore_drive', { id: driveId })],
    ['undoing the trash of a drive', () => undo({ ...ofDrive(), ...trashedRow, operation: 'trash' })],
    ['redoing the restore of a drive', () => undo({ ...ofDrive(), ...trashedRow, operation: 'rollback', rollbackSourceOperation: 'update' })],
  ] as [string, () => Promise<unknown>][])('%s: what came due in the trash is passed over, what is still to come stays', async (_name, restore) => {
    const ahead = await schedule(LATER);
    await ok(await deleteDriveRoute(request('DELETE'), params({ driveId })));
    // Trashing switches no schedule off
    expect(await scheduleOf(ahead)).toEqual({ isEnabled: true, nextRunAt: LATER });

    // Overdue rows only in drives in the trash: another file may run the crons on this database.
    const [missed, off, broken] = [
      await schedule(PAST), await schedule(null, { isEnabled: false }), await schedule(PAST, { cronExpression: 'not a schedule' }),
    ];
    const [missedDay, dayAhead, dayThatRan] = [await occurrence(PAST), await occurrence(LATER), await occurrence(PAST)];
    const [ran] = await db.select().from(calendarTriggers).where(eq(calendarTriggers.id, dayThatRan));
    await db.insert(workflowRuns).values({ workflowId: ran.workflowId, sourceTable: 'calendarTriggers', sourceId: dayThatRan, status: 'success' });
    const here = driveId;
    driveId = (await factories.createDrive(owner, { isTrashed: true, trashedAt: new Date() })).id;
    const elsewhere = await schedule(PAST);
    driveId = here;

    const restoredAt = Date.now();
    await restore();

    expect(await driveTrashed()).toBe(false);
    const next = await scheduleOf(missed);
    expect(next.isEnabled).toBe(true);
    expect(next.nextRunAt!.getTime()).toBeGreaterThan(restoredAt);
    expect(next.nextRunAt!.getTime()).toBeLessThanOrEqual(Date.now() + 25 * 3_600_000);
    expect(await scheduleOf(ahead)).toEqual({ isEnabled: true, nextRunAt: LATER });
    expect(await scheduleOf(off)).toEqual({ isEnabled: false, nextRunAt: null });
    expect(await scheduleOf(broken)).toEqual({ isEnabled: true, nextRunAt: null });
    expect(await scheduleOf(elsewhere)).toEqual({ isEnabled: true, nextRunAt: PAST });
    expect(await runsOf(missedDay)).toEqual([{ status: 'cancelled', error: DRIVE_REASON }]);
    expect(await runsOf(dayAhead)).toEqual([]);
    expect(await runsOf(dayThatRan)).toEqual([{ status: 'success', error: null }]);
  });

  it('restoring a drive that is back already leaves what is due alone', async () => {
    // Switched off, so no cron of another file takes it.
    const due = await schedule(PAST, { isEnabled: false });
    await restoreDrive(driveId);
    expect(await scheduleOf(due)).toEqual({ isEnabled: false, nextRunAt: PAST });
  });

  it('a drive with more missed days than one insert holds comes back, each day passed over', async () => {
    const first = await occurrence(LATER);
    const [{ workflowId, calendarEventId }] = await db.select().from(calendarTriggers).where(eq(calendarTriggers.id, first));
    await ok(await deleteDriveRoute(request('DELETE'), params({ driveId })));
    const days = Array.from({ length: 1001 }, (_, day) => new Date(PAST.getTime() - day * 60_000));
    await db.insert(calendarTriggers).values(days.map((at) => ({ workflowId, calendarEventId, driveId, scheduledById: owner, triggerAt: at, occurrenceDate: at })));

    await ok(await restoreDriveRoute(request('POST'), params({ driveId })));

    expect(await db.$count(workflowRuns, eq(workflowRuns.workflowId, workflowId))).toBe(1001);
  });
});

describe('completing a task whose trigger was still on when it went to the trash', () => {
  const completionOf = async () =>
    (await db.select().from(taskTriggers).where(eq(taskTriggers.taskItemId, task.Parent.taskId))).find((row) => row.triggerType === 'completion');

  it.each([
    ['page', PAGE_REASON, () => db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, task.Parent.pageId))],
    ['drive', DRIVE_REASON, () => db.update(drives).set({ isTrashed: true, trashedAt: new Date() }).where(eq(drives.id, driveId))],
  ] as [string, string, () => Promise<unknown>][])('runs nothing and switches the trigger off (%s in the trash)', async (_name, reason, putInTrash) => {
    await addTrigger(task.Parent, 'completion');
    await putInTrash();

    await fireCompletionTrigger(task.Parent.taskId);

    expect(executeWorkflow).not.toHaveBeenCalled();
    expect(await completionOf()).toMatchObject({ isEnabled: false, lastFireError: reason });
  });

  it('still runs for a task that is not in the trash', async () => {
    await addTrigger(task.Parent, 'completion');
    await fireCompletionTrigger(task.Parent.taskId);
    expect(executeWorkflow).toHaveBeenCalledTimes(1);
  });
});
