// @vitest-environment node
/**
 * The pages a workflow or trigger is given (its agent, instruction page and context pages), against PostgreSQL.
 *
 *  - A run reads only the pages its own actor can view: the creator for a scheduled or triggered run, the person who
 *    pressed Run for a manual one.
 *  - A run whose actor can't view its agent stops as one whose agent is gone does.
 *  - Saving a trigger accepts only pages the person saving can view; any other page answers as an unknown id does.
 *
 * Faked, and only these: the language model (records its prompt and stops), the wallet reservation, usage billing and realtime broadcasts.
 */
import { createRequire } from 'node:module';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { MockLanguageModelV3 } from 'ai/test';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { workflows } from '@pagespace/db/schema/workflows';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { factories } from '@pagespace/db/test/factories';
import { automationSpend } from '@pagespace/lib/billing/spend-target';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { type AccessActor, credentialActor } from '@pagespace/lib/permissions/access-actor';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';

const model = vi.hoisted(() => ({ prompts: [] as string[] }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async () => {
    const { DEFAULT_PROVIDER, DEFAULT_MODEL } = await import('@/lib/ai/core/ai-providers-config');
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    return {
      provider: DEFAULT_PROVIDER,
      modelName: DEFAULT_MODEL,
      model: new MockLanguageModelV3({
        doGenerate: async ({ prompt }) => {
          model.prompts.push(JSON.stringify(prompt));
          return { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
        },
      }),
    };
  }),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({ AIMonitoring: { trackUsage: vi.fn(async () => {}) } }));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stubbed: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) stubbed[name] = typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value;
  return stubbed;
});

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { executeWorkflow } from '@/lib/workflows/workflow-executor';
import { runErrorText } from '@/lib/workflows/run-error-text';
import { validateStepsForApi } from '@/lib/workflows/steps-api-validation';
import { POST as createWorkflow } from '@/app/api/workflows/route';
import { PATCH as updateWorkflow } from '@/app/api/workflows/[workflowId]/route';
import { PUT as putTaskTrigger } from '@/app/api/tasks/[taskId]/triggers/route';
import { POST as createTask } from '@/app/api/pages/[pageId]/tasks/route';
import { PATCH as updateTask } from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
import { POST as createEvent } from '@/app/api/calendar/events/route';
import { PATCH as updateEvent } from '@/app/api/calendar/events/[eventId]/route';
import { PUT as putEventTrigger } from '@/app/api/calendar/events/[eventId]/triggers/route';

const createdUsers: string[] = [];

