/**
 * Contract tests for rollback-service.ts
 *
 * Tests the rollback service's observable contracts:
 * - previewRollback: activity lookup -> preview result
 * - executeRollback: activity + user -> database mutation + audit log
 * - getPageVersionHistory: filters -> filtered activities
 * - getUserRetentionDays: user tier -> retention days
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getActivityById,
  previewRollback,
  executeRollback,
  getPageVersionHistory,
  getDriveVersionHistory,
  getUserRetentionDays,
  type ActivityLogForRollback,
} from '../rollback-service';

// @scaffold — ORM chain mock: rollback-service has no repository seam yet.
// Replace with a rollback-repository seam when one is introduced.
vi.mock('@pagespace/db/db', () => {
  const mockDb = {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  };

  // Chain mock for select().from().where().limit()
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    offset: vi.fn().mockResolvedValue([]),
  };
  mockDb.select.mockReturnValue(selectChain);

  // Chain mock for update().set().where()
  const updateChain = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([{ id: 'page_123' }]),
  };
  mockDb.update.mockReturnValue(updateChain);

  // Chain mock for insert().values()
  const insertChain = {
    values: vi.fn().mockResolvedValue(undefined),
  };
  mockDb.insert.mockReturnValue(insertChain);

  // Chain mock for delete().where()
  const deleteChain = {
    where: vi.fn().mockResolvedValue(undefined),
  };
  mockDb.delete.mockReturnValue(deleteChain);
  return {
    db: mockDb,
  };
});
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((a, b) => ({ field: a, value: b })),
  and: vi.fn((...args) => args),
  desc: vi.fn((a) => ({ field: a, direction: 'desc' })),
  gte: vi.fn((a, b) => ({ field: a, op: 'gte', value: b })),
  lte: vi.fn((a, b) => ({ field: a, op: 'lte', value: b })),
  count: vi.fn(() => 'count'),
  isNotNull: vi.fn((a) => ({ field: a, op: 'isNotNull' })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id', subscriptionTier: 'subscriptionTier' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
  drives: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/monitoring', () => ({
  activityLogs: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { id: 'id' },
  driveRoles: { id: 'id' },
  pagePermissions: { id: 'id' },
}));

// Mock permission checks
// POL-2: a re-entering grant or member asks the org's guests policy (proven against real Postgres in
// guest-policy-reentry.integration.test.ts); these tests are about drives with no org, which it admits.
vi.mock('@pagespace/lib/permissions/guest-holds', () => ({ admitReentry: vi.fn(async () => ({ outcome: 'admit' })) }));
// [D-OW-33] the lapse guard (proven against real Postgres in org-lapse-loosening.integration.test.ts): these drives
// have no org, so it runs the write with the handle it is given.
vi.mock('@pagespace/lib/permissions/org-lapse-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/org-lapse-guard')>()),
  guardDriveAccess: vi.fn(async (handle: unknown, _driveId: string, _scope: unknown, write: (tx: unknown) => Promise<unknown>) => write(handle)),
}));

vi.mock('@pagespace/lib/permissions/rollback-permissions', () => ({
    canUserRollback: vi.fn(),
    isActivityEligibleForRollback: vi.fn(() => true),
    isRollbackableOperation: vi.fn(),
}));

// Taking the person's access rows FOR UPDATE is proven against real Postgres in rollback-access.integration.test.ts.
// The direct routes' rules are proven there too; nothing blocks these writes.
vi.mock('../rollback/direct-rules', () => ({ findBlockedWrite: vi.fn(async () => null) }));
vi.mock('@pagespace/lib/permissions/lock-actor-access', () => ({ lockActorAccess: vi.fn(async () => undefined) }));

// Mock activity logger
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
    logRollbackActivity: vi.fn(),
    getActorInfo: vi.fn().mockResolvedValue({
    actorEmail: 'test@example.com',
    actorDisplayName: 'Test User',
  }),
}));
vi.mock('@pagespace/lib/monitoring/change-group', () => ({
    createChangeGroupId: vi.fn(() => 'change-group-1'),
    inferChangeGroupType: vi.fn(() => 'user'),
}));

// Mock loggers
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
vi.mock('@pagespace/lib/services/page-content-store', () => ({
    readPageContent: vi.fn(),
}));
vi.mock('@pagespace/lib/services/page-version-service', () => ({
    computePageStateHash: vi.fn(() => 'state-hash'),
    createPageVersion: vi.fn().mockResolvedValue({
    id: 'version-123',
    contentRef: 'content-ref',
    contentSize: 42,
  }),
}));
vi.mock('@pagespace/lib/utils/hash-utils', () => ({
    hashWithPrefix: vi.fn(() => 'content-ref'),
}));

vi.mock('@pagespace/lib/notifications/notifications', () => ({
  createMentionNotification: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/services/api/page-mention-service', () => ({
  syncMentions: vi.fn().mockResolvedValue(undefined),
}));

import { db } from '@pagespace/db/db';
import { canUserRollback, isRollbackableOperation } from '@pagespace/lib/permissions/rollback-permissions';
import { createMentionNotification } from '@pagespace/lib/notifications/notifications';
import { syncMentions } from '@/services/api/page-mention-service';
import { logRollbackActivity } from '@pagespace/lib/monitoring/activity-logger';
import { ORG_LAPSED_MESSAGE } from '@pagespace/lib/organizations/status-core';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

/** Matches the mock shape defined in vi.mock('@pagespace/db/db') above */
type MockFn = ReturnType<typeof vi.fn>;
interface MockDb {
  select: MockFn;
  update: MockFn;
  insert: MockFn;
  delete: MockFn;
  transaction: MockFn;
}

