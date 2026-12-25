/**
 * Contract tests for POST /api/pages/bulk-move
 *
 * These tests verify the route handler's contract:
 * - Authentication and authorization checks
 * - Request validation via Zod schema
 * - MCP token scope checks for source and target drives
 * - Drive/page existence validation
 * - Permission checks (edit source, edit target drive)
 * - Circular reference validation
 * - Recursive driveId update for cross-drive moves
 * - Side effects: broadcast, activity logging
 * - Error handling
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// ── Mocks (before imports) ──────────────────────────────────────────────

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in (result as Record<string, unknown>)),
  checkMCPDriveScope: vi.fn(() => null),
  getAllowedDriveIds: vi.fn(() => []),
  isMCPAuthResult: vi.fn(() => false),
  isScopedMCPAuth: vi.fn(() => false),
  canPrincipalEditPage: vi.fn(async (auth: { userId: string }, pageId: string) => {
    const { canUserEditPage } = await import('@pagespace/lib/permissions/permissions');
    return canUserEditPage(credentialActor(auth.userId, null), pageId);
  }),
  getPrincipalTreePermissions: vi.fn(async (_auth: unknown, pageIds: string[]) => new Map(pageIds.map((id) => [id, { canEdit: true, canDelete: true }]))),
}));

vi.mock('@pagespace/lib/permissions/app-permissions', () => ({
  getAppDriveMembership: vi.fn(),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastPageEvent: vi.fn().mockResolvedValue(undefined),
  createPageEventPayload: vi.fn((driveId: string, pageId: string, type: string) => ({
    driveId, pageId, type,
  })),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
    auditRequest: vi.fn(),
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserEditPage: vi.fn().mockResolvedValue(true),
}));

// Covered against a real database in app/api/pages/__tests__/imago-page.integration.test.ts.
vi.mock('@pagespace/lib/agents/imago-page-care', () => ({ IMAGO_PAGE_MOVE_ERROR: 'imago', wouldTakeImagoOutOfHome: vi.fn(async () => false) }));
// The cross-drive service consults the memory-page guard, which resolves
// through @pagespace/lib's BUILT dist — whose `@pagespace/db/db` import this
// file's db mock does not intercept. Left unmocked this route test would reach
// a real database: green in CI where Postgres exists, failing anywhere else.
// Real constants kept so a reworded refusal cannot pass silently.
// Covered against a real database in app/api/pages/__tests__/move-agents.integration.test.ts.
vi.mock('@pagespace/lib/agents/agent-workflows', () => ({ switchOffWorkflowsLeftBy: vi.fn(async () => []) }));
vi.mock('@pagespace/lib/agents/agent-drive-reach', () => ({
  lockAgentsAmong: vi.fn(async () => []),
  moveAgentReach: vi.fn(async () => ({ memberships: [], grants: [] })),
  agentsCanBeAddedTo: vi.fn(async () => true),
}));
vi.mock('@pagespace/lib/memory/memory-pages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pagespace/lib/memory/memory-pages')>();
  return { ...actual, findProtectedMemoryPages: vi.fn().mockResolvedValue(new Set<string>()) };
});

vi.mock('@pagespace/lib/pages/circular-reference-guard', () => ({
  validatePageMove: vi.fn().mockResolvedValue({ valid: true }),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({ actorEmail: 'test@example.com', actorDisplayName: 'Test User' }),
  logPageActivity: vi.fn(),
}));

vi.mock('@pagespace/lib/monitoring/change-group', () => ({
    createChangeGroupId: vi.fn(() => 'change-group-123'),
}));

// The org-aware relationship is the gate (its pure role decisions stay real).
vi.mock('@pagespace/lib/permissions/drive-relationship-loader', () => ({
  loadDriveRelationship: vi.fn(),
}));

// [D-OW-33] the lapse guard: no org (null) unless a test lapses the source drive.
const checkDriveMayLoosen = vi.hoisted(() => vi.fn(async (_tx?: unknown, _driveId?: unknown, _loosens?: unknown): Promise<unknown> => null));
vi.mock('@pagespace/lib/permissions/org-lapse-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/org-lapse-guard')>()),
  checkDriveMayLoosen,
}));
vi.mock('@pagespace/db/db', () => {
  const txUpdateWhere = vi.fn().mockResolvedValue(undefined);
  const txUpdateSet = vi.fn().mockReturnValue({ where: txUpdateWhere });
  const txUpdate = vi.fn().mockReturnValue({ set: txUpdateSet });
  const txQueryPagesFindMany = vi.fn().mockResolvedValue([]);
  const txQueryPagesFindFirst = vi.fn().mockResolvedValue(undefined);
  const txQueryDrivesFindFirst = vi.fn().mockResolvedValue(undefined);
  const tx = {
    update: txUpdate,
    query: {
      pages: { findMany: txQueryPagesFindMany, findFirst: txQueryPagesFindFirst },
      drives: { findFirst: txQueryDrivesFindFirst },
    },
  };
  const transaction = vi.fn(async (fn: (t: unknown) => Promise<void>) => {
    await fn(tx);
  });
  return {
    db: {
      query: {
        drives: { findFirst: vi.fn() },
        driveMembers: { findFirst: vi.fn() },
        pages: { findFirst: vi.fn(), findMany: vi.fn() },
        publishedPages: { findMany: vi.fn().mockResolvedValue([]) },
      },
      transaction,
    },
    __test__: { txUpdate, txUpdateSet, txUpdateWhere, txQueryPagesFindMany, txQueryPagesFindFirst, txQueryDrivesFindFirst, transaction },
  };
});
vi.mock('@pagespace/db/operators', () => ({
  and: vi.fn((...args: unknown[]) => args),
  eq: vi.fn((a: unknown, b: unknown) => [a, b]),
  inArray: vi.fn((a: unknown, b: unknown) => [a, b]),
  ne: vi.fn((a: unknown, b: unknown) => [a, b]),
  desc: vi.fn((a: unknown) => a),
  isNull: vi.fn((a: unknown) => a),
  isNotNull: vi.fn((a: unknown) => ({ _isNotNull: true, col: a })),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', parentId: 'parentId', position: 'position', isTrashed: 'isTrashed' },
  drives: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { driveId: 'driveMembers.driveId', userId: 'driveMembers.userId', acceptedAt: 'driveMembers.acceptedAt', role: 'driveMembers.role' },
}));

vi.mock('@/services/api/task-sync-service', () => ({
  syncTaskItemOnMove: vi.fn().mockResolvedValue(undefined),
  // The move service now also scrubs drive-scoped task associations (agent
  // assignees, workflow triggers) for the moved roots and their descendants.
  scrubDriveScopedTaskAssociations: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@pagespace/db/schema/published-pages', () => ({
  publishedPages: { pageId: 'publishedPages.pageId', driveId: 'publishedPages.driveId' },
}));

// The move service unpublishes moved pages from the drive they left; that path
// is covered by the service's own tests.
vi.mock('@/lib/canvas/unpublish-page', () => ({
  unpublishPage: vi.fn().mockResolvedValue({ unpublished: false }),
}));

vi.mock('@/lib/canvas/publish-page', () => ({
  syncPublishedHomeRoot: vi.fn().mockResolvedValue(undefined),
}));

// ── Imports (after mocks) ───────────────────────────────────────────────

import { POST } from '../route';
import type { DriveRelationship } from '@pagespace/lib/permissions/drive-relationship';
import { loadDriveRelationship } from '@pagespace/lib/permissions/drive-relationship-loader';
import {
  findProtectedMemoryPages,
  MEMORY_PAGE_MOVE_ERROR,
} from '@pagespace/lib/memory/memory-pages';
import { syncPublishedHomeRoot } from '@/lib/canvas/publish-page';
import { authenticateRequestWithOptions, checkMCPDriveScope, getAllowedDriveIds, isMCPAuthResult } from '@/lib/auth';
import { broadcastPageEvent } from '@/lib/websocket';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import { validatePageMove } from '@pagespace/lib/pages/circular-reference-guard';
import { logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
// @ts-expect-error - accessing test-only export
import { db, __test__ as dbTest } from '@pagespace/db/db';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const { txUpdate, txUpdateSet, txQueryPagesFindMany, txQueryPagesFindFirst, txQueryDrivesFindFirst, transaction: mockTransaction } = dbTest as {
  txUpdate: ReturnType<typeof vi.fn>;
  txUpdateSet: ReturnType<typeof vi.fn>;
  txQueryPagesFindMany: ReturnType<typeof vi.fn>;
  txQueryPagesFindFirst: ReturnType<typeof vi.fn>;
  txQueryDrivesFindFirst: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
};

// ── Helpers ─────────────────────────────────────────────────────────────

const mockUserId = 'user_123';
const mockTargetDriveId = 'drive_target';
const mockSourceDriveId = 'drive_source';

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

const createRequest = (body: Record<string, unknown>) =>
  new Request('https://example.com/api/pages/bulk-move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const mockSourcePage = (overrides = {}) => ({
  id: 'page-1',
  title: 'Source Page',
  type: 'DOCUMENT',
  driveId: mockSourceDriveId,
  parentId: null,
  position: 1,
  isTrashed: false,
  ...overrides,
});

const validBody = {
  pageIds: ['page-1'],
  targetDriveId: mockTargetDriveId,
  targetParentId: null,
};

const NONE: DriveRelationship = { isOwner: false, membership: null };
const asMember = (role: 'OWNER' | 'ADMIN' | 'MEMBER', source: 'invite' | 'org' = 'invite'): DriveRelationship => ({
  isOwner: false,
  membership: { role, customRoleId: null, source, auditOrgAdminPrivateAccess: false, openDriveFloor: null },
});
/** The non-lead relationship loadDriveRelationship answers; the lead (drives.ownerId) is always LEAD. */
let nonLead: DriveRelationship = NONE;
const setRelationship = (rel: DriveRelationship) => { nonLead = rel; };

