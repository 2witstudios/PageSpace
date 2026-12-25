import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { SessionAuthResult, AuthError } from '@/lib/auth';
import type { DriveAccessResult } from '@pagespace/lib/services/drive-member-service';

// ============================================================================
// Contract Tests for /api/workflows/[workflowId]
// ============================================================================

const {
  mockReturning,
  mockUpdateSetWhere,
  mockUpdateSet,
  mockUpdate,
  mockDeleteWhere,
  mockDelete,
  mockSelectWhere,
  mockSelectFrom,
  mockSelect,
} = vi.hoisted(() => ({
  mockReturning: vi.fn().mockResolvedValue([{ id: 'wf_1', name: 'Updated' }]),
  mockUpdateSetWhere: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdate: vi.fn(),
  mockDeleteWhere: vi.fn().mockResolvedValue(undefined),
  mockDelete: vi.fn(),
  mockSelectWhere: vi.fn(),
  mockSelectFrom: vi.fn(),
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

vi.mock('@pagespace/lib/agents/agent-workflows', () => ({ workflowAgentsAreIn: vi.fn(async () => true) }));
vi.mock('@pagespace/db/db', () => ({
  db: {
    select: mockSelect,
    update: mockUpdate,
    delete: mockDelete,
    transaction: (write: (tx: unknown) => unknown) => write({ update: mockUpdate }),
  },
}));
// Who an edited workflow runs as is tested against PostgreSQL in workflow-run-person.integration.test.ts.
vi.mock('@/lib/workflows/run-definition', () => ({ lockWorkflowForEdit: async () => null, editTakesOver: () => false }));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId' },
}));
vi.mock('@pagespace/db/schema/workflows', () => ({
  workflows: { id: 'id', driveId: 'driveId' },
}));

import { GET, PATCH, DELETE } from '../route';
import { checkDriveAccess } from '@pagespace/lib/services/drive-member-service';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, isPrincipalDriveOwnerOrAdmin } from '@/lib/auth';
import { validateCronExpression, validateTimezone, getNextRunDate } from '@/lib/workflows/cron-utils';
import { isOrgApiErrorCode } from '@pagespace/lib/organizations/api-error-codes';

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

const mockWorkflow = {
  id: 'wf_1',
  driveId: 'drive_abc',
  name: 'Test Workflow',
  triggerType: 'cron' as const,
  cronExpression: '0 9 * * 1-5',
  timezone: 'UTC',
  isEnabled: true,
  agentPageId: 'page_1',
  prompt: 'Test',
  contextPageIds: [],
  instructionPageId: null,
  nextRunAt: null,
  createdBy: 'user_123' as string | null,
  ownerLeftAt: null as Date | null,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
};

const createContext = (workflowId: string) => ({
  params: Promise.resolve({ workflowId }),
});

// ============================================================================
// GET /api/workflows/[workflowId]
// ============================================================================

describe('GET /api/workflows/[workflowId]', () => {
  const mockUserId = 'user_123';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
  });

  it('should return 401 when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    const request = new Request('https://example.com/api/workflows/wf_1');
    const response = await GET(request, createContext('wf_1'));

    expect(response!.status).toBe(401);
  });

  it('should return 404 when workflow not found', async () => {
    mockSelectWhere.mockResolvedValue([]);

    const request = new Request('https://example.com/api/workflows/wf_missing');
    const response = await GET(request, createContext('wf_missing'));

    expect(response!.status).toBe(404);
  });

  it('should hide non-scheduled workflows', async () => {
    mockSelectWhere.mockResolvedValue([{ ...mockWorkflow, triggerType: 'event' as const }]);

    const request = new Request('https://example.com/api/workflows/wf_legacy');
    const response = await GET(request, createContext('wf_legacy'));

    expect(response!.status).toBe(404);
  });

  it('should return 403 when user is not owner or admin', async () => {
    mockSelectWhere.mockResolvedValue([mockWorkflow]);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test', ownerId: 'other' }),
    }));

    const request = new Request('https://example.com/api/workflows/wf_1');
    const response = await GET(request, createContext('wf_1'));

    expect(response!.status).toBe(403);
  });

  it('should return workflow on success', async () => {
    mockSelectWhere.mockResolvedValue([mockWorkflow]);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test' }),
    }));

    const request = new Request('https://example.com/api/workflows/wf_1');
    const response = await GET(request, createContext('wf_1'));

    expect(response!.status).toBe(200);
  });
});

// ============================================================================
// PATCH /api/workflows/[workflowId]
// ============================================================================