const mockDb = vi.mocked(db) as unknown as MockDb;
const mockCanUserRollback = vi.mocked(canUserRollback);
const mockIsRollbackableOperation = vi.mocked(isRollbackableOperation);

// Test fixtures
const mockUserId = 'user_123';
const mockActivityId = 'activity_123';
const mockPageId = 'page_123';
const mockDriveId = 'drive_123';

const createMockActivity = (overrides: Partial<ActivityLogForRollback> = {}): ActivityLogForRollback => ({
  id: mockActivityId,
  timestamp: new Date('2024-01-15T10:00:00Z'),
  userId: mockUserId,
  actorEmail: 'test@example.com',
  actorDisplayName: 'Test User',
  operation: 'update',
  resourceType: 'page',
  resourceId: mockPageId,
  resourceTitle: 'Test Page',
  driveId: mockDriveId,
  pageId: mockPageId,
  isAiGenerated: false,
  aiProvider: null,
  aiModel: null,
  contentSnapshot: null,
  contentRef: null,
  contentFormat: null,
  contentSize: null,
  updatedFields: ['title', 'content'],
  previousValues: { title: 'Old Title', content: '<p>Old content</p>' },
  newValues: { title: 'New Title', content: '<p>New content</p>' },
  metadata: null,
  streamId: null,
  streamSeq: null,
  changeGroupId: null,
  changeGroupType: null,
  stateHashBefore: null,
  stateHashAfter: null,
  rollbackFromActivityId: null,
  rollbackSourceOperation: null,
  rollbackSourceTimestamp: null,
  rollbackSourceTitle: null,
  ...overrides,
});

