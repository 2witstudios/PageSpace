// @vitest-environment node
/**
 * The workflows of the drive an agent leaves that use it are switched off by the move, and say why — REAL Postgres,
 * the move, the crons that would start them, and the routes and tools that switch them on again. Only the start of a
 * run is replaced: no model is asked.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows, type WorkflowStep } from '@pagespace/db/schema/workflows';
import { zoomConnections } from '@pagespace/db/schema/zoom';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import type { WorkflowExecutionInput } from '@/lib/workflows/workflow-executor';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const run = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ success: true, durationMs: 1 })));
const failing = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/auth/cron-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/cron-auth')>()),
  validateSignedCronRequest: () => null,
}));
// Whole, not over the original: loading that one imports files that would keep the real one.
vi.mock('@/lib/workflows/workflow-executor', () => ({ executeWorkflow: run }));
vi.mock('@pagespace/lib/billing/credit-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/billing/credit-gate')>()),
  canConsumeAI: vi.fn(async () => ({ allowed: true, reason: 'ok' })),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
vi.mock('@/services/api/task-sync-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api/task-sync-service')>();
  return {
    ...actual,
    // Late in the move's transaction, for what a failed move leaves.
    scrubDriveScopedTaskAssociations: (async (...args) => {
      await actual.scrubDriveScopedTaskAssociations(...args);
      if (failing.on) throw new Error('the move fails');
    }) as typeof actual.scrubDriveScopedTaskAssociations,
  };
});
// Written fire-and-forget after the response; they would race this file's cleanup.
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPageActivity: vi.fn(),
  logPermissionActivity: vi.fn(async () => undefined),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  audit,
  auditRequest: vi.fn(),
}));

import { POST as bulkMove } from '../bulk-move/route';
import { POST as moveCheck } from '../move-check/route';
import { GET as listWorkflows } from '../../workflows/route';
import { PATCH as patchWorkflow } from '../../workflows/[workflowId]/route';
import { POST as runWorkflow } from '../../workflows/[workflowId]/run/route';
import { GET as readEventTrigger, PUT as saveEventTrigger } from '../../calendar/events/[eventId]/triggers/route';
import { POST as addZoomTrigger } from '../../integrations/zoom/triggers/route';
import { PATCH as patchZoomTrigger } from '../../integrations/zoom/triggers/[id]/route';
import { POST as workflowCron } from '../../cron/workflows/route';
import { POST as calendarCron } from '../../cron/calendar-triggers/route';
import { workflowTools } from '@/lib/ai/tools/workflow-tools';
import { fireCompletionTrigger } from '@/lib/workflows/task-trigger-helpers';
import { restoreDrive, trashDrive } from '@pagespace/lib/services/drive-service';
import { countWorkflowsLeftBy, switchOffWorkflowsLeftBy } from '@pagespace/lib/agents/agent-workflows';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const REASON = 'Its agent and its workflow are no longer in the same drive.';
const HOUR = 3_600_000;
const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
/** `agent` lives in `from` and moves to `to`; `other` stays in `from`. */
let w: { owner: string; from: string; to: string; agent: string; other: string };