describe('PATCH /api/workflows/[workflowId]', () => {
  const mockUserId = 'user_123';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockResolvedValue([mockWorkflow]);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test' }),
    }));
    vi.mocked(validateCronExpression).mockReturnValue({ valid: true });
    vi.mocked(validateTimezone).mockReturnValue({ valid: true });
    vi.mocked(getNextRunDate).mockReturnValue(new Date('2025-06-01T09:00:00Z'));
    mockUpdateSetWhere.mockReturnValue({ returning: mockReturning });
    mockUpdateSet.mockReturnValue({ where: mockUpdateSetWhere });
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockReturning.mockResolvedValue([{ ...mockWorkflow, name: 'Updated' }]);
  });

  it('should return 401 when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(401);
  });

  it('answers an agent the caller cannot view as an invalid one', async () => {
    const patchAgent = (agentPageId: string, found: unknown[]) => {
      mockSelectWhere.mockReset().mockResolvedValueOnce([mockWorkflow]).mockResolvedValueOnce(found);
      return PATCH(new Request('https://example.com/api/workflows/wf_1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentPageId }),
      }), createContext('wf_1'));
    };
    const refused = await patchAgent('page_unviewable', [{ id: 'page_unviewable', type: 'AI_CHAT' }]);
    const missing = await patchAgent('page_missing', []);

    expect(refused!.status).toBe(400);
    expect(await refused!.json()).toEqual(await missing!.json());
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('SPEND-6 (partial) an owner-left workflow cannot be switched back on here (409 owner_left); nothing is written ([D-OW-36])', async () => {
    mockSelectWhere.mockResolvedValue([{ ...mockWorkflow, isEnabled: false, ownerLeftAt: new Date() }]);
    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isEnabled: true }),
    });
    const response = await PATCH(request, createContext('wf_1'));
    expect(response!.status).toBe(409);
    const body = await response!.json();
    expect(body).toMatchObject({ code: 'owner_left' });
    expect(body.error).toBe('Its creator is no longer here. An Owner or Admin must reassign or delete it before it can run again.');
    // UI-7: a registered org API error code (review #2831 P2-N1).
    expect(isOrgApiErrorCode(body.code)).toBe(true);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('should return 404 when workflow not found', async () => {
    mockSelectWhere.mockResolvedValue([]);

    const request = new Request('https://example.com/api/workflows/wf_missing', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    const response = await PATCH(request, createContext('wf_missing'));

    expect(response!.status).toBe(404);
  });

  it('should hide non-scheduled workflows', async () => {
    mockSelectWhere.mockResolvedValue([{ ...mockWorkflow, triggerType: 'event' as const }]);

    const request = new Request('https://example.com/api/workflows/wf_legacy', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    const response = await PATCH(request, createContext('wf_legacy'));

    expect(response!.status).toBe(404);
  });

  it('should return 403 when user is not owner or admin', async () => {
    mockSelectWhere.mockResolvedValue([mockWorkflow]);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test', ownerId: 'other' }),
    }));

    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(403);
  });

  it('should return 400 when setting cronExpression to null on a cron workflow', async () => {
    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cronExpression: null }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(400);
    const body = await response!.json();
    expect(body.error).toContain('cron expression');
  });

  it('should reject legacy event workflow fields', async () => {
    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventTriggers: null }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(400);
    const body = await response!.json();
    expect(body.error).toBe('Invalid input');
  });

  it('keeps a workflow with more context pages than the limit editable, but not extendable', async () => {
    const pageIds = (count: number) => Array.from({ length: count }, (_, i) => `page_ctx_${i}`);
    const patchFrom = (stored: string[], body: Record<string, unknown>) => {
      mockUpdate.mockClear();
      mockSelectWhere.mockResolvedValue([{ ...mockWorkflow, contextPageIds: stored }]);
      return PATCH(new Request('https://example.com/api/workflows/wf_1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }), createContext('wf_1'));
    };

    const unrelated = await patchFrom(pageIds(12), { name: 'New Name', contextPageIds: pageIds(12) });
    expect(unrelated!.status).toBe(200);
    expect(mockUpdateSet).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'New Name', contextPageIds: pageIds(12) }));

    expect((await patchFrom(pageIds(12), { contextPageIds: pageIds(11) }))!.status).toBe(200);

    for (const [stored, sent] of [[12, 13], [10, 11]]) {
      const refused = await patchFrom(pageIds(stored), { contextPageIds: pageIds(sent) });
      expect(refused!.status).toBe(400);
      expect((await refused!.json()).error).toBe('A workflow accepts at most 10 context pages');
      expect(mockUpdate).not.toHaveBeenCalled();
    }
  });

  it('should return updated workflow on success', async () => {
    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Updated Name' }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(200);
  });

  // The DB column and internal update_workflow tool both support
  // instructionPageId (agentTriggerBaseSchema.partial()). The route's
  // .strict() schema previously rejected the field outright.
  it('should return 400 when instructionPageId page is not found in the drive', async () => {
    mockSelectWhere
      .mockResolvedValueOnce([mockWorkflow]) // getWorkflowWithAuth
      .mockResolvedValueOnce([]); // instruction page lookup

    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructionPageId: 'page_missing' }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(400);
    const body = await response!.json();
    expect(body.error).toBe('Instruction page not found in this drive');
  });

  it('should accept instructionPageId and persist it on the workflow', async () => {
    mockSelectWhere
      .mockResolvedValueOnce([mockWorkflow]) // getWorkflowWithAuth
      .mockResolvedValueOnce([{ id: 'page_instr', driveId: 'drive_abc', isTrashed: false }]); // instruction page lookup

    const request = new Request('https://example.com/api/workflows/wf_1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructionPageId: 'page_instr' }),
    });
    const response = await PATCH(request, createContext('wf_1'));

    expect(response!.status).toBe(200);
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({
      instructionPageId: 'page_instr',
    }));
  });

  /**
   * The column is what the cron poller schedules against: it reads the stored
   * value straight into getNextRunDate on every tick
   * (api/cron/workflows/route.ts). A value that resolution accepted but the
   * column did not — a padded zone, or whitespace that resolves back to the
   * existing one — would throw there, leave nextRunAt stale, and re-fire the
   * workflow on every poll. So what gets validated and what gets stored have to
   * be the same string (PR #2405 review, codex P1).
   */
  describe('timezone persistence', () => {
    const patchTimezone = async (timezone: string) => {
      const request = new Request('https://example.com/api/workflows/wf_1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone }),
      });
      const response = await PATCH(request, createContext('wf_1'));
      expect(response!.status).toBe(200);
      return mockUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    };

    it('stores a space-padded timezone trimmed', async () => {
      const written = await patchTimezone('  America/Chicago  ');

      expect(written.timezone).toBe('America/Chicago');
    });

    it('stores the existing zone rather than whitespace when the field is blank', async () => {
      const written = await patchTimezone('   ');

      // Resolution treats blank as absent and falls back to the workflow's own
      // zone; the column must not end up holding the blank string.
      expect(written.timezone).toBe('UTC');
    });

    it('schedules against the same zone it stores', async () => {
      const written = await patchTimezone('  America/Chicago  ');

      expect(getNextRunDate).toHaveBeenCalledWith('0 9 * * 1-5', written.timezone);
    });

    it('leaves the stored zone untouched when the request omits it', async () => {
      const request = new Request('https://example.com/api/workflows/wf_1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' }),
      });
      const response = await PATCH(request, createContext('wf_1'));

      expect(response!.status).toBe(200);
      const written = mockUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(written.timezone).toBeUndefined();
    });
  });
});

