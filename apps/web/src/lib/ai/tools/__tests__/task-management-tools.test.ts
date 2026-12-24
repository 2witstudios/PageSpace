import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

// Mock database and dependencies
// Org sign-in policy (SEC-2/3) admits every actor here; tests that exercise a refusal override it.
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({
  checkActorResourceAuthentication: vi.fn(async () => ({ allowed: true })),
  checkActorDriveAuthentication: vi.fn(async () => ({ allowed: true })),
  filterDrivesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  filterResourcesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  explainOrgAuthenticationDenial: vi.fn(async () => null),
}));
vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn(),
    orderBy: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    returning: vi.fn(),
    transaction: vi.fn(),
    query: {
      taskItems: { findFirst: vi.fn(), findMany: vi.fn() },
      taskLists: { findFirst: vi.fn() },
      pages: { findFirst: vi.fn() },
      taskStatusConfigs: { findMany: vi.fn().mockResolvedValue([]) },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  desc: vi.fn(),
  asc: vi.fn(),
  isNull: vi.fn(),
  inArray: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', parentId: 'parentId', revision: 'revision' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskLists: { id: 'id', pageId: 'pageId', userId: 'userId' },
  taskItems: { id: 'id', position: 'position' },
  taskStatusConfigs: { taskListId: 'taskListId', position: 'position' },
  taskAssignees: { taskId: 'taskId' },
}));

const { deferredTriggerMock } = vi.hoisted(() => ({
  deferredTriggerMock: vi.fn(),
}));
vi.mock('@/services/api/page-mutation-service', () => ({
  applyPageMutation: vi.fn().mockResolvedValue({
    pageId: 'p',
    driveId: 'd',
    nextRevision: 1,
    deferredTrigger: deferredTriggerMock,
  }),
  PageRevisionMismatchError: class PageRevisionMismatchError extends Error {
    currentRevision = 0;
    expectedRevision?: number;
  },
}));

vi.mock('@/lib/workflows/task-trigger-helpers', () => ({
  createTaskTriggerWorkflow: vi.fn(),
  syncTaskDueDateTrigger: vi.fn(),
  cancelTaskDueDateTrigger: vi.fn(),
  fireCompletionTrigger: vi.fn(),
  disableTaskTriggers: vi.fn(),
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserEditPage: vi.fn(),
  canUserViewPage: vi.fn(),
  getUserAccessLevel: vi.fn(async () => ({ canView: true, canEdit: true, canShare: false, canDelete: false })),
  getUserDriveAccess: vi.fn(),
}));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  logPageActivity: vi.fn(),
  getActorInfo: vi.fn().mockResolvedValue({ actorEmail: 'test@test.com' }),
}));

vi.mock('@pagespace/lib/content/page-types.config', () => ({
  getDefaultContent: vi.fn(() => ''),
  getCreatablePageTypes: vi.fn(() => ['DOCUMENT', 'FOLDER', 'TASK_LIST']),
}));
vi.mock('@pagespace/lib/utils/enums', () => ({
    PageType: { DOCUMENT: 'DOCUMENT' },
}));

vi.mock('@/lib/websocket', () => ({
  broadcastTaskEvent: vi.fn(),
  broadcastPageEvent: vi.fn(),
  createPageEventPayload: vi.fn(),
}));

vi.mock('@/lib/tasks/completion-guard', () => ({
  checkSubTasksComplete: vi.fn().mockResolvedValue(null),
  toToolFailure: (p: { code: string; error: string; pending: number; total: number }) => ({
    success: false,
    ...p,
  }),
}));

import { taskManagementTools } from '../task-management-tools';
import { db } from '@pagespace/db/db';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import type { ToolExecutionContext } from '../../core/types';
import { checkSubTasksComplete } from '@/lib/tasks/completion-guard';
import { createTaskTriggerWorkflow, syncTaskDueDateTrigger } from '@/lib/workflows/task-trigger-helpers';
import { broadcastPageEvent, broadcastTaskEvent, createPageEventPayload } from '@/lib/websocket';
import { applyPageMutation } from '@/services/api/page-mutation-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockDb = vi.mocked(db);
const mockCanUserEditPage = vi.mocked(canUserEditPage);

