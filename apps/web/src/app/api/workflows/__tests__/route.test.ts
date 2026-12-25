import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { SessionAuthResult, AuthError } from '@/lib/auth';
import type { DriveAccessResult } from '@pagespace/lib/services/drive-member-service';

// ============================================================================
// Contract Tests for /api/workflows
// ============================================================================

// Hoist mock functions so they're available inside vi.mock factories
const {
  mockReturning,
  mockValues,
  mockInsert,
  mockOrderBy,
  mockWhere,
  mockFrom,
  mockSelect,
} = vi.hoisted(() => ({
  mockReturning: vi.fn().mockResolvedValue([{ id: 'wf_1', name: 'Test' }]),
  mockValues: vi.fn(),
  mockInsert: vi.fn(),
  mockOrderBy: vi.fn().mockResolvedValue([]),
  mockWhere: vi.fn(),
  mockFrom: vi.fn(),
  mockSelect: vi.fn(),
}));

vi.mock('@pagespace/lib/services/drive-member-service', () => ({
  checkDriveAccess: vi.fn(),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { warn: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: vi.fn(),
  auditRequest: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  checkMCPDriveScope: vi.fn(),
  isPrincipalDriveOwnerOrAdmin: vi.fn(),
  canPrincipalViewPage: async (_auth: unknown, pageId: string) => pageId !== 'page_unviewable',
}));

vi.mock('@/lib/workflows/cron-utils', () => ({
  validateCronExpression: vi.fn(),
  validateTimezone: vi.fn().mockReturnValue({ valid: true }),
  getNextRunDate: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field, value) => ({ op: 'eq', field, value })),
  and: vi.fn((...conds) => ({ op: 'and', conds })),
  isNotNull: vi.fn((field) => ({ op: 'isNotNull', field })),
  sql: vi.fn(() => ({ sql: 'last-run-subquery' })),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId' },
}));
vi.mock('@pagespace/db/schema/workflows', () => ({
  workflows: {
    id: 'id',
    driveId: 'driveId',
    createdAt: 'createdAt',
    triggerType: 'triggerType',
    cronExpression: 'cronExpression',
  },
}));
vi.mock('@pagespace/db/schema/workflow-runs', () => ({
  workflowRuns: {
    id: 'id',
    workflowId: 'workflowId',
    status: 'status',
    startedAt: 'startedAt',
    endedAt: 'endedAt',
    error: 'error',
    durationMs: 'durationMs',
  },
}));

import { GET, POST } from '../route';
import { checkDriveAccess } from '@pagespace/lib/services/drive-member-service';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, isPrincipalDriveOwnerOrAdmin } from '@/lib/auth';
import { validateCronExpression, validateTimezone, getNextRunDate } from '@/lib/workflows/cron-utils';

// ============================================================================
// Fixtures
// ============================================================================

const mockWebAuth = (userId: string): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const createAccessFixture = (overrides: Partial<DriveAccessResult>): DriveAccessResult => ({
  isOwner: overrides.isOwner ?? false,
  isAdmin: overrides.isAdmin ?? false,
  isMember: overrides.isMember ?? false,
  drive: overrides.drive ?? null,
});

const createDriveFixture = (overrides: { id: string; name: string; ownerId?: string }) => ({
  id: overrides.id,
  name: overrides.name,
  slug: overrides.name.toLowerCase(),
  ownerId: overrides.ownerId ?? 'user_123',
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
  isTrashed: false,
  trashedAt: null,
  drivePrompt: null,
  kind: 'STANDARD' as const,
  publishSubdomain: null,
  homePageId: null,
  publishDefaultOgImageUrl: null,
  notFoundPageId: null,
  publishFaviconUrl: null,
  avatarUrl: null,
  color: null,
  orgId: null,
  orgVisibility: 'OPEN' as const,
});

// ============================================================================
// GET /api/workflows
// ============================================================================

