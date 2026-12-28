// @vitest-environment node
/**
 * Who a workflow or trigger runs as after an edit, against PostgreSQL. Each edit goes through its real route or tool
 * and each run through its real executor. No row here is ever due for a cron that another file runs on this database.
 *
 * Faked, and only these: the language model (records its prompt and the person it was built for, and stops), the credit
 * gate (records who it was asked about and allows), usage billing, the cron signature and realtime broadcasts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray, ne, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { pageWebhooks } from '@pagespace/db/schema/page-webhooks';
import { PAGE_WEBHOOK_EVENT_TYPE, webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const seen = vi.hoisted(() => ({ prompts: [] as string[], gated: [] as string[], models: [] as string[], beforeReply: null as null | (() => Promise<void>) }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async (userId: string) => {
    seen.models.push(userId);
    const { DEFAULT_PROVIDER, DEFAULT_MODEL } = await import('@/lib/ai/core/ai-providers-config');
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    return {
      provider: DEFAULT_PROVIDER,
      modelName: DEFAULT_MODEL,
      model: new MockLanguageModelV3({
        doGenerate: async ({ prompt }) => {
          seen.prompts.push(JSON.stringify(prompt));
          await seen.beforeReply?.();
          return { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
        },
      }),
    };
  }),
}));
vi.mock('@pagespace/lib/billing/credit-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/billing/credit-gate')>()),
  canConsumeAI: vi.fn(async (userId: string) => {
    seen.gated.push(userId);
    return { allowed: true, reason: 'ok', walletId: 'test-wallet' };
  }),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({ AIMonitoring: { trackUsage: vi.fn(async () => {}) } }));
vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: () => null }));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stubbed: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) stubbed[name] = typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value;
  return stubbed;
});

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { RUNS_AS_SAVER_NOTE } from '@/lib/workflows/core/run-definition';
import { upsertCalendarTriggerWorkflowInTx } from '@/lib/workflows/calendar-trigger-helpers';
import { lockWorkflowForEdit } from '@/lib/workflows/run-definition';
import { executeCalendarTrigger } from '@/lib/workflows/calendar-trigger-executor';
import { fireCompletionTrigger } from '@/lib/workflows/task-trigger-helpers';
import { executePageWebhookTrigger } from '@/lib/webhooks/page-webhook-trigger-executor';
import { POST as cronCalendarTriggers } from '@/app/api/cron/calendar-triggers/route';
import { PATCH as updateWorkflow } from '@/app/api/workflows/[workflowId]/route';
import { GET as getTaskTriggers, PUT as putTaskTrigger } from '@/app/api/tasks/[taskId]/triggers/route';
import { PATCH as updateEvent } from '@/app/api/calendar/events/[eventId]/route';
import { GET as getEventTrigger, PUT as putEventTrigger } from '@/app/api/calendar/events/[eventId]/triggers/route';

const DAY = 86_400_000;
const createdUsers: string[] = [];

/** An owner's drive, a member who edits its task list and made its event, and an admin. The owner set up every automation. */
async function fixture() {
  const [owner, member, admin] = await Promise.all([0, 1, 2].map(() => factories.createUser()));
  createdUsers.push(owner.id, member.id, admin.id);
  const drive = await factories.createDrive(owner.id);
  await factories.createDriveMember(drive.id, member.id);
  await factories.createDriveMember(drive.id, admin.id, { role: 'ADMIN' });
  const agent = await factories.createPage(drive.id, { title: 'Helper', type: 'AI_CHAT', content: '', enabledTools: [] });
  const open = await factories.createPage(drive.id, { title: 'Open', content: 'OPEN-BODY' });
  const closed = await factories.createPage(drive.id, { title: 'Closed', content: 'CLOSED-BODY', isPrivate: true });
  const list = await factories.createPage(drive.id, { title: 'Tasks', type: 'TASK_LIST', content: '' });
  const taskPage = await factories.createPage(drive.id, { title: 'Task', type: 'TASK_LIST', parentId: list.id, content: '' });
  await db.insert(taskLists).values({ userId: owner.id, pageId: list.id, title: 'Tasks' });
  const [task] = await db.insert(taskItems).values({ userId: owner.id, pageId: taskPage.id }).returning();
  await db.insert(pagePermissions).values([list.id, taskPage.id].map((pageId) => ({ pageId, userId: member.id, canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: owner.id })));
  const [event] = await db.insert(calendarEvents).values({
    driveId: drive.id, createdById: member.id, title: 'Standup', startAt: new Date(Date.now() + DAY), endAt: new Date(Date.now() + DAY + 3_600_000),
  }).returning();
  const definition = { agentPageId: agent.id, prompt: 'Summarise.', instructionPageId: open.id, contextPageIds: [open.id, closed.id] };
  return { owner, member, admin, drive, agent, open, closed, task, event, definition };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

// Each test makes several people, pages and runs: more than a busy machine does in the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
beforeEach(() => {
  Object.assign(seen, { prompts: [], gated: [], models: [], beforeReply: null });
});
afterEach(async () => {
  const ids = createdUsers.splice(0);
  // Tried again when an activity entry still being written in the background deadlocks with it.
  if (ids.length) await vi.waitFor(async () => { await db.delete(users).where(inArray(users.id, ids)); }, { timeout: 5_000 });
});

const request = async (userId: string, method: string, path: string, body?: unknown) => {
  const token = await sessionService.createSession({
    userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' },
  });
  return new Request(`https://app.test${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
};
const saved = async (res: Response | undefined) => { if (!res?.ok) throw new Error(`${res?.status} ${await res?.text()}`); };
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
type Tool = { execute: (input: unknown, options: unknown) => Promise<{ success: boolean; error?: string }> };
const callTool = async (name: keyof typeof pageSpaceTools, userId: string, input: unknown) => {
  const result = await (pageSpaceTools[name] as unknown as Tool).execute(input, {
    toolCallId: 'call', messages: [], experimental_context: { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' },
  });
  if (!result.success) throw new Error(result.error);
  return JSON.stringify(result).includes(RUNS_AS_SAVER_NOTE);
};
/** The one run made: who it was billed to and modelled for, and whether it was given the page only owner and admin can view. */
function run() {
  expect(seen.prompts).toHaveLength(1);
  const [prompt] = seen.prompts.splice(0);
  const people = new Set([...seen.gated.splice(0), ...seen.models.splice(0)]);
  expect(people.size).toBe(1);
  return { as: [...people][0], closed: prompt.includes('CLOSED-BODY'), note: prompt.includes('a context page was unavailable'), prompt };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Do `change` in a transaction; once the `count` saves that `start` begins are waiting for it, do `last` and commit. */
async function whileHeld(change: (tx: Tx) => Promise<unknown>, count: number, start: () => Promise<unknown>, last?: (tx: Tx) => Promise<unknown>) {
  let started: Promise<unknown> = Promise.resolve();
  await db.transaction(async (tx) => {
    await change(tx);
    const { rows: [{ pid }] } = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
    started = start();
    started.catch(() => {});
    for (let tries = 0; ; tries++) {
      // Not through tx: a transaction keeps the first pg_stat_activity it reads.
      const { rows } = await db.execute(sql`
        WITH RECURSIVE waiting(pid) AS (
          SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS n FROM waiting`);
      if (Number(rows[0].n) === count) break;
      if (tries > 150) throw new Error(`${rows[0].n} of ${count} waiting`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await last?.(tx);
  });
  await started;
}

const personOf = async (workflowId: string) => (await db.select({ createdBy: workflows.createdBy }).from(workflows).where(eq(workflows.id, workflowId)))[0].createdBy;

describe('a task trigger', () => {
  const put = async (f: Fixture, userId: string, change: Record<string, unknown> = {}) => saved(await putTaskTrigger(
    await request(userId, 'PUT', `/api/tasks/${f.task.id}/triggers`, { ...f.definition, triggerType: 'completion', ...change }), params({ taskId: f.task.id })));
  const triggerRow = async (f: Fixture) => (await db.select().from(taskTriggers).where(eq(taskTriggers.taskItemId, f.task.id)))[0];
  /** Complete the task and wait for the run it starts in the background to finish. */
  const complete = async (f: Fixture) => {
    const { id, workflowId } = await triggerRow(f);
    const finished = async () => (await db.select({ status: workflowRuns.status }).from(workflowRuns).where(eq(workflowRuns.sourceId, id))).filter((row) => row.status !== 'running').length;
    const before = await finished();
    // A trigger rests between runs; these tests do not wait for it.
    await db.update(workflowRuns).set({ startedAt: new Date(Date.now() - 3_600_000) }).where(eq(workflowRuns.sourceId, id));
    await fireCompletionTrigger(f.task.id);
    if ((await db.select().from(workflows).where(eq(workflows.id, workflowId)))[0].ownerLeftAt) return;
    await vi.waitFor(async () => expect(await finished()).toBe(before + 1), { timeout: 10_000, interval: 20 });
  };

  it('runs as the person who changed it, and keeps its person when the same values are saved', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    await put(f, f.member.id, { contextPageIds: [f.closed.id, f.open.id], timezone: 'Europe/Oslo' });
    await complete(f);
    expect(run()).toMatchObject({ as: f.owner.id, closed: true, note: false });

    await put(f, f.member.id, { prompt: 'List everything.' });
    await complete(f);
    expect(run()).toMatchObject({ as: f.member.id, closed: false, note: true });

    // The other tool that edits it follows the same rule.
    await callTool('set_task_trigger', f.admin.id, { taskId: f.task.id, ...f.definition, prompt: 'Again.', triggerType: 'completion' });
    await complete(f);
    expect(run()).toMatchObject({ as: f.admin.id, closed: true });
  });

  it.each([
    ['agent', async (f: Fixture) => ({ agentPageId: (await factories.createPage(f.drive.id, { title: 'Other', type: 'AI_CHAT', content: '', enabledTools: [] })).id })],
    ['instruction page', async () => ({ instructionPageId: null })],
    ['context pages', async (f: Fixture) => ({ contextPageIds: [f.closed.id] })],
  ])('a changed %s gives it to the person saving', async (_name, change) => {
    const f = await fixture();
    await put(f, f.owner.id);
    await put(f, f.member.id, await change(f));
    expect(await personOf((await triggerRow(f)).workflowId)).toBe(f.member.id);
  });

  it('refuses a page the person can\'t view when it is new to the trigger', async () => {
    const f = await fixture();
    await put(f, f.owner.id, { contextPageIds: [f.open.id] });
    await expect(put(f, f.member.id, { contextPageIds: [f.open.id, f.closed.id] })).rejects.toThrow('400');
    await expect(put(f, f.member.id, { contextPageIds: [f.open.id], instructionPageId: f.closed.id })).rejects.toThrow('400');
  });

  it('an owner-left one is not taken over and stays off', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    const { workflowId } = await triggerRow(f);
    await db.update(workflows).set({ ownerLeftAt: new Date(), isEnabled: false }).where(eq(workflows.id, workflowId));
    await put(f, f.member.id, { prompt: 'List everything.' });
    const [row] = await db.select().from(workflows).where(eq(workflows.id, workflowId));
    expect(row).toMatchObject({ createdBy: f.owner.id, isEnabled: false, prompt: 'List everything.' });
    expect(row.ownerLeftAt).not.toBeNull();
    await complete(f);
    expect(seen.prompts).toEqual([]);
  });

  it('an edit saved while a run is going leaves that run as it was and stays armed', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    seen.beforeReply = async () => { seen.beforeReply = null; await put(f, f.member.id, { prompt: 'List everything.' }); };
    await complete(f);
    expect(run()).toMatchObject({ as: f.owner.id, closed: true });
    // The finished run writes its outcome just after its run row; give it time to, and see that it changed nothing.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await triggerRow(f)).toMatchObject({ isEnabled: true, lastFiredAt: null, lastFireError: null });

    await complete(f);
    expect(run()).toMatchObject({ as: f.member.id, closed: false });
    await vi.waitFor(async () => expect((await triggerRow(f)).isEnabled).toBe(false));
  });
});

describe('a calendar trigger', () => {
  const put = async (f: Fixture, userId: string, change: Record<string, unknown> = {}) => saved(await putEventTrigger(
    await request(userId, 'PUT', `/api/calendar/events/${f.event.id}/triggers`, { ...f.definition, ...change }), params({ eventId: f.event.id })));
  const patch = async (f: Fixture, userId: string, body: Record<string, unknown>) => saved(await updateEvent(
    await request(userId, 'PATCH', `/api/calendar/events/${f.event.id}`, body), params({ eventId: f.event.id })));
  const rows = (f: Fixture) => db.select().from(calendarTriggers).where(eq(calendarTriggers.calendarEventId, f.event.id)).orderBy(asc(calendarTriggers.triggerAt));
  const people = async (f: Fixture) => [...new Set((await rows(f)).map((row) => row.scheduledById))];
  const fire = async (f: Fixture, trigger: typeof calendarTriggers.$inferSelect) => {
    const [event] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, f.event.id));
    expect(await executeCalendarTrigger(trigger, event)).toMatchObject({ success: true });
  };
  const repeat = (f: Fixture) => db.update(calendarEvents).set({ recurrenceRule: { frequency: 'WEEKLY', interval: 1 } }).where(eq(calendarEvents.id, f.event.id));

  it.each<[string, (f: Fixture, userId: string, change?: Record<string, unknown>) => Promise<unknown>]>([
    ['PUT its trigger', put],
    ['PATCH the event', (f, userId, change) => patch(f, userId, { agentTrigger: { ...f.definition, ...change } })],
    ['set_calendar_trigger', (f, userId, change) => callTool('set_calendar_trigger', userId, { calendarEventId: f.event.id, ...f.definition, ...change })],
    ['update_calendar_event', (f, userId, change) => callTool('update_calendar_event', userId, { eventId: f.event.id, agentTrigger: { ...f.definition, ...change } })],
  ])('runs as the person who changed it through %s, and keeps its person when the same values are saved', async (_name, save) => {
    const f = await fixture();
    await put(f, f.owner.id);
    await save(f, f.member.id);
    expect(await people(f)).toEqual([f.owner.id]);

    await save(f, f.member.id, { prompt: 'List everything.' });
    expect(await people(f)).toEqual([f.member.id]);
    await fire(f, (await rows(f))[0]);
    expect(run()).toMatchObject({ as: f.member.id, closed: false, note: true });
  });

  it('keeps its person when only the time moves', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    await patch(f, f.member.id, { title: 'Moved', startAt: new Date(Date.now() + 2 * DAY).toISOString(), endAt: new Date(Date.now() + 2 * DAY + 3_600_000).toISOString() });
    await fire(f, (await rows(f))[0]);
    expect(run()).toMatchObject({ as: f.owner.id, closed: true });
  });

  it('a repeating one keeps its person for the same values and gives every later day to the person who changed it', async () => {
    const f = await fixture();
    await repeat(f);
    await put(f, f.owner.id);
    await put(f, f.member.id);
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.owner.id]);

    // One day has already run as the owner. The days added after the change are the member's however they are made.
    const [first] = await rows(f);
    await db.update(calendarTriggers).set({ triggerAt: new Date(Date.now() - DAY), occurrenceDate: new Date(Date.now() - DAY) }).where(eq(calendarTriggers.id, first.id));
    await db.insert(workflowRuns).values({ workflowId: first.workflowId, sourceTable: 'calendarTriggers', sourceId: first.id, status: 'success' });
    await put(f, f.member.id, { prompt: 'List everything.' });
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.member.id]);

    await db.delete(calendarTriggers).where(and(eq(calendarTriggers.calendarEventId, f.event.id), ne(calendarTriggers.id, first.id)));
    await patch(f, f.owner.id, { recurrenceRule: { frequency: 'DAILY', interval: 1 } });
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.member.id]);
  });

  it('the days the cron adds to a repeating one go to the person of its newest day', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    const [{ workflowId }] = await rows(f);
    // At a date of its own, so nothing else in the database is due.
    const at = (day: number) => new Date(Date.UTC(2001, 0, day, 9));
    await db.update(calendarEvents).set({ startAt: at(1), endAt: at(2), recurrenceRule: { frequency: 'WEEKLY', interval: 1 } }).where(eq(calendarEvents.id, f.event.id));
    await db.delete(calendarTriggers).where(eq(calendarTriggers.calendarEventId, f.event.id));
    const days = await db.insert(calendarTriggers).values([[1, f.owner.id], [8, f.member.id]].map(([day, scheduledById]) => ({
      workflowId, calendarEventId: f.event.id, driveId: f.drive.id, scheduledById: scheduledById as string, triggerAt: at(day as number), occurrenceDate: at(day as number),
    }))).returning();
    await db.insert(workflowRuns).values(days.map((day) => ({ workflowId, sourceTable: 'calendarTriggers' as const, sourceId: day.id, status: 'success' as const })));
    vi.useFakeTimers({ toFake: ['Date'], now: at(10) });
    try {
      expect((await cronCalendarTriggers(new Request('https://app.test/api/cron', { method: 'POST' }))).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    const added = (await rows(f)).slice(2);
    expect(added.length).toBeGreaterThan(5);
    expect(new Set(added.map((row) => row.scheduledById))).toEqual(new Set([f.member.id]));
  });

  it('the same change saved twice at once gives every day to the person who made it', async () => {
    const f = await fixture();
    await repeat(f);
    await put(f, f.owner.id);
    const [{ workflowId }] = await rows(f);
    const save = () => put(f, f.member.id, { prompt: 'List everything.' });
    await whileHeld((tx) => lockWorkflowForEdit(tx, workflowId), 2, () => Promise.all([save(), save()]));
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.member.id]);
  });

  it('a new time saved while someone changes what it does keeps the person who changed it', async () => {
    const f = await fixture();
    await repeat(f);
    await put(f, f.owner.id);
    const recurrenceRule = { frequency: 'WEEKLY' as const, interval: 1 };
    await whileHeld((tx) => upsertCalendarTriggerWorkflowInTx(tx, {
      driveId: f.drive.id, scheduledById: f.member.id, calendarEventId: f.event.id, triggerAt: f.event.startAt, timezone: 'UTC', recurrenceRule,
      agentTrigger: { ...f.definition, prompt: 'List everything.' },
    }), 1, () => patch(f, f.owner.id, { startAt: new Date(Date.now() + 2 * DAY).toISOString(), endAt: new Date(Date.now() + 2 * DAY + 3_600_000).toISOString() }));
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.member.id]);
  });

  it('an edit of the event and one of its trigger at the same moment are both saved', async () => {
    const f = await fixture();
    await repeat(f);
    await put(f, f.owner.id);
    const [{ workflowId }] = await rows(f);
    // An event edit that sends its visibility holds the event first, then the workflow.
    await whileHeld(
      (tx) => tx.select().from(calendarEvents).where(eq(calendarEvents.id, f.event.id)).for('update'), 1,
      () => put(f, f.member.id, { prompt: 'List everything.' }),
      (tx) => lockWorkflowForEdit(tx, workflowId),
    );
    expect(await people(f)).toEqual([f.member.id]);
  });

  it('the days the cron adds go to the person it was given to while the cron was running', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    const [{ workflowId }] = await rows(f);
    const at = (day: number) => new Date(Date.UTC(2002, 0, day, 9));
    await db.update(calendarEvents).set({ startAt: at(1), endAt: at(2), recurrenceRule: { frequency: 'WEEKLY', interval: 1 } }).where(eq(calendarEvents.id, f.event.id));
    const [first] = await db.update(calendarTriggers).set({ triggerAt: at(1), occurrenceDate: at(1) }).where(eq(calendarTriggers.calendarEventId, f.event.id)).returning();
    await db.insert(workflowRuns).values({ workflowId, sourceTable: 'calendarTriggers', sourceId: first.id, status: 'success' });
    vi.useFakeTimers({ toFake: ['Date'], now: at(3) });
    try {
      // As a reassignment does: the workflow, then every row there is.
      await whileHeld(async (tx) => {
        await lockWorkflowForEdit(tx, workflowId);
        await tx.update(calendarTriggers).set({ scheduledById: f.member.id }).where(eq(calendarTriggers.calendarEventId, f.event.id));
      }, 1, async () => expect((await cronCalendarTriggers(new Request('https://app.test/api/cron', { method: 'POST' }))).status).toBe(200));
    } finally {
      vi.useRealTimers();
    }
    expect((await rows(f)).length).toBeGreaterThan(5);
    expect(await people(f)).toEqual([f.member.id]);
  });

  it('a run started from a row read before the edit runs as the person who made the edit', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    const [readBefore] = await rows(f);
    await put(f, f.member.id, { prompt: 'List everything.' });
    await fire(f, readBefore);
    const made = run();
    expect(made).toMatchObject({ as: f.member.id, closed: false });
    expect(made.prompt).toContain('List everything.');
  });

  it('an owner-left one is not taken over and stays off', async () => {
    const f = await fixture();
    await put(f, f.owner.id);
    const [{ workflowId }] = await rows(f);
    await db.update(workflows).set({ ownerLeftAt: new Date(), isEnabled: false }).where(eq(workflows.id, workflowId));
    await put(f, f.member.id, { prompt: 'List everything.' });
    expect(await people(f)).toEqual([f.owner.id]);
    expect((await db.select().from(workflows).where(eq(workflows.id, workflowId)))[0]).toMatchObject({ createdBy: f.owner.id, isEnabled: false });
    const [event] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, f.event.id));
    expect(await executeCalendarTrigger((await rows(f))[0], event)).toMatchObject({ skipped: true });
    expect(seen.prompts).toEqual([]);
  });
});

describe('a scheduled workflow', () => {
  const create = async (f: Fixture, extra: Partial<typeof workflows.$inferInsert> = {}) => (await db.insert(workflows).values({
    driveId: f.drive.id, createdBy: f.owner.id, name: 'Digest', ...f.definition, timezone: 'UTC', cronExpression: '0 9 * * *', ...extra,
  }).returning())[0];
  const patch = async (userId: string, id: string, body: Record<string, unknown>) => saved(await updateWorkflow(await request(userId, 'PATCH', `/api/workflows/${id}`, body), params({ workflowId: id })));
  /** Run it through a page webhook, which runs a workflow as its own person as the schedule does. */
  const fire = async (id: string) => {
    const [{ driveId }] = await db.select({ driveId: workflows.driveId }).from(workflows).where(eq(workflows.id, id));
    const page = await factories.createPage(driveId, { title: 'Channel', type: 'CHANNEL', content: '' });
    const [hook] = await db.insert(pageWebhooks).values({ pageId: page.id, name: 'Hook', webhookSecretEncrypted: 'enc' }).returning();
    const [trigger] = await db.insert(webhookTriggers).values({ workflowId: id, pageWebhookId: hook.id, provider: 'page-webhook', eventType: PAGE_WEBHOOK_EVENT_TYPE }).returning();
    expect(await executePageWebhookTrigger(trigger, {})).toMatchObject({ success: true });
    return run();
  };
  /** What the form sends: everything it shows, with a single prompt shown as one step. */
  const form = (f: Fixture, prompt = f.definition.prompt) => ({
    name: 'Renamed', steps: [{ kind: 'ai', prompt, agentPageId: f.agent.id }], contextPageIds: f.definition.contextPageIds, cronExpression: '0 10 * * *', timezone: 'Europe/Oslo', isEnabled: true,
  });

  it('keeps its person when the form saves only a new name and schedule', async () => {
    const f = await fixture();
    const { id } = await create(f);
    await patch(f.admin.id, id, form(f));
    expect(await fire(id)).toMatchObject({ as: f.owner.id });
    await patch(f.admin.id, id, { isEnabled: false });
    await patch(f.admin.id, id, { isEnabled: true, prompt: undefined });
    expect(await personOf(id)).toBe(f.owner.id);
  });

  it('runs as the person who changed a step or a tool step argument', async () => {
    const f = await fixture();
    const { id } = await create(f);
    await patch(f.admin.id, id, form(f, 'List everything.'));
    expect(await fire(id)).toMatchObject({ as: f.admin.id });

    const step = (limit: number) => ({ kind: 'tool' as const, toolName: 'list_pages', args: { driveId: f.drive.id, limit } });
    const { id: tools } = await create(f, { steps: [step(1)] });
    const setStep = (limit: number) => db.transaction(async (tx) => {
      const { editTakesOver, lockWorkflowForEdit } = await import('@/lib/workflows/run-definition');
      const current = await lockWorkflowForEdit(tx, tools);
      return editTakesOver(current!, { steps: [{ ...step(limit), args: { limit, driveId: f.drive.id } }] });
    });
    expect([await setStep(1), await setStep(2)]).toEqual([false, true]);
  });

  it('keeps pages already on it that the person editing can\'t view, and its run leaves them out', async () => {
    const f = await fixture();
    const hidden = await factories.createPage(f.drive.id, { title: 'Hidden', content: 'HIDDEN-BODY' });
    const { id } = await create(f, { contextPageIds: [f.open.id, hidden.id], instructionPageId: hidden.id });
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, hidden.id));
    await patch(f.admin.id, id, { prompt: 'List everything.', contextPageIds: [f.open.id, hidden.id], instructionPageId: hidden.id });
    const made = await fire(id);
    expect(made).toMatchObject({ as: f.admin.id, note: true });
    expect(made.prompt).not.toContain('HIDDEN-BODY');
  });

  it('update_workflow follows the same rule', async () => {
    const f = await fixture();
    const { id } = await create(f);
    await callTool('update_workflow', f.admin.id, { workflowId: id, name: 'Renamed', cronExpression: '0 10 * * *', agentTrigger: { prompt: ' Summarise. ' } });
    expect(await personOf(id)).toBe(f.owner.id);
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, f.closed.id));
    await callTool('update_workflow', f.admin.id, { workflowId: id, agentTrigger: { prompt: 'List everything.' } });
    expect(await fire(id)).toMatchObject({ as: f.admin.id, note: true });
  });

  it('an owner-left one is not taken over and stays off', async () => {
    const f = await fixture();
    const { id } = await create(f, { ownerLeftAt: new Date(), isEnabled: false });
    await patch(f.admin.id, id, { prompt: 'List everything.' });
    await callTool('update_workflow', f.admin.id, { workflowId: id, agentTrigger: { prompt: 'And more.' } });
    expect((await db.select().from(workflows).where(eq(workflows.id, id)))[0]).toMatchObject({ createdBy: f.owner.id, isEnabled: false, prompt: 'And more.' });
  });
});

describe('what the person editing is told', () => {
  const taskForm = async (f: Fixture, userId: string) => {
    const res = await getTaskTriggers(await request(userId, 'GET', `/api/tasks/${f.task.id}/triggers`), params({ taskId: f.task.id }));
    return (await res.json()).triggers[0];
  };
  const eventForm = async (f: Fixture, userId: string) => {
    const res = await getEventTrigger(await request(userId, 'GET', `/api/calendar/events/${f.event.id}/triggers`), params({ eventId: f.event.id }));
    return (await res.json()).trigger;
  };

  it('a form learns whether a trigger runs as someone else, and not who', async () => {
    const f = await fixture();
    await callTool('set_task_trigger', f.owner.id, { taskId: f.task.id, ...f.definition, triggerType: 'completion' });
    await saved(await putEventTrigger(await request(f.owner.id, 'PUT', `/api/calendar/events/${f.event.id}/triggers`, f.definition), params({ eventId: f.event.id })));

    for (const form of [taskForm, eventForm]) {
      const [mine, theirs] = [await form(f, f.owner.id), await form(f, f.member.id)];
      expect([mine.runsAsSomeoneElse, theirs.runsAsSomeoneElse]).toEqual([false, true]);
      expect(JSON.stringify(theirs)).not.toContain(f.owner.id);
      expect(Object.keys(theirs)).not.toEqual(expect.arrayContaining(['ownerLeftAt']));
    }

    // An owner-left one is not taken over by an edit, so there is nothing to say.
    await db.update(workflows).set({ ownerLeftAt: new Date(), isEnabled: false }).where(eq(workflows.driveId, f.drive.id));
    expect([(await taskForm(f, f.member.id)).runsAsSomeoneElse, (await eventForm(f, f.member.id)).runsAsSomeoneElse]).toEqual([false, false]);
  });

  it.each<[string, (f: Fixture, userId: string, prompt?: string) => Promise<boolean>]>([
    ['set_task_trigger', (f, userId, prompt = f.definition.prompt) => callTool('set_task_trigger', userId, { taskId: f.task.id, ...f.definition, prompt, triggerType: 'completion' })],
    ['update_task', (f, userId, prompt = f.definition.prompt) => callTool('update_task', userId, { taskId: f.task.id, agentTrigger: { ...f.definition, prompt, triggerType: 'completion' } })],
    ['set_calendar_trigger', (f, userId, prompt = f.definition.prompt) => callTool('set_calendar_trigger', userId, { calendarEventId: f.event.id, ...f.definition, prompt })],
    ['update_calendar_event', (f, userId, prompt = f.definition.prompt) => callTool('update_calendar_event', userId, { eventId: f.event.id, agentTrigger: { ...f.definition, prompt } })],
  ])('%s says so only when the edit moved the run to the person it acts for', async (name, save) => {
    const f = await fixture();
    const setUp = name.includes('task') ? 'set_task_trigger' : 'set_calendar_trigger';
    const target = name.includes('task') ? { taskId: f.task.id, triggerType: 'completion' } : { calendarEventId: f.event.id };
    expect(await callTool(setUp, f.owner.id, { ...target, ...f.definition })).toBe(false);
    expect(await save(f, f.member.id)).toBe(false);
    expect(await save(f, f.member.id, 'List everything.')).toBe(true);
    expect(await save(f, f.member.id, 'And more.')).toBe(false);
  });

  it('update_workflow says so only when the edit moved the run to the person it acts for', async () => {
    const f = await fixture();
    const [{ id }] = await db.insert(workflows).values({ driveId: f.drive.id, createdBy: f.owner.id, name: 'Digest', ...f.definition, timezone: 'UTC', cronExpression: '0 9 * * *' }).returning();
    expect(await callTool('update_workflow', f.admin.id, { workflowId: id, name: 'Renamed' })).toBe(false);
    expect(await callTool('update_workflow', f.admin.id, { workflowId: id, agentTrigger: { prompt: 'List everything.' } })).toBe(true);
    expect(await callTool('update_workflow', f.admin.id, { workflowId: id, agentTrigger: { prompt: 'And more.' } })).toBe(false);
  });
});