// ============================================================================
// DELETE /api/workflows/[workflowId]
// ============================================================================

describe('DELETE /api/workflows/[workflowId]', () => {
  const mockUserId = 'user_123';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockResolvedValue([mockWorkflow]);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isOwner: true,
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test' }),
    }));
    mockDelete.mockReturnValue({ where: mockDeleteWhere });
    mockDeleteWhere.mockResolvedValue(undefined);
  });

  it('should return 401 when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    const request = new Request('https://example.com/api/workflows/wf_1', { method: 'DELETE' });
    const response = await DELETE(request, createContext('wf_1'));

    expect(response!.status).toBe(401);
  });

  it('should return 404 when workflow not found', async () => {
    mockSelectWhere.mockResolvedValue([]);

    const request = new Request('https://example.com/api/workflows/wf_1', { method: 'DELETE' });
    const response = await DELETE(request, createContext('wf_1'));

    expect(response!.status).toBe(404);
  });

  it('should hide non-scheduled workflows', async () => {
    mockSelectWhere.mockResolvedValue([{ ...mockWorkflow, triggerType: 'event' as const }]);

    const request = new Request('https://example.com/api/workflows/wf_legacy', { method: 'DELETE' });
    const response = await DELETE(request, createContext('wf_legacy'));

    expect(response!.status).toBe(404);
  });

  it('should return 403 when user is not owner or admin', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(checkDriveAccess).mockResolvedValue(createAccessFixture({
      isMember: true,
      drive: createDriveFixture({ id: 'drive_abc', name: 'Test', ownerId: 'other' }),
    }));

    const request = new Request('https://example.com/api/workflows/wf_1', { method: 'DELETE' });
    const response = await DELETE(request, createContext('wf_1'));

    expect(response!.status).toBe(403);
  });

  it('should return success on delete', async () => {
    const request = new Request('https://example.com/api/workflows/wf_1', { method: 'DELETE' });
    const response = await DELETE(request, createContext('wf_1'));

    expect(response!.status).toBe(200);
    const body = await response!.json();
    expect(body.success).toBe(true);
  });
});