describe('GET /api/workflows', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
    mockValues.mockReturnValue({ returning: mockReturning });
    mockInsert.mockReturnValue({ values: mockValues });
    mockSelect.mockReturnValue({ from: mockFrom });
    // GET path: select(...).from(workflows).leftJoin(LATERAL ...).where(...).orderBy(...)
    // POST path: select(...).from(pages).where(...) — terminates on where()
    mockFrom.mockReturnValue({ leftJoin: vi.fn().mockReturnValue({ where: mockWhere }), where: mockWhere });
    mockWhere.mockReturnValue({ orderBy: mockOrderBy });
  });

  it('should return 401 when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    const request = new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`);
    const response = await GET(request);

    expect(response.status).toBe(401);
  });

  it('should return 400 when driveId is missing', async () => {
    const request = new Request('https://example.com/api/workflows');
    const response = await GET(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('driveId is required');
  });

  it('should return 404 when drive not found', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({ drive: null }));
    // isPrincipalDriveOwnerOrAdmin defaults to undefined (falsy) after resetAllMocks

    const request = new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`);
    const response = await GET(request);

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.error).toBe('Drive not found');
  });

  it('should return 403 when user is not owner or admin', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: 'other' }),
    }));

    const request = new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`);
    const response = await GET(request);

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toBe('Only drive owners and admins can manage workflows');
  });

  it('should not return the raw error of a failed run', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    const run = { lastRunStatus: 'error', lastRunStartedAt: new Date(), lastRunEndedAt: null, lastRunDurationMs: null };
    mockOrderBy.mockResolvedValue([
      { workflow: { id: 'wf_1' }, ...run, lastRunError: 'step 1 (read_page): Page "Salaries 2027" not found' },
      { workflow: { id: 'wf_2' }, ...run, lastRunError: 'AI provider error: 401 from https://api.example.test' },
    ]);
    const response = await GET(new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`));
    const body = await response.json();
    expect(body.map((row: { lastRun: { error: string } }) => row.lastRun.error)).toEqual([
      "Step 1 of this workflow didn't finish.",
      "This run didn't finish because something went wrong.",
    ]);
  });

  it('should return workflow list with denormalized lastRun on success', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    const startedAt = new Date('2026-04-01T09:00:00Z');
    const endedAt = new Date('2026-04-01T09:00:05Z');
    // Each row from the projection: { workflow, lastRunStatus, lastRunStartedAt, ... }
    mockOrderBy.mockResolvedValue([
      {
        workflow: { id: 'wf_1', name: 'Daily Report', driveId: mockDriveId },
        lastRunStatus: 'success',
        lastRunSource: 'manual',
        lastRunStartedAt: startedAt,
        lastRunEndedAt: endedAt,
        lastRunError: null,
        lastRunDurationMs: 5000,
      },
      {
        workflow: { id: 'wf_3', name: 'On schedule', driveId: mockDriveId },
        lastRunStatus: 'success',
        lastRunSource: 'cron',
        lastRunStartedAt: startedAt,
        lastRunEndedAt: endedAt,
        lastRunError: null,
        lastRunDurationMs: 5000,
      },
      {
        workflow: { id: 'wf_2', name: 'Weekly Sweep', driveId: mockDriveId },
        lastRunStatus: null,
        lastRunStartedAt: null,
        lastRunEndedAt: null,
        lastRunError: null,
        lastRunDurationMs: null,
      },
    ]);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));

    const request = new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`);
    const response = await GET(request);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toHaveLength(3);
    expect(body[0]).toEqual({
      id: 'wf_1',
      name: 'Daily Report',
      driveId: mockDriveId,
      lastRun: {
        status: 'success',
        pressedByHand: true,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        error: null,
        durationMs: 5000,
      },
    });
    // Workflow with no runs surfaces lastRun: null rather than a sentinel row.
    expect(body[2].lastRun).toBeNull();
    expect(body[1].lastRun.pressedByHand).toBe(false);
  });

  it('should filter out backing workflows (cronExpression IS NOT NULL guard)', async () => {
    // Task-trigger and calendar-trigger backing workflows are tagged
    // triggerType='cron' but have cronExpression=null. Without an
    // isNotNull(cronExpression) gate they'd leak into this list and be
    // editable/deletable from the cron management UI.
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    mockOrderBy.mockResolvedValue([]);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));

    const { isNotNull } = await import('@pagespace/db/operators');
    const isNotNullMock = vi.mocked(isNotNull);
    isNotNullMock.mockClear();

    const request = new Request(`https://example.com/api/workflows?driveId=${mockDriveId}`);
    await GET(request);

    const guardedFields = isNotNullMock.mock.calls.map((call) => call[0]);
    expect(guardedFields).toContain('cronExpression');
  });
});