const post = (path: string, body: object, method = 'POST') =>
  new Request(`http://localhost/api/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const at = <K extends string>(key: K, id: string) => ({ params: Promise.resolve({ [key]: id } as Record<K, string>) });
const move = async (...pageIds: string[]) => {
  const response = await bulkMove(post('pages/bulk-move', { pageIds, targetDriveId: w.to, targetParentId: null }));
  return { status: response.status, movedAgents: (await response.json()).movedAgents };
};
const check = async (...pageIds: string[]) => (await (await moveCheck(post('pages/move-check', { pageIds, targetDriveId: w.to }))).json()).movedAgents;
const agentIn = async (driveId: string) => (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT' })).id;
const join = (agentPageId: string, driveId: string) => db.insert(driveAgentMembers).values({ driveId, agentPageId, role: 'MEMBER', addedBy: w.owner });

const workflow = async (over: Partial<typeof workflows.$inferInsert> = {}) => (await db.insert(workflows).values({
  driveId: w.from, createdBy: w.owner, name: 'Digest', prompt: 'summarize', agentPageId: w.agent,
  cronExpression: '0 * * * *', nextRunAt: new Date(Date.now() - 1000), ...over,
}).returning())[0].id;
const event = async (over: Partial<typeof workflows.$inferInsert> = {}, when = new Date(Date.now() - 1000)) => {
  const id = await workflow({ cronExpression: null, nextRunAt: null, ...over });
  const driveId = over.driveId ?? w.from;
  const [row] = await db.insert(calendarEvents).values({ driveId, createdById: w.owner, title: 'Standup', startAt: when, endAt: new Date(when.getTime() + HOUR) }).returning();
  const [trigger] = await db.insert(calendarTriggers).values({ workflowId: id, calendarEventId: row.id, driveId, scheduledById: w.owner, triggerAt: when }).returning();
  return { id, eventId: row.id, triggerId: trigger.id };
};
const task = async (agentPageId = w.agent) => {
  const list = await factories.createPage(w.from, { title: 'Tasks', type: 'TASK_LIST' });
  await db.insert(taskLists).values({ userId: w.owner, pageId: list.id, title: 'Tasks' });
  const page = await factories.createPage(w.from, { title: 'Task', type: 'TASK_LIST', parentId: list.id });
  const [item] = await db.insert(taskItems).values({ userId: w.owner, pageId: page.id }).returning();
  const id = await workflow({ cronExpression: null, nextRunAt: null, agentPageId });
  const [trigger] = await db.insert(taskTriggers).values({ workflowId: id, taskItemId: item.id, triggerType: 'completion' }).returning();
  return { id, listId: list.id, taskId: item.id, triggerId: trigger.id };
};
const isOn = async (id: string) => (await db.select().from(workflows).where(eq(workflows.id, id)))[0].isEnabled;
const switchOn = async (id: string, over: object = {}) => {
  const response = await patchWorkflow(post(`workflows/${id}`, { isEnabled: true, ...over }, 'PATCH'), at('workflowId', id));
  return { status: response!.status, body: await response!.json() };
};
/** The runs that were started, by workflow. */
const started = () => run.mock.calls.map(([input]) => (input as WorkflowExecutionInput).workflowId);

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('move-agent-workflows.integration.test.ts', error);
  }
});
beforeEach(async () => {
  if (!dbAvailable) return;
  vi.clearAllMocks();
  failing.on = false;
  const owner = (await factories.createUser()).id;
  created.userIds.push(owner);
  const [from, to] = [(await factories.createDrive(owner)).id, (await factories.createDrive(owner)).id];
  created.driveIds.push(from, to);
  w = { owner, from, to, agent: await agentIn(from), other: await agentIn(from) };
  await join(w.agent, from);
  caller.auth = { tokenType: 'session', userId: owner, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 } satisfies AuthResult;
});
afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

describe('a scheduled workflow whose agent moves to another drive', () => {
  it('is switched off, says why, and is not started', async () => {
    const id = await workflow();
    expect((await move(w.agent)).status).toBe(200);

    await workflowCron(post('cron/workflows', {}));
    expect(started()).not.toContain(id);
    const [listed] = await (await listWorkflows(new Request(`http://localhost/api/workflows?driveId=${w.from}`))).json();
    expect(listed).toMatchObject({ id, isEnabled: false, nextRunAt: null, lastRun: { status: 'cancelled', error: REASON } });
  });

  it('is the same when a step names the agent, or a step without one falls back to it', async () => {
    const steps = (agentPageId?: string): WorkflowStep[] => [
      { kind: 'tool', toolName: 'list_pages', args: {} },
      { kind: 'ai', prompt: 'p', ...(agentPageId ? { agentPageId } : {}) },
    ];
    const [named, fallsBack] = [await workflow({ agentPageId: null, steps: steps(w.agent) }), await workflow({ steps: steps() })];
    const [otherStep, noAgent] = [await workflow({ steps: steps(w.other) }), await workflow({ agentPageId: null, steps: [{ kind: 'tool', toolName: 'list_pages', args: {} }] })];
    await move(w.agent);
    expect(await Promise.all([named, fallsBack, otherStep, noAgent].map(isOn))).toEqual([false, false, true, true]);
  });

  it('is left alone when it uses another agent, or is in another drive', async () => {
    const third = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(third);
    const ids = [await workflow({ agentPageId: w.other }), await workflow({ driveId: third }), await workflow({ driveId: w.to })];
    await move(w.agent);
    expect(await Promise.all(ids.map(isOn))).toEqual([true, true, true]);
    expect(await db.select().from(workflowRuns).where(inArray(workflowRuns.workflowId, ids))).toEqual([]);
  });

  it('is left as it was when the move fails, and on a move within the drive', async () => {
    const id = await workflow();
    failing.on = true;
    expect((await move(w.agent)).status).toBe(500);
    failing.on = false;
    await bulkMove(post('pages/bulk-move', { pageIds: [w.agent], targetDriveId: w.from, targetParentId: null }));
    expect(await isOn(id)).toBe(true);
    expect(await db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, id))).toEqual([]);
  });

  it('can be switched on again once its agent is in the drive, or with another agent', async () => {
    const id = await workflow();
    await move(w.agent);
    expect(await switchOn(id)).toMatchObject({ status: 409, body: { error: REASON } });
    const context = { toolCallId: 'call', messages: [], experimental_context: { userId: w.owner, accessActor: credentialActor(w.owner, null) } as ToolExecutionContext };
    await expect(workflowTools.update_workflow.execute!({ workflowId: id, isEnabled: true }, context)).rejects.toThrow(REASON);
    expect(await isOn(id)).toBe(false);
    // Everything else about it can be changed while it is off.
    expect((await patchWorkflow(post(`workflows/${id}`, { name: 'Later' }, 'PATCH'), at('workflowId', id)))!.status).toBe(200);

    expect((await switchOn(id, { agentPageId: w.other })).status).toBe(200);
    expect(await isOn(id)).toBe(true);

    const second = await workflow();
    await db.update(workflows).set({ isEnabled: false }).where(eq(workflows.id, second));
    expect((await switchOn(second)).status).toBe(409);
    await join(w.agent, w.from);
    expect((await switchOn(second)).status).toBe(200);
  });

  it('is not started by hand while it is off and its agent is elsewhere', async () => {
    const id = await workflow();
    await move(w.agent);
    const press = async () => (await runWorkflow(post(`workflows/${id}/run`, {}), at('workflowId', id)));
    const refused = await press();
    expect([refused.status, (await refused.json()).error]).toEqual([409, REASON]);
    expect(started()).toEqual([]);
    await join(w.agent, w.from);
    expect((await press()).status).toBe(200);
  });
});