function setupSuccessScenario() {
  nonLead = NONE;
  vi.mocked(loadDriveRelationship).mockImplementation(async (actor, drive) =>
    drive.ownerId === actor.userId ? { isOwner: true, membership: null } : nonLead);

  // Auth
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
  vi.mocked(checkMCPDriveScope).mockReturnValue(null);
  vi.mocked(getAllowedDriveIds).mockReturnValue([]);
  vi.mocked(isMCPAuthResult).mockReturnValue(false);

  // DB queries
  vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: mockUserId } as never);
  vi.mocked(db.query.driveMembers.findFirst).mockResolvedValue(undefined as never);
  vi.mocked(db.query.pages.findMany).mockResolvedValue([mockSourcePage()] as never);
  vi.mocked(db.query.pages.findFirst).mockResolvedValue({ position: 5 } as never);

  // Permissions
  vi.mocked(canUserEditPage).mockResolvedValue(true);
  vi.mocked(validatePageMove).mockResolvedValue({ valid: true });

  // Transaction mocks
  const txUpdateWhere = vi.fn().mockResolvedValue(undefined);
  txUpdateSet.mockReturnValue({ where: txUpdateWhere });
  txUpdate.mockReturnValue({ set: txUpdateSet });
  txQueryPagesFindMany.mockResolvedValue([]);
  txQueryPagesFindFirst.mockResolvedValue(undefined);
  txQueryDrivesFindFirst.mockResolvedValue(undefined);
  mockTransaction.mockImplementation(async (fn: (t: unknown) => Promise<void>) => {
    await fn({
      update: txUpdate,
      // The channels among the moved descendants; none here.
      select: () => ({ from: () => ({ where: async () => [] }) }),
      query: {
        pages: { findMany: txQueryPagesFindMany, findFirst: txQueryPagesFindFirst },
        drives: { findFirst: txQueryDrivesFindFirst },
      },
    });
  });
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('POST /api/pages/bulk-move', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupSuccessScenario();
    vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set<string>());
  });

  // ── Memory page protection ──────────────────────────────────────────

  describe('memory page protection', () => {
    it('refuses to move a memory page out of its drive', async () => {
      // pageService.updatePage's guard does not run on this route — it moves
      // pages through the cross-drive service instead. Without the guard there,
      // this endpoint could relocate a memory page out of the Home drive its
      // pointers assume.
      vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set(['page-1']));

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe(MEMORY_PAGE_MOVE_ERROR);
    });
  });

  // ── Authentication ──────────────────────────────────────────────────

  describe('authentication', () => {
    it('returns auth error when user is not authenticated', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(401);
    });
  });

  // ── Validation ──────────────────────────────────────────────────────

  describe('validation', () => {
    it('returns 400 when pageIds is empty', async () => {
      const response = await POST(createRequest({ ...validBody, pageIds: [] }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('At least one page ID is required');
    });

    it('returns 400 when pageIds is missing', async () => {
      const response = await POST(createRequest({ targetDriveId: mockTargetDriveId, targetParentId: null }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid input: expected array, received undefined');
    });

    it('returns 400 when targetDriveId is missing', async () => {
      const response = await POST(createRequest({ pageIds: ['page-1'], targetParentId: null }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid input: expected string, received undefined');
    });

    it('returns 400 when targetDriveId is empty string', async () => {
      const response = await POST(createRequest({ pageIds: ['page-1'], targetDriveId: '', targetParentId: null }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Target drive ID is required');
    });
  });

  // ── Target drive checks ─────────────────────────────────────────────

  describe('target drive validation', () => {
    it('returns 404 when target drive does not exist', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined as never);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toMatch(/target drive not found/i);
    });

    it('returns MCP scope error when token lacks target drive access', async () => {
      vi.mocked(checkMCPDriveScope).mockReturnValue(
        NextResponse.json({ error: 'Token scope error' }, { status: 403 })
      );

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(403);
    });
  });

  // ── Target drive permission ─────────────────────────────────────────

  describe('target drive permission', () => {
    it('allows when user is drive owner', async () => {
      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it('allows when user is drive ADMIN member', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user' } as never);
      setRelationship(asMember('ADMIN'));

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it('allows when user is drive OWNER member', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user' } as never);
      setRelationship(asMember('OWNER'));

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it('returns 403 when user is only a VIEWER member', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user' } as never);
      setRelationship(asMember('MEMBER'));

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/permission.*move/i);
    });

    it('returns 403 when user has no membership', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user' } as never);
      setRelationship(NONE);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/permission.*move/i);
    });

    // Review C2 — pending ADMIN escalation. Pre-fix, the membership predicate
    // only checked role IN (OWNER, ADMIN); a pending invitee with role=ADMIN
    // (acceptedAt: null) passed and could write into a drive they had not
    // joined. Adversarial test pins the gate by asserting the WHERE clause
    // composes isNotNull(driveMembers.acceptedAt).
    it('rejects pending ADMIN (acceptedAt IS NULL) — adversarial pending-admin-can-bulk-move-into-unaccepted-drive path', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user' } as never);
      // The org-aware relationship reads ACCEPTED rows only: a pending ADMIN invitation is no
      // membership (proven against Postgres in drive-gate-primitives.integration.test.ts).
      setRelationship(NONE);

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(403);
      expect(db.query.driveMembers.findFirst).not.toHaveBeenCalled();
    });

    it('ORG-4 (partial) an org Admin with no drive_members row moves pages into an org drive', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user', orgId: 'org_1', orgVisibility: 'PRIVATE' } as never);
      setRelationship(asMember('ADMIN'));

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(200);
      expect(loadDriveRelationship).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }), expect.objectContaining({ id: mockTargetDriveId, orgId: 'org_1', orgVisibility: 'PRIVATE' }));
    });

    it('X-6 (partial) a stale source=org ADMIN row opens nothing: the route never reads drive_members', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: mockTargetDriveId, ownerId: 'other-user', orgId: 'org_1', orgVisibility: 'OPEN' } as never);
      vi.mocked(db.query.driveMembers.findFirst).mockResolvedValue({ role: 'ADMIN', source: 'org' } as never);
      setRelationship(NONE);

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(403);
      expect(db.query.driveMembers.findFirst).not.toHaveBeenCalled();
    });
  });

  // ── Target parent validation ────────────────────────────────────────

  describe('target parent validation', () => {
    it('returns 404 when target parent does not exist', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined as never);

      const response = await POST(createRequest({ ...validBody, targetParentId: 'nonexistent-parent' }));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toMatch(/target folder not found/i);
    });

    it('skips parent check when targetParentId is null', async () => {
      const response = await POST(createRequest({ ...validBody, targetParentId: null }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });
  });

  // ── Source pages validation ─────────────────────────────────────────

  describe('source pages validation', () => {
    it('returns 404 when some source pages not found', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([] as never);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toMatch(/some pages not found/i);
    });

    it('returns 403 when MCP token does not have access to source page drive', async () => {
      vi.mocked(getAllowedDriveIds).mockReturnValue(['drive-other']);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/token.*access.*source/i);
    });

    it('allows when MCP token has access to source page drive', async () => {
      vi.mocked(getAllowedDriveIds).mockReturnValue([mockSourceDriveId]);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it('allows when getAllowedDriveIds returns empty (session auth / unscoped)', async () => {
      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });
  });

  // ── Edit permission checks ──────────────────────────────────────────

  describe('edit permission checks', () => {
    it('returns 403 when user cannot edit a source page', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/permission.*move.*page/i);
    });

    it('names the refused page by the id the caller sent, never by its title', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);
      const page = mockSourcePage({ title: 'Protected Doc' });
      vi.mocked(db.query.pages.findMany).mockResolvedValue([page] as never);

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      // A caller refused the edit may not be able to view the page either.
      expect(body.error).toContain(page.id);
      expect(body.error).not.toContain('Protected Doc');
    });
  });

  // ── Circular reference validation ───────────────────────────────────

  describe('circular reference validation', () => {
    it('returns 400 when move would create circular reference', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: 'some-parent', position: 3 } as never);
      vi.mocked(validatePageMove).mockResolvedValue({ valid: false, error: 'Cannot move a page into its own descendant' });

      const response = await POST(createRequest({ ...validBody, targetParentId: 'some-parent' }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/descendant/i);
    });

    it('skips circular reference check when targetParentId is null', async () => {
      await POST(createRequest({ ...validBody, targetParentId: null }));

      expect(validatePageMove).not.toHaveBeenCalled();
    });

    it('validates each page for circular references', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ id: 'page-1' }),
        mockSourcePage({ id: 'page-2' }),
      ] as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: 'target-parent', position: 3 } as never);

      await POST(createRequest({
        pageIds: ['page-1', 'page-2'],
        targetDriveId: mockTargetDriveId,
        targetParentId: 'target-parent',
      }));

      expect(validatePageMove).toHaveBeenCalledTimes(2);
      expect(validatePageMove).toHaveBeenCalledWith('page-1', 'target-parent');
      expect(validatePageMove).toHaveBeenCalledWith('page-2', 'target-parent');
    });
  });

  // ── Successful move ─────────────────────────────────────────────────

  describe('successful move', () => {
    it('returns success with movedCount', async () => {
      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.movedCount).toBe(1);
    });

    it('runs move within a transaction', async () => {
      await POST(createRequest(validBody));

      expect(mockTransaction).toHaveBeenCalledTimes(1);
      expect(typeof mockTransaction.mock.calls[0][0]).toBe('function');
    });

    /** Which page is below which: the tree is walked before the move and again during it. */
    const below = (children: Record<string, string>) =>
      txQueryPagesFindMany.mockImplementation(async ({ where }) => Object.entries(children)
        .filter(([parentId]) => JSON.stringify(where).includes(`"${parentId}"`))
        .map(([, id]) => ({ id })));

    it('updates children driveId when moving to a different drive', async () => {
      below({ 'page-1': 'child-1' });

      expect((await POST(createRequest(validBody))).status).toBe(200);

      // tx.update called for moving parent + updating child driveId
      expect(txUpdate).toHaveBeenCalledTimes(2);
    });

    it('does not update children driveId when staying in same drive', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ driveId: mockTargetDriveId }),
      ] as never);

      await POST(createRequest(validBody));

      // tx.update called only for moving the parent
      expect(txUpdate).toHaveBeenCalledTimes(1);
      expect(txQueryPagesFindMany).not.toHaveBeenCalled();
    });

    it('recursively updates grandchildren driveId for cross-drive moves', async () => {
      below({ 'page-1': 'child-1', 'child-1': 'grandchild-1' });

      expect((await POST(createRequest(validBody))).status).toBe(200);

      // tx.update: 1 for parent move + 1 for child driveId + 1 for grandchild driveId
      expect(txUpdate).toHaveBeenCalledTimes(3);
    });

    it('positions moved pages after the last existing page', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ position: 10 } as never);

      await POST(createRequest(validBody));

      const setValues = txUpdateSet.mock.calls[0][0];
      expect(setValues.position).toBe(11);
    });

    it('starts at position 1 when no existing pages', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined as never);

      await POST(createRequest(validBody));

      const setValues = txUpdateSet.mock.calls[0][0];
      expect(setValues.position).toBe(1);
    });

    it('handles multiple pages with incrementing positions', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ id: 'page-1', driveId: mockTargetDriveId }),
        mockSourcePage({ id: 'page-2', driveId: mockTargetDriveId }),
      ] as never);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ position: 5 } as never);

      await POST(createRequest({
        pageIds: ['page-1', 'page-2'],
        targetDriveId: mockTargetDriveId,
        targetParentId: null,
      }));

      expect(txUpdateSet.mock.calls[0][0].position).toBe(6);
      expect(txUpdateSet.mock.calls[1][0].position).toBe(7);
    });
  });

  // ── Side effects ────────────────────────────────────────────────────

  describe('side effects', () => {
    it('broadcasts moved event for each affected drive', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ id: 'page-1', driveId: 'drive-a' }),
        mockSourcePage({ id: 'page-2', driveId: 'drive-b' }),
      ] as never);

      await POST(createRequest({
        pageIds: ['page-1', 'page-2'],
        targetDriveId: mockTargetDriveId,
        targetParentId: null,
      }));

      // target + source-a + source-b = 3 broadcasts
      expect(broadcastPageEvent).toHaveBeenCalledTimes(3);
    });

    it('deduplicates drive IDs for broadcast when source equals target', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ driveId: mockTargetDriveId }),
      ] as never);

      await POST(createRequest(validBody));

      // Only 1 broadcast since source == target
      expect(broadcastPageEvent).toHaveBeenCalledTimes(1);
    });

    it('logs activity for each moved page', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ id: 'page-1', title: 'Page One' }),
        mockSourcePage({ id: 'page-2', title: 'Page Two' }),
      ] as never);

      await POST(createRequest({
        pageIds: ['page-1', 'page-2'],
        targetDriveId: mockTargetDriveId,
        targetParentId: null,
      }));

      expect(logPageActivity).toHaveBeenCalledTimes(2);
    });

    it('includes MCP source in activity metadata when MCP auth', async () => {
      vi.mocked(isMCPAuthResult).mockReturnValue(true);

      await POST(createRequest(validBody));

      expect(logPageActivity).toHaveBeenCalledWith(
        mockUserId,
        'move',
        expect.objectContaining({ id: 'page-1' }),
        expect.objectContaining({
          metadata: expect.objectContaining({ source: 'mcp' }),
        }),
      );
    });

    it('does not include MCP source for session auth', async () => {
      await POST(createRequest(validBody));

      const call = vi.mocked(logPageActivity).mock.calls[0];
      const opts = call[3] as { metadata: Record<string, unknown> };
      expect(opts.metadata.source).toBeUndefined();
    });

    it('logs activity with page title as undefined when title is null', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ title: null }),
      ] as never);

      await POST(createRequest(validBody));

      expect(logPageActivity).toHaveBeenCalledWith(
        mockUserId,
        'move',
        expect.objectContaining({ title: undefined }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
          actorDisplayName: 'Test User',
          changeGroupId: 'change-group-123',
          changeGroupType: 'user',
        }),
      );
    });

  });

  // ── Drive home page invariant ───────────────────────────────────────

  describe('drive home page invariant', () => {
    it('clears the source drive homePageId when its home page moves out', async () => {
      setupSuccessScenario();
      // Source drive's home page is the page being moved cross-drive
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'page-1' });
      // After the move, the page no longer belongs to the source drive
      txQueryPagesFindFirst.mockResolvedValue(undefined);

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(200);
      expect(txQueryDrivesFindFirst).toHaveBeenCalled();
      expect(txUpdateSet).toHaveBeenCalledWith({ homePageId: null });
    });

    it('leaves homePageId untouched when the home page stays in the source drive', async () => {
      setupSuccessScenario();
      // Source drive's home page is some other page that did not move
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'page-still-here' });
      txQueryPagesFindFirst.mockResolvedValue({ id: 'page-still-here' });

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(200);
      expect(txUpdateSet).not.toHaveBeenCalledWith({ homePageId: null });
    });

    it('skips the check entirely for same-drive moves', async () => {
      setupSuccessScenario();
      // Page already lives in the target drive
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        mockSourcePage({ driveId: mockTargetDriveId }),
      ] as never);

      const response = await POST(createRequest(validBody));

      expect(response.status).toBe(200);
      expect(txQueryDrivesFindFirst).not.toHaveBeenCalled();
      expect(txUpdateSet).not.toHaveBeenCalledWith({ homePageId: null });
    });

    it('fires syncPublishedHomeRoot (fire-and-forget) for each drive whose home page moved out', async () => {
      setupSuccessScenario();
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'page-1' });
      // After move the page is no longer in the source drive
      txQueryPagesFindFirst.mockResolvedValue(undefined);

      await POST(createRequest(validBody));

      expect(syncPublishedHomeRoot).toHaveBeenCalledWith(mockSourceDriveId);
    });

    it('does not fire syncPublishedHomeRoot when homePageId was not cleared', async () => {
      setupSuccessScenario();
      // Source drive has no home page set
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: null });

      await POST(createRequest(validBody));

      expect(syncPublishedHomeRoot).not.toHaveBeenCalled();
    });
  });

  // ── Error handling ──────────────────────────────────────────────────

  describe('error handling', () => {
    it('returns 500 when transaction throws', async () => {
      mockTransaction.mockRejectedValueOnce(new Error('Database error'));

      const response = await POST(createRequest(validBody));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toMatch(/failed.*move/i);
    });
  });
});