// ============================================================================
// POST /api/workflows
// ============================================================================

describe('POST /api/workflows', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';

  const validBody = {
    driveId: mockDriveId,
    name: 'Daily Report',
    agentPageId: 'page_1',
    prompt: 'Generate report',
    cronExpression: '0 9 * * 1-5',
    timezone: 'UTC',
    isEnabled: true,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);

    mockSelect.mockReturnValue({ from: mockFrom });
    mockFrom.mockReturnValue({ where: mockWhere });
    mockWhere.mockResolvedValue([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }]);
    mockInsert.mockReturnValue({ values: mockValues });
    mockValues.mockReturnValue({ returning: mockReturning });
    mockReturning.mockResolvedValue([{ id: 'wf_new', name: 'Daily Report' }]);
    vi.mocked(validateTimezone).mockReturnValue({ valid: true });
  });

  it('should return 401 when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(401);
  });

  it('should return 400 for invalid input', async () => {
    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '' }),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid input');
  });

  it('should reject legacy event workflow fields', async () => {
    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...validBody,
        triggerType: 'event',
        eventTriggers: [{ operation: 'upload', resourceType: 'file' }],
      }),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid input');
  });

  it('should return 404 when drive not found', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({ drive: null }));

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(404);
  });

  it('should return 403 when not owner or admin', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: 'other' }),
    }));

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(403);
  });

  it('should return 400 when agent page not found', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    mockWhere.mockResolvedValue([]);

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Agent page not found in this drive');
  });

  it('answers an agent the caller cannot view as one not found', async () => {
    mockWhere.mockResolvedValue([{ id: 'page_unviewable', type: 'DOCUMENT', driveId: mockDriveId }]);

    const response = await POST(new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validBody, agentPageId: 'page_unviewable' }),
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Agent page not found in this drive');
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('should return 400 when agent page is not AI_CHAT', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    mockWhere.mockResolvedValue([{ id: 'page_1', type: 'DOCUMENT', driveId: mockDriveId }]);

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Selected page is not an AI agent');
  });

  it('should return 400 for invalid cron expression', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    mockWhere.mockResolvedValue([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }]);
    vi.mocked(validateCronExpression).mockReturnValue({ valid: false, error: 'Bad syntax' });

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('Invalid cron expression');
  });

  it('should return 201 with created workflow on success', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    mockWhere.mockResolvedValue([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }]);
    vi.mocked(validateCronExpression).mockReturnValue({ valid: true });
    vi.mocked(getNextRunDate).mockReturnValue(new Date('2025-06-01T09:00:00Z'));

    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(request);

    expect(response.status).toBe(201);
  });

  /**
   * A cron schedule is wall-clock by nature, so an omitted timezone is the
   * caller's zone, not UTC. The schema used to declare `.default('UTC')`, which
   * both made "omitted" indistinguishable from "explicitly UTC" and ran
   * "0 9 * * *" at 9am UTC — 3am for a US Central scheduler (#2404).
   *
   * The profile read is the SECOND db.select in the POST path; the first
   * validates the agent page.
   */
  describe('timezone resolution', () => {
    const bodyWithoutTimezone = {
      driveId: mockDriveId,
      name: 'Daily Report',
      agentPageId: 'page_1',
      prompt: 'Generate report',
      cronExpression: '0 9 * * *',
      isEnabled: true,
    };

    const postWorkflow = async (body: Record<string, unknown>, profileTimezone: string | null) => {
      vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(validateCronExpression).mockReturnValue({ valid: true });
      vi.mocked(getNextRunDate).mockReturnValue(new Date('2025-06-01T09:00:00Z'));
      mockWhere
        .mockResolvedValueOnce([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }])
        .mockResolvedValueOnce([{ timezone: profileTimezone }]);

      const request = new Request('https://example.com/api/workflows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const response = await POST(request);
      expect(response.status).toBe(201);
    };

    it("schedules an omitted timezone in the caller's profile zone", async () => {
      await postWorkflow(bodyWithoutTimezone, 'America/Chicago');

      expect(getNextRunDate).toHaveBeenCalledWith('0 9 * * *', 'America/Chicago');
    });

    it('stores the resolved zone, so later edits and runs inherit it', async () => {
      await postWorkflow(bodyWithoutTimezone, 'America/Chicago');

      expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'America/Chicago' }));
    });

    it('lets an explicit body timezone win over the profile', async () => {
      await postWorkflow({ ...bodyWithoutTimezone, timezone: 'Asia/Tokyo' }, 'America/Chicago');

      expect(getNextRunDate).toHaveBeenCalledWith('0 9 * * *', 'Asia/Tokyo');
      expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'Asia/Tokyo' }));
    });

    it('falls back to UTC when the profile has no timezone', async () => {
      await postWorkflow(bodyWithoutTimezone, null);

      expect(getNextRunDate).toHaveBeenCalledWith('0 9 * * *', 'UTC');
      expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'UTC' }));
    });
  });

  // The DB column and internal create_workflow tool both support
  // instructionPageId as an alternative to prompt (agentTriggerBaseSchema).
  // The route's .strict() schema previously rejected it outright and
  // required prompt unconditionally — any MCP/SDK client sending
  // instructionPageId got a 400 despite the feature working end-to-end
  // internally.
  it('should return 400 when neither prompt nor instructionPageId is provided', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));

    const { prompt: _prompt, ...bodyWithoutPrompt } = validBody;
    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyWithoutPrompt),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid input');
  });

  it('should return 400 when instructionPageId page is not found in the drive', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    vi.mocked(validateCronExpression).mockReturnValue({ valid: true });
    mockWhere
      .mockResolvedValueOnce([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }]) // agent lookup
      .mockResolvedValueOnce([]); // instruction page lookup

    const { prompt: _prompt, ...bodyWithoutPrompt } = validBody;
    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...bodyWithoutPrompt, instructionPageId: 'page_missing' }),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Instruction page not found in this drive');
  });

  it('should create a workflow from instructionPageId alone, defaulting the prompt', async () => {
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
    }));
    vi.mocked(validateCronExpression).mockReturnValue({ valid: true });
    vi.mocked(getNextRunDate).mockReturnValue(new Date('2025-06-01T09:00:00Z'));
    mockWhere
      .mockResolvedValueOnce([{ id: 'page_1', type: 'AI_CHAT', driveId: mockDriveId }]) // agent lookup
      .mockResolvedValueOnce([{ id: 'page_instr', driveId: mockDriveId, isTrashed: false }]); // instruction page lookup

    const { prompt: _prompt, ...bodyWithoutPrompt } = validBody;
    const request = new Request('https://example.com/api/workflows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...bodyWithoutPrompt, instructionPageId: 'page_instr' }),
    });
    const response = await POST(request);

    expect(response.status).toBe(201);
    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({
      instructionPageId: 'page_instr',
      prompt: 'Execute instructions from linked page.',
    }));
  });
});
