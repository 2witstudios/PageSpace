import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result) => 'error' in result),
  canPrincipalEditPage: vi.fn(),
  canPrincipalViewPage: vi.fn(),
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
  },
}));

vi.mock('@/lib/workflows/task-trigger-helpers', () => ({
  createTaskTriggerWorkflow: vi.fn().mockResolvedValue(undefined),
  recomputeTaskTriggerMetadata: vi.fn().mockResolvedValue(undefined),
}));

// The route resolves its timezone through resolveTimezone. Wiring the mock's
// resolveTimezone to the mocked getUserTimezone keeps the existing profile /
// UTC assertions below testing the route end to end; the precedence rule
// itself is pinned in personalization-utils.test.ts.
vi.mock('@/lib/ai/core/personalization-utils', () => {
  const getUserTimezone = vi.fn().mockResolvedValue(undefined);
  return {
    getUserTimezone,
    resolveTimezone: async (explicit: string | null | undefined, userId: string) =>
      explicit?.trim() || (await getUserTimezone(userId)) || 'UTC',
  };
});

vi.mock('@/lib/websocket', () => ({
  broadcastTaskEvent: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      taskItems: { findFirst: vi.fn() },
      taskLists: { findFirst: vi.fn() },
      pages: { findFirst: vi.fn() },
    },
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
        where: vi.fn().mockResolvedValue([]),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn().mockResolvedValue(undefined),
      })),
    })),
  },
}));

vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field, value) => ({ field, value })),
  and: vi.fn((...conditions) => conditions),
  inArray: vi.fn((col, values) => ({ type: 'inArray', col, values })),
}));

vi.mock('@pagespace/db/schema/core', () => ({ pages: {} }));
vi.mock('@pagespace/db/schema/tasks', () => ({ taskItems: {}, taskLists: {} }));
vi.mock('@pagespace/db/schema/workflows', () => ({ workflows: { id: 'id', agentPageId: 'agentPageId', prompt: 'prompt', instructionPageId: 'instructionPageId', contextPageIds: 'contextPageIds' } }));
vi.mock('@pagespace/db/schema/task-triggers', () => ({ taskTriggers: { id: 'id', taskItemId: 'taskItemId', triggerType: 'triggerType', workflowId: 'workflowId', isEnabled: 'isEnabled', nextRunAt: 'nextRunAt', lastFiredAt: 'lastFiredAt', lastFireError: 'lastFireError', createdAt: 'createdAt', updatedAt: 'updatedAt' } }));

import { authenticateRequestWithOptions, isAuthError, canPrincipalEditPage, canPrincipalViewPage } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { createTaskTriggerWorkflow, recomputeTaskTriggerMetadata } from '@/lib/workflows/task-trigger-helpers';
import { getUserTimezone } from '@/lib/ai/core/personalization-utils';
import { GET, PUT } from '../route';
import { DELETE } from '../[triggerType]/route';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';

const userId = 'user-1';
const taskId = 'task-1';
const taskListId = 'tasklist-1';
const pageId = 'page-1';
const driveId = 'drive-1';
const agentPageId = 'agent-1';

const mkRequest = (method: string, body?: unknown) =>
  new Request(`https://example.com/api/tasks/${taskId}/triggers`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: body ? { 'content-type': 'application/json' } : undefined,
  });

const mkParams = (extra: Record<string, string> = {}) => Promise.resolve({ taskId, ...extra });