describe('rollback-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUserRollback.mockResolvedValue({ canRollback: true });
    // Grant and member rollbacks run in a transaction of their own when the caller passes none.
    mockDb.transaction.mockImplementation(async (fn: (tx: typeof mockDb) => Promise<unknown>) => fn(mockDb));
  });

  // ============================================
  // getActivityById
  // ============================================

  describe('getActivityById', () => {
    it('returns null when activity not found', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const result = await getActivityById('nonexistent');

      expect(result).toBeNull();
    });

    it('returns formatted activity when found', async () => {
      const mockRawActivity = {
        id: mockActivityId,
        timestamp: new Date('2024-01-15T10:00:00Z'),
        userId: mockUserId,
        actorEmail: 'test@example.com',
        actorDisplayName: 'Test User',
        operation: 'update',
        resourceType: 'page',
        resourceId: mockPageId,
        resourceTitle: 'Test Page',
        driveId: mockDriveId,
        pageId: mockPageId,
        isAiGenerated: false,
        aiProvider: null,
        aiModel: null,
        contentSnapshot: '<p>Old content</p>',
        contentRef: null,
        contentFormat: null,
        contentSize: null,
        updatedFields: ['content'],
        previousValues: { content: '<p>Old</p>' },
        newValues: { content: '<p>New</p>' },
        metadata: null,
        streamId: null,
        streamSeq: null,
        changeGroupId: null,
        changeGroupType: null,
        stateHashBefore: null,
        stateHashAfter: null,
      };

      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockRawActivity]),
          }),
        }),
      });

      const result = await getActivityById(mockActivityId);

      expect(result).not.toBeNull();
      expect(result!.id).toBe(mockActivityId);
      expect(result!.operation).toBe('update');
      expect(result!.previousValues).toEqual({ content: '<p>Old</p>' });
    });
  });

  // ============================================
  // previewRollback
  // ============================================

  describe('previewRollback', () => {
    it('returns canExecute=false when activity not found', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const result = await previewRollback('nonexistent', credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.reason).toBe('Activity not found');
      expect(result.targetValues).toBeNull();
    });

    it('returns canExecute=false for non-rollbackable operations', async () => {
      const mockActivity = createMockActivity({ operation: 'create' });
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockActivity]),
          }),
        }),
      });
      mockIsRollbackableOperation.mockReturnValue(false);

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.reason).toContain("Cannot rollback 'create'");
    });

    it('returns canExecute=false when no previous values available', async () => {
      const mockActivity = createMockActivity({
        previousValues: null,
        contentSnapshot: null,
      });
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockActivity]),
          }),
        }),
      });
      mockIsRollbackableOperation.mockReturnValue(true);

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.reason).toBe('No values to restore');
    });

    it('returns canExecute=false when user lacks permission', async () => {
      const mockActivity = createMockActivity();
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockActivity]),
          }),
        }),
      });
      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({
        canRollback: false,
        reason: 'You need edit permission',
      });

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.reason).toBe('Activity not found');
      expect(result).toMatchObject({ targetValues: null, currentValues: null, changes: [], affectedResources: [] });
    });

    it('returns canExecute=true with preview data when eligible', async () => {
      const mockActivity = createMockActivity();
      // Current page state must match activity.newValues to avoid conflict detection
      const mockCurrentPage = {
        title: 'New Title',  // Matches activity.newValues.title
        content: '<p>New content</p>',  // Matches activity.newValues.content
        parentId: null,
        position: 0,
      };

      // First call: get activity
      // Second call: get current page state
      let callCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockImplementation(() => ({
            limit: vi.fn().mockImplementation(() => {
              callCount++;
              if (callCount === 1) return Promise.resolve([mockActivity]);
              return Promise.resolve([mockCurrentPage]);
            }),
          })),
        })),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(true);
      expect(result.targetValues).toEqual(mockActivity.previousValues);
    });

    it('returns hasConflict=true when resource has been modified since activity', async () => {
      const mockActivity = createMockActivity({
        newValues: { title: 'Original New Title' },
      });
      const mockCurrentPage = {
        title: 'Modified Title', // Different from activity's newValues
        content: '<p>New content</p>',
        parentId: null,
        position: 0,
      };

      let callCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              callCount++;
              if (callCount === 1) return Promise.resolve([mockActivity]);
              return Promise.resolve([mockCurrentPage]);
            }),
          }),
        }),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      // Without force=true, conflict detection blocks rollback
      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.hasConflict).toBe(true);
      expect(result.requiresForce).toBe(true);
      expect(result.reason).toContain('Resource has been modified since this change');
    });

    it('includes warning when force=true and resource has been modified', async () => {
      const mockActivity = createMockActivity({
        newValues: { title: 'Original New Title' },
      });
      const mockCurrentPage = {
        title: 'Modified Title', // Different from activity's newValues
        content: '<p>New content</p>',
        parentId: null,
        position: 0,
      };

      let callCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              callCount++;
              if (callCount === 1) return Promise.resolve([mockActivity]);
              return Promise.resolve([mockCurrentPage]);
            }),
          }),
        }),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      // With force=true, rollback proceeds with warning
      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page', { force: true });

      expect(result.canExecute).toBe(true);
      expect(result.hasConflict).toBe(true);
      expect(result.warnings).toContain(
        'This resource has been modified since this change. Recent changes will be overwritten.'
      );
    });

    it('returns canExecute=false when page no longer exists', async () => {
      const mockActivity = createMockActivity();

      let callCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              callCount++;
              if (callCount === 1) return Promise.resolve([mockActivity]);
              return Promise.resolve([]); // Page not found
            }),
          }),
        }),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.canExecute).toBe(false);
      expect(result.reason).toBe('Resource no longer exists');
    });

    it('does not flag a false conflict on userScopedAccess when nothing else changed (agent resourceType)', async () => {
      // Regression: the 'agent' preview branch's currentAgent select used to omit
      // includePageTree/pageTreeScope/toolExposureMode/userScopedAccess, so
      // currentValues[field] was always undefined for them — getConflictFields
      // compared activity.newValues.userScopedAccess (a real boolean) against
      // that undefined and always flagged a conflict, even when the DB value
      // matched exactly and nothing had changed since the activity.
      const mockActivity = createMockActivity({
        operation: 'agent_config_update',
        resourceType: 'agent',
        pageId: mockPageId,
        previousValues: { userScopedAccess: false },
        newValues: { userScopedAccess: true },
        updatedFields: ['userScopedAccess'],
      });
      const mockCurrentAgent = {
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        includeDrivePrompt: false,
        agentDefinition: null,
        visibleToGlobalAssistant: true,
        includePageTree: false,
        pageTreeScope: 'children',
        toolExposureMode: 'upfront',
        userScopedAccess: true, // matches activity.newValues — no actual conflict
      };

      let callCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              callCount++;
              if (callCount === 1) return Promise.resolve([mockActivity]);
              return Promise.resolve([mockCurrentAgent]);
            }),
          }),
        }),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await previewRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.hasConflict).toBe(false);
      expect(result.conflictFields).toEqual([]);
      expect(result.canExecute).toBe(true);
    });
  });

  // ============================================
  // executeRollback
  // ============================================

  describe('executeRollback', () => {
    it('returns failure when preview shows cannot rollback', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(false);
      expect(result.message).toBe('Activity not found');
    });

    it('executes page rollback and logs activity', async () => {
      const mockActivity = createMockActivity({
        previousValues: { title: 'Old Title' },
        newValues: { title: 'New Title' },  // Explicit newValues
        updatedFields: ['title'],
      });
      // Current page must match activity.newValues to avoid conflict detection
      const mockCurrentPage = {
        title: 'New Title',  // Matches activity.newValues.title
        content: '<p>New content</p>',  // Matches default activity.newValues.content
        parentId: null,
        position: 0,
      };

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) {
                return Promise.resolve([mockActivity]);
              }
              if (selectCallCount === 2) {
                return Promise.resolve([mockCurrentPage]);
              }
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));

      const mockUpdateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: mockPageId }]),
        }),
      });
      mockDb.update.mockReturnValue({ set: mockUpdateSet });

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(true);
      expect(result.message).toBe('Change undone');
      expect(result.restoredValues).toEqual({ title: 'Old Title' });

      // Verify audit log was called with correct payload
      const logArgs = vi.mocked(logRollbackActivity).mock.calls[0];
      expect(logArgs[0]).toBe(mockUserId);
      expect(logArgs[1]).toBe(mockActivityId);
      expect(logArgs[2].resourceType).toBe('page');
      expect(logArgs[2].resourceId).toBe(mockPageId);
      expect(logArgs[2].driveId).toBe(mockDriveId);
      expect(logArgs[2].pageId).toBe(mockPageId);
      expect(logArgs[3]).toEqual({ actorEmail: 'test@example.com', actorDisplayName: 'Test User' });
      expect((logArgs[4] as Record<string, unknown>).restoredValues).toEqual({ title: 'Old Title' });

      // [D-OW-33] review P1-2: the page branch runs under the drive lapse guard with THIS page's privacy in scope.
      const { guardDriveAccess } = await import('@pagespace/lib/permissions/org-lapse-guard');
      expect(guardDriveAccess).toHaveBeenCalledWith(
        expect.anything(),
        mockDriveId,
        { members: false, grants: false, agents: false, tokens: false, pages: [mockPageId] },
        expect.any(Function),
      );
    });

    it('sends mentions the undo brings back only once the caller has committed', async () => {
      const mockActivity = createMockActivity({
        previousValues: { content: 'Hey' },
        newValues: { content: '<p>New content</p>' },
        updatedFields: ['content'],
      });
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) return Promise.resolve([mockActivity]);
              if (selectCallCount === 2) return Promise.resolve([{ title: 'Title', content: '<p>New content</p>', parentId: null, position: 0 }]);
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));
      mockDb.update.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: mockPageId }]) }) }) });
      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });
      vi.mocked(syncMentions).mockResolvedValueOnce({ sourcePageId: mockPageId, mentionedByUserId: mockUserId, newlyMentionedUserIds: ['mentioned'] });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(true);
      expect(createMentionNotification).not.toHaveBeenCalled();
      result.deferredWorkflowTrigger?.();
      expect(vi.mocked(createMentionNotification).mock.calls).toEqual([['mentioned', mockPageId, mockUserId]]);
    });

    it('SEAT-9 (partial) [D-OW-33] review P1-2: a page undo the lapse guard refuses (e.g. making a private page public while lapsed) fails with the lapse copy and writes nothing', async () => {
      // The guard (mocked to refuse here) judges the write; the activity's shape only has to pass the conflict check.
      const mockActivity = createMockActivity({
        previousValues: { title: 'Old Title' },
        newValues: { title: 'New Title' },
        updatedFields: ['title'],
      });
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) return Promise.resolve([mockActivity]);
              if (selectCallCount === 2) return Promise.resolve([{ title: 'New Title', content: '<p>New content</p>', parentId: null, position: 0 }]);
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));
      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });
      const { guardDriveAccess, OrgLapsedError } = await import('@pagespace/lib/permissions/org-lapse-guard');
      // OrgLapsedError carries the lapse copy as its message; the guard refuses BEFORE running the write here.
      vi.mocked(guardDriveAccess).mockImplementationOnce(async () => { throw new OrgLapsedError(); });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(false);
      expect(result.message).toBe(ORG_LAPSED_MESSAGE);
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(guardDriveAccess).toHaveBeenCalledWith(expect.anything(), mockDriveId, expect.objectContaining({ pages: [mockPageId] }), expect.any(Function));
    });

    it('uses contentSnapshot when available for page content', async () => {
      const mockActivity = createMockActivity({
        operation: 'update',
        contentSnapshot: '<p>Snapshot content</p>',
        previousValues: {},
        newValues: { content: '<p>Current</p>' },  // Only content changed
        updatedFields: ['content'],
      });
      // Current page must match activity.newValues to avoid conflict detection
      const mockCurrentPage = {
        title: 'New Title',  // Matches default
        content: '<p>Current</p>',  // Matches activity.newValues.content
        parentId: null,
        position: 0,
      };

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) {
                return Promise.resolve([mockActivity]);
              }
              if (selectCallCount === 2) {
                return Promise.resolve([mockCurrentPage]);
              }
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));

      const mockUpdateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: mockPageId }]),
        }),
      });
      mockDb.update.mockReturnValue({ set: mockUpdateSet });

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(true);
      const updateArg = mockUpdateSet.mock.calls[0][0] as Record<string, unknown>;
      expect(updateArg.content).toBe('<p>Snapshot content</p>');
    });

    it('returns failure with error message on database error', async () => {
      const mockActivity = createMockActivity();
      // Current page must match activity.newValues to pass conflict detection
      const mockCurrentPage = {
        title: 'New Title',  // Matches activity.newValues.title
        content: '<p>New content</p>',  // Matches activity.newValues.content
        parentId: null,
        position: 0,
      };

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) {
                return Promise.resolve([mockActivity]);
              }
              if (selectCallCount === 2) {
                return Promise.resolve([mockCurrentPage]);
              }
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));

      mockDb.update.mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockRejectedValue(new Error('Database connection failed')),
          }),
        }),
      });

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(false);
      expect(result.message).toBe('Database connection failed');
    });

    it('returns failure when no values to restore', async () => {
      const mockActivity = createMockActivity({
        previousValues: {},
        newValues: null,  // No newValues means no conflict check
        updatedFields: [],
        contentSnapshot: null,
      });
      const mockCurrentPage = {
        title: 'Title',
        content: '',
        parentId: null,
        position: 0,
      };

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 4) {
                return Promise.resolve([mockActivity]);
              }
              if (selectCallCount === 2) {
                return Promise.resolve([mockCurrentPage]);
              }
              return Promise.resolve([{ id: mockDriveId, isTrashed: false }]);
            }),
          }),
        }),
      }));

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(false);
      expect(result.message).toBe('No values to restore');
    });
  });

  // ============================================
  // Permission rollback operations
  // ============================================

  describe('permission rollback operations', () => {
    it('deletes permission on permission_grant rollback', async () => {
      const mockActivity = createMockActivity({
        resourceType: 'permission',
        operation: 'permission_grant',
        previousValues: {},
        metadata: { targetUserId: 'target_user' },
      });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 3) {
                return Promise.resolve([mockActivity]);
              }
              return Promise.resolve([{
                userId: 'target_user',
                canView: true,
                canEdit: true,
                canShare: false,
                canDelete: false,
                note: null,
                expiresAt: null,
                grantedBy: 'granter_123',
              }]);
            }),
          }),
        }),
      }));

      const mockDeleteWhere = vi.fn().mockResolvedValue(undefined);
      mockDb.delete.mockReturnValue({ where: mockDeleteWhere });

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(true);
      expect(db.delete).toHaveBeenCalled();
      expect((result.restoredValues as Record<string, unknown>).deleted).toBe(true);
    });

    it('SEAT-9 (partial) [D-OW-33] undoing a revoke runs under the drive lapse guard; a refusal (lapsed org) fails the rollback with the lapse copy', async () => {
      const mockActivity = createMockActivity({
        resourceType: 'permission',
        operation: 'permission_revoke',
        previousValues: { canView: true, canEdit: false, canShare: false, canDelete: false },
        metadata: { targetUserId: 'target_user' },
      });
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              return Promise.resolve(selectCallCount === 1 || selectCallCount === 3 ? [mockActivity] : []);
            }),
          }),
        }),
      }));
      mockDb.insert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });
      const { guardDriveAccess, OrgLapsedError } = await import('@pagespace/lib/permissions/org-lapse-guard');
      // OrgLapsedError carries the SEAT-9 copy as its message; the rollback reports that message.
      vi.mocked(guardDriveAccess).mockImplementationOnce(async () => { throw new OrgLapsedError(); });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      // Scoped to the person the revoke was about (review P3).
      expect(guardDriveAccess).toHaveBeenCalledWith(expect.anything(), mockDriveId, { users: ['target_user'] }, expect.any(Function));
      expect(result.success).toBe(false);
      expect(result.message).toBe(ORG_LAPSED_MESSAGE);
    });

    it('recreates permission on permission_revoke rollback', async () => {
      const mockActivity = createMockActivity({
        resourceType: 'permission',
        operation: 'permission_revoke',
        previousValues: {
          canView: true,
          canEdit: true,
          canShare: false,
          canDelete: false,
          grantedBy: 'granter_123',
          note: 'Test permission',
        },
        metadata: { targetUserId: 'target_user' },
      });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              selectCallCount++;
              if (selectCallCount === 1 || selectCallCount === 3) {
                return Promise.resolve([mockActivity]);
              }
              return Promise.resolve([]);
            }),
          }),
        }),
      }));

      const mockInsertValues = vi.fn().mockResolvedValue(undefined);
      mockDb.insert.mockReturnValue({ values: mockInsertValues });

      mockIsRollbackableOperation.mockReturnValue(true);
      mockCanUserRollback.mockResolvedValue({ canRollback: true });

      const result = await executeRollback(mockActivityId, credentialActor(mockUserId, null), 'page');

      expect(result.success).toBe(true);
      expect(db.insert).toHaveBeenCalled();
      const insertArg = mockInsertValues.mock.calls[0][0] as Record<string, unknown>;
      expect(insertArg.canView).toBe(true);
      expect(insertArg.canEdit).toBe(true);
      expect(insertArg.canShare).toBe(false);
      expect(insertArg.canDelete).toBe(false);
    });
  });

  // ============================================
  // getUserRetentionDays
  // ============================================

  describe('getUserRetentionDays', () => {
    it('returns 7 days for free tier', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ subscriptionTier: 'free' }]),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(7);
    });

    it('returns 30 days for pro tier', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ subscriptionTier: 'pro' }]),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(30);
    });

    it('rejects a retired personal Business cache as Free', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ subscriptionTier: 'business' }]),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(7);
    });

    it('returns free tier default when user not found', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(7);
    });

    it('returns free tier default when subscriptionTier is null', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ subscriptionTier: null }]),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(7);
    });

    it('returns free tier default on database error', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockRejectedValue(new Error('DB error')),
          }),
        }),
      });

      const result = await getUserRetentionDays(mockUserId);

      expect(result).toBe(7);
    });
  });

  // ============================================
  // getPageVersionHistory
  // ============================================

  describe('getPageVersionHistory', () => {
    it('returns activities and total count', async () => {
      const mockActivities = [
        createMockActivity({ id: 'act_1' }),
        createMockActivity({ id: 'act_2' }),
      ];

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue(mockActivities),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ value: 2 }]),
          }),
        };
      });

      const result = await getPageVersionHistory(mockPageId, mockUserId);

      expect(result.activities).toHaveLength(2);
      expect(result.activities[0].id).toBe('act_1');
    });

    it('applies filter options correctly', async () => {
      const mockActivities: ActivityLogForRollback[] = [];

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue(mockActivities),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ value: 0 }]),
          }),
        };
      });

      const result = await getPageVersionHistory(mockPageId, mockUserId, {
        limit: 10,
        offset: 5,
        startDate: new Date('2024-01-01'),
        endDate: new Date('2024-12-31'),
        actorId: 'actor_123',
        operation: 'update',
        includeAiOnly: true,
      });

      expect(result.activities).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it('returns empty results on error', async () => {
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockRejectedValue(new Error('DB error')),
              }),
            }),
          }),
        }),
      }));

      const result = await getPageVersionHistory(mockPageId, mockUserId);

      expect(result.activities).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  // ============================================
  // getDriveVersionHistory
  // ============================================

  describe('getDriveVersionHistory', () => {
    it('returns drive-wide activities', async () => {
      const mockActivities = [
        createMockActivity({ id: 'act_1', resourceType: 'page' }),
        createMockActivity({ id: 'act_2', resourceType: 'member' }),
      ];

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue(mockActivities),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ value: 2 }]),
          }),
        };
      });

      const result = await getDriveVersionHistory(mockDriveId, mockUserId);

      expect(result.activities).toHaveLength(2);
    });

    it('filters by resourceType when specified', async () => {
      const mockActivities: ActivityLogForRollback[] = [];

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue(mockActivities),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ value: 0 }]),
          }),
        };
      });

      await getDriveVersionHistory(mockDriveId, mockUserId, {
        resourceType: 'page',
      });

      // Verify resourceType filter was applied (check the mock was called)
      expect(db.select).toHaveBeenCalled();
    });
  });
});