describe('an agent set on a calendar event', () => {
  it('does not start for the days to come: one skipped run for each, and nothing on the next tick', async () => {
    const { id, eventId, triggerId } = await event();
    await move(w.agent);
    const runsOfDay = () => db.select().from(workflowRuns).where(and(eq(workflowRuns.sourceTable, 'calendarTriggers'), eq(workflowRuns.sourceId, triggerId)));
    const shown = async () => (await (await readEventTrigger(new Request('http://localhost/'), at('eventId', eventId))).json()).trigger;

    expect(await runsOfDay()).toEqual([]);
    expect(await shown()).toMatchObject({ workflowId: id, lastFireError: null, switchedOffReason: REASON });

    await calendarCron(post('cron/calendar-triggers', {}));
    await calendarCron(post('cron/calendar-triggers', {}));
    expect(started()).not.toContain(id);
    expect(await runsOfDay()).toMatchObject([{ status: 'cancelled', endedAt: expect.any(Date) }]);
    expect(await shown()).toMatchObject({ switchedOffReason: REASON });
  });

  it('still says how its last run went, and apart from that why it is off', async () => {
    const { id, eventId, triggerId } = await event();
    await db.insert(workflowRuns).values({ workflowId: id, sourceTable: 'calendarTriggers', sourceId: triggerId, status: 'success', endedAt: new Date() });
    const read = async () => (await (await readEventTrigger(new Request('http://localhost'), at('eventId', eventId))).json()).trigger;
    expect(await read()).toMatchObject({ lastRunStatus: 'success', lastFireError: null, switchedOffReason: null });
    await move(w.agent);
    expect(await read()).toMatchObject({ lastRunStatus: 'success', lastFireError: null, switchedOffReason: REASON });
  });

  it('starts again once the event is given an agent of the drive', async () => {
    const { id, eventId } = await event({}, new Date(Date.now() + HOUR));
    await move(w.agent);
    const response = await saveEventTrigger(post('', { agentPageId: w.other, prompt: 'prepare' }, 'PUT'), at('eventId', eventId));
    expect(response.status).toBe(200);
    expect(await isOn(id)).toBe(true);
    await db.update(calendarTriggers).set({ triggerAt: new Date(Date.now() - 1000) }).where(eq(calendarTriggers.workflowId, id));
    await calendarCron(post('cron/calendar-triggers', {}));
    expect(started()).toContain(id);
  });

  it('starts as before when the agent was set there from another drive', async () => {
    const elsewhere = await agentIn(w.to);
    const { id } = await event({ agentPageId: elsewhere });
    await calendarCron(post('cron/calendar-triggers', {}));
    expect(started()).toContain(id);
  });
});

