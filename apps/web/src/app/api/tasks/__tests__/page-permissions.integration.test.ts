/**
 * GET /api/tasks and get_assigned_tasks against a real Postgres, with a real session and the real
 * permission rules: a task is listed when its viewer can open both the task's page and its list.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

const seeded: string[] = [];
let owner: { id: string };
let member: { id: string };
let driveId: string;
let agentId: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  owner = await factories.createUser();
  member = await factories.createUser();
  seeded.push(owner.id, member.id);
  driveId = (await factories.createDrive(owner.id)).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT' })).id;
});

const list = async (title: string, isPrivate = false) =>
  (await factories.createPage(driveId, { title, type: 'TASK_LIST', isPrivate })).id;

/** A task assigned to the member and to the agent. */
const task = async (listId: string, title: string, isPrivate = false) => {
  const page = await factories.createPage(driveId, { title, type: 'TASK_LIST', parentId: listId, isPrivate });
  await db.insert(taskItems).values({ userId: owner.id, pageId: page.id, assigneeId: member.id, assigneeAgentId: agentId });
  return page.id;
};

const listed = async (viewer: { id: string }, query: string) => {
  const token = await sessionService.createSession({ userId: viewer.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const response = await GET(new Request(`http://localhost/api/tasks?${query}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { tasks: { title: string; taskListPageTitle: string }[]; pagination: { total: number } };
  expect(body.pagination.total).toBe(body.tasks.length);
  return body.tasks.map((t) => `${t.taskListPageTitle}/${t.title}`).sort();
};

const assignedToAgent = async (viewer: { id: string }) => {
  const result = await pageSpaceTools.get_assigned_tasks.execute!(
    { agentId, includeCompleted: false },
    { toolCallId: 'c', messages: [], experimental_context: { userId: viewer.id, accessActor: credentialActor(viewer.id, null) } as ToolExecutionContext },
  ) as { tasks: { title: string }[]; summary: { total: number } };
  expect(result.summary.total).toBe(result.tasks.length);
  return result.tasks.map((t) => t.title).sort();
};

const QUERIES = {
  'a drive, all assignees': () => `context=drive&driveId=${driveId}&showAllAssignees=true`,
  'a drive, assigned to the viewer': () => `context=drive&driveId=${driveId}`,
  'every drive, all assignees': () => 'context=user&showAllAssignees=true',
  'every drive, assigned to the viewer': () => 'context=user',
  'a drive, active only': () => `context=drive&driveId=${driveId}&showAllAssignees=true&statusGroup=active`,
};

describe('tasks follow page permissions', () => {
  describe.each(Object.entries(QUERIES))('GET /api/tasks for %s', (_name, query) => {
    it('should list tasks in lists the member can open, and no others', async () => {
      await task(await list('Open'), 'Visible');
      await task(await list('Closed', true), 'Hidden');

      expect(await listed(member, query())).toEqual(['Open/Visible']);
    });

    it('should leave out a private task in a list the member can open', async () => {
      const open = await list('Open');
      await task(open, 'Visible');
      await task(open, 'Hidden', true);

      expect(await listed(member, query())).toEqual(['Open/Visible']);
    });
  });

  it('given a private list shared with the member, should list its tasks', async () => {
    const shared = await list('Shared', true);
    await task(shared, 'Visible');
    await factories.createPagePermission(shared, member.id);

    expect(await listed(member, QUERIES['a drive, all assignees']())).toEqual(['Shared/Visible']);
  });

  it('should still list everything to the drive owner', async () => {
    await task(await list('Open'), 'One', true);
    await task(await list('Closed', true), 'Two');

    expect(await listed(owner, QUERIES['a drive, all assignees']())).toEqual(['Closed/Two', 'Open/One']);
  });

  it('get_assigned_tasks should list only tasks whose page and list the caller can open', async () => {
    const open = await list('Open');
    await task(open, 'Visible');
    await task(open, 'Private task', true);
    await task(await list('Closed', true), 'In a private list');

    expect(await assignedToAgent(member)).toEqual(['Visible']);
    expect(await assignedToAgent(owner)).toEqual(['In a private list', 'Private task', 'Visible']);
  });

  it('get_assigned_tasks should leave out a task whose list is in the trash', async () => {
    const trashed = await list('Trashed');
    await task(trashed, 'Hidden');
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, trashed));

    expect(await assignedToAgent(owner)).toEqual([]);
  });
});