/** An owner's drive with a member in it: a page every member reads, a private one, and a private one shared with the member. */
async function fixture() {
  const owner = await factories.createUser();
  const member = await factories.createUser();
  createdUsers.push(owner.id, member.id);
  const drive = await factories.createDrive(owner.id);
  await factories.createDriveMember(drive.id, member.id);
  const agent = await factories.createPage(drive.id, { title: 'Helper', type: 'AI_CHAT', content: '', enabledTools: [] });
  const closedAgent = await factories.createPage(drive.id, { title: 'Closed helper', type: 'AI_CHAT', content: '', enabledTools: [], systemPrompt: 'CLOSED-AGENT', isPrivate: true });
  const sharedAgent = await factories.createPage(drive.id, { title: 'Shared helper', type: 'AI_CHAT', content: '', enabledTools: [], systemPrompt: 'SHARED-AGENT', isPrivate: true });
  const open = await factories.createPage(drive.id, { title: 'Open', content: 'OPEN-BODY' });
  const closed = await factories.createPage(drive.id, { title: 'Closed', content: 'CLOSED-BODY', isPrivate: true });
  const shared = await factories.createPage(drive.id, { title: 'Shared', content: 'SHARED-BODY', isPrivate: true });
  const list = await factories.createPage(drive.id, { title: 'Tasks', type: 'TASK_LIST', content: '' });
  const taskPage = await factories.createPage(drive.id, { title: 'Task', type: 'TASK_LIST', parentId: list.id, content: '' });
  await db.insert(taskLists).values({ userId: owner.id, pageId: list.id, title: 'Tasks' });
  const [task] = await db.insert(taskItems).values({ userId: owner.id, pageId: taskPage.id }).returning();
  await db.insert(pagePermissions).values([
    { pageId: shared.id, userId: member.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: owner.id },
    { pageId: sharedAgent.id, userId: member.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: owner.id },
    { pageId: list.id, userId: member.id, canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: owner.id },
    { pageId: taskPage.id, userId: member.id, canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: owner.id },
  ]);
  const [event] = await db.insert(calendarEvents).values({
    driveId: drive.id, createdById: member.id, title: 'Standup', startAt: new Date(Date.now() + 86_400_000), endAt: new Date(Date.now() + 90_000_000),
  }).returning();
  return { owner, member, drive, agent, closedAgent, sharedAgent, open, closed, shared, list, task, event };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Given = { agentPageId?: string; contextPageIds?: string[]; instructionPageId?: string };

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
beforeEach(() => {
  model.prompts = [];
});
afterEach(async () => {
  const ids = createdUsers.splice(0);
  // Tried again when an activity entry still being written in the background deadlocks with it.
  if (ids.length) await vi.waitFor(async () => { await db.delete(users).where(inArray(users.id, ids)); }, { timeout: 5_000 });
});

describe('the pages a run reads', () => {
  /** Run a stored workflow as the executors do. */
  async function runOf(f: Fixture, createdBy: string, given: Given, actingActor?: AccessActor) {
    const [row] = await db.insert(workflows).values({
      driveId: f.drive.id, createdBy, name: 'Digest', agentPageId: f.agent.id, prompt: 'Summarise.', timezone: 'UTC',
      contextPageIds: given.contextPageIds ?? [], instructionPageId: given.instructionPageId ?? null,
    }).returning();
    return executeWorkflow({
      workflowId: row.id, workflowName: row.name, driveId: row.driveId, createdBy, agentPageId: row.agentPageId, prompt: row.prompt,
      contextPageIds: row.contextPageIds ?? [], instructionPageId: row.instructionPageId, timezone: 'UTC', actingActor,
      source: actingActor ? { table: 'manual', id: null, triggerAt: null } : { table: 'cron', id: null, triggerAt: new Date() },
    }, { creditSpend: { spend: automationSpend(row.driveId), walletId: 'test-wallet' } });
  }
  /** Run one and return the prompt the model was sent. */
  async function promptOf(...args: Parameters<typeof runOf>) {
    const result = await runOf(...args);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(model.prompts).toHaveLength(1);
    return model.prompts.splice(0)[0];
  }

  it('a scheduled run is given the context pages its creator can view', async () => {
    const f = await fixture();
    const contextPageIds = [f.open.id, f.closed.id, f.shared.id];

    const members = await promptOf(f, f.member.id, { contextPageIds });
    expect(members).toContain('OPEN-BODY');
    expect(members).toContain('SHARED-BODY');
    expect(members).not.toContain('CLOSED-BODY');
    expect(members).not.toContain('## Closed');

    const owners = await promptOf(f, f.owner.id, { contextPageIds });
    for (const body of ['OPEN-BODY', 'SHARED-BODY', 'CLOSED-BODY']) expect(owners).toContain(body);
    expect(members).toContain('a context page was unavailable');
    expect(owners).not.toContain('unavailable');
  });

  it('a scheduled run is given the instruction page only when its creator can view it', async () => {
    const f = await fixture();
    expect(await promptOf(f, f.member.id, { instructionPageId: f.open.id })).toContain('OPEN-BODY');
    expect(await promptOf(f, f.member.id, { instructionPageId: f.shared.id })).toContain('SHARED-BODY');
    expect(await promptOf(f, f.owner.id, { instructionPageId: f.closed.id })).toContain('CLOSED-BODY');

    const refused = await promptOf(f, f.member.id, { instructionPageId: f.closed.id });
    expect(refused).not.toContain('CLOSED-BODY');
    expect(refused).not.toContain('Detailed Instructions');
    expect(refused).not.toContain('Closed');
    expect(refused).toContain('the instruction page was unavailable');

    // An empty page the creator can view is not an unavailable one; one they can't view answers as one in trash does.
    await db.update(pages).set({ content: '' }).where(inArray(pages.id, [f.open.id, f.closed.id]));
    expect(await promptOf(f, f.member.id, { instructionPageId: f.open.id })).not.toContain('unavailable');
    const withoutTime = (prompt: string) => prompt.replace(/"role":"system".*?"role":"user"/s, '');
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, f.open.id));
    expect(withoutTime(await promptOf(f, f.member.id, { instructionPageId: f.closed.id, contextPageIds: [f.closed.id] })))
      .toBe(withoutTime(await promptOf(f, f.member.id, { instructionPageId: f.open.id, contextPageIds: [createId()] })));
  });

  it('a manual run is given the pages the person who pressed Run can view', async () => {
    const f = await fixture();
    const given = { contextPageIds: [f.open.id, f.closed.id], instructionPageId: f.closed.id };

    const pressedByMember = await promptOf(f, f.owner.id, given, credentialActor(f.member.id, null));
    expect(pressedByMember).toContain('OPEN-BODY');
    expect(pressedByMember).not.toContain('CLOSED-BODY');

    expect(await promptOf(f, f.member.id, given, credentialActor(f.owner.id, null))).toContain('CLOSED-BODY');
  });

  it('a page that stops being shared with the creator is left out of the next run', async () => {
    const f = await fixture();
    expect(await promptOf(f, f.member.id, { contextPageIds: [f.shared.id] })).toContain('SHARED-BODY');
    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, f.shared.id));
    expect(await promptOf(f, f.member.id, { contextPageIds: [f.shared.id] })).not.toContain('SHARED-BODY');
  });

  // Each lookup is told apart by a column only it reads and by the page it asks for: the run's agent is looked up the same way.
  it.each<[string, string, (f: Fixture) => Given]>([
    ['context pages', 'explicitCanView', (f) => ({ contextPageIds: [f.open.id] })],
    ['instruction page', 'driveOrgVisibility', (f) => ({ instructionPageId: f.open.id })],
  ])('a run whose %s can\'t be checked fails instead of going on without them', async (_name, column, given) => {
    const f = await fixture();
    // The permission functions are built code, which loads its own copy of the database module.
    const { db: libDb } = createRequire(import.meta.url)('@pagespace/db/db') as { db: typeof db };
    type Query = { where: (condition: unknown) => Query; toSQL: () => { params: unknown[] } };
    const select = libDb.select.bind(libDb);
    let failed = 0;
    const spy = vi.spyOn(libDb, 'select').mockImplementation(((columns: Record<string, unknown>) => {
      const lookup = select(columns as never) as unknown as { from: (table: unknown) => Query };
      if (!columns || !(column in columns) || !('isPrivate' in columns)) return lookup;
      const from = lookup.from.bind(lookup);
      lookup.from = (table) => {
        const query = from(table);
        const where = query.where.bind(query);
        query.where = (condition) => {
          const asked = where(condition);
          if (asked.toSQL().params.flat().includes(f.open.id)) { failed += 1; throw new Error('connection lost'); }
          return asked;
        };
        return query;
      };
      return lookup;
    }) as never);
    try {
      expect(await runOf(f, f.member.id, given(f))).toMatchObject({ success: false, error: 'connection lost' });
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(1);
    expect(model.prompts).toEqual([]);
    expect(await promptOf(f, f.member.id, given(f))).toContain('OPEN-BODY');
  });
});