describe('Task triggers API', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(canPrincipalViewPage).mockResolvedValue(true);
    vi.mocked(isAuthError).mockImplementation(
      (r: unknown) => r != null && typeof r === 'object' && 'error' in r,
    );
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    } as never);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
        where: vi.fn().mockResolvedValue([]),
      })),
    } as never);
  });

  describe('GET /api/tasks/[taskId]/triggers', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
        error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
      } as never);

      const res = await GET(mkRequest('GET'), { params: mkParams() });
      expect(res.status).toBe(401);
    });

    it('returns 404 when task does not exist', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue(undefined as never);

      const res = await GET(mkRequest('GET'), { params: mkParams() });
      expect(res.status).toBe(404);
    });

    it('returns 403 when user lacks edit permission (trigger configs are editor-only)', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(false);

      const res = await GET(mkRequest('GET'), { params: mkParams() });
      expect(res.status).toBe(403);
    });

    it('returns triggers list on success', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      const triggerRow = { id: 'trg-1', triggerType: 'completion', agentPageId, prompt: 'do it', isEnabled: true, workflowId: 'wf-1' };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({ where: vi.fn().mockResolvedValue([triggerRow]) })),
        })),
      } as never);

      const res = await GET(mkRequest('GET'), { params: mkParams() });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.triggers).toHaveLength(1);
      expect(body.triggers[0].id).toBe('trg-1');
    });

    it('says in a sentence that a trigger failed, and keeps the reasons the dialog reads', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      const stored = [
        'step 1 (read_page): Page "Salaries 2027" not found',
        'Disabled by user',
        'AI credit gate denied: source_refused (drive_wallet_empty)',
        null,
      ];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({ where: vi.fn().mockResolvedValue(stored.map((lastFireError, i) => ({ id: `trg-${i}`, lastFireError }))) })),
        })),
      } as never);

      const body = await (await GET(mkRequest('GET'), { params: mkParams() })).json();
      expect(body.triggers.map((row: { lastFireError: string | null }) => row.lastFireError)).toEqual([
        "Step 1 of this workflow didn't finish.",
        ...stored.slice(1),
      ]);
    });
  });

  describe('PUT /api/tasks/[taskId]/triggers', () => {
    it('returns 400 for invalid input', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);

      const res = await PUT(mkRequest('PUT', { triggerType: 'bogus' }), { params: mkParams() });
      expect(res.status).toBe(400);
    });

    it('returns 403 when user lacks edit permission', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(false);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(403);
    });

    it('rejects due_date trigger when task has no due date', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'due_date', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/due date/i);
    });

    it('upserts trigger and returns 200 on success', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn().mockResolvedValue([{ id: 'trg-2', triggerType: 'completion', workflowId: 'wf-2' }]),
          })),
        })),
      } as never);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(200);
      expect(createTaskTriggerWorkflow).toHaveBeenCalledOnce();
    });

    it('answers a failed query with 500 and none of its text', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(createTaskTriggerWorkflow).mockRejectedValueOnce(
        Object.assign(new Error('Failed query: insert\nparams: bound-secret'), { cause: { code: '23505' } }),
      );

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to save trigger' });
    });

    it('answers any other failure with 500 and none of its text', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(createTaskTriggerWorkflow).mockRejectedValueOnce(new Error('connect ECONNREFUSED db.internal:5432'));

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to save trigger' });
    });

    it('answers a refused request with 400 and its reason', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(createTaskTriggerWorkflow).mockRejectedValueOnce(new AgentTriggerInputError('Agent must be in the same drive as the task'));

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Agent must be in the same drive as the task' });
    });

    it('uses the request body timezone for the trigger workflow', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn().mockResolvedValue([{ id: 'trg-3', triggerType: 'completion', workflowId: 'wf-3' }]),
          })),
        })),
      } as never);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go', timezone: 'America/Chicago' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(200);
      expect(createTaskTriggerWorkflow).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'America/Chicago' }));
      expect(getUserTimezone).not.toHaveBeenCalled();
    });

    it('falls back to the user profile timezone when the body omits it', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(getUserTimezone).mockResolvedValue('Asia/Tokyo');
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn().mockResolvedValue([{ id: 'trg-4', triggerType: 'completion', workflowId: 'wf-4' }]),
          })),
        })),
      } as never);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(200);
      expect(getUserTimezone).toHaveBeenCalledWith(userId);
      expect(createTaskTriggerWorkflow).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'Asia/Tokyo' }));
    });

    it('falls back to UTC when neither the body nor the user profile provide a timezone', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      vi.mocked(getUserTimezone).mockResolvedValue(undefined);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn().mockResolvedValue([{ id: 'trg-5', triggerType: 'completion', workflowId: 'wf-5' }]),
          })),
        })),
      } as never);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(200);
      expect(createTaskTriggerWorkflow).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'UTC' }));
    });

    it('returns 500 if the trigger row is missing after upsert', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({ id: taskId, page: { parentId: pageId }, dueDate: null, metadata: null } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, driveId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
      // Simulate the post-upsert re-query coming back empty (race / constraint loss)
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
        })),
      } as never);

      const res = await PUT(
        mkRequest('PUT', { triggerType: 'completion', agentPageId, prompt: 'go' }),
        { params: mkParams() },
      );
      expect(res.status).toBe(500);
    });
  });

  describe('DELETE /api/tasks/[taskId]/triggers/[triggerType]', () => {
    const mkDeleteParams = (triggerType: string) =>
      Promise.resolve({ taskId, triggerType });

    it('returns 400 for invalid trigger type', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);

      const res = await DELETE(mkRequest('DELETE'), { params: mkDeleteParams('bogus') });
      expect(res.status).toBe(400);
    });

    it('disables trigger and delegates metadata recompute to the helper', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      const taskMetadata = { hasTrigger: true, triggerTypes: ['completion', 'due_date'] };
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({
        id: taskId,
        page: { parentId: pageId },
        metadata: taskMetadata,
      } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);

      const res = await DELETE(mkRequest('DELETE'), { params: mkDeleteParams('completion') });
      expect(res.status).toBe(200);

      // Workflow row was disabled
      expect(db.update).toHaveBeenCalledTimes(1);
      // Metadata recompute is delegated to the shared helper (DB-truth source)
      expect(recomputeTaskTriggerMetadata).toHaveBeenCalledWith(db, taskId, taskMetadata);
    });

    it('returns 403 when principal lacks edit permission (mcp-aware check)', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({
        id: taskId,
        page: { parentId: pageId },
        metadata: null,
      } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(false);

      const res = await DELETE(mkRequest('DELETE'), { params: mkDeleteParams('completion') });
      expect(res.status).toBe(403);
    });

    it('requests mcp-compatible auth options, matching the sibling PUT/GET route', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId } as never);
      vi.mocked(db.query.taskItems.findFirst).mockResolvedValue({
        id: taskId,
        page: { parentId: pageId },
        metadata: null,
      } as never);
      vi.mocked(db.query.taskLists.findFirst).mockResolvedValue({ id: taskListId } as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: pageId, isTrashed: false } as never);
      vi.mocked(canPrincipalEditPage).mockResolvedValue(true);

      const request = mkRequest('DELETE');
      await DELETE(request, { params: mkDeleteParams('completion') });

      expect(authenticateRequestWithOptions).toHaveBeenCalledWith(
        request,
        { allow: ['session', 'mcp'], requireCSRF: true },
      );
    });
  });
});
