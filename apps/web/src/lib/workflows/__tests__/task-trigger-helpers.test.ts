import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockUpdate, mockSet, mockWhere, mockReturning,
  mockFrom, mockSelect, mockSelectWhere,
  mockInsert,
  mockDelete, mockDeleteWhere,
  mockQueryPages,
  mockTransaction,
} = vi.hoisted(() => {
  // Top-level db chain (used outside transactions): select / update / delete.
  const mockReturning = vi.fn().mockResolvedValue([]);
  const mockWhere = vi.fn(() => ({ returning: mockReturning }));
  const mockSet = vi.fn(() => ({ where: mockWhere }));
  const mockSelectWhere = vi.fn().mockResolvedValue([]);
  // The join reads the pages already on the trigger: none here.
  const mockFrom = vi.fn((): { where: typeof mockSelectWhere; innerJoin?: () => { where: () => Promise<never[]> } } => ({ where: mockSelectWhere, innerJoin: () => ({ where: async () => [] }) }));
  const mockUpdate = vi.fn(() => ({ set: mockSet }));
  const mockSelect = vi.fn(() => ({ from: mockFrom }));
  const mockDeleteWhere = vi.fn().mockResolvedValue(undefined);
  const mockDelete = vi.fn(() => ({ where: mockDeleteWhere }));

  // Insert is only used inside transactions; the tx mock supplies its own
  // chain. These top-level mocks exist so a stray call would still be observable.
  const mockInsertReturning = vi.fn().mockResolvedValue([{ id: 'wf-new' }]);
  const mockInsertValues = vi.fn(() => ({ returning: mockInsertReturning }));
  const mockInsert = vi.fn(() => ({ values: mockInsertValues }));

  const mockQueryPages = { findFirst: vi.fn(), findMany: vi.fn() };

  // Default transaction implementation: callback receives a tx whose select /
  // insert / update / delete share the same mocks as the top-level db chain.
  const mockTransaction = vi.fn();

  return {
    mockUpdate, mockSet, mockWhere, mockReturning,
    mockFrom, mockSelect, mockSelectWhere,
    mockInsert,
    mockDelete, mockDeleteWhere,
    mockQueryPages, mockTransaction,
  };
});

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: mockSelect,
    update: mockUpdate,
    insert: mockInsert,
    delete: mockDelete,
    query: { pages: mockQueryPages },
    transaction: mockTransaction,
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field, value) => ({ op: 'eq', field, value })),
  and: vi.fn((...conds) => ({ op: 'and', conds })),
  inArray: vi.fn((field, values) => ({ op: 'inArray', field, values })),
  isNull: vi.fn((field) => ({ op: 'isNull', field })),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', type: 'type', isTrashed: 'isTrashed', driveId: 'driveId' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskItems: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/workflows', () => ({
  workflows: {
    id: 'id',
    name: 'name',
    triggerType: 'triggerType',
    isEnabled: 'isEnabled',
  },
}));
vi.mock('@pagespace/db/schema/task-triggers', () => ({
  taskTriggers: {
    id: 'id',
    workflowId: 'workflowId',
    taskItemId: 'taskItemId',
    triggerType: 'triggerType',
    isEnabled: 'isEnabled',
    nextRunAt: 'nextRunAt',
    lastFiredAt: 'lastFiredAt',
    lastFireError: 'lastFireError',
  },
}));

// Who an edited workflow runs as is tested against PostgreSQL in workflow-run-person.integration.test.ts.
const mockLockWorkflowForEdit = vi.hoisted(() => vi.fn());
vi.mock('../run-definition', () => ({ lockWorkflowForEdit: mockLockWorkflowForEdit, editTakesOver: () => false }));
// The runs and the rest between them are tested against PostgreSQL in automation-executors-spend.integration.test.ts.
vi.mock('../task-trigger-runs', () => ({ hasRested: () => ({ op: 'hasRested' }), runsOfTriggers: async () => [] }));
vi.mock('../workflow-executor', () => ({
  executeWorkflow: vi.fn(),
}));

