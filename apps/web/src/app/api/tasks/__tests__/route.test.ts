/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { GET } from '../route';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// ============================================================================
// Contract Tests for /api/tasks
//
// Tests the route handler's contract for fetching tasks assigned to users.
// Mocks at the DB query level since there's no service layer abstraction.
// ============================================================================

// Mock dependencies
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      pages: { findMany: vi.fn() },
      taskLists: { findMany: vi.fn() },
      taskItems: { findMany: vi.fn() },
      taskStatusConfigs: { findMany: vi.fn() },
    },
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn().mockResolvedValue([]),
      })),
    })),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn((...args) => args),
  asc: vi.fn(),
  desc: vi.fn(),
  count: vi.fn(),
  gt: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
  lte: vi.fn(),
  inArray: vi.fn(),
  or: vi.fn(),
  isNull: vi.fn(),
  not: vi.fn(),
  sql: Object.assign(vi.fn(), { param: vi.fn((value: unknown) => value) }),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', type: 'type', isTrashed: 'isTrashed', title: 'title', parentId: 'parentId' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskItems: { assigneeId: 'assigneeId', pageId: 'pageId', status: 'status', priority: 'priority', createdAt: 'createdAt', updatedAt: 'updatedAt', description: 'description', completedAt: 'completedAt' },
  // Distinct sentinel — sharing 'pageId' with taskItems.pageId would make
  // inArray-call assertions ambiguous between the two columns.
  taskLists: { id: 'id', pageId: 'taskLists.pageId' },
  taskStatusConfigs: { taskListId: 'taskListId' },
}));

vi.mock('@/lib/task-status-config', () => ({
  DEFAULT_STATUS_CONFIG: {
    pending: { label: 'To Do', color: 'bg-slate-100 text-slate-700', group: 'todo' },
    in_progress: { label: 'In Progress', color: 'bg-amber-100 text-amber-700', group: 'in_progress' },
    blocked: { label: 'Blocked', color: 'bg-red-100 text-red-700', group: 'in_progress' },
    completed: { label: 'Done', color: 'bg-green-100 text-green-700', group: 'done' },
  } as Record<string, { label: string; color: string; group: string }>,
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
    audit: vi.fn(),
    auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  isUserDriveMember: vi.fn(),
  getDriveIdsForUser: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  checkMCPDriveScope: vi.fn(() => null),
  filterDrivesByMCPScope: vi.fn((_auth: unknown, driveIds: string[]) => driveIds),
  isScopedMCPAuth: vi.fn(() => false),
  isPrincipalDriveMember: vi.fn(async (auth: { userId: string }, driveId: string) => {
    const { isUserDriveMember } = await import('@pagespace/lib/permissions/permissions');
    return isUserDriveMember(credentialActor(auth.userId, null), driveId);
  }),
  getPrincipalDriveIds: vi.fn(async (auth: { userId: string }) => {
    const { getDriveIdsForUser } = await import('@pagespace/lib/permissions/permissions');
    return getDriveIdsForUser(credentialActor(auth.userId, null));
  }),
  getPrincipalBatchPagePermissions: vi.fn(async (_auth: unknown, pageIds: string[]) =>
    new Map(pageIds.map((id) => [id, { canView: true, canEdit: true, canShare: true, canDelete: true }]))),
}));