describe('an agent set on a task', () => {
  it('does not start for a task that stays, and says why', async () => {
    const { id, taskId, triggerId } = await task();
    await move(w.agent);
    await fireCompletionTrigger(taskId);
    expect(started()).not.toContain(id);
    const [trigger] = await db.select().from(taskTriggers).where(eq(taskTriggers.id, triggerId));
    expect(trigger).toMatchObject({ isEnabled: false, nextRunAt: null, lastFiredAt: null, lastFireError: expect.stringContaining('different drives') });
  });

  it('goes on working for a task that moves along', async () => {
    const { id, listId, taskId } = await task();
    expect(await check(w.agent, listId)).toMatchObject({ workflows: 0 });
    expect((await move(w.agent, listId)).movedAgents).toMatchObject({ workflows: 0 });
    expect(await isOn(id)).toBe(true);
    await fireCompletionTrigger(taskId);
    expect(started()).toContain(id);
  });
});

describe('a workflow started by Zoom', () => {
  it('is not started, and can be switched on again once its agent is in the drive', async () => {
    const id = await workflow();
    const [connection] = await db.insert(zoomConnections).values({ userId: w.owner, accessToken: 'x', zoomUserId: 'u', zoomAccountId: 'a', zoomEmail: 'z@example.test' }).returning();
    const [trigger] = await db.insert(webhookTriggers).values({ workflowId: id, connectionId: connection.id, provider: 'zoom', eventType: 'recording.transcript_completed' }).returning();
    await move(w.agent);
    const read = async () => (await db.select().from(webhookTriggers).where(eq(webhookTriggers.id, trigger.id)))[0];
    expect((await read()).isEnabled).toBe(false);

    const toggle = async () => patchZoomTrigger(post('', { isEnabled: true }, 'PATCH'), at('id', trigger.id));
    const refused = await toggle();
    expect([refused.status, (await refused.json()).error]).toEqual([409, REASON]);
    await join(w.agent, w.from);
    expect((await toggle()).status).toBe(200);
    expect((await read()).isEnabled).toBe(true);
  });

  it('gets no Zoom trigger while its agent is not in the drive', async () => {
    const id = await workflow();
    await db.insert(zoomConnections).values({ userId: w.owner, accessToken: 'x', zoomUserId: 'u', zoomAccountId: 'a', zoomEmail: 'z@example.test' });
    await move(w.agent);
    const add = async () => addZoomTrigger(post('', { workflowId: id, eventType: 'recording.transcript_completed' }));
    const refused = await add();
    expect([refused.status, (await refused.json()).error]).toEqual([409, REASON]);
    expect(await db.select().from(webhookTriggers).where(eq(webhookTriggers.workflowId, id))).toEqual([]);
    await join(w.agent, w.from);
    expect((await add()).status).toBe(201);
  });
});