const { mockCreditAdmission } = vi.hoisted(() => ({ mockCreditAdmission: vi.fn() }));
vi.mock('../workflow-credit-gate', () => ({
  creditAdmission: mockCreditAdmission,
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: {
      child: vi.fn(() => ({
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

// Read from the real rows in lib/tasks/__tests__/trashed-page-triggers.integration.test.ts; no task here is in the trash.
vi.mock('@pagespace/lib/services/trashed-task-triggers', () => ({ findTaskTrashedReason: async () => null }));

import {
  syncTaskDueDateTrigger,
  cancelTaskDueDateTrigger,
  fireCompletionTrigger,
  deleteTaskTriggers,
  createTaskTriggerWorkflow,
  recomputeTaskTriggerMetadata,
} from '../task-trigger-helpers';
import { executeWorkflow } from '../workflow-executor';
import { db } from '@pagespace/db/db';
import { isNull } from '@pagespace/db/operators';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** Everything these modules logged. Taken at import: beforeEach clears the calls, not the loggers. */
const childLoggers = vi.mocked(loggers.api.child).mock.results.map((made) => made.value as Record<'warn' | 'error', ReturnType<typeof vi.fn>>);
const logged = () => JSON.stringify(childLoggers.flatMap(({ warn, error }) => [...warn.mock.calls, ...error.mock.calls]));
/** As drizzle words a failed query: the values it bound follow the marker. */
const failedQuery = () => new Error('Failed query: update "t" set "x" = $1\nparams: bound-secret');

// Helper: build a fresh tx-shaped mock that records insert/update/select calls.
// The real createTaskTriggerWorkflow runs all reads + writes inside one tx, so
// each test that exercises that path supplies its own chain. The transaction
// mock executes the callback synchronously with this tx.
function makeTxMock(opts: {
  existingTriggers?: unknown[];
  insertReturnRows?: { workflows?: unknown[]; taskTriggers?: unknown[] };
} = {}) {
  // Awaited as it is, or read under a lock.
  const txSelectWhere = vi.fn(() => Object.assign(Promise.resolve(opts.existingTriggers ?? []), { for: async () => opts.existingTriggers ?? [] }));
  const txSelectFrom = vi.fn(() => ({ where: txSelectWhere }));
  const txSelect = vi.fn(() => ({ from: txSelectFrom }));

  const txInsertReturningWorkflows = vi.fn().mockResolvedValue(opts.insertReturnRows?.workflows ?? [{ id: 'wf-new' }]);
  const txInsertReturningTaskTriggers = vi.fn().mockResolvedValue(opts.insertReturnRows?.taskTriggers ?? [{ id: 'trg-new' }]);

  const insertCalls: { table: unknown; values: unknown }[] = [];
  let insertCount = 0;
  const txInsertValues = vi.fn((values: unknown) => {
    const calledFor = insertCalls[insertCalls.length - 1];
    if (calledFor) calledFor.values = values;
    return {
      // First insert in the helper is workflows, second is taskTriggers
      returning: insertCount === 1 ? txInsertReturningWorkflows : txInsertReturningTaskTriggers,
    };
  });
  const txInsert = vi.fn((table: unknown) => {
    insertCount++;
    insertCalls.push({ table, values: undefined });
    return { values: txInsertValues };
  });

  const txUpdateWhere = vi.fn().mockResolvedValue(undefined);
  const txUpdateSet = vi.fn(() => ({ where: txUpdateWhere }));
  const txUpdate = vi.fn(() => ({ set: txUpdateSet }));

  const tx = {
    select: txSelect,
    insert: txInsert,
    update: txUpdate,
  };

  return { tx, txInsert, txInsertValues, txUpdate, txUpdateSet, txSelect, insertCalls };
}

describe('task-trigger-helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockImplementation(() => ({ set: mockSet }));
    mockSet.mockImplementation(() => ({ where: mockWhere }));
    mockWhere.mockImplementation(() => ({ returning: mockReturning }));
    mockReturning.mockResolvedValue([]);
    mockSelect.mockImplementation(() => ({ from: mockFrom }));
    mockFrom.mockImplementation(() => ({ where: mockSelectWhere, innerJoin: () => ({ where: async () => [] }) }));
    mockSelectWhere.mockResolvedValue([]);
    mockDelete.mockImplementation(() => ({ where: mockDeleteWhere }));
    mockDeleteWhere.mockResolvedValue(undefined);

    mockCreditAdmission.mockReturnValue(async () => ({ admitted: true, release: () => {} }));

    // Default: transaction runs the callback against a fresh tx mock.
    mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
      const { tx } = makeTxMock();
      return cb(tx);
    });
  });

  describe('syncTaskDueDateTrigger', () => {
    it('given a new due date, should update nextRunAt on matching enabled triggers', async () => {
      const dueDate = new Date('2026-05-01T00:00:00Z');
      await syncTaskDueDateTrigger('task-1', dueDate);

      expect(mockUpdate).toHaveBeenCalled();
      expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ nextRunAt: dueDate }));
    });

    it('given null due date, should disable trigger and clear nextRunAt', async () => {
      await syncTaskDueDateTrigger('task-1', null);

      expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({
        isEnabled: false,
        lastFireError: 'Due date cleared',
        nextRunAt: null,
      }));
    });

    it('given a DB error, should not throw (internal try/catch)', async () => {
      mockUpdate.mockImplementationOnce(() => { throw new Error('DB connection lost'); });

      await expect(syncTaskDueDateTrigger('task-1', new Date())).resolves.toBeUndefined();
    });
  });

  describe('cancelTaskDueDateTrigger', () => {
    it('given a task ID and reason, should disable the trigger with the reason', async () => {
      await cancelTaskDueDateTrigger('task-1', 'Task completed');

      expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({
        isEnabled: false,
        lastFireError: 'Task completed',
      }));
    });

    it('given a DB error, should not throw (internal try/catch)', async () => {
      mockUpdate.mockImplementationOnce(() => { throw new Error('DB connection lost'); });

      await expect(cancelTaskDueDateTrigger('task-1', 'reason')).resolves.toBeUndefined();
    });
  });

  describe('fireCompletionTrigger', () => {
    const mockTrigger = {
      id: 'trg-1',
      workflowId: 'wf-1',
      taskItemId: 'task-1',
      triggerType: 'completion',
      isEnabled: true,
      lastFiredAt: null,
      lastFireError: null,
    };

    const mockWorkflow = {
      id: 'wf-1',
      name: 'task-trigger-completion-task-1',
      driveId: 'drive-1',
      createdBy: 'user-1' as string | null,
      ownerLeftAt: null as Date | null,
      agentPageId: 'agent-1',
      prompt: 'Do thing',
      contextPageIds: [],
      instructionPageId: null,
      timezone: 'UTC',
    };

    it('given a matching completion trigger, should claim it atomically and execute the linked workflow', async () => {
      // SELECT(taskTriggers) → trigger row
      // UPDATE(taskTriggers) claim → returns row (atomic confirmation)
      // SELECT(workflows) → workflow row
      mockFrom
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockWorkflow]) }));
      mockReturning.mockResolvedValueOnce([mockTrigger]);

      const mockExecute = vi.mocked(executeWorkflow);
      mockExecute.mockResolvedValueOnce({ success: true, durationMs: 100 });

      await fireCompletionTrigger('task-1');

      expect(mockExecute).toHaveBeenCalledWith(expect.objectContaining({
        workflowId: 'wf-1',
        agentPageId: 'agent-1',
        taskContext: { taskItemId: 'task-1', triggerType: 'completion' },
      }), expect.objectContaining({ admit: expect.any(Function) }));
    });

    const fireWith = async (result: Record<string, unknown>) => {
      mockFrom
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockWorkflow]) }));
      mockReturning.mockResolvedValueOnce([mockTrigger]);
      vi.mocked(executeWorkflow).mockResolvedValueOnce(result as never);
      const before = Date.now();
      await fireCompletionTrigger('task-1');
      return before;
    };

    it('given any fire, should pass the completion instant as the occurrence time so a transient refusal is retryable under the 24h bound', async () => {
      const before = await fireWith({ success: true, durationMs: 1 });

      const source = vi.mocked(executeWorkflow).mock.calls[0][0].source;
      expect(source.table).toBe('taskTriggers');
      expect(source.id).toBe('trg-1');
      expect(source.triggerAt).toBeInstanceOf(Date);
      expect((source.triggerAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('given any fire, should keep the tier daily cap on: a completion is user-paced (500 completions = 500 runs), not bounded by a schedule', async () => {
      await fireWith({ success: true, durationMs: 1 });

      const [input] = vi.mocked(executeWorkflow).mock.calls[0];
      expect(mockCreditAdmission).toHaveBeenCalledWith(input, 'user-paced');
      expect(mockCreditAdmission).not.toHaveBeenCalledWith(expect.anything(), 'scheduled');
    });

    it('given a transient refusal, should keep the trigger enabled, release its claim and schedule it for the task-triggers cron (nextRunAt = the completion instant) with the reason recorded', async () => {
      await fireWith({
        success: false,
        durationMs: 1,
        error: 'AI credit gate denied: too_many_in_flight',
        retryable: true,
        refusal: { reason: 'too_many_in_flight', kind: 'transient' },
      });

      const firedAt = vi.mocked(executeWorkflow).mock.calls[0][0].source.triggerAt;
      await vi.waitFor(() => {
        expect(mockSet).toHaveBeenCalledWith({
          lastFiredAt: null,
          nextRunAt: firedAt,
          lastFireError: 'AI credit gate denied: too_many_in_flight',
        });
      });
      expect(mockSet).not.toHaveBeenCalledWith(expect.objectContaining({ isEnabled: false }));
    });

    it('given the credit gate itself THREW inside the retry window (retryable, no refusal), should hand the fire to the task-triggers cron instead of disabling it', async () => {
      await fireWith({
        success: false,
        durationMs: 1,
        error: 'connection terminated unexpectedly',
        retryable: true,
      });

      const firedAt = vi.mocked(executeWorkflow).mock.calls[0][0].source.triggerAt;
      await vi.waitFor(() => {
        expect(mockSet).toHaveBeenCalledWith({
          lastFiredAt: null,
          nextRunAt: firedAt,
          lastFireError: 'connection terminated unexpectedly',
        });
      });
      expect(mockSet).not.toHaveBeenCalledWith(expect.objectContaining({ isEnabled: false }));
    });

    it('given a terminal refusal (or a transient one past its window), should disable the trigger once with the reason', async () => {
      await fireWith({
        success: false,
        durationMs: 1,
        runId: 'run_refused',
        error: 'AI credit gate denied: requires_funding',
        refusal: { reason: 'requires_funding', kind: 'terminal' },
      });

      await vi.waitFor(() => {
        expect(mockSet).toHaveBeenCalledWith({ lastFireError: 'AI credit gate denied: requires_funding', isEnabled: false });
      });
      const setPayloads = mockSet.mock.calls as unknown as Array<[{ isEnabled?: boolean }]>;
      expect(setPayloads.filter(([payload]) => payload.isEnabled === false)).toHaveLength(1);
      expect(mockSet).not.toHaveBeenCalledWith(expect.objectContaining({ nextRunAt: expect.anything() }));
    });

    it('given the claim UPDATE, should gate on lastFiredAt IS NULL so concurrent callers cannot double-fire', async () => {
      // SELECT(taskTriggers) → trigger row, then claim UPDATE, then SELECT(workflows)
      mockFrom
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockWorkflow]) }));
      mockReturning.mockResolvedValueOnce([mockTrigger]);
      vi.mocked(executeWorkflow).mockResolvedValueOnce({ success: true, durationMs: 50 });

      await fireCompletionTrigger('task-1');

      // The claim WHERE must include `isNull(taskTriggers.lastFiredAt)` —
      // without it, two concurrent workers can both pass the SELECT (both
      // see lastFiredAt=null) and both UPDATE successfully = duplicate fires.
      const isNullCalls = vi.mocked(isNull).mock.calls;
      const guardedFields = isNullCalls.map((call) => call[0]);
      expect(guardedFields).toContain('lastFiredAt');
    });

    it('given the claim UPDATE returns 0 rows (race lost), should NOT execute the workflow', async () => {
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }));
      mockReturning.mockResolvedValueOnce([]);

      const mockExecute = vi.mocked(executeWorkflow);

      await fireCompletionTrigger('task-1');

      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('given no matching trigger, should return without executing', async () => {
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([]) }));

      const mockExecute = vi.mocked(executeWorkflow);

      await fireCompletionTrigger('task-1');

      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('given trigger with non-null lastFiredAt (already fired), should NOT execute', async () => {
      const fired = { ...mockTrigger, lastFiredAt: new Date() };
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([fired]) }));

      const mockExecute = vi.mocked(executeWorkflow);

      await fireCompletionTrigger('task-1');

      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('given a DB error, should not throw (internal try/catch)', async () => {
      mockSelect.mockImplementationOnce(() => { throw new Error('DB connection lost'); });

      await expect(fireCompletionTrigger('task-1')).resolves.toBeUndefined();
    });

    it('given failed queries, should log them without the values they bound', async () => {
      const fail = () => { throw failedQuery(); };
      mockSelect.mockImplementationOnce(fail);
      await fireCompletionTrigger('task-1');
      mockUpdate.mockImplementationOnce(fail);
      await syncTaskDueDateTrigger('task-1', new Date());
      mockUpdate.mockImplementationOnce(fail);
      await cancelTaskDueDateTrigger('task-1', 'Task deleted');

      for (const message of ['Failed to fire completion trigger', 'Failed to sync task due date trigger', 'Failed to cancel task due date trigger']) {
        expect(logged()).toContain(message);
      }
      expect(logged()).not.toContain('bound-secret');
    });

    it.each([
      ['a run that throws', true, 'Failed to update task_trigger error status'],
      ['a run that ends', false, 'Failed to update task_trigger after execution'],
    ])('given %s and then a failed save, should log and store neither query\'s values', async (_, throws, saveFailed) => {
      mockFrom
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
        .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockWorkflow]) }));
      mockReturning.mockResolvedValueOnce([mockTrigger]);
      // The claim goes through, the save after the run does not.
      mockSet
        .mockImplementationOnce(() => ({ where: mockWhere }))
        .mockImplementationOnce(() => { throw failedQuery(); });
      if (throws) vi.mocked(executeWorkflow).mockRejectedValueOnce(failedQuery());
      else vi.mocked(executeWorkflow).mockResolvedValueOnce({ success: true, durationMs: 1 });

      await fireCompletionTrigger('task-1');

      await vi.waitFor(() => expect(logged()).toContain(saveFailed));
      if (throws) expect(mockSet).toHaveBeenLastCalledWith(expect.objectContaining({ lastFireError: expect.stringContaining('Failed query') }));
      expect(logged() + JSON.stringify(mockSet.mock.calls)).not.toContain('bound-secret');
    });

    describe('credit gate', () => {
      const claimAndLoad = () => {
        mockFrom
          .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
          .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockWorkflow]) }));
        mockReturning.mockResolvedValueOnce([mockTrigger]);
      };

      it('SPEND-6 (partial) hands the executor the credit gate as its admit hook, gating the drive the workflow runs in as a user-paced run (tier daily cap kept)', async () => {
        claimAndLoad();
        const admit = async () => ({ admitted: true as const, release: () => {} });
        mockCreditAdmission.mockReturnValue(admit);
        vi.mocked(executeWorkflow).mockResolvedValueOnce({ success: true, durationMs: 50 });

        await fireCompletionTrigger('task-1');

        const [input, options] = vi.mocked(executeWorkflow).mock.calls[0];
        expect(options?.admit).toBe(admit);
        expect(mockCreditAdmission).toHaveBeenCalledWith(input, 'user-paced');
        expect(input.createdBy).toBe('user-1');
        // SPEND-6: the gate is told the drive the run spends; the creator is only who it is recorded against.
        expect(input.driveId).toBe('drive-1');
      });

      it('SPEND-6 (partial) a completion trigger on an owner-left workflow retires with owner_left before any gate or hold ([D-OW-36])', async () => {
        mockFrom
          .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([mockTrigger]) }))
          .mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([{ ...mockWorkflow, ownerLeftAt: new Date() }]) }));
        mockReturning.mockResolvedValueOnce([mockTrigger]);

        await fireCompletionTrigger('task-1');

        expect(executeWorkflow).not.toHaveBeenCalled();
        expect(mockCreditAdmission).not.toHaveBeenCalled();
        expect(mockSet).toHaveBeenCalledWith({ isEnabled: false, lastFireError: expect.stringContaining('owner_left') });
      });

      it('a refused fire retires the one-shot trigger with the reason', async () => {
        claimAndLoad();
        vi.mocked(executeWorkflow).mockResolvedValueOnce({
          success: false, skipped: true, durationMs: 0, runId: 'run_1', error: 'AI credit gate denied: out_of_credits',
        });

        await fireCompletionTrigger('task-1');

        await vi.waitFor(() => expect(mockSet).toHaveBeenCalledWith({
          lastFireError: 'AI credit gate denied: out_of_credits',
          isEnabled: false,
        }));
      });
    });
  });

  describe('deleteTaskTriggers', () => {
    it('given a task ID with active triggers, should delete linked workflow rows (cascade wipes task_triggers)', async () => {
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([
        { workflowId: 'wf-1' },
        { workflowId: 'wf-2' },
      ]) }));

      await deleteTaskTriggers(db, 'task-1');

      expect(mockDelete).toHaveBeenCalled();
    });

    it('given no triggers for the task, should return without writing', async () => {
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([]) }));

      await deleteTaskTriggers(db, 'task-1');

      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('drops the redundant UPDATE-then-delete bookkeeping (Nit 1)', async () => {
      // The pre-fix code did SELECT → UPDATE(isEnabled=false) → DELETE workflows.
      // The UPDATE is wasted: deleting the workflows row cascade-deletes the
      // task_triggers row via task_triggers.workflowId FK, so the UPDATE never
      // observably happens. Assert there is no top-level db.update call.
      mockFrom.mockImplementationOnce(() => ({ where: vi.fn().mockResolvedValueOnce([
        { workflowId: 'wf-1' },
      ]) }));

      await deleteTaskTriggers(db, 'task-1');

      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('given a DB error, should throw so the transaction deleting the task rolls back', async () => {
      mockSelect.mockImplementationOnce(() => { throw new Error('DB connection lost'); });

      await expect(deleteTaskTriggers(db, 'task-1')).rejects.toThrow('DB connection lost');
    });
  });

  describe('createTaskTriggerWorkflow', () => {
    const validParams = {
      database: db as typeof db,
      driveId: 'drive-1',
      canViewPage: async () => true,
      isAgentClosed: async () => false,
      userId: 'user-1',
      taskId: 'task-1',
      taskMetadata: null,
      agentTrigger: {
        agentPageId: 'agent-1',
        prompt: 'Do the thing',
        triggerType: 'due_date' as const,
      },
      dueDate: new Date('2026-05-01T00:00:00Z'),
      timezone: 'UTC',
    };

    beforeEach(() => {
      mockQueryPages.findFirst.mockResolvedValue({ id: 'agent-1', type: 'AI_CHAT', driveId: 'drive-1' });
      mockQueryPages.findMany.mockResolvedValue([]);
    });

    it('given valid params (no existing trigger), should insert workflows + task_triggers atomically and update task metadata', async () => {
      const captured = makeTxMock({ existingTriggers: [] });
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(captured.tx));

      await createTaskTriggerWorkflow(validParams);

      // Two inserts (workflows then task_triggers)
      expect(captured.txInsert).toHaveBeenCalledTimes(2);
      const [workflowsInsert, taskTriggersInsert] = captured.insertCalls;
      expect((workflowsInsert.values as Record<string, unknown>).agentPageId).toBe('agent-1');
      expect((taskTriggersInsert.values as Record<string, unknown>).triggerType).toBe('due_date');
      expect((taskTriggersInsert.values as Record<string, unknown>).workflowId).toBe('wf-new');
      // Trailing metadata recompute
      expect(mockSelect).toHaveBeenCalled();
    });

    it('given triggerType completion, should write triggerType "completion" on task_triggers (no enum mapping)', async () => {
      const captured = makeTxMock({ existingTriggers: [] });
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(captured.tx));

      await createTaskTriggerWorkflow({
        ...validParams,
        agentTrigger: { ...validParams.agentTrigger, triggerType: 'completion' },
      });

      const taskTriggersInsert = captured.insertCalls[1];
      expect((taskTriggersInsert.values as Record<string, unknown>).triggerType).toBe('completion');
    });

    it('given an existing trigger row (upsert), should update both workflows and task_triggers in place', async () => {
      const captured = makeTxMock({ existingTriggers: [{ workflowId: 'wf-old' }] });
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(captured.tx));

      await createTaskTriggerWorkflow(validParams);

      // No inserts; both UPDATEs (workflows + task_triggers) ran
      expect(captured.txInsert).not.toHaveBeenCalled();
      expect(captured.txUpdate).toHaveBeenCalledTimes(2);
    });

    it('SPEND-6 (partial) re-saving the trigger of an owner-left workflow keeps the workflow switched off and says so ([D-OW-36], review #2831 P3-1)', async () => {
      const captured = makeTxMock({ existingTriggers: [{ workflowId: 'wf-old', id: 'trg-old' }] });
      mockLockWorkflowForEdit.mockResolvedValueOnce({ ownerLeftAt: new Date() });
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(captured.tx));

      const result = await createTaskTriggerWorkflow(validParams);

      const workflowSet = (captured.txUpdateSet.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
      expect(workflowSet).not.toHaveProperty('isEnabled');
      expect(result.isEnabled).toBe(false);
    });

    it('given due_date trigger without dueDate, should throw', async () => {
      await expect(createTaskTriggerWorkflow({
        ...validParams,
        dueDate: null,
      })).rejects.toThrow('Due date is required for due_date triggers');
    });

    it('given no prompt and no instructionPageId, should throw', async () => {
      await expect(createTaskTriggerWorkflow({
        ...validParams,
        agentTrigger: { agentPageId: 'agent-1', triggerType: 'due_date' },
      })).rejects.toThrow('Agent trigger needs either a prompt or instructionPageId');
    });

    it('given agent page not found, should throw', async () => {
      mockQueryPages.findFirst.mockResolvedValueOnce(null);

      await expect(createTaskTriggerWorkflow(validParams))
        .rejects.toThrow('Agent page not found or not an AI agent');
    });

    it('given agent page in different drive, should throw', async () => {
      mockQueryPages.findFirst.mockResolvedValueOnce({ id: 'agent-1', type: 'AI_CHAT', driveId: 'other-drive' });

      await expect(createTaskTriggerWorkflow(validParams))
        .rejects.toThrow('Agent must be in the same drive as the task list');
    });

    it('given invalid instructionPageId, should throw', async () => {
      mockQueryPages.findFirst.mockResolvedValueOnce({ id: 'agent-1', type: 'AI_CHAT', driveId: 'drive-1' });
      mockQueryPages.findFirst.mockResolvedValueOnce(null);

      await expect(createTaskTriggerWorkflow({
        ...validParams,
        agentTrigger: {
          ...validParams.agentTrigger,
          instructionPageId: 'bad-page-id',
        },
      })).rejects.toThrow('Instruction page not found or not in the same drive');
    });

    it('given contextPageIds with pages not in the same drive, should throw', async () => {
      mockQueryPages.findFirst.mockResolvedValueOnce({ id: 'agent-1', type: 'AI_CHAT', driveId: 'drive-1' });
      mockQueryPages.findMany.mockResolvedValueOnce([{ id: 'ctx-1' }]);

      await expect(createTaskTriggerWorkflow({
        ...validParams,
        agentTrigger: {
          ...validParams.agentTrigger,
          contextPageIds: ['ctx-1', 'ctx-2'],
        },
      })).rejects.toThrow('Some context pages were not found or are not in the same drive');
    });
  });

  describe('recomputeTaskTriggerMetadata', () => {
    it('writes triggerTypes and hasTrigger from the live task_triggers table, ignoring stale baseMetadata', async () => {
      mockSelectWhere.mockResolvedValueOnce([{ triggerType: 'due_date' }]);
      const stale = { hasTrigger: true, triggerTypes: ['completion', 'due_date'], otherKey: 'preserved' };

      await recomputeTaskTriggerMetadata(db, 'task-1', stale);

      expect(mockSet).toHaveBeenCalledWith({
        metadata: {
          otherKey: 'preserved',
          triggerTypes: ['due_date'],
          hasTrigger: true,
        },
      });
    });

    it('clears hasTrigger when no enabled triggers remain', async () => {
      mockSelectWhere.mockResolvedValueOnce([]);

      await recomputeTaskTriggerMetadata(db, 'task-1', { hasTrigger: true, triggerTypes: ['completion'] });

      expect(mockSet).toHaveBeenCalledWith({
        metadata: {
          triggerTypes: [],
          hasTrigger: false,
        },
      });
    });

    it('handles null baseMetadata', async () => {
      mockSelectWhere.mockResolvedValueOnce([{ triggerType: 'completion' }]);

      await recomputeTaskTriggerMetadata(db, 'task-1', null);

      expect(mockSet).toHaveBeenCalledWith({
        metadata: {
          triggerTypes: ['completion'],
          hasTrigger: true,
        },
      });
    });
  });
});