import { db } from '@pagespace/db/db';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isUserDriveMember, getDriveIdsForUser } from '@pagespace/lib/permissions/permissions';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { inArray, isNull, or, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

// ============================================================================
// Test Helpers
// ============================================================================

const mockWebAuth = (userId: string, tokenVersion = 0): SessionAuthResult => ({
  userId,
  tokenVersion,
  tokenType: 'session',
  sessionId: 'test-session-id',
  adminRoleVersion: 0,
  role: 'user',
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const createPageFixture = (overrides: Partial<{
  id: string;
  driveId: string;
  title: string;
  excludeFromSearch: boolean;
}> = {}) => ({
  id: overrides.id ?? 'page_1',
  driveId: overrides.driveId ?? 'drive_1',
  title: overrides.title ?? 'Test Page',
  type: 'TASK_LIST' as const,
  content: '',
  isPaginated: false,
  position: 0,
  isTrashed: false,
  trashedAt: null,
  aiProvider: null,
  aiModel: null,
  systemPrompt: null,
  enabledTools: null,
  includeDrivePrompt: false,
  agentDefinition: null,
  visibleToGlobalAssistant: true,
  includePageTree: false,
  pageTreeScope: 'children' as const,
  toolExposureMode: 'upfront' as const,
  userScopedAccess: false,
  dreamEnabled: false,
  sandboxEnabled: false,
  defaultEnvId: null,
  siteMode: false,
  description: null,
  fileSize: null,
  mimeType: null,
  originalFileName: null,
  filePath: null,
  fileMetadata: null,
  processingStatus: 'pending',
  processingError: null,
  processedAt: null,
  extractionMethod: null,
  extractionMetadata: null,
  contentHash: null,
  contentMode: 'html' as const,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
  revision: 0,
  contentRevision: 0,
  stateHash: null,
  parentId: null,
  originalParentId: null,
  excludeFromSearch: overrides.excludeFromSearch ?? false,
  isPrivate: false,
  createdBy: null,
  enabledSkills: null,
  pinnedSkills: [],
  orbColor: null,
});

const createTaskListFixture = (overrides: Partial<{
  id: string;
  pageId: string;
  title: string;
}> = {}) => ({
  id: overrides.id ?? 'tasklist_1',
  pageId: overrides.pageId ?? 'page_tasklist',
  title: overrides.title ?? 'My Tasks',
  userId: 'user_123',
  conversationId: null,
  description: null,
  status: 'pending' as const,
  metadata: null,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
});

const createTaskFixture = (overrides: Partial<{
  id: string;
  userId: string;
  assigneeId: string;
  pageId: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
  priority: 'low' | 'medium' | 'high';
  position: number;
  updatedAt: Date;
  assignee: object | null;
  page: object | null;
}> = {}) => ({
  id: overrides.id ?? 'task_1',
  userId: overrides.userId ?? 'user_creator',
  assigneeId: overrides.assigneeId ?? 'user_123',
  assigneeAgentId: null,
  pageId: overrides.pageId ?? 'page_task',
  description: null,
  status: overrides.status ?? ('pending' as const),
  priority: overrides.priority ?? ('medium' as const),
  position: overrides.position ?? 0,
  startDate: null,
  dueDate: null,
  completedAt: null,
  createdAt: new Date('2024-01-01'),
  updatedAt: overrides.updatedAt ?? new Date('2024-01-02'),
  metadata: null,
  assignee: overrides.assignee ?? { id: 'user_123', name: 'Test User', image: null },
  assigneeAgent: null,
  user: { id: 'user_creator', name: 'Creator', image: null },
  page: overrides.page ?? { id: 'page_task', title: overrides.title ?? 'Test Task', isTrashed: false, parentId: 'page_tasklist' },
});

// Route db.select shapes, distinguished by their selection keys:
// { parentId, total, completed } → sub-task counts (grouped by parent page)
// { total }                   → pagination count
// { ..., color, ... }         → full status configs for represented lists
// { listPageId, slug, group } → custom status configs for the statusGroup filter
// { id, parentId }            → child task pages (statusGroup filter)
// { id, driveId, title }      → represented task-list pages (enrichment)
interface SelectFixtures {
  listPages?: unknown[];
  fullConfigs?: unknown[];
  slimConfigs?: unknown[];
  childPages?: unknown[];
  countRows?: unknown[];
  subTaskRows?: unknown[];
}

const mockDbSelect = (fixtures: SelectFixtures) => {
  vi.mocked(db.select).mockImplementation(((selection?: Record<string, unknown>) => {
    const rows =
      selection && 'completedAt' in selection ? (fixtures.subTaskRows ?? []) :
      selection && 'total' in selection ? (fixtures.countRows ?? []) :
      selection && 'color' in selection ? (fixtures.fullConfigs ?? []) :
      selection && 'slug' in selection ? (fixtures.slimConfigs ?? []) :
      selection && 'parentId' in selection ? (fixtures.childPages ?? []) :
      selection && 'driveId' in selection ? (fixtures.listPages ?? []) :
      [];
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    // where() is awaited directly by most queries; the sub-task count query
    // chains .groupBy() after it, so the result is a thenable carrying groupBy.
    chain.where = vi.fn(() => {
      const whereResult = Promise.resolve(rows) as Promise<unknown[]> & { groupBy?: unknown };
      whereResult.groupBy = vi.fn().mockResolvedValue(rows);
      return whereResult;
    });
    return chain;
  }) as any);
};

// ============================================================================
// GET /api/tasks - Contract Tests
// ============================================================================

describe('GET /api/tasks', () => {
  const mockUserId = 'user_123';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(getDriveIdsForUser).mockResolvedValue(['drive_1']);
    vi.mocked(isUserDriveMember).mockResolvedValue(true);

    // Default: every select shape resolves empty
    mockDbSelect({});

    // Default: no task list pages, no status configs
    vi.mocked(db.query.pages.findMany).mockResolvedValue([]);
    vi.mocked(db.query.taskLists.findMany).mockResolvedValue([]);
    vi.mocked(db.query.taskItems.findMany).mockResolvedValue([]);
    vi.mocked(db.query.taskStatusConfigs.findMany).mockResolvedValue([]);
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error).toBe('Unauthorized');
    });

    it('should call authenticateRequestWithOptions with correct auth options', async () => {
      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(authenticateRequestWithOptions).toHaveBeenCalledWith(
        request,
        { allow: ['session', 'mcp'], requireCSRF: false }
      );
    });
  });

  describe('authorization', () => {
    it('should return 403 for inaccessible drive in drive context', async () => {
      vi.mocked(isUserDriveMember).mockResolvedValue(false);

      const request = new Request('https://example.com/api/tasks?context=drive&driveId=drive_unauthorized');
      const response = await GET(request);

      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error).toBe('Unauthorized - you do not have access to this drive');
    });

    it('should return 403 when driveId filter is not in accessible drives (user context)', async () => {
      vi.mocked(getDriveIdsForUser).mockResolvedValue(['drive_1', 'drive_2']);

      const request = new Request('https://example.com/api/tasks?context=user&driveId=drive_unauthorized');
      const response = await GET(request);

      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error).toBe('Unauthorized - you do not have access to this drive');
    });

    it('should return tasks only from user-accessible drives', async () => {
      vi.mocked(getDriveIdsForUser).mockResolvedValue(['drive_1', 'drive_2']);
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Task List' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1' }),
      ]);

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(getDriveIdsForUser).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }));
    });
  });

  describe('validation', () => {
    it('should return 400 when driveId is missing for drive context', async () => {
      const request = new Request('https://example.com/api/tasks?context=drive');
      const response = await GET(request);

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe('driveId is required for drive context');
    });

    it('should accept valid status values', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&status=in_progress');
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it('should accept valid priority values', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&priority=high');
      const response = await GET(request);

      expect(response.status).toBe(200);
    });
  });

  describe('response contract', () => {
    it('should return empty array when user has no tasks', async () => {
      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.tasks).toEqual([]);
      expect(body.pagination).toMatchObject({
        total: 0,
        limit: 50,
        offset: 0,
        hasMore: false,
      });
    });

    it('should return tasks with enriched drive info', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1' }),
      ]);
      mockDbSelect({
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }],
      });

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.tasks).toHaveLength(1);
      expect(body.tasks[0]).toMatchObject({
        id: 'task_1',
        driveId: 'drive_1',
        taskListPageId: 'page_tasklist',
        taskListPageTitle: 'My Task List',
        statusGroup: 'todo',
        statusLabel: 'To Do',
        statusColor: 'bg-slate-100 text-slate-700',
      });
    });

    it('selects accountType on every user relation and returns it, so an agent assignee can be marked', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1', assignee: { id: 'agent_1', name: 'Helper', image: null, accountType: 'agent' } }),
      ]);
      mockDbSelect({
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }],
      });

      const response = await GET(new Request('https://example.com/api/tasks?context=user'));
      const body = await response.json();

      const query = vi.mocked(db.query.taskItems.findMany).mock.calls[0][0] as unknown as {
        with: {
          assignee: { columns: Record<string, boolean> };
          user: { columns: Record<string, boolean> };
          assignees: { with: { user: { columns: Record<string, boolean> } } };
        };
      };
      expect(query.with.assignee.columns.accountType).toBe(true);
      expect(query.with.user.columns.accountType).toBe(true);
      expect(query.with.assignees.with.user.columns.accountType).toBe(true);
      expect(body.tasks[0].assignee).toMatchObject({ name: 'Helper', accountType: 'agent' });
    });
  });

  describe('sub-task counts', () => {
    it('enriches each task with direct sub-task totals from one query', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1', pageId: 'page_task_1' }),
        createTaskFixture({ id: 'task_2', pageId: 'page_task_2' }),
      ]);
      mockDbSelect({
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }],
        subTaskRows: [new Date(), null, null].map((completedAt, i) => ({ pageId: `sub_${i}`, parentId: 'page_task_1', completedAt })),
      });

      const response = await GET(new Request('https://example.com/api/tasks?context=user'));
      const body = await response.json();

      expect(response.status).toBe(200);
      const byId = Object.fromEntries(body.tasks.map((t: { id: string }) => [t.id, t]));
      expect(byId.task_1).toMatchObject({ subTaskCount: 3, subTaskCompletedCount: 1 });
      expect(byId.task_2).toMatchObject({ subTaskCount: 0, subTaskCompletedCount: 0 });

      // Batched: exactly one sub-task select, scoped to this page's task pages.
      const subTaskSelects = vi.mocked(db.select).mock.calls.filter(
        ([selection]) => !!selection && 'completedAt' in (selection as Record<string, unknown>),
      );
      expect(subTaskSelects).toHaveLength(1);
      expect(inArray).toHaveBeenCalledWith(pages.parentId, ['page_task_1', 'page_task_2']);
    });

    it('skips the sub-task query when the page of results is empty', async () => {
      const response = await GET(new Request('https://example.com/api/tasks?context=user'));
      expect(response.status).toBe(200);
      const subTaskSelects = vi.mocked(db.select).mock.calls.filter(
        ([selection]) => !!selection && 'completedAt' in (selection as Record<string, unknown>),
      );
      expect(subTaskSelects).toHaveLength(0);
    });

    it('serializes wipLimit on statusConfigsByTaskList entries', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([createTaskFixture({ id: 'task_1' })]);
      mockDbSelect({
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }],
        fullConfigs: [{
          listPageId: 'page_tasklist', id: 'cfg_1', taskListId: 'tasklist_1', name: 'Doing',
          slug: 'pending', color: 'c', group: 'in_progress', position: 0, wipLimit: 4,
        }],
      });

      const body = await (await GET(new Request('https://example.com/api/tasks?context=user'))).json();
      expect(body.statusConfigsByTaskList.page_tasklist[0]).toMatchObject({ slug: 'pending', wipLimit: 4 });
    });
  });

  describe('pagination', () => {
    it('should respect limit and offset parameters', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);

      const request = new Request('https://example.com/api/tasks?context=user&limit=10&offset=5');
      await GET(request);

      expect(db.query.taskItems.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 10,
          offset: 5,
        })
      );
    });

    it('should return hasMore=true when more tasks exist', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1' }),
      ]);

      // Count query reports more rows than the returned page of tasks.
      mockDbSelect({
        countRows: [{ total: 10 }],
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }],
      });

      const request = new Request('https://example.com/api/tasks?context=user&limit=1');
      const response = await GET(request);
      const body = await response.json();

      expect(body.pagination.hasMore).toBe(true);
    });
  });

  describe('completion default (parity with internal get_assigned_tasks)', () => {
    beforeEach(() => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);
    });

    it('excludes completed tasks by default when no status/statusGroup filter is given', async () => {
      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(isNull).toHaveBeenCalledWith(taskItems.completedAt);
    });

    it('does not exclude completed tasks when includeCompleted=true', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&includeCompleted=true');
      await GET(request);

      const completedAtCalls = vi.mocked(isNull).mock.calls.filter(([col]) => col === taskItems.completedAt);
      expect(completedAtCalls).toHaveLength(0);
    });

    it('does not add the completedAt exclusion when an explicit status filter is given', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&status=completed');
      await GET(request);

      const completedAtCalls = vi.mocked(isNull).mock.calls.filter(([col]) => col === taskItems.completedAt);
      expect(completedAtCalls).toHaveLength(0);
    });

    it('does not add the completedAt exclusion when statusGroup is explicitly provided', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);

      const request = new Request('https://example.com/api/tasks?context=user&statusGroup=completed');
      await GET(request);

      const completedAtCalls = vi.mocked(isNull).mock.calls.filter(([col]) => col === taskItems.completedAt);
      expect(completedAtCalls).toHaveLength(0);
    });
  });

  describe('filters', () => {
    beforeEach(() => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);
    });

    it('should filter by status', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&status=completed');
      await GET(request);

      // Verify the query was called (exact filter verification would require deeper mocking)
      expect(db.query.taskItems.findMany).toHaveBeenCalledTimes(1);
    });

    it('should filter by priority', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&priority=high');
      await GET(request);

      expect(db.query.taskItems.findMany).toHaveBeenCalledTimes(1);
    });

    it('should combine multiple filters', async () => {
      const request = new Request('https://example.com/api/tasks?context=user&status=pending&priority=high');
      await GET(request);

      expect(db.query.taskItems.findMany).toHaveBeenCalledTimes(1);
    });

    it('escapes LIKE metacharacters in the search term before building the ILIKE subquery pattern (regression: over-matching fix)', async () => {
      // A task titled "100% done" contains a literal '%' — if it reaches the
      // ILIKE subquery unescaped, Postgres reads it as a wildcard instead of a
      // literal character.
      const request = new Request(`https://example.com/api/tasks?context=user&search=${encodeURIComponent('100% done')}`);
      await GET(request);

      const [, , searchPattern] = vi.mocked(sql).mock.calls.find(([text]) => text.join('').includes('ILIKE')) as unknown as [unknown, unknown, string];
      expect(searchPattern).toBe('%100\\% done%');
    });
  });

  describe('statusGroup filter construction (OOM hardening)', () => {
    const materializedPageIdCalls = () =>
      vi.mocked(inArray).mock.calls.filter(
        ([col, values]) => col === taskItems.pageId && Array.isArray(values)
      );
    const statusInArrayCalls = () =>
      vi.mocked(inArray).mock.calls.filter(([col]) => col === taskItems.status);
    const parentIdInArrayCalls = () =>
      vi.mocked(inArray).mock.calls.filter(
        ([col, values]) => col === pages.parentId && Array.isArray(values)
      );

    it('collapses default-config task lists into one condition with a per-set membership subquery', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_a', driveId: 'drive_1', title: 'List A' }),
        createPageFixture({ id: 'page_b', driveId: 'drive_1', title: 'List B' }),
      ]);

      const request = new Request('https://example.com/api/tasks?context=user&statusGroup=active');
      const response = await GET(request);

      expect(response.status).toBe(200);
      // One merged group — NOT one condition per task list.
      expect(or).toHaveBeenCalledTimes(1);
      expect(vi.mocked(or).mock.calls[0]).toHaveLength(1);
      expect(statusInArrayCalls()).toHaveLength(1);
      expect(statusInArrayCalls()[0][1]).toEqual(['blocked', 'in_progress', 'pending']);
      // Membership stays in SQL: the subquery scopes parentId to the group's
      // LIST ids; child task-page ids are never expanded into bind parameters.
      expect(parentIdInArrayCalls().map(([, values]) => values)).toEqual([
        ['page_a', 'page_b'], // validTaskPageSubquery (all accessible lists)
        ['page_a', 'page_b'], // the single slug group's membership subquery
      ]);
      expect(materializedPageIdCalls()).toHaveLength(0);
    });

    it('emits one condition per DISTINCT slug set for mixed custom/default configs', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_a', driveId: 'drive_1', title: 'List A' }),
        createPageFixture({ id: 'page_b', driveId: 'drive_1', title: 'List B' }),
        createPageFixture({ id: 'page_c', driveId: 'drive_1', title: 'List C' }),
      ]);
      mockDbSelect({
        slimConfigs: [
          { listPageId: 'page_a', slug: 'open', group: 'todo' },
          { listPageId: 'page_b', slug: 'open', group: 'todo' },
        ],
      });

      const request = new Request('https://example.com/api/tasks?context=user&statusGroup=active');
      const response = await GET(request);

      expect(response.status).toBe(200);
      // Two distinct slug sets: {open} (lists a+b) and the defaults (list c).
      expect(or).toHaveBeenCalledTimes(1);
      expect(vi.mocked(or).mock.calls[0]).toHaveLength(2);
      expect(statusInArrayCalls().map(([, values]) => values)).toEqual([
        ['open'],
        ['blocked', 'in_progress', 'pending'],
      ]);
      expect(parentIdInArrayCalls().map(([, values]) => values)).toEqual([
        ['page_a', 'page_b', 'page_c'], // validTaskPageSubquery (all accessible lists)
        ['page_a', 'page_b'],           // {open} group's membership subquery
        ['page_c'],                     // default group's membership subquery
      ]);
      expect(materializedPageIdCalls()).toHaveLength(0);
    });

    it('never materializes child task-page ids app-side', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_a', driveId: 'drive_1', title: 'List A' }),
        createPageFixture({ id: 'page_b', driveId: 'drive_1', title: 'List B' }),
      ]);

      // Capture any select that would fetch child rows ({ id, parentId }) —
      // expanding those into IN parameters scales with task count and can
      // exceed Postgres's 65,535 bind-parameter cap.
      const childSelections: Array<Record<string, unknown> | undefined> = [];
      vi.mocked(db.select).mockImplementation(((selection?: Record<string, unknown>) => {
        if (selection && 'parentId' in selection) childSelections.push(selection);
        const chain: Record<string, unknown> = {};
        chain.from = vi.fn(() => chain);
        chain.innerJoin = vi.fn(() => chain);
        chain.where = vi.fn().mockResolvedValue([]);
        return chain;
      }) as any);

      const request = new Request('https://example.com/api/tasks?context=user&statusGroup=active');
      await GET(request);

      expect(childSelections).toHaveLength(0);
      expect(materializedPageIdCalls()).toHaveLength(0);
    });

    it('short-circuits to an empty result when no task list yields slugs for the group', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_a', driveId: 'drive_1', title: 'List A' }),
      ]);
      // Custom config has only done-group statuses — nothing matches 'active'.
      mockDbSelect({
        slimConfigs: [{ listPageId: 'page_a', slug: 'shipped', group: 'done' }],
      });

      const request = new Request('https://example.com/api/tasks?context=user&statusGroup=active');
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.tasks).toEqual([]);
      expect(body.pagination).toMatchObject({ total: 0, hasMore: false });
      expect(db.query.taskItems.findMany).not.toHaveBeenCalled();
    });
  });

  describe('trashed page filtering', () => {
    it('should exclude tasks from trashed pages via subquery filter', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tasklist_1', pageId: 'page_tasklist' }),
      ]);

      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      // The query should be called (isTrashed=false filter is baked into the validTaskPageSubquery)
      expect(db.query.taskItems.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('bounded task-list expansion (OOM hardening)', () => {
    it('fetches task-list pages in bounded chunks, never one unbounded findMany', async () => {
      let call = 0;
      vi.mocked(db.query.pages.findMany).mockImplementation((async (opts?: { limit?: number }) => {
        call++;
        const limit = opts?.limit;
        if (!limit) return []; // an unbounded call gets nothing — the assertions below flag it
        if (call === 1) {
          return Array.from({ length: limit }, (_, i) => ({ id: `list_${String(i).padStart(5, '0')}` }));
        }
        return [{ id: 'list_final' }];
      }) as any);

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);

      expect(response.status).toBe(200);
      const findManyCalls = vi.mocked(db.query.pages.findMany).mock.calls;
      expect(findManyCalls.length).toBeGreaterThanOrEqual(2);
      for (const [opts] of findManyCalls) {
        expect((opts as { limit?: number } | undefined)?.limit).toBeGreaterThan(0);
      }
      // All chunks' ids reach the task-membership filter (parentId IN <ids>).
      const chunkLimit = (findManyCalls[0][0] as { limit: number }).limit;
      const membershipCall = vi.mocked(inArray).mock.calls.find(
        ([col, values]) => col === pages.parentId && Array.isArray(values) && values.length === chunkLimit + 1
      );
      expect(membershipCall).toBeDefined();
    });

    it('loads status configs via a join for only the task lists represented in the response', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }),
      ]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([
        createTaskFixture({ id: 'task_1', status: 'open' as never }),
      ]);
      mockDbSelect({
        listPages: [{ id: 'page_tasklist', driveId: 'drive_1', title: 'My Task List' }],
        fullConfigs: [{
          listPageId: 'page_tasklist', id: 'cfg_1', taskListId: 'tl_1',
          name: 'Open', slug: 'open', color: 'c', group: 'todo', position: 0,
        }],
      });

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.tasks[0]).toMatchObject({
        id: 'task_1',
        driveId: 'drive_1',
        taskListPageId: 'page_tasklist',
        statusGroup: 'todo',
        statusLabel: 'Open',
      });
      expect(body.statusConfigsByTaskList).toEqual({
        page_tasklist: [{
          id: 'cfg_1', taskListId: 'tl_1', name: 'Open',
          slug: 'open', color: 'c', group: 'todo', position: 0,
        }],
      });
      // The old unbounded lookups are gone entirely.
      expect(db.query.taskLists.findMany).not.toHaveBeenCalled();
      expect(db.query.taskStatusConfigs.findMany).not.toHaveBeenCalled();
    });
  });

  describe('security audit', () => {
    it('should log audit event on successful task fetch', async () => {
      vi.mocked(getDriveIdsForUser).mockResolvedValue(['drive_1']);
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        createPageFixture({ id: 'page_tasklist', driveId: 'drive_1', title: 'Tasks' }),
      ]);
      vi.mocked(db.query.taskLists.findMany).mockResolvedValue([
        createTaskListFixture({ id: 'tl_1', pageId: 'page_tasklist' }),
      ]);
      vi.mocked(db.query.taskStatusConfigs.findMany).mockResolvedValue([]);
      vi.mocked(db.query.taskItems.findMany).mockResolvedValue([]);

      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(auditRequest).toHaveBeenCalledWith(
        request,
        { eventType: 'data.read', userId: 'user_123', resourceType: 'tasks', resourceId: 'user_123', details: { context: 'user' } }
      );
    });

    it('should not log audit event when query throws', async () => {
      vi.mocked(getDriveIdsForUser).mockRejectedValue(new Error('DB error'));

      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(auditRequest).not.toHaveBeenCalled();
    });

    it('should not log audit event when auth fails', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError());
      vi.mocked(isAuthError).mockReturnValue(true);

      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(auditRequest).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should return 500 when database query fails', async () => {
      // Make getDriveIdsForUser throw to trigger error path
      vi.mocked(getDriveIdsForUser).mockRejectedValue(new Error('Database connection lost'));

      const request = new Request('https://example.com/api/tasks?context=user');
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to fetch tasks');
    });

    it('should log error when query fails', async () => {
      const error = new Error('Query failed');
      vi.mocked(getDriveIdsForUser).mockRejectedValue(error);

      const request = new Request('https://example.com/api/tasks?context=user');
      await GET(request);

      expect(loggers.api.error).toHaveBeenCalledWith('Error fetching tasks:', error);
    });
  });
});
