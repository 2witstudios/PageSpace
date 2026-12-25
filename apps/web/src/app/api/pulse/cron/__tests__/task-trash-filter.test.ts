import { describe, it, expect, beforeEach, vi } from 'vitest';

// ============================================================================
// POST /api/pulse/cron — the scheduled Pulse summary's overdue/due-today task
// lists (persisted in contextData) must exclude tasks whose page isn't in the
// user's accessible-pages set (trashed page, page in a trashed drive, drive
// membership revoked), while still including tasks on pages the user can
// reach via owner access (even with no accepted drive_members row yet) or an
// explicit page-level permission grant with no drive membership at all.
//
// The fix reuses this route's existing `accessiblePageIds(userId)` call to
// filter tasks via `inArray(taskItems.pageId, accessiblePagesList)`, rather
// than a hand-rolled driveId filter — so these tests model "is this page
// accessible" directly via the mocked `accessiblePageIds` return value.
//
// Uses the same fixture-based fake DB as ../../__tests__/route.test.ts. Since
// the cron route persists its result rather than returning it, these tests
// capture the row passed to `db.insert(pulseSummaries).values(...)` and
// assert on that.
// ============================================================================

const h = vi.hoisted(() => ({
  tableRows: new Map<unknown, Record<string, unknown>[]>(),
  accessiblePageIds: [] as string[],
  insertValuesMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/auth/cron-auth', () => ({
  validateSignedCronRequest: vi.fn(() => null),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn() } },
}));

vi.mock('@pagespace/lib/billing/automation-preferences', () => ({
  filterPulseEligible: vi.fn((ids: string[]) => ids),
}));

vi.mock('@/lib/ai/core/timestamp-utils', () => ({
  buildTimestampSystemPrompt: vi.fn(() => ''),
  getUserTimeOfDay: vi.fn(() => ({ timeOfDay: 'morning' })),
  getStartOfTodayInTimezone: vi.fn(() => new Date('2024-01-10T00:00:00.000Z')),
  normalizeTimezone: vi.fn(() => 'UTC'),
  formatDateInTimezone: vi.fn(() => 'today'),
}));

vi.mock('@/lib/ai/core/ai-providers-config', () => ({
  BACKGROUND_LIGHT_PROVIDER: 'anthropic',
  BACKGROUND_LIGHT_MODEL: 'anthropic/claude-test',
}));

vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn().mockResolvedValue({ model: {}, provider: 'anthropic', modelName: 'anthropic/claude-test' }),
  isProviderError: vi.fn(() => false),
}));

vi.mock('ai', () => ({
  generateText: vi.fn().mockResolvedValue({
    text: 'Good morning! Everything looks fine.',
    usage: { inputTokens: 10, outputTokens: 10 },
    steps: [],
  }),
}));

vi.mock('../../calendar-context', () => ({
  fetchCalendarContext: vi.fn().mockResolvedValue({
    happeningNow: [], upcomingToday: [], tomorrow: [], pendingInvites: [], allEvents: [], sourceDriveIds: [],
  }),
  pulseSourceOrgIds: vi.fn(async () => []),
}));

// The one member-drive set (org-aware).
// POL-8: the scope the digest's model may read. Default: all of it (no org restricts the model).
vi.mock('@/lib/ai/core/org-model-policy', () => ({
  scopeReadableByModel: vi.fn(async (_use: unknown, scope: { driveIds: readonly string[]; pageIds?: readonly string[] }) => ({ driveIds: [...scope.driveIds], pageIds: [...(scope.pageIds ?? [])] })),
}));
vi.mock('@pagespace/lib/permissions/member-drives', () => ({
  getMemberDriveIds: vi.fn(async () => []),
}));

vi.mock('@pagespace/lib/permissions/accessible-conversations', () => ({ accessibleConversations: vi.fn(async (_actor: unknown, scope: unknown) => scope) }));
vi.mock('@pagespace/lib/permissions/accessible-page-ids', () => ({
  accessiblePageIds: vi.fn(() => Promise.resolve(h.accessiblePageIds)),
}));

