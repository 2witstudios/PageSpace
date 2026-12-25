/**
 * IMX-3.61: a task saved together with an agent trigger the server refuses says why, and saves
 * nothing. Real database and trigger validation; only sign-in, broadcasts and file storage are replaced.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { factories } from '@pagespace/db/test/factories';
import { createPageVersion } from '@pagespace/lib/services/page-version-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST } from '../route';
import { PATCH } from '../[taskId]/route';

let userId = '';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(async () => ({ tokenType: 'session', userId })),
  isAuthError: vi.fn(() => false),
  checkMCPPageScope: vi.fn(async () => null),
  canPrincipalViewPage: vi.fn(async () => true),
  canPrincipalEditPage: vi.fn(async () => true),
  getPrincipalBatchPagePermissions: vi.fn(async (_auth: unknown, ids: string[]) => new Map(ids.map((id) => [id, { canView: true }]))),
}));
vi.mock('@/lib/websocket', () => ({
  broadcastTaskEvent: vi.fn(),
  broadcastPageEvent: vi.fn(),
  createPageEventPayload: vi.fn(() => ({})),
}));
// A renamed task writes a page version, whose content goes to object storage.
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test', contentSize: 0 })),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

const REASON = 'Agent must be in the same drive as the task list';

let listId: string;
let agentHere: string;
let agentElsewhere: string;

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  const drive = await factories.createDrive(userId);
  const other = await factories.createDrive(userId);
  listId = (await factories.createPage(drive.id, { type: 'TASK_LIST', title: 'Tasks' })).id;
  agentHere = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Here' })).id;
  agentElsewhere = (await factories.createPage(other.id, { type: 'AI_CHAT', title: 'Elsewhere' })).id;
});

const send = (method: 'POST' | 'PATCH', body: object) =>
  new Request('http://localhost/api/tasks', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const create = (body: object) => POST(send('POST', body), { params: Promise.resolve({ pageId: listId }) });
const update = (taskId: string, body: object) => PATCH(send('PATCH', body), { params: Promise.resolve({ pageId: listId, taskId }) });
const trigger = (agentPageId: string) => ({ agentPageId, prompt: 'Go', triggerType: 'completion' });

const children = () => db.select({ title: pages.title }).from(pages).where(eq(pages.parentId, listId));
const stored = async (taskId: string) => {
  const [row] = await db
    .select({ title: pages.title, priority: taskItems.priority })
    .from(taskItems).innerJoin(pages, eq(pages.id, taskItems.pageId)).where(eq(taskItems.id, taskId));
  return row;
};
const triggersOf = (taskId: string) => db.select({ id: taskTriggers.id }).from(taskTriggers).where(eq(taskTriggers.taskItemId, taskId));

describe('a task saved with a trigger that is refused', () => {
  it('should answer 400 with the reason on create, and create no task', async () => {
    const title = `Refused ${createId()}`;

    const response = await create({ title, agentTrigger: trigger(agentElsewhere) });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: REASON });
    expect((await children()).map((page) => page.title)).not.toContain(title);
  });

  it('should answer 400 with the reason on update, and change nothing', async () => {
    const task = await (await create({ title: 'Before' })).json();

    vi.mocked(createPageVersion).mockClear();

    const response = await update(task.id, { title: 'After', priority: 'high', agentTrigger: trigger(agentElsewhere) });

    expect(response.status).toBe(400);
    // A version's content goes to file storage, which the transaction does not undo.
    // The count alone: printing what it was called with would print the whole transaction.
    expect(vi.mocked(createPageVersion).mock.calls.length).toBe(0);
    expect(await response.json()).toEqual({ error: REASON });
    expect(await stored(task.id)).toEqual({ title: 'Before', priority: 'medium' });
    expect(await triggersOf(task.id)).toEqual([]);
  });

  it('should save the task and the trigger when it is accepted', async () => {
    const task = await (await create({ title: 'Before' })).json();

    const response = await update(task.id, { title: 'After', priority: 'high', agentTrigger: trigger(agentHere) });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.agentTrigger).toMatchObject({ triggerType: 'completion', isEnabled: true });
    expect(createPageVersion).toHaveBeenCalled();
    expect(await stored(task.id)).toEqual({ title: 'After', priority: 'high' });
    expect((await triggersOf(task.id)).map((row) => row.id)).toEqual([body.agentTrigger.triggerId]);
  });
});