describe('telling whoever moves the agent', () => {
  it('counts the workflows that would still have run, before the move and after', async () => {
    await workflow();
    await event({}, new Date(Date.now() + HOUR));
    await task();
    // Off already, and an event whose day is over.
    await workflow({ isEnabled: false });
    const { id, triggerId } = await event();
    await db.insert(workflowRuns).values({ workflowId: id, sourceTable: 'calendarTriggers', sourceId: triggerId, status: 'success', endedAt: new Date() });

    expect(await check(w.agent)).toEqual({ count: 1, canReturn: true, workflows: 3 });
    expect((await move(w.agent)).movedAgents).toEqual({ count: 1, canReturn: true, workflows: 3 });
  });

  it('leaves out an agent that is in the new drive already', async () => {
    const settled = await agentIn(w.to);
    const [left, kept] = [await workflow(), await workflow({ driveId: w.to, agentPageId: settled })];
    const agents = [{ id: w.agent, driveId: w.from }, { id: settled, driveId: w.to }];
    expect(await countWorkflowsLeftBy(agents, [], w.to)).toBe(1);
    expect((await db.transaction((tx) => switchOffWorkflowsLeftBy(tx, agents, w.to))).map(({ id }) => id)).toEqual([left]);
    expect([await isOn(left), await isOn(kept)]).toEqual([false, true]);
  });

  it('records them with the agent', async () => {
    const ids = [await workflow(), (await event({}, new Date(Date.now() + HOUR))).id];
    await move(w.agent);
    const recorded = audit.mock.calls.map(([entry]) => entry).filter(({ details }) => details.reason === 'agent_moved');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ resourceId: w.agent, details: { previousDriveId: w.from } });
    expect([...recorded[0].details.workflowsSwitchedOff].sort()).toEqual([...ids].sort());
  });
});

// Here because this file already runs the calendar cron, which reads every due row of the shared test database.
it('a calendar event of a drive in the trash is left alone tick after tick, and what it missed does not start once the drive is back', async () => {
  await trashDrive(w.from);
  const { id, triggerId } = await event();
  const runsOfDay = () => db.select().from(workflowRuns).where(eq(workflowRuns.sourceId, triggerId));

  await calendarCron(post('cron/calendar-triggers', {}));
  await calendarCron(post('cron/calendar-triggers', {}));
  expect(await runsOfDay()).toEqual([]);

  await restoreDrive(w.from);
  await calendarCron(post('cron/calendar-triggers', {}));
  expect(await runsOfDay()).toMatchObject([{ status: 'cancelled', error: 'Drive moved to trash' }]);
  expect(started()).not.toContain(id);
});

it.each([
  ['the person who scheduled it can no longer open the drive', 'Scheduling user no longer has access to the drive', async (triggerId: string) => {
    const other = (await factories.createUser()).id;
    created.userIds.push(other);
    await db.update(calendarTriggers).set({ scheduledById: other }).where(eq(calendarTriggers.id, triggerId));
  }],
  ['its agent is in the trash', 'Agent page is in trash', () => db.update(pages).set({ isTrashed: true }).where(eq(pages.id, w.agent))],
  ['it has no agent', 'Workflow has no agent page (step-based workflows are not supported by calendar triggers)', async (triggerId: string) => {
    const [{ workflowId }] = await db.select().from(calendarTriggers).where(eq(calendarTriggers.id, triggerId));
    await db.update(workflows).set({ agentPageId: null }).where(eq(workflows.id, workflowId));
  }],
] as [string, string, (triggerId: string) => Promise<unknown>][])('a due calendar event is settled once, not tried again on every tick, when %s', async (_name, error, arrange) => {
  const { id, triggerId } = await event();
  await arrange(triggerId);
  const runsOfDay = () => db.select().from(workflowRuns).where(eq(workflowRuns.sourceId, triggerId));

  await calendarCron(post('cron/calendar-triggers', {}));
  const settled = await runsOfDay();
  expect(settled).toMatchObject([{ status: 'cancelled', error, endedAt: expect.any(Date) }]);
  await calendarCron(post('cron/calendar-triggers', {}));
  expect(await runsOfDay()).toEqual(settled);
  expect(started()).not.toContain(id);
});