describe('the agent a run uses', () => {
  /** Run a stored workflow as the executors do; `steps` carry their own agent. */
  async function run(f: Fixture, createdBy: string, agentPageId: string, how: { inStep?: boolean; actingActor?: AccessActor } = {}) {
    const steps = how.inStep ? [{ kind: 'ai' as const, prompt: 'Summarise.', agentPageId }] : null;
    const [row] = await db.insert(workflows).values({
      driveId: f.drive.id, createdBy, name: 'Digest', agentPageId: how.inStep ? null : agentPageId, prompt: 'Summarise.', steps, timezone: 'UTC',
    }).returning();
    const { actingActor } = how;
    const result = await executeWorkflow({
      workflowId: row.id, workflowName: row.name, driveId: row.driveId, createdBy, agentPageId: row.agentPageId, prompt: row.prompt, steps: row.steps,
      contextPageIds: [], instructionPageId: null, timezone: 'UTC', actingActor,
      source: actingActor ? { table: 'manual', id: null, triggerAt: null } : { table: 'cron', id: null, triggerAt: new Date() },
    }, { creditSpend: { spend: automationSpend(row.driveId), walletId: 'test-wallet' } });
    const [stored] = await db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, row.id));
    return { success: result.success, status: stored.status, error: stored.error, prompts: model.prompts.splice(0).join() };
  }
  const stopped = { success: false, status: 'error', error: 'Agent page not found', prompts: '' };

  it.each([false, true])('a scheduled run stops unless its creator can view the agent (chosen by a step: %s)', async (inStep) => {
    const f = await fixture();
    const refused = inStep ? { ...stopped, error: 'step 1 (ai): Agent page not found' } : stopped;

    expect(await run(f, f.member.id, f.closedAgent.id, { inStep })).toEqual(refused);
    expect(runErrorText('error', refused.error)).toContain("Its agent wasn't found, or the person this runs as can't open it.");

    const members = await run(f, f.member.id, f.sharedAgent.id, { inStep });
    expect(members).toMatchObject({ success: true, status: 'success', error: null });
    expect(members.prompts).toContain('SHARED-AGENT');
    expect((await run(f, f.owner.id, f.closedAgent.id, { inStep })).prompts).toContain('CLOSED-AGENT');

    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, f.sharedAgent.id));
    expect(await run(f, f.member.id, f.sharedAgent.id, { inStep })).toEqual(refused);
  });

  it('a manual run is judged as the person who pressed Run', async () => {
    const f = await fixture();
    expect(await run(f, f.owner.id, f.closedAgent.id, { actingActor: credentialActor(f.member.id, null) })).toEqual(stopped);
    expect((await run(f, f.member.id, f.closedAgent.id, { actingActor: credentialActor(f.owner.id, null) })).prompts).toContain('CLOSED-AGENT');
  });

  it('an agent in the trash answers a person who cannot view it as a missing one', async () => {
    const f = await fixture();
    await db.update(pages).set({ isTrashed: true }).where(inArray(pages.id, [f.closedAgent.id, f.sharedAgent.id]));
    expect(await run(f, f.member.id, f.closedAgent.id)).toEqual(stopped);
    expect(await run(f, f.member.id, f.sharedAgent.id)).toEqual({ ...stopped, error: 'Agent page is in trash' });
  });
});