vi.mock('@pagespace/lib/content/activity-diff-utils', () => ({
  groupActivitiesForDiff: vi.fn(() => []),
}));
vi.mock('@pagespace/lib/content/version-resolver', () => ({
  resolveStackedVersionContent: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock('@pagespace/lib/content/diff-generator', () => ({
  generateDiffsWithinBudget: vi.fn(() => []),
  calculateDiffBudget: vi.fn(() => 1000),
}));
vi.mock('@pagespace/lib/services/page-content-store', () => ({
  readPageContent: vi.fn().mockResolvedValue(null),
}));

vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: vi.fn() },
  // These are pure-telemetry call sites: they hand the tracking promise to a NAMED
  // discard rather than leaving it to float, so the mocked module has to provide it.
  discardUsageOutcome: (tracking: Promise<unknown>) => {
    void Promise.resolve(tracking).then(
      () => undefined,
      () => undefined,
    );
  },
  extractOpenRouterCostDollars: vi.fn(() => 0),
  extractOpenRouterGenerationIds: vi.fn(() => []),
}));
vi.mock('@pagespace/lib/billing/credit-gate', () => ({
  canConsumeAI: vi.fn().mockResolvedValue({ allowed: true, holdId: 'hold-1' }),
}));
vi.mock('@pagespace/lib/billing/credit-consume', () => ({ releaseHold: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@pagespace/db/db', async () => {
  const { createFixtureSelect } = await import('../../__tests__/task-fixture-db');
  return {
    db: {
      select: createFixtureSelect(h.tableRows),
      insert: vi.fn(() => ({ values: h.insertValuesMock })),
    },
  };
});

vi.mock('@pagespace/db/operators', async () => {
  const { fixtureOperators } = await import('../../__tests__/task-fixture-db');
  return fixtureOperators;
});

vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id', timezone: 'timezone', name: 'name', email: 'email', subscriptionTier: 'subscriptionTier' },
}));
vi.mock('@pagespace/db/schema/sessions', () => ({
  sessions: { userId: 'userId', type: 'type', revokedAt: 'revokedAt', lastUsedAt: 'lastUsedAt' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', isTrashed: 'isTrashed', title: 'title', content: 'content' },
  drives: { id: 'id', name: 'name', drivePrompt: 'drivePrompt', isTrashed: 'isTrashed', ownerId: 'ownerId' },
  userMentions: { targetUserId: 'targetUserId', createdAt: 'createdAt', mentionedByUserId: 'mentionedByUserId', sourcePageId: 'sourcePageId' },
}));
vi.mock('@pagespace/db/schema/monitoring', () => ({
  activityLogs: {
    id: 'id', userId: 'userId', actorDisplayName: 'actorDisplayName', actorEmail: 'actorEmail',
    operation: 'operation', resourceType: 'resourceType', resourceId: 'resourceId', pageId: 'pageId',
    resourceTitle: 'resourceTitle', driveId: 'driveId', timestamp: 'timestamp', changeGroupId: 'changeGroupId',
    aiConversationId: 'aiConversationId', isAiGenerated: 'isAiGenerated', contentRef: 'contentRef', contentSnapshot: 'contentSnapshot',
  },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { driveId: 'driveId', userId: 'userId', acceptedAt: 'acceptedAt' },
  pagePermissions: { userId: 'userId', pageId: 'pageId', grantedBy: 'grantedBy', grantedAt: 'grantedAt' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskItems: {
    pageId: 'pageId', assigneeId: 'assigneeId', userId: 'userId', status: 'status',
    dueDate: 'dueDate', completedAt: 'completedAt', priority: 'priority',
  },
}));
vi.mock('@pagespace/db/schema/social', () => ({
  directMessages: { conversationId: 'conversationId', senderId: 'senderId', isRead: 'isRead', isActive: 'isActive', parentId: 'parentId' },
  dmConversations: { id: 'id', participant1Id: 'participant1Id', participant2Id: 'participant2Id' },
}));
vi.mock('@pagespace/db/schema/dashboard', () => ({
  pulseSummaries: { userId: 'userId', generatedAt: 'generatedAt', summary: 'summary', contextData: 'contextData' },
}));
vi.mock('@pagespace/db/schema/automation-preferences', () => ({
  userAutomationPreferences: { userId: 'userId', pulseEnabled: 'pulseEnabled' },
}));

import { POST } from '../route';
import { users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { taskItems } from '@pagespace/db/schema/tasks';

const USER_ID = 'user-1';
const PAGE_ID = 'page-1';

const overdueTaskRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
  assigneeId: USER_ID,
  userId: USER_ID,
  status: 'pending',
  dueDate: new Date('2024-01-05T00:00:00.000Z'),
  completedAt: null,
  priority: 'high',
  title: 'Ship the report',
  pageId: PAGE_ID,
  ...overrides,
});

function setupTables(taskRows: Record<string, unknown>[], accessiblePageIds: string[]) {
  h.tableRows.clear();
  h.accessiblePageIds = accessiblePageIds;
  h.tableRows.set(users, [{ id: USER_ID, timezone: 'UTC', name: 'Tester', email: 'tester@example.com', subscriptionTier: 'pro' }]);
  h.tableRows.set(sessions, [{ userId: USER_ID, type: 'user', revokedAt: null, lastUsedAt: new Date() }]);
  h.tableRows.set(taskItems, taskRows);
}

const makeRequest = () => new Request('https://example.com/api/pulse/cron', { method: 'POST' });

function insertedTasks() {
  expect(h.insertValuesMock).toHaveBeenCalledTimes(1);
  const row = h.insertValuesMock.mock.calls[0][0] as { contextData: { tasks: { overdue: number; overdueItems: unknown[] } } };
  return row.contextData.tasks;
}

describe('POST /api/pulse/cron — task lists scoped to accessible pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.insertValuesMock.mockClear();
  });

  it('excludes an overdue task whose page is not accessible (trashed, or drive access revoked) from the persisted summary', async () => {
    setupTables([overdueTaskRow()], [] /* PAGE_ID not accessible */);

    const response = await POST(makeRequest());
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.generated).toBe(1);

    const tasks = insertedTasks();
    expect(tasks.overdue).toBe(0);
    expect(tasks.overdueItems).toEqual([]);
  });

  it('includes a normal overdue task whose page is accessible', async () => {
    setupTables([overdueTaskRow()], [PAGE_ID]);

    const response = await POST(makeRequest());
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.generated).toBe(1);

    const tasks = insertedTasks();
    expect(tasks.overdue).toBe(1);
    expect(tasks.overdueItems).toEqual([{ title: 'Ship the report', priority: 'high' }]);
  });

  it('resolves task lists to empty when the user has no accessible pages at all', async () => {
    setupTables([overdueTaskRow()], []); // would appear if the filter were missing

    const response = await POST(makeRequest());
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.generated).toBe(1);

    const tasks = insertedTasks();
    expect(tasks.overdue).toBe(0);
    expect(tasks.overdueItems).toEqual([]);
  });

  it('includes an overdue task in a drive the user owns but has no accepted membership row for yet', async () => {
    // Owner drive_members rows are only lazily backfilled on first access
    // (updateDriveLastAccessed). accessiblePageIds grants owner access
    // independent of that row, so the page is accessible regardless.
    setupTables([overdueTaskRow()], [PAGE_ID]);

    const response = await POST(makeRequest());
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.generated).toBe(1);

    const tasks = insertedTasks();
    expect(tasks.overdue).toBe(1);
    expect(tasks.overdueItems).toEqual([{ title: 'Ship the report', priority: 'high' }]);
  });

  it('includes an overdue task on a page shared via explicit permission with no drive membership', async () => {
    // A user can be assigned a task on a page shared directly with them
    // (page_permissions.canView) without ever being a drive member.
    // accessiblePageIds includes this; a driveId-based filter could not,
    // since there is no drive membership row at all.
    setupTables([overdueTaskRow()], [PAGE_ID]);

    const response = await POST(makeRequest());
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.generated).toBe(1);

    const tasks = insertedTasks();
    expect(tasks.overdue).toBe(1);
    expect(tasks.overdueItems).toEqual([{ title: 'Ship the report', priority: 'high' }]);
  });
});
