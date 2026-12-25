// @vitest-environment node
/**
 * Setting a built-in Imago page to run needs the credential its chats need: the
 * real workflow, trigger and webhook routes and tools, with real keys, against a
 * real Postgres.
 *
 * The key under test is limited to the drive the page sits in, and may manage
 * that drive. An ordinary agent of the same drive stays open to it, and an
 * all-drives key and a signed-in owner may set up both.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { drives } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { pageWebhooks } from '@pagespace/db/schema/page-webhooks';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { workflows, type WorkflowStep } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { sessionRepository } from '@/lib/repositories/session-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value]));
});

// The tool registry first: the tool modules import each other through it.
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import * as workflowList from '@/app/api/workflows/route';
import * as workflowOne from '@/app/api/workflows/[workflowId]/route';
import * as taskTriggerRoute from '@/app/api/tasks/[taskId]/triggers/route';
import * as eventList from '@/app/api/calendar/events/route';
import * as eventOne from '@/app/api/calendar/events/[eventId]/route';
import * as eventTriggerRoute from '@/app/api/calendar/events/[eventId]/triggers/route';
import * as taskList from '@/app/api/pages/[pageId]/tasks/route';
import * as taskOne from '@/app/api/pages/[pageId]/tasks/[taskId]/route';
import * as bindings from '@/app/api/pages/[pageId]/webhooks/[id]/triggers/route';

const NEEDS_ACCOUNT = expect.stringContaining('works with your whole account');
const CRON = '0 9 * * *';

let userId: string;
let homeId: string;
let driveKey: string;
let accountKey: string;
let imagoId: string;
let plainId: string;
/** Made as an Imago agent; no `user_builtin_agents` row names it any more. */
let formerId: string;
let listId: string;
let taskId: string;
let taskPageId: string;

async function mintKey(scope: string[]): Promise<string> {
  const token = `mcp_${randomBytes(24).toString('hex')}`;
  await sessionRepository.createMcpTokenWithDriveScopes({
    userId, tokenHash: hashToken(token), tokenPrefix: token.slice(0, 12), name: 'imago-workflows',
    isScoped: scope.length > 0, drives: scope.map((id) => ({ id, role: null })),
  });
  return token;
}

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  homeId = (await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  imagoId = (await provisionImagoAgents(userId)).agents.imago;
  plainId = (await factories.createPage(homeId, { title: 'Plain', type: 'AI_CHAT' })).id;
  formerId = (await factories.createPage(homeId, { title: 'Renamed since', type: 'AI_CHAT' })).id;
  await db.insert(activityLogs).values({
    id: createId(), timestamp: new Date(), userId, actorEmail: 'someone@example.com', operation: 'create', resourceType: 'page',
    resourceId: formerId, resourceTitle: 'Imago', driveId: homeId, pageId: formerId, changeGroupId: createId(), changeGroupType: 'system',
  });
  listId = (await factories.createPage(homeId, { title: 'Tasks', type: 'TASK_LIST', content: '' })).id;
  taskPageId = (await factories.createPage(homeId, { title: 'Task', type: 'TASK_LIST', parentId: listId, content: '' })).id;
  await db.insert(taskLists).values({ userId, pageId: listId, title: 'Tasks' });
  taskId = (await db.insert(taskItems).values({ userId, pageId: taskPageId }).returning())[0].id;
  driveKey = await mintKey([homeId]);
  accountKey = await mintKey([]);
});

afterAll(async () => {
  if (!userId) return;
  await db.delete(activityLogs).where(eq(activityLogs.userId, userId));
  await deleteDrives(eq(drives.ownerId, userId));
  await vi.waitFor(async () => { await db.delete(users).where(inArray(users.id, [userId])); }, { timeout: 5_000 });
});

