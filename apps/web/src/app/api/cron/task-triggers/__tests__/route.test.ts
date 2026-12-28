import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

// ============================================================================
// Contract tests for /api/cron/task-triggers
// ============================================================================

const {
  mockReturning,
  mockUpdateWhere,
  mockUpdateSet,
  mockUpdate,
  mockSelectWhere,
  mockSelectFrom,
  mockSelect,
  mockOrderBy,
  mockLimit,
  mockCreditAdmission,
} = vi.hoisted(() => ({
  mockCreditAdmission: vi.fn(),
  mockReturning: vi.fn().mockResolvedValue([]),
  mockUpdateWhere: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdate: vi.fn(),
  mockSelectWhere: vi.fn(),
  mockSelectFrom: vi.fn(),
  mockSelect: vi.fn(),
  mockOrderBy: vi.fn(),
  mockLimit: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/lib/auth/cron-auth', () => ({
  validateSignedCronRequest: vi.fn(),
}));

vi.mock('@/lib/workflows/workflow-executor', () => ({
  executeWorkflow: vi.fn(),
}));

// Tested against PostgreSQL in automation-executors-spend.integration.test.ts.
vi.mock('@/lib/workflows/interrupted-task-triggers', () => ({ recoverInterruptedTriggers: vi.fn() }));
vi.mock('@/lib/workflows/task-trigger-runs', () => ({ hasRested: vi.fn(() => ({ op: 'hasRested' })) }));

vi.mock('@/lib/workflows/workflow-credit-gate', () => ({
  creditAdmission: mockCreditAdmission,
}));