describe('task-management-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('update_task', () => {
    it('normalizes incomplete agentTrigger input to undefined', () => {
      const parsed = (taskManagementTools.update_task.inputSchema as z.ZodTypeAny).parse({
        taskId: 'task-1',
        agentTrigger: {
          agentPageId: 'agent-1',
        },
      }) as {
        agentTrigger?: unknown;
      };

      expect(parsed.agentTrigger).toBeUndefined();
    });

    it('has correct tool definition', () => {
      expect(taskManagementTools.update_task).toBeDefined();
      expect(taskManagementTools.update_task.description).toContain('task');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'task-1', status: 'completed' },
          context
        )
      ).rejects.toThrow('User authentication required');
    });

    it('rejects when taskId is missing, pointing callers to create_task', async () => {
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { status: 'completed' },
          context
        )
      ).rejects.toThrow('taskId is required to update a task. To create a new task, use create_task.');
    });

    it('throws error when task not found for update', async () => {
      mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue(null);

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'non-existent', status: 'completed' },
          context
        )
      ).rejects.toThrow('Task not found');
    });

    it('rejects empty/whitespace title on update', async () => {
      mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
        id: 'task-1',
        taskListId: 'list-1',
        pageId: 'page-1',
        page: { title: 'Existing' },
      });
      mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
        id: 'list-1',
        pageId: 'tasklist-page-1',
        userId: 'user-123',
      });
      mockCanUserEditPage.mockResolvedValue(true);
      mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'task-1', title: '   ' },
          context
        )
      ).rejects.toThrow('Title cannot be empty');
    });

    it('throws error when task list not found', async () => {
      mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
        id: 'task-1',
        taskListId: 'list-1',
      });
      mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue(null);

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'task-1', status: 'completed' },
          context
        )
      ).rejects.toThrow('Task list not found');
    });

    it('throws error when user lacks permission on page-linked task', async () => {
      mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
        id: 'task-1',
        taskListId: 'list-1',
      });
      mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
        id: 'list-1',
        pageId: 'page-1',
        userId: 'other-user',
      });
      mockCanUserEditPage.mockResolvedValue(false);

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'task-1', status: 'completed' },
          context
        )
      ).rejects.toThrow('You do not have permission to update tasks on this page');
    });

    it('throws error when user is not owner of personal task list', async () => {
      mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
        id: 'task-1',
        taskListId: 'list-1',
      });
      mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
        id: 'list-1',
        pageId: null, // Personal task list, not page-linked
        userId: 'other-user',
      });

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        taskManagementTools.update_task.execute!(
          { taskId: 'task-1', status: 'completed' },
          context
        )
      ).rejects.toThrow('You do not have permission to update this task');
    });

    it('keeps the values of a failed query out of its error and out of the console', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockDb.query.taskItems.findFirst = vi.fn().mockRejectedValue(new Error('Failed query: select\nparams: bound-value'));
      const context = { toolCallId: '1', messages: [], experimental_context: { userId: 'user-123' } as ToolExecutionContext };
      await expect(
        taskManagementTools.update_task.execute!({ taskId: 'task-1', status: 'completed' }, context),
      ).rejects.toThrow(/^Failed to update task: Failed query: select\nparams: \[redacted\]$/);
      expect(consoleError).toHaveBeenCalled();
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('bound-value');
      consoleError.mockRestore();
    });

    describe('with an agent trigger', () => {
      const agentTrigger = { agentPageId: 'agent-1', prompt: 'go', triggerType: 'completion' as const };
      const update = (listPage: { driveId: string } | undefined) => {
        const task = { id: 'task-1', pageId: 'task-page-1', status: 'pending', metadata: null, dueDate: null, page: { title: 'Existing' } };
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue(task);
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({ id: 'list-1', pageId: 'tasklist-page-1', userId: 'user-123' });
        mockDb.query.pages.findFirst = vi.fn().mockResolvedValue(listPage);
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        mockCanUserEditPage.mockResolvedValue(true);
        const tx = {
          update: () => ({ set: () => ({ where: () => ({ returning: async () => [task] }) }) }),
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ revision: 1 }] }) }) }),
        };
        mockDb.transaction = vi.fn(async (run: (t: unknown) => unknown) => run(tx)) as never;
        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null) } as ToolExecutionContext,
        };
        return { tx, result: taskManagementTools.update_task.execute!({ taskId: 'task-1', title: 'New', priority: 'high', agentTrigger }, context) };
      };

      it('creates it in the transaction of the task, before the rename, so a refusal saves and announces nothing', async () => {
        vi.mocked(createTaskTriggerWorkflow).mockRejectedValueOnce(new Error('Agent page not found or not an AI agent'));
        const { tx, result } = update({ driveId: 'drive-1' });
        await expect(result).rejects.toThrow('Agent page not found');
        expect(createTaskTriggerWorkflow).toHaveBeenCalledWith(expect.objectContaining({ database: tx, driveId: 'drive-1', taskId: 'task-1' }));
        expect(applyPageMutation).not.toHaveBeenCalled();
        expect(broadcastTaskEvent).not.toHaveBeenCalled();
        expect(broadcastPageEvent).not.toHaveBeenCalled();
      });

      it('changes nothing when the task list has no drive', async () => {
        await expect(update(undefined).result).resolves.toEqual({ success: false, error: 'Agent triggers require a drive-based task list' });
        expect(mockDb.transaction).not.toHaveBeenCalled();
      });
    });

    describe('completion guard', () => {
      it('returns structured failure when completing a task with incomplete sub-tasks', async () => {
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
          id: 'task-1',
          taskListId: 'list-1',
          pageId: 'task-page-1',
          completedAt: null,
        });
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
          id: 'list-1',
          pageId: 'tasklist-page-1',
          userId: 'user-123',
        });
        mockCanUserEditPage.mockResolvedValue(true);
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        vi.mocked(checkSubTasksComplete).mockResolvedValueOnce({
          code: 'SUBTASKS_INCOMPLETE',
          error: 'Complete all sub-tasks first (2 of 3 remaining)',
          pending: 2,
          total: 3,
        });

        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
        };

        const result = await taskManagementTools.update_task.execute!(
          { taskId: 'task-1', status: 'completed' },
          context
        );
        expect(result).toMatchObject({ success: false, pending: 2, total: 3 });
      });
    });

    describe('field update', () => {
      it('updates a field and returns the refreshed task list', async () => {
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
          id: 'task-1',
          pageId: 'doc-page-1',
          status: 'pending',
          priority: 'medium',
          assigneeId: null,
          assigneeAgentId: null,
          dueDate: null,
          completedAt: null,
          metadata: null,
          page: { title: 'My Task', parentId: 'task-list-page-1' },
        });
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
          id: 'list-1',
          pageId: 'task-list-page-1',
          userId: 'user-123',
          title: 'My Tasks',
          description: null,
          status: 'pending',
        });
        mockDb.query.taskItems.findMany = vi.fn().mockResolvedValue([]);
        mockDb.query.pages.findFirst = vi.fn().mockResolvedValue({ driveId: 'drive-1' });
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        mockCanUserEditPage.mockResolvedValue(true);

        mockDb.transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            update: vi.fn(() => ({
              set: vi.fn(() => ({
                where: vi.fn(() => ({
                  returning: vi.fn().mockResolvedValue([
                    { id: 'task-1', pageId: 'doc-page-1', status: 'pending', priority: 'high', position: 0, dueDate: null, assigneeId: null, assigneeAgentId: null, completedAt: null },
                  ]),
                })),
              })),
            })),
            delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
            insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
          };
          return cb(tx);
        }) as unknown as typeof mockDb.transaction;

        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
        };

        const result = await taskManagementTools.update_task.execute!(
          { taskId: 'task-1', priority: 'high' },
          context
        );

        expect(result).toEqual(
          expect.objectContaining({
            success: true,
            action: 'updated',
            task: expect.objectContaining({ id: 'task-1', priority: 'high' }),
            taskList: expect.objectContaining({ id: 'list-1' }),
            tasks: expect.any(Array),
          }),
        );
      });

      /**
       * A due date the model writes as a wall-clock time ("2026-02-19T19:00:00")
       * has to be read in the user's zone, which the execution context already
       * carries. A bare `new Date()` read it in the server's zone instead, so
       * the AI path stored a different instant than the same words typed into
       * the calendar (#2404).
       *
       * The assertion is the GAP between two callers, not one absolute instant:
       * a fixed expectation passes under the old parse on any machine whose
       * zone matches the context's.
       */
      const updateDueDateIn = async (timezone: string, dueDate: string) => {
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
          id: 'task-1',
          pageId: 'doc-page-1',
          status: 'pending',
          priority: 'medium',
          assigneeId: null,
          assigneeAgentId: null,
          dueDate: null,
          completedAt: null,
          metadata: null,
          page: { title: 'My Task', parentId: 'task-list-page-1' },
        });
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
          id: 'list-1',
          pageId: 'task-list-page-1',
          userId: 'user-123',
          title: 'My Tasks',
          description: null,
          status: 'pending',
        });
        mockDb.query.taskItems.findMany = vi.fn().mockResolvedValue([]);
        mockDb.query.pages.findFirst = vi.fn().mockResolvedValue({ driveId: 'drive-1' });
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        mockCanUserEditPage.mockResolvedValue(true);

        mockDb.transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            update: vi.fn(() => ({
              set: vi.fn(() => ({
                where: vi.fn(() => ({
                  returning: vi.fn().mockResolvedValue([
                    { id: 'task-1', pageId: 'doc-page-1', status: 'pending', priority: 'medium', position: 0, dueDate: null, assigneeId: null, assigneeAgentId: null, completedAt: null },
                  ]),
                })),
              })),
            })),
            delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
            insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
          };
          return cb(tx);
        }) as unknown as typeof mockDb.transaction;

        vi.mocked(syncTaskDueDateTrigger).mockClear();

        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null), timezone } as ToolExecutionContext,
        };

        await taskManagementTools.update_task.execute!({ taskId: 'task-1', dueDate }, context);

        return vi.mocked(syncTaskDueDateTrigger).mock.calls.at(-1)?.[1] as Date | null;
      };

      it('reads a naive due date in the caller timezone from the execution context', async () => {
        const chicago = await updateDueDateIn('America/Chicago', '2026-02-19T19:00:00');
        const tokyo = await updateDueDateIn('Asia/Tokyo', '2026-02-19T19:00:00');

        // UTC-6 vs UTC+9 in February. Read in the server's zone, both would be equal.
        expect(Number(chicago) - Number(tokyo)).toBe(15 * 60 * 60 * 1000);
      });

      it('leaves an absolute due date alone whatever the caller timezone', async () => {
        const stored = await updateDueDateIn('America/Chicago', '2026-02-19T19:00:00Z');

        expect(stored).toEqual(new Date('2026-02-19T19:00:00Z'));
      });

      describe('startDate', () => {
        const runUpdate = async (existing: Record<string, unknown>, params: Record<string, unknown>) => {
          const setCalls: Record<string, unknown>[] = [];
          mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
            id: 'task-1', pageId: 'doc-page-1', status: 'pending', priority: 'medium',
            assigneeId: null, assigneeAgentId: null, startDate: null, dueDate: null,
            completedAt: null, metadata: null,
            page: { title: 'My Task', parentId: 'task-list-page-1' },
            ...existing,
          });
          mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
            id: 'list-1', pageId: 'task-list-page-1', userId: 'user-123', title: 'My Tasks', description: null, status: 'pending',
          });
          mockDb.query.taskItems.findMany = vi.fn().mockResolvedValue([]);
          mockDb.query.pages.findFirst = vi.fn().mockResolvedValue({ driveId: 'drive-1' });
          mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
          mockCanUserEditPage.mockResolvedValue(true);
          mockDb.transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({
            update: vi.fn(() => ({
              set: vi.fn((values: Record<string, unknown>) => {
                setCalls.push(values);
                return {
                  where: vi.fn(() => ({
                    returning: vi.fn().mockResolvedValue([
                      { id: 'task-1', pageId: 'doc-page-1', status: 'pending', priority: 'medium', position: 0, startDate: values.startDate ?? null, dueDate: null, assigneeId: null, assigneeAgentId: null, completedAt: null },
                    ]),
                  })),
                };
              }),
            })),
            delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
            insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
          })) as unknown as typeof mockDb.transaction;

          const context = {
            toolCallId: '1', messages: [],
            experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null), timezone: 'UTC' } as ToolExecutionContext,
          };
          const run = () => taskManagementTools.update_task.execute!({ taskId: 'task-1', ...params }, context);
          return { run, setCalls };
        };

        it('writes startDate when provided', async () => {
          const { run, setCalls } = await runUpdate({}, { startDate: '2026-03-01T00:00:00Z' });
          await run();
          expect(setCalls[0]).toMatchObject({ startDate: new Date('2026-03-01T00:00:00Z') });
        });

        it('rejects a startDate after the stored due date', async () => {
          const { run, setCalls } = await runUpdate(
            { dueDate: new Date('2026-03-01T00:00:00Z') },
            { startDate: '2026-03-05T00:00:00Z' },
          );
          await expect(run()).rejects.toThrow('Start date must be on or before the due date');
          expect(setCalls).toHaveLength(0);
        });

        it('rejects a startDate that is not a date, before any write', async () => {
          const { run, setCalls } = await runUpdate({}, { startDate: 'next tuesday' });
          await expect(run()).rejects.toThrow('Invalid start date');
          expect(setCalls).toHaveLength(0);
        });
      });

      it('broadcasts page:updated when title changes', async () => {
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
          id: 'task-1',
          pageId: 'doc-page-1',
          status: 'pending',
          priority: 'medium',
          assigneeId: null,
          assigneeAgentId: null,
          dueDate: null,
          completedAt: null,
          metadata: null,
          page: { title: 'Old Title', parentId: 'task-list-page-1' },
        });
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
          id: 'list-1',
          pageId: 'task-list-page-1',
          userId: 'user-123',
          title: 'My Tasks',
          description: null,
          status: 'pending',
        });
        mockDb.query.taskItems.findMany = vi.fn().mockResolvedValue([]);
        mockDb.query.pages.findFirst = vi.fn().mockResolvedValue({ driveId: 'drive-1' });
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        mockCanUserEditPage.mockResolvedValue(true);

        mockDb.transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            select: vi.fn(() => ({
              from: vi.fn(() => ({
                where: vi.fn(() => ({
                  limit: vi.fn().mockResolvedValue([{ revision: 5 }]),
                })),
              })),
            })),
            update: vi.fn(() => ({
              set: vi.fn(() => ({
                where: vi.fn(() => ({
                  returning: vi.fn().mockResolvedValue([{
                    id: 'task-1', pageId: 'doc-page-1', status: 'pending',
                    priority: 'medium', position: 0, dueDate: null,
                    assigneeId: null, assigneeAgentId: null, completedAt: null,
                  }]),
                })),
              })),
            })),
            delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
            insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
          };
          return cb(tx);
        }) as unknown as typeof mockDb.transaction;

        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
        };

        await taskManagementTools.update_task.execute!(
          { taskId: 'task-1', title: 'New Title' },
          context
        );

        // driveId comes from applyPageMutation mock which returns driveId: 'd'
        expect(vi.mocked(createPageEventPayload)).toHaveBeenCalledWith(
          'd', 'doc-page-1', 'updated', { title: 'New Title' }
        );
        expect(vi.mocked(broadcastPageEvent)).toHaveBeenCalledTimes(1);
      });

      it('does not broadcast page:updated when no title is provided', async () => {
        mockDb.query.taskItems.findFirst = vi.fn().mockResolvedValue({
          id: 'task-1',
          pageId: 'doc-page-1',
          status: 'pending',
          priority: 'medium',
          assigneeId: null,
          assigneeAgentId: null,
          dueDate: null,
          completedAt: null,
          metadata: null,
          page: { title: 'My Task', parentId: 'task-list-page-1' },
        });
        mockDb.query.taskLists.findFirst = vi.fn().mockResolvedValue({
          id: 'list-1',
          pageId: 'task-list-page-1',
          userId: 'user-123',
          title: 'My Tasks',
          description: null,
          status: 'pending',
        });
        mockDb.query.taskItems.findMany = vi.fn().mockResolvedValue([]);
        mockDb.query.pages.findFirst = vi.fn().mockResolvedValue({ driveId: 'drive-1' });
        mockDb.query.taskStatusConfigs.findMany = vi.fn().mockResolvedValue([]);
        mockCanUserEditPage.mockResolvedValue(true);

        mockDb.transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            update: vi.fn(() => ({
              set: vi.fn(() => ({
                where: vi.fn(() => ({
                  returning: vi.fn().mockResolvedValue([{
                    id: 'task-1', pageId: 'doc-page-1', status: 'pending',
                    priority: 'high', position: 0, dueDate: null,
                    assigneeId: null, assigneeAgentId: null, completedAt: null,
                  }]),
                })),
              })),
            })),
            delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
            insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
          };
          return cb(tx);
        }) as unknown as typeof mockDb.transaction;

        const context = {
          toolCallId: '1', messages: [],
          experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
        };

        await taskManagementTools.update_task.execute!(
          { taskId: 'task-1', priority: 'high' },
          context
        );

        expect(vi.mocked(broadcastPageEvent)).not.toHaveBeenCalled();
      });
    });

  });
});