const request = (key: string, method: string, body?: unknown) =>
  new Request('http://localhost/x', {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

async function patch(key: string, workflowId: string, body: unknown): Promise<Response> {
  const response = await workflowOne.PATCH(request(key, 'PATCH', body), params({ workflowId }));
  if (!response) throw new Error('PATCH answered nothing');
  return response;
}

async function saveWorkflow(over: Partial<typeof workflows.$inferInsert> = {}) {
  const [row] = await db.insert(workflows).values({
    driveId: homeId, createdBy: userId, name: 'Digest', agentPageId: imagoId, prompt: 'Summarise.', timezone: 'UTC',
    triggerType: 'cron', cronExpression: CRON, isEnabled: true, ...over,
  }).returning();
  return row;
}
const stepOn = (agentPageId: string): WorkflowStep[] => [{ kind: 'ai', prompt: 'Summarise.', agentPageId }];
const eventRow = async () => (await db.insert(calendarEvents).values({
  driveId: homeId, createdById: userId, title: 'Standup', startAt: new Date(Date.now() + 86_400_000), endAt: new Date(Date.now() + 90_000_000),
}).returning())[0];
const trigger = (agentPageId: string) => ({ agentPageId, prompt: 'Summarise.' });
const eventBody = () => ({ title: 'Review', driveId: homeId, startAt: new Date(Date.now() + 86_400_000).toISOString(), endAt: new Date(Date.now() + 90_000_000).toISOString() });
/** How many workflows run this agent, so a refusal can be seen to have saved nothing. */
const saved = async (agentPageId: string) => (await db.select({ id: workflows.id }).from(workflows).where(eq(workflows.agentPageId, agentPageId))).length;

type Save = (agentPageId: string, key: string) => Promise<Response>;
const SAVES: Record<string, Save> = {
  'create a workflow': (id, key) =>
    workflowList.POST(request(key, 'POST', { driveId: homeId, name: 'W', agentPageId: id, prompt: 'x', cronExpression: CRON })),
  'create a workflow whose step names it': (id, key) =>
    workflowList.POST(request(key, 'POST', { driveId: homeId, name: 'W', steps: stepOn(id), cronExpression: CRON })),
  'move a workflow to it': async (id, key) =>
    patch(key, (await saveWorkflow({ agentPageId: plainId })).id, { agentPageId: id }),
  'replace a workflow\'s steps with one that names it': async (id, key) =>
    patch(key, (await saveWorkflow({ agentPageId: plainId })).id, { steps: stepOn(id) }),
  'set a task trigger': (id, key) =>
    taskTriggerRoute.PUT(request(key, 'PUT', { ...trigger(id), triggerType: 'completion' }), params({ taskId })),
  'create a task with a trigger': (id, key) =>
    taskList.POST(request(key, 'POST', { title: 'T', agentTrigger: { ...trigger(id), triggerType: 'completion' } }), params({ pageId: listId })),
  'edit a task and its trigger': (id, key) =>
    taskOne.PATCH(request(key, 'PATCH', { agentTrigger: { ...trigger(id), triggerType: 'completion' } }), params({ pageId: listId, taskId })),
  'set an event trigger': async (id, key) =>
    eventTriggerRoute.PUT(request(key, 'PUT', trigger(id)), params({ eventId: (await eventRow()).id })),
  'create an event with a trigger': (id, key) =>
    eventList.POST(request(key, 'POST', { ...eventBody(), agentTrigger: trigger(id) })),
  'edit an event and its trigger': async (id, key) =>
    eventOne.PATCH(request(key, 'PATCH', { agentTrigger: trigger(id) }), params({ eventId: (await eventRow()).id })),
};

describe('routes that set an agent to run', () => {
  it.each(Object.entries(SAVES))('%s: should refuse the limited key on the Imago page only', async (_name, save) => {
    const before = await saved(imagoId);
    const refused = await save(imagoId, driveKey);
    expect([400, 403], await refused.clone().text()).toContain(refused.status);
    expect((await refused.json()).error).toEqual(NEEDS_ACCOUNT);
    expect(await saved(imagoId)).toBe(before);

    expect((await save(formerId, driveKey)).ok).toBe(false);
    expect(await saved(formerId)).toBe(0);

    const ordinary = await save(plainId, driveKey);
    expect(ordinary.ok, await ordinary.clone().text()).toBe(true);
    const account = await save(imagoId, accountKey);
    expect(account.ok, await account.clone().text()).toBe(true);
  });
});

describe('a saved workflow that runs the Imago page', () => {
  it.each([
    ['its prompt', { prompt: 'Something else.' }],
    ['its schedule', { cronExpression: '0 10 * * *' }],
    ['its context pages', { contextPageIds: [] }],
    ['its agent', { agentPageId: 'plain' }],
    ['resuming it', { isEnabled: true }],
  ])('should not let the limited key change %s', async (_name, body) => {
    const edit = 'agentPageId' in body ? { agentPageId: plainId } : body;
    for (const over of [{}, { agentPageId: null, prompt: '', steps: stepOn(imagoId) }]) {
      const row = await saveWorkflow(over);
      const response = await patch(driveKey, row.id, edit);

      expect(response.status, await response.clone().text()).toBe(403);
      expect((await response.json()).code).toBe('token_scope_refused');
      expect((await db.select().from(workflows).where(eq(workflows.id, row.id)))[0]).toEqual(row);
    }
    expect((await patch(accountKey, (await saveWorkflow()).id, edit)).status).toBe(200);
  });

  it('should still let the limited key switch it off or delete it', async () => {
    const row = await saveWorkflow();
    expect((await patch(driveKey, row.id, { isEnabled: false })).status).toBe(200);
    expect((await patch(driveKey, row.id, { isEnabled: false, prompt: 'x' })).status).toBe(403);
    expect((await workflowOne.DELETE(request(driveKey, 'DELETE'), params({ workflowId: row.id })))?.status).toBe(200);
  });
});

describe('page webhooks', () => {
  it('should not let a limited key wire a workflow to one at all, and let an all-drives key wire the Imago page', async () => {
    const [webhook] = await db.insert(pageWebhooks).values({ pageId: plainId, name: 'Hook', webhookSecretEncrypted: createId(), createdBy: userId }).returning();
    const bind = async (key: string) =>
      bindings.POST(request(key, 'POST', { workflowId: (await saveWorkflow()).id }), params({ pageId: plainId, id: webhook.id }));

    expect((await bind(driveKey)).status).toBe(403);
    expect((await bind(accountKey)).status).toBe(201);
  });
});

describe('tools that set an agent to run', () => {
  const run = async (name: string, input: unknown, limited: boolean): Promise<Record<string, unknown>> => {
    const { execute } = (pageSpaceTools as Record<string, unknown>)[name] as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> };
    const context = {
      userId, accessActor: credentialActor(userId, null), conversationId: createId(), timezone: 'UTC', ...(limited && { mcpAllowedDriveIds: [homeId] }),
    } as ToolExecutionContext;
    return execute(input, { toolCallId: '1', messages: [], experimental_context: context }).catch((error: Error) => ({ success: false, error: error.message }));
  };
  const at = () => new Date(Date.now() + 86_400_000).toISOString();

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['create_workflow', async (id) => ({ driveId: homeId, name: 'W', cronExpression: CRON, agentTrigger: trigger(id) })],
    ['update_workflow', async (id) => ({ workflowId: (await saveWorkflow({ agentPageId: plainId })).id, agentTrigger: { agentPageId: id } })],
    ['set_task_trigger', async (id) => ({ taskId, triggerType: 'completion', ...trigger(id) })],
    ['set_calendar_trigger', async (id) => ({ calendarEventId: (await eventRow()).id, ...trigger(id) })],
    ['set_calendar_trigger', async (id) => ({ triggerAt: at(), driveId: homeId, ...trigger(id) })],
  ])('%s: should refuse the limited run on the Imago page only', async (name, input) => {
    const before = await saved(imagoId);
    expect(await run(name, await input(imagoId), true)).toMatchObject({ success: false, error: NEEDS_ACCOUNT });
    expect(await saved(imagoId)).toBe(before);

    expect(await run(name, await input(plainId), true)).toMatchObject({ success: true });
    expect(await run(name, await input(imagoId), false)).toMatchObject({ success: true });
  });

  it('update_workflow: should let the limited run only switch off a workflow that runs the Imago page', async () => {
    const workflowId = (await saveWorkflow({ isEnabled: false })).id;
    for (const edit of [{ cronExpression: '0 10 * * *' }, { isEnabled: true }, { name: 'x' }, { agentTrigger: { prompt: 'x' } }]) {
      expect(await run('update_workflow', { workflowId, ...edit }, true)).toMatchObject({ success: false, error: NEEDS_ACCOUNT });
      expect(await run('update_workflow', { workflowId, ...edit }, false)).toMatchObject({ success: true });
    }
    expect(await run('update_workflow', { workflowId, isEnabled: false }, true)).toMatchObject({ success: true });
  });
});