const mockAudit = vi.hoisted(() => vi.fn());

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      child: vi.fn(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: mockAudit,
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: mockSelect,
    update: mockUpdate,
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field, value) => ({ op: 'eq', field, value })),
  and: vi.fn((...conds) => ({ op: 'and', conds })),
  lte: vi.fn((field, value) => ({ op: 'lte', field, value })),
  inArray: vi.fn((field, values) => ({ op: 'inArray', field, values })),
  isNull: vi.fn((field) => ({ op: 'isNull', field })),
  asc: vi.fn((field) => field),
}));
vi.mock('@pagespace/db/schema/workflows', () => ({
  workflows: {
    id: 'id',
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
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', isTrashed: 'isTrashed' },
  drives: { id: 'id', isTrashed: 'isTrashed' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskItems: { id: 'id', completedAt: 'completedAt', dueDate: 'dueDate' },
}));

import { POST } from '../route';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { executeWorkflow } from '@/lib/workflows/workflow-executor';
import { isNull } from '@pagespace/db/operators';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** Everything the route logged. Taken at import: beforeEach clears the calls, not the loggers. */
const childLoggers = vi.mocked(loggers.api.child).mock.results.map((made) => made.value as Record<'warn' | 'error', ReturnType<typeof vi.fn>>);
const logged = () => JSON.stringify(childLoggers.flatMap(({ warn, error }) => [...warn.mock.calls, ...error.mock.calls]));

// ============================================================================
// Fixtures
// ============================================================================

const DUE = new Date(Date.now() - 60_000);

const MOCK_TRIGGER = {
  id: 'trg_1',
  workflowId: 'wf_1',
  taskItemId: 'task_1',
  triggerType: 'due_date' as const,
  nextRunAt: DUE,
  lastFiredAt: null,
  lastFireError: null,
  isEnabled: true,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
};

const MOCK_WORKFLOW = {
  id: 'wf_1',
  driveId: 'drive_1',
  createdBy: 'user_1' as string | null,
  ownerLeftAt: null as Date | null,
  name: 'task-trigger-due_date-task_1',
  agentPageId: 'agent_1',
  prompt: 'Do the thing',
  contextPageIds: [],
  triggerType: 'cron',
  cronExpression: null,
  timezone: 'UTC',
  instructionPageId: null,
  isEnabled: true,
};

const MOCK_TASK = {
  id: 'task_1',
  completedAt: null,
  dueDate: DUE,
  pageTrashed: false,
  driveTrashed: false,
};

// The route's select chains have two shapes:
//   A) due-trigger discovery: select().from(taskTriggers).where(...).orderBy(...).limit(N)
//   B) row lookups:           select().from(workflows|taskItems)[.innerJoin(...)].where(...)
// We support both by making `where` return a thenable that ALSO carries
// an `.orderBy().limit()` chain. When awaited it resolves to the lookup
// row array; when chained it resolves to the discovery row array.
//
// Test fixtures push results onto two FIFO queues:
//   discoveryQueue: each element is the rows the next .limit() call returns
//   lookupQueue:    each element is the rows the next awaited .where(...) returns
const discoveryQueue: unknown[][] = [];
const lookupQueue: unknown[][] = [];

function pushDiscoveryRows(rows: unknown[]) { discoveryQueue.push(rows); }
function pushLookupRows(rows: unknown[]) { lookupQueue.push(rows); }

// ============================================================================
// Tests
// ============================================================================

describe('POST /api/cron/task-triggers', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(validateSignedCronRequest).mockReturnValue(null);

    discoveryQueue.length = 0;
    lookupQueue.length = 0;

    mockSelect.mockReturnValue({ from: mockSelectFrom });
    const joined = { where: mockSelectWhere, innerJoin: () => joined };
    mockSelectFrom.mockReturnValue(joined);
    // Lazy thenable: only pop the lookup queue when actually awaited.
    // Plain `Promise.resolve(...)` would pop eagerly when where() is called,
    // and the discovery `.where().orderBy().limit()` chain (which never
    // awaits the where return) would silently consume a lookup row.
    mockSelectWhere.mockImplementation(() => ({
      then(onFulfilled: (rows: unknown[]) => void) {
        const lookupRows = lookupQueue.shift() ?? [];
        onFulfilled(lookupRows);
      },
      orderBy: mockOrderBy,
    }));
    mockOrderBy.mockReturnValue({ limit: mockLimit });
    mockLimit.mockImplementation(() => Promise.resolve(discoveryQueue.shift() ?? []));

    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockImplementation(() => {
      const p = Promise.resolve(undefined) as Promise<undefined> & { returning: typeof mockReturning };
      p.returning = mockReturning;
      return p;
    });
    mockReturning.mockResolvedValue([]);

    mockCreditAdmission.mockReturnValue(async () => ({ admitted: true, release: () => {} }));
  });

  it('returns auth error when cron request is invalid', async () => {
    const errorResponse = NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    vi.mocked(validateSignedCronRequest).mockReturnValue(errorResponse);

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    const response = await POST(request);

    expect(response.status).toBe(401);
  });

  it('returns success with 0 executed when no triggers are due', async () => {
    pushDiscoveryRows([]);

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    const response = await POST(request);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executed).toBe(0);
    expect(body.message).toBe('No task triggers due');
  });

  it('keeps the values of a failed query out of the log, the stored error and the answer', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([MOCK_TASK]);
    vi.mocked(executeWorkflow).mockRejectedValueOnce(new Error('Failed query: select 1\nparams: bound-secret'));

    const body = await (await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }))).json();

    expect(body.errors[0]).toContain('Failed query: select 1');
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ lastFireError: expect.stringContaining('Failed query') }));
    expect(logged()).toContain('Task trigger execution rejected');
    expect(logged() + JSON.stringify([body, mockUpdateSet.mock.calls])).not.toContain('bound-secret');
  });

  it('atomically claims due triggers with a lastFiredAt IS NULL guard', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]); // workflow lookup
    pushLookupRows([MOCK_TASK]);     // task lookup
    vi.mocked(executeWorkflow).mockResolvedValue({ success: true, durationMs: 50 });

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    await POST(request);

    // The claim WHERE must include isNull(taskTriggers.lastFiredAt)
    const guardedFields = vi.mocked(isNull).mock.calls.map((c) => c[0]);
    expect(guardedFields).toContain('lastFiredAt');
  });

  it('skips firing when the linked task is completed', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([{ ...MOCK_TASK, completedAt: new Date() }]);

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    await POST(request);

    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('skips firing when the linked task has no due date (was cleared)', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([{ ...MOCK_TASK, dueDate: null }]);

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    await POST(request);

    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('skips firing when the linked task due date was postponed past now', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    const future = new Date(Date.now() + 1000 * 60 * 60 * 24);
    pushLookupRows([{ ...MOCK_TASK, dueDate: future }]);

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    await POST(request);

    expect(executeWorkflow).not.toHaveBeenCalled();
    // It waits for the new date instead of being switched off.
    expect(mockUpdateSet).toHaveBeenCalledWith({ nextRunAt: future, lastFiredAt: null });
    expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ isEnabled: false }));
  });

  it.each([
    ['more than 24 hours ago', 24 * 3_600_000 + 60_000, 'The due date had passed before this could run'],
    ['just under 24 hours ago', 24 * 3_600_000 - 60_000, null],
  ])('a due date %s', async (_label, age, reason) => {
    const due = new Date(Date.now() - age);
    pushDiscoveryRows([{ ...MOCK_TRIGGER, nextRunAt: due }]);
    mockReturning.mockResolvedValueOnce([{ ...MOCK_TRIGGER, nextRunAt: due }]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([{ ...MOCK_TASK, dueDate: due }]);
    vi.mocked(executeWorkflow).mockResolvedValue({ success: true, durationMs: 1 });

    await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));

    expect(executeWorkflow).toHaveBeenCalledTimes(reason ? 0 : 1);
    expect(mockCreditAdmission).toHaveBeenCalledTimes(reason ? 0 : 1);
    expect(mockUpdateSet).toHaveBeenCalledWith({ isEnabled: false, lastFireError: reason });
  });

  it('tries again next tick when its workflow is still on an earlier run', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([MOCK_TASK]);
    vi.mocked(executeWorkflow).mockResolvedValue({ success: false, durationMs: 1, error: 'Workflow already running', claimConflict: true });

    const body = await (await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }))).json();

    expect(mockUpdateSet).toHaveBeenCalledWith({ lastFiredAt: null, lastFireError: 'Workflow already running' });
    expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ isEnabled: false }));
    expect(body).toMatchObject({ executed: 0, deferred: 1 });
  });

  it('marks trigger as disabled with error when linked workflow is missing', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([]);             // workflow lookup empty
    pushLookupRows([MOCK_TASK]);    // task lookup (batch-loaded regardless)

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(executeWorkflow).not.toHaveBeenCalled();
    const setArgs = mockUpdateSet.mock.calls.map((c) => c[0]);
    const found = setArgs.find((arg) =>
      typeof arg === 'object' && arg !== null && 'lastFireError' in arg
        && (arg as { lastFireError?: string }).lastFireError === 'Linked workflow not found',
    );
    expect(found).toBeDefined();
  });

  it('successfully fires an eligible due trigger and composes WorkflowExecutionInput with taskContext', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([MOCK_TASK]);
    vi.mocked(executeWorkflow).mockResolvedValue({ success: true, durationMs: 100 });

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    const response = await POST(request);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executed).toBe(1);
    expect(executeWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      workflowId: MOCK_WORKFLOW.id,
      agentPageId: MOCK_WORKFLOW.agentPageId,
      prompt: MOCK_WORKFLOW.prompt,
      taskContext: { taskItemId: MOCK_TRIGGER.taskItemId, triggerType: MOCK_TRIGGER.triggerType },
    }), expect.objectContaining({ admit: expect.any(Function) }));
  });

  it('disables the trigger after firing (one-shot semantics)', async () => {
    pushDiscoveryRows([MOCK_TRIGGER]);
    mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
    pushLookupRows([MOCK_WORKFLOW]);
    pushLookupRows([MOCK_TASK]);
    vi.mocked(executeWorkflow).mockResolvedValue({ success: true, durationMs: 50 });

    const request = new Request('https://example.com/api/cron/task-triggers', { method: 'POST' });
    await POST(request);

    const setArgs = mockUpdateSet.mock.calls.map((c) => c[0]);
    const disablingCall = setArgs.find((arg) =>
      typeof arg === 'object' && arg !== null && 'isEnabled' in arg
        && (arg as { isEnabled?: boolean }).isEnabled === false,
    );
    expect(disablingCall).toBeDefined();
  });

  describe('credit gate', () => {
    const fireOneDueTrigger = async () => {
      pushDiscoveryRows([MOCK_TRIGGER]);
      mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([MOCK_TASK]);
      const response = await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));
      return response.json();
    };

    it('SPEND-6 (partial) hands the executor the credit gate as its admit hook, gating the drive the workflow runs in as a scheduled run', async () => {
      const admit = async () => ({ admitted: true as const, release: () => {} });
      mockCreditAdmission.mockReturnValue(admit);
      vi.mocked(executeWorkflow).mockResolvedValue({ success: true, durationMs: 50 });

      await fireOneDueTrigger();

      const [input, options] = vi.mocked(executeWorkflow).mock.calls[0];
      expect(options?.admit).toBe(admit);
      expect(mockCreditAdmission).toHaveBeenCalledWith(input, 'scheduled');
      expect(input.createdBy).toBe(MOCK_WORKFLOW.createdBy);
      // SPEND-6: the gate is told the drive the run spends; the creator is only who it is recorded against.
      expect(input.driveId).toBe(MOCK_WORKFLOW.driveId);
    });

    it('does not gate a trigger that is skipped for its task (no model would run)', async () => {
      pushDiscoveryRows([MOCK_TRIGGER]);
      mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([{ ...MOCK_TASK, completedAt: new Date() }]);

      await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));

      expect(mockCreditAdmission).not.toHaveBeenCalled();
    });

    it.each([
      ['flagged owner-left', { ownerLeftAt: new Date() }],
      ['whose creator deleted their account', { createdBy: null }],
    ])('SPEND-6 (partial) a trigger on a workflow %s retires with owner_left before any gate or hold, counted as skipped ([D-OW-36])', async (_label, overrides) => {
      pushDiscoveryRows([MOCK_TRIGGER]);
      mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
      pushLookupRows([{ ...MOCK_WORKFLOW, ...overrides }]);
      pushLookupRows([MOCK_TASK]);
      const body = await (await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }))).json();

      expect(executeWorkflow).not.toHaveBeenCalled();
      expect(mockCreditAdmission).not.toHaveBeenCalled();
      expect(mockUpdateSet).toHaveBeenCalledWith({ isEnabled: false, lastFireError: expect.stringContaining('owner_left') });
      expect(body).toMatchObject({ skipped: 1, executed: 0 });
      expect(body.errors).toBeUndefined();
    });

    it('a refused fire retires the one-shot trigger with the reason and counts as skipped, not as a failure', async () => {
      vi.mocked(executeWorkflow).mockResolvedValue({
        success: false, skipped: true, durationMs: 0, runId: 'run_1', error: 'AI credit gate denied: out_of_credits',
      });

      const body = await fireOneDueTrigger();

      expect(mockUpdateSet).toHaveBeenCalledWith({
        isEnabled: false,
        lastFireError: 'AI credit gate denied: out_of_credits',
      });
      expect(body.skipped).toBe(1);
      expect(body.executed).toBe(0);
      expect(body.errors).toBeUndefined();
    });
  });

  describe('credit-gate refusals', () => {
    const fire = async (result: Record<string, unknown>) => {
      pushDiscoveryRows([MOCK_TRIGGER]);
      mockReturning.mockResolvedValueOnce([MOCK_TRIGGER]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([MOCK_TASK]);
      vi.mocked(executeWorkflow).mockResolvedValue(result as never);
      const response = await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));
      return { body: await response.json(), sets: mockUpdateSet.mock.calls.map((c) => c[0] as Record<string, unknown>) };
    };

    it('given a transient refusal still inside its retry window, should release the claim (lastFiredAt null) and keep the trigger enabled so the next tick retries', async () => {
      const { body, sets } = await fire({
        success: false,
        durationMs: 1,
        error: 'AI credit gate denied: too_many_in_flight',
        retryable: true,
        refusal: { reason: 'too_many_in_flight', kind: 'transient' },
      });

      expect(sets).toContainEqual({ lastFiredAt: null, lastFireError: 'AI credit gate denied: too_many_in_flight' });
      expect(sets.some((set) => set.isEnabled === false)).toBe(false);
      expect(body).toMatchObject({ executed: 0, deferred: 1 });
      expect(body.errors).toBeUndefined();
    });

    it('given the credit gate itself THREW inside the retry window (retryable, no refusal), should release the claim and keep the trigger enabled so the next tick retries it', async () => {
      const { body, sets } = await fire({
        success: false,
        durationMs: 1,
        error: 'connection terminated unexpectedly',
        retryable: true,
      });

      expect(sets).toContainEqual({ lastFiredAt: null, lastFireError: 'connection terminated unexpectedly' });
      expect(sets.some((set) => set.isEnabled === false)).toBe(false);
      expect(body).toMatchObject({ executed: 0, deferred: 1 });
      expect(body.errors).toBeUndefined();
    });

    it('given a terminal refusal (or a transient one past its window), should end the one-shot trigger with the reason recorded and count it as skipped, not as a failure', async () => {
      const { body, sets } = await fire({
        success: false,
        skipped: true,
        durationMs: 1,
        runId: 'run_refused',
        error: 'AI credit gate denied: requires_funding',
        refusal: { reason: 'requires_funding', kind: 'terminal' },
      });

      expect(sets).toContainEqual({ isEnabled: false, lastFireError: 'AI credit gate denied: requires_funding' });
      expect(sets.some((set) => 'lastFiredAt' in set && set.lastFiredAt === null)).toBe(false);
      expect(body).toMatchObject({ skipped: 1, executed: 0, deferred: 0 });
      expect(body.errors).toBeUndefined();
    });
  });

  describe('completion trigger retried after a transient refusal', () => {
    const RETRY_TRIGGER = {
      ...MOCK_TRIGGER,
      id: 'trg_completion',
      triggerType: 'completion' as const,
      nextRunAt: new Date(Date.now() - 5 * 60 * 1000),
      lastFireError: 'AI credit gate denied: too_many_in_flight',
    };

    const tick = async (result: Record<string, unknown>) => {
      pushDiscoveryRows([RETRY_TRIGGER]);
      mockReturning.mockResolvedValueOnce([RETRY_TRIGGER]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([{ ...MOCK_TASK, completedAt: new Date('2025-01-01T08:00:00Z') }]);
      vi.mocked(executeWorkflow).mockResolvedValue(result as never);
      const response = await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));
      return { body: await response.json(), sets: mockUpdateSet.mock.calls.map((c) => c[0] as Record<string, unknown>) };
    };

    it('given a pending completion retry, should run it with its completion task context and the original occurrence time (the 24h bound), and a success disables it exactly like a first-time success', async () => {
      const { body, sets } = await tick({ success: true, durationMs: 10 });

      expect(executeWorkflow).toHaveBeenCalledWith(expect.objectContaining({
        taskContext: { taskItemId: RETRY_TRIGGER.taskItemId, triggerType: 'completion' },
        source: { table: 'taskTriggers', id: 'trg_completion', triggerAt: RETRY_TRIGGER.nextRunAt },
      }), expect.objectContaining({ admit: expect.any(Function) }));
      expect(sets).toContainEqual({ isEnabled: false, lastFireError: null });
      expect(body.executed).toBe(1);
    });

    it('given a completion retry, should keep the tier daily cap on (user-paced, the same mode as the first fire), while a due-date fire is scheduled (skips it)', async () => {
      await tick({ success: true, durationMs: 10 });

      expect(mockCreditAdmission).toHaveBeenCalledWith(vi.mocked(executeWorkflow).mock.calls[0][0], 'user-paced');
      expect(mockCreditAdmission).not.toHaveBeenCalledWith(expect.anything(), 'scheduled');
    });

    it('given the task was reopened before the retry tick, should not run the completion workflow and should end the trigger with the skip reason', async () => {
      pushDiscoveryRows([RETRY_TRIGGER]);
      mockReturning.mockResolvedValueOnce([RETRY_TRIGGER]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([{ ...MOCK_TASK, completedAt: null }]);

      await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));

      expect(executeWorkflow).not.toHaveBeenCalled();
      expect(mockUpdateSet.mock.calls.map((c) => c[0])).toContainEqual({ isEnabled: false, lastFireError: 'Task no longer completed' });
    });

    it('given a retry left waiting for more than 24 hours, should start no agent and end the trigger with the reason', async () => {
      const old = { ...RETRY_TRIGGER, nextRunAt: new Date(Date.now() - 25 * 3_600_000) };
      pushDiscoveryRows([old]);
      mockReturning.mockResolvedValueOnce([old]);
      pushLookupRows([MOCK_WORKFLOW]);
      pushLookupRows([{ ...MOCK_TASK, completedAt: old.nextRunAt }]);

      await POST(new Request('https://example.com/api/cron/task-triggers', { method: 'POST' }));

      expect(executeWorkflow).not.toHaveBeenCalled();
      expect(mockUpdateSet).toHaveBeenCalledWith({ isEnabled: false, lastFireError: 'The task was completed too long ago to run this now' });
    });

    it('given the retry is refused again after its 24h window (retry false), should disable it with the reason', async () => {
      const { sets } = await tick({
        success: false,
        durationMs: 1,
        skipped: true,
        runId: 'run_expired',
        error: 'AI credit gate denied: too_many_in_flight',
        refusal: { reason: 'too_many_in_flight', kind: 'transient' },
      });

      expect(sets).toContainEqual({ isEnabled: false, lastFireError: 'AI credit gate denied: too_many_in_flight' });
    });
  });

});