describe('the pages a saved trigger accepts', () => {
  const request = async (userId: string, method: string, path: string, body: unknown) => {
    const token = await sessionService.createSession({
      userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' },
    });
    return new Request(`https://app.test${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  };
  const answer = async (res: Response) => ({ ok: res.ok, body: res.ok ? '' : `${res.status} ${await res.text()}` });
  const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
  const startAt = new Date(Date.now() + 86_400_000).toISOString();
  const endAt = new Date(Date.now() + 90_000_000).toISOString();

  type Tool = { execute: (input: unknown, options: unknown) => Promise<{ success: boolean; error?: string }> };
  const callTool = async (name: keyof typeof pageSpaceTools, userId: string, input: unknown) => {
    const context = { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' };
    try {
      const result = await (pageSpaceTools[name] as unknown as Tool).execute(input, { toolCallId: 'call', messages: [], experimental_context: context });
      return { ok: result.success, body: result.error ?? '' };
    } catch (error) {
      return { ok: false, body: error instanceof Error ? error.message : String(error) };
    }
  };

  type Save = (f: Fixture, userId: string, given: Given) => Promise<{ ok: boolean; body: string }>;
  const trigger = (f: Fixture, given: Given) => ({ agentPageId: f.agent.id, prompt: 'Go.', ...given });
  const surfaces: [string, Save][] = [
    ['PUT a task trigger', async (f, userId, given) => answer(await putTaskTrigger(
      await request(userId, 'PUT', `/api/tasks/${f.task.id}/triggers`, { ...trigger(f, given), triggerType: 'completion' }), params({ taskId: f.task.id })))],
    ['POST a task', async (f, userId, given) => answer(await createTask(
      await request(userId, 'POST', `/api/pages/${f.list.id}/tasks`, { title: 'New', agentTrigger: { ...trigger(f, given), triggerType: 'completion' } }), params({ pageId: f.list.id })))],
    ['PATCH a task', async (f, userId, given) => answer(await updateTask(
      await request(userId, 'PATCH', `/api/pages/${f.list.id}/tasks/${f.task.id}`, { agentTrigger: { ...trigger(f, given), triggerType: 'completion' } }), params({ pageId: f.list.id, taskId: f.task.id })))],
    ['POST an event', async (f, userId, given) => answer(await createEvent(
      await request(userId, 'POST', '/api/calendar/events', { driveId: f.drive.id, title: 'New', startAt, endAt, agentTrigger: trigger(f, given) })))],
    ['PATCH an event', async (f, userId, given) => answer(await updateEvent(
      await request(userId, 'PATCH', `/api/calendar/events/${f.event.id}`, { agentTrigger: trigger(f, given) }), params({ eventId: f.event.id })))],
    ['PUT an event trigger', async (f, userId, given) => answer(await putEventTrigger(
      await request(userId, 'PUT', `/api/calendar/events/${f.event.id}/triggers`, trigger(f, given)), params({ eventId: f.event.id })))],
    ['set_task_trigger', (f, userId, given) => callTool('set_task_trigger', userId, { taskId: f.task.id, triggerType: 'completion', ...trigger(f, given) })],
    ['create_task', (f, userId, given) => callTool('create_task', userId, { pageId: f.list.id, title: 'New', agentTrigger: { ...trigger(f, given), triggerType: 'completion' } })],
    ['update_task', (f, userId, given) => callTool('update_task', userId, { taskId: f.task.id, agentTrigger: { ...trigger(f, given), triggerType: 'completion' } })],
    ['set_calendar_trigger on an event', (f, userId, given) => callTool('set_calendar_trigger', userId, { calendarEventId: f.event.id, ...trigger(f, given) })],
    ['set_calendar_trigger on a new event', (f, userId, given) => callTool('set_calendar_trigger', userId, { driveId: f.drive.id, triggerAt: startAt, ...trigger(f, given) })],
    ['create_calendar_event', (f, userId, given) => callTool('create_calendar_event', userId, { driveId: f.drive.id, title: 'New', startAt, endAt, agentTrigger: trigger(f, given) })],
    ['update_calendar_event', (f, userId, given) => callTool('update_calendar_event', userId, { eventId: f.event.id, agentTrigger: trigger(f, given) })],
  ];

  it.each(surfaces)('%s accepts pages the person can view and answers any other page as unknown', async (_name, save) => {
    const f = await fixture();
    const unknown = createId();
    const savedCount = async () => (await db.select({ id: workflows.id }).from(workflows).where(eq(workflows.driveId, f.drive.id))).length;

    for (const given of [(id: string) => ({ contextPageIds: [id] }), (id: string) => ({ instructionPageId: id })]) {
      const refused = await save(f, f.member.id, given(f.closed.id));
      const missing = await save(f, f.member.id, given(unknown));
      expect(refused.ok).toBe(false);
      expect(refused.body.replaceAll(f.closed.id, 'ID')).toBe(missing.body.replaceAll(unknown, 'ID'));
      expect(refused.body).toMatch(/not found/i);
    }
    expect(await savedCount()).toBe(0);

    expect(await save(f, f.member.id, { contextPageIds: [f.open.id, f.shared.id], instructionPageId: f.shared.id })).toEqual({ ok: true, body: '' });
    expect(await savedCount()).toBe(1);
  });

  it.each(surfaces)('%s accepts an agent the person can view and answers any other as unknown, one already saved included', async (_name, save) => {
    const f = await fixture();
    const unknown = createId();
    const saved = () => db.select({ agentPageId: workflows.agentPageId, prompt: workflows.prompt }).from(workflows).where(eq(workflows.driveId, f.drive.id));
    const expectUnknown = async (agentPageId: string) => {
      const refused = await save(f, f.member.id, { agentPageId });
      const missing = await save(f, f.member.id, { agentPageId: unknown });
      expect(refused.ok).toBe(false);
      expect(refused.body.replaceAll(agentPageId, 'ID')).toBe(missing.body.replaceAll(unknown, 'ID'));
      expect(refused.body).toMatch(/not found/i);
    };

    await expectUnknown(f.closedAgent.id);
    expect(await saved()).toEqual([]);

    expect(await save(f, f.member.id, { agentPageId: f.sharedAgent.id })).toEqual({ ok: true, body: '' });
    const stored = [{ agentPageId: f.sharedAgent.id, prompt: 'Go.' }];
    expect(await saved()).toEqual(stored);

    await db.delete(pagePermissions).where(eq(pagePermissions.pageId, f.sharedAgent.id));
    await expectUnknown(f.sharedAgent.id);
    expect(await saved()).toEqual(stored);
  });

  it('the workflow routes accept pages the caller can view, and an edit keeps the pages already stored', async () => {
    const f = await fixture();
    const elsewhere = await factories.createPage((await factories.createDrive(f.owner.id)).id, { title: 'Elsewhere' });
    const base = { driveId: f.drive.id, name: 'Digest', agentPageId: f.agent.id, prompt: 'Go.', cronExpression: '0 9 * * *', timezone: 'UTC' };
    const create = async (contextPageIds: string[]) => createWorkflow(await request(f.owner.id, 'POST', '/api/workflows', { ...base, contextPageIds }));
    const edit = async (id: string, body: unknown) => updateWorkflow(await request(f.owner.id, 'PATCH', `/api/workflows/${id}`, body), params({ workflowId: id }));

    expect(await answer(await create([elsewhere.id]))).toEqual(await answer(await create([createId()])));
    const created = await create([f.open.id, f.closed.id]);
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };

    expect((await edit(id, { contextPageIds: [f.open.id, elsewhere.id] }))?.status).toBe(400);
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, f.closed.id));
    expect((await edit(id, { name: 'Renamed', contextPageIds: [f.open.id, f.closed.id, f.shared.id] }))?.status).toBe(200);

    const tooMany = Array.from({ length: 11 }, () => f.open.id);
    expect((await create(tooMany)).status).toBe(400);
    expect((await edit(id, { contextPageIds: tooMany }))?.status).toBe(400);
    expect((await edit(id, { contextPageIds: tooMany.slice(1) }))?.status).toBe(200);
  });

  it('workflow steps accept an agent the person can view and answer any other as unknown', async () => {
    const f = await fixture();
    const unknown = createId();
    const actor = credentialActor(f.member.id, null);
    const check = (agentPageId: string, onStep: boolean) => validateStepsForApi(
      [{ kind: 'ai', prompt: 'Go.', ...(onStep ? { agentPageId } : {}) }],
      { driveId: f.drive.id, workflowAgentPageId: onStep ? null : agentPageId, canViewPage: (id) => canUserViewPage(actor, id) },
    );
    for (const onStep of [true, false]) {
      expect(await check(f.sharedAgent.id, onStep)).toMatchObject({ ok: true });
      const refused = await check(f.closedAgent.id, onStep);
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused).replace(f.closedAgent.id, 'ID')).toBe(JSON.stringify(await check(unknown, onStep)).replace(unknown, 'ID'));
    }
  });

  it('a trashed page answers a person who cannot view it as an unknown one', async () => {
    const f = await fixture();
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, f.closed.id));
    const input = (id: string) => ({ driveId: f.drive.id, title: 'New', startAt, endAt, agentTrigger: trigger(f, { instructionPageId: id }) });
    expect(await callTool('create_calendar_event', f.member.id, input(f.closed.id))).toEqual(await callTool('create_calendar_event', f.member.id, input(createId())));
    expect((await callTool('create_calendar_event', f.owner.id, input(f.closed.id))).body).toContain('in trash');
  });
});
