/**
 * Contract tests for ai-undo-service.ts
 *
 * Tests the AI undo service's observable contracts:
 * - previewAiUndo: message lookup -> preview of affected messages and activities
 * - executeAiUndo: message + mode -> soft-delete messages + optional rollbacks
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  previewAiUndo,
  executeAiUndo,
} from '../ai-undo-service';
import type { RollbackResult } from '../rollback-service';
import type { ActivityActionPreview } from '../../../types/activity-actions';

// Mock the database
vi.mock('@pagespace/db/db', () => {
  const mockDb = {
    query: {
      // ONE lookup since the message-table merge (epic "Agent-Session Single
      // Source of Truth", Phase 4 / D6, PR 12): both page and global threads
      // live in `messages`, and `source` is derived from the conversation the
      // row carries rather than from which table answered first.
      messages: {
        findFirst: vi.fn(),
      },
      pages: {
        findFirst: vi.fn(),
      },
    },
    select: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  };
  return {
    db: mockDb,
  };
});
// `asc`/`sql` are pulled in transitively: the undo's soft-delete now runs
// through `messageRepository.softDeleteUndoRange`, so this module's graph
// includes the message repository and its scope helpers.
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((a, b) => ({ field: a, value: b })),
  and: vi.fn((...args) => args),
  gte: vi.fn((a, b) => ({ field: a, op: 'gte', value: b })),
  lt: vi.fn((a, b) => ({ field: a, op: 'lt', value: b })),
  ne: vi.fn((a, b) => ({ field: a, op: 'ne', value: b })),
  asc: vi.fn((a) => ({ field: a, direction: 'asc' })),
  desc: vi.fn((a) => ({ field: a, direction: 'desc' })),
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
    { raw: vi.fn((s: string) => ({ raw: s })) },
  ),
}));
vi.mock('@pagespace/db/schema/core', () => ({
}));
vi.mock('@pagespace/db/schema/monitoring', () => ({
  activityLogs: { id: 'id', aiConversationId: 'aiConversationId', isAiGenerated: 'isAiGenerated', timestamp: 'timestamp' },
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  messages: { id: 'id', conversationId: 'conversationId', createdAt: 'createdAt', isActive: 'isActive', status: 'status', pageId: 'pageId' },
  conversations: { id: 'id', type: 'type', contextId: 'contextId' },
}));

// The up-front org share lock (re-verify N6): spied, so a test can pin that it is taken first, on the undo's tx.
vi.mock('@pagespace/lib/organizations/policy-reader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/organizations/policy-reader')>()),
  lockOrgsOfDrivesForShare: vi.fn(async () => {}),
}));

// Mock the rollback service
vi.mock('@pagespace/lib/permissions/rollback-permissions', () => ({ canUserRollback: vi.fn(async () => ({ canRollback: true })) }));
vi.mock('@/lib/ai/core/compaction/compaction-repository', () => ({ dropUndoneFromSummary: vi.fn(async () => {}) }));
vi.mock('../rollback-service', () => ({
  executeRollback: vi.fn(),
  previewRollback: vi.fn(),
}));

// Mock activity logger
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
    logConversationUndo: vi.fn(),
    getActorInfo: vi.fn().mockResolvedValue({
    actorEmail: 'test@example.com',
    actorDisplayName: 'Test User',
  }),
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

import { db } from '@pagespace/db/db';
import { executeRollback, previewRollback } from '../rollback-service';
import { canUserRollback } from '@pagespace/lib/permissions/rollback-permissions';
import { logConversationUndo } from '@pagespace/lib/monitoring/activity-logger';
import { lockOrgsOfDrivesForShare } from '@pagespace/lib/organizations/policy-reader';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

/** Matches the mock shape defined in vi.mock('@pagespace/db/db') above */
type MockFn = ReturnType<typeof vi.fn>;
interface MockDb {
  query: {
    messages: { findFirst: MockFn };
    pages: { findFirst: MockFn };
  };
  select: MockFn;
  update: MockFn;
  transaction: MockFn;
}

const mockDb = vi.mocked(db) as unknown as MockDb;
const mockPreviewRollback = vi.mocked(previewRollback);
const mockExecuteRollback = vi.mocked(executeRollback);

/** The row `bumpConversationRev`'s RETURNING hands back. */
const BUMPED_ROW = {
  id: 'conv_123',
  rev: 7,
  userId: 'user_123',
  isShared: false,
  type: 'page',
  contextId: 'page_123',
  title: null,
  lastMessageAt: null,
  createdAt: new Date(),
  isActive: true,
};
/** The surviving message the post-undo `lastMessageAt` recompute settles on. */
const NEWEST_SURVIVING_AT = new Date('2024-01-01T00:00:00.000Z');

/**
 * The transaction handle `executeAiUndo` gets. The writes it issues run on it:
 * the `messages` soft-delete AND the `conversations` rev bump —
 * `messageRepository.softDeleteUndoRange` performs them as one pair on the
 * CALLER's tx, which is the invariant this suite's table assertions pin.
 *
 * `.where()` returns a plain object carrying `.returning()`: awaiting it in
 * the soft-delete path yields the object (harmless), while the bump chains
 * off it for its RETURNING.
 *
 * `select` covers the two read shapes the undo path now issues, both of which
 * exist so the delete recomputes `lastMessageAt` inside this transaction:
 *   - `.from(conversations).where(...).for('update')` — the row lock, taken
 *     before any rollback so this transaction runs conversations -> messages
 *     like every other writer.
 *   - `.from(messages).where(...).orderBy(...).limit(1)` — the newest
 *     surviving message, which becomes the conversation's new sort key.
 *
 * @param updatedTables optional sink recording each table passed to `update`.
 */
function makeUndoTx(updatedTables?: unknown[]) {
  return {
    update: vi.fn((table: unknown) => {
      updatedTables?.push(table);
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([BUMPED_ROW]),
          }),
        }),
      };
    }),
    select: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      chain.from = vi.fn().mockReturnValue(chain);
      chain.where = vi.fn().mockReturnValue(chain);
      chain.orderBy = vi.fn().mockReturnValue(chain);
      chain.limit = vi.fn().mockResolvedValue([{ createdAt: NEWEST_SURVIVING_AT }]);
      chain.for = vi.fn().mockResolvedValue([{ id: mockConversationId }]);
      return chain;
    }),
  };
}

// Test fixtures
const mockUserId = 'user_123';
const mockMessageId = 'msg_123';
const mockConversationId = 'conv_123';
const mockPageId = 'page_123';
const mockDriveId = 'drive_123';

const createMockPreview = (overrides: Partial<ActivityActionPreview> = {}): ActivityActionPreview => ({
  action: 'rollback',
  canExecute: true,
  reason: undefined,
  warnings: [],
  hasConflict: false,
  conflictFields: [],
  requiresForce: false,
  isNoOp: false,
  currentValues: null,
  targetValues: null,
  changes: [],
  affectedResources: [],
  ...overrides,
});

const createMockMessage = (overrides = {}) => ({
  id: mockMessageId,
  conversationId: mockConversationId,
  // Transitional column; the page is derived from the conversation below.
  pageId: mockPageId,
  createdAt: new Date('2024-01-15T10:00:00Z'),
  role: 'user',
  content: 'Test message',
  isActive: true,
  conversation: { type: 'page', contextId: mockPageId },
  ...overrides,
});

const createMockRollbackResult = (overrides: Partial<RollbackResult> = {}): RollbackResult => ({
  action: 'rollback',
  status: 'success',
  success: true,
  message: 'OK',
  warnings: [],
  changesApplied: [],
  ...overrides,
});

const createMockActivity = (overrides = {}) => ({
  id: 'activity_123',
  operation: 'update',
  resourceType: 'page',
  resourceId: mockPageId,
  resourceTitle: 'Test Page',
  isAiGenerated: true,
  aiConversationId: mockConversationId,
  timestamp: new Date('2024-01-15T10:05:00Z'),
  ...overrides,
});

describe('ai-undo-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ============================================
  // previewAiUndo
  // ============================================

  describe('previewAiUndo', () => {
    it('returns null when message not found', async () => {
      mockDb.query.messages.findFirst.mockResolvedValue(null);

      const result = await previewAiUndo('nonexistent', credentialActor(mockUserId, null));

      expect(result).toBeNull();
    });

    it('returns preview with message count when message found', async () => {
      const mockMessage = createMockMessage();
      const mockAffectedMessages = [
        { id: 'msg_1' },
        { id: 'msg_2' },
        { id: 'msg_3' },
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(mockAffectedMessages),
        }),
      }));

      // For activities query (second db.select call)
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return mockAffectedMessages;
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(result).not.toBeNull();
      expect(result!.messageId).toBe(mockMessageId);
      expect(result!.conversationId).toBe(mockConversationId);
      expect(result!.pageId).toBe(mockPageId);
      expect(result!.messagesAffected).toBe(3);
    });

    it('includes AI activities with rollback eligibility', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'update' }),
        createMockActivity({ id: 'act_2', operation: 'create' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      // Mock preview for each activity
      mockPreviewRollback
        .mockResolvedValueOnce(createMockPreview({ canExecute: true }))
        .mockResolvedValueOnce(createMockPreview({ canExecute: false, reason: 'Cannot rollback create' }));

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(result!.activitiesAffected).toHaveLength(2);
      expect(result!.activitiesAffected[0].preview.canExecute).toBe(true);
      expect(result!.activitiesAffected[1].preview.canExecute).toBe(false);
      expect(result!.activitiesAffected[1].preview.reason).toBe('Cannot rollback create');
    });

    it('includes warnings for non-rollbackable activities', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'create', resourceTitle: 'New Page' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(
        createMockPreview({
          canExecute: false,
          reason: "Cannot rollback 'create' operations",
        })
      );

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(result!.warnings.length).toBeGreaterThan(0);
      expect(result!.warnings[0]).toContain('Cannot undo');
    });

    it('given a change the person may not undo, should keep its place without describing it', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'create', resourceTitle: 'New Page', metadata: { note: 'marker' } }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      vi.mocked(canUserRollback).mockResolvedValueOnce({ canRollback: false, reason: 'Can only rollback your own changes in AI chat context' });

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(mockPreviewRollback).not.toHaveBeenCalled();
      expect(result!.activitiesAffected).toMatchObject([{ id: 'act_1', resourceTitle: null, metadata: null, preview: { canExecute: false, targetValues: null, changes: [], affectedResources: [] } }]);
      expect(result!.warnings).toEqual(['Cannot undo create on page: Can only rollback your own changes in AI chat context']);
    });

    it('returns null on error', async () => {
      mockDb.query.messages.findFirst.mockRejectedValue(new Error('DB error'));

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(result).toBeNull();
    });
  });

  // ============================================
  // executeAiUndo - messages_only mode
  // ============================================

  describe('executeAiUndo - messages_only mode', () => {
    it('returns failure when message not found', async () => {
      mockDb.query.messages.findFirst.mockResolvedValue(null);

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.success).toBe(false);
      expect(result.errors).toContain('Message not found or preview failed');
    });

    it('soft-deletes messages without rolling back activities', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }, { id: 'msg_2' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      // Mock transaction
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.errors).toEqual([]);
      expect(result.success).toBe(true);
      expect(result.messagesDeleted).toBe(2);
      expect(result.activitiesRolledBack).toBe(0);
      expect(executeRollback).not.toHaveBeenCalled();
    });

    it('tombstones the unified table and bumps the rev — one table, one transaction', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      const updatedTables: unknown[] = [];
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx(updatedTables);
        await callback(tx);
      });

      await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      // ONE message table, and this assertion has been all four shapes the
      // epic passed through: "the page table OR the global table" (chosen by
      // `source`), then "both legs" during the dual-write, then — once Phase 4
      // PR 14 froze `chat_messages` — the unified table alone, and now the
      // unified table PLUS its conversation's rev bump.
      //
      // Both halves matter, in order:
      //   - A THIRD table reappearing means the legacy tombstone came back,
      //     writing rows no reader has consulted since PR 12.
      //   - `conversations` missing means the rev bump has drifted back out of
      //     the write transaction, which is the defect this pins: the undo
      //     used to commit its deletion here and bump afterwards, in a
      //     separate transaction, from a swallowing catch in the route — so a
      //     failure there left every open pane permanently stale with no way
      //     to detect it.
      //
      // Asserted on the tables themselves rather than on a debug log, because
      // the tables are the contract — and on ONE transaction, because "same
      // transaction" is the whole claim.
      const { messages: unifiedTable, conversations: conversationsTable } =
        await import('@pagespace/db/schema/conversations');
      expect(updatedTables).toEqual([unifiedTable, conversationsTable]);
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    });

    it('logs conversation undo with correct mode', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue([{ id: 'msg_1' }]),
        }),
      }));

      // Override for activities query
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      const undoArgs = vi.mocked(logConversationUndo).mock.calls[0];
      expect(undoArgs[0]).toBe(mockUserId);
      expect(undoArgs[1]).toBe(mockConversationId);
      expect(undoArgs[2]).toBe(mockMessageId);
      expect(undoArgs[3]).toEqual({ actorEmail: 'test@example.com', actorDisplayName: 'Test User' });
      const undoOptions = undoArgs[4] as Record<string, unknown>;
      expect(undoOptions.mode).toBe('messages_only');
      expect(undoOptions.messagesDeleted).toBe(1);
      expect(undoOptions.activitiesRolledBack).toBe(0);
    });
  });

  // ============================================
  // executeAiUndo - messages_and_changes mode
  // ============================================

  describe('executeAiUndo - messages_and_changes mode', () => {
    it('POL-2 (partial) share-locks the org rows of every touched drive and page on the undo\'s tx BEFORE any activity is rolled back (review #2762 P3-3, N6)', async () => {
      const mockActivities = [
        createMockActivity({ id: 'act_1', driveId: 'drive_product', pageId: 'page_roadmap' }),
        createMockActivity({ id: 'act_2', driveId: 'drive_ops', pageId: null }),
      ];
      mockDb.query.messages.findFirst.mockResolvedValue(createMockMessage());
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) return [{ id: 'msg_1' }];
            return { orderBy: vi.fn().mockResolvedValue(mockActivities) };
          }),
        }),
      }));
      mockPreviewRollback.mockResolvedValue(createMockPreview({ canExecute: true }));
      mockExecuteRollback.mockResolvedValue(createMockRollbackResult());
      let undoTx: Record<string, unknown> | null = null;
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        undoTx = makeUndoTx();
        await callback(undoTx);
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes');

      expect(result.success).toBe(true);
      const lock = vi.mocked(lockOrgsOfDrivesForShare);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(lock).toHaveBeenCalledWith(undoTx, { driveIds: ['drive_product', 'drive_ops'], pageIds: ['page_roadmap', null] });
      expect(mockExecuteRollback).toHaveBeenCalledTimes(2);
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...mockExecuteRollback.mock.invocationCallOrder));
    });

    it('rolls back all activities in addition to deleting messages', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1' }),
        createMockActivity({ id: 'act_2' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(createMockPreview({ canExecute: true }));
      mockExecuteRollback.mockResolvedValue(createMockRollbackResult());

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes');

      expect(result.success).toBe(true);
      expect(result.activitiesRolledBack).toBe(2);
      expect(executeRollback).toHaveBeenCalledTimes(2);
    });

    it('uses transaction for atomicity - all or nothing', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1' }),
        createMockActivity({ id: 'act_2' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(createMockPreview({ canExecute: true }));
      mockExecuteRollback
        .mockResolvedValueOnce(createMockRollbackResult())
        .mockResolvedValueOnce(createMockRollbackResult({ success: false, status: 'failed', message: 'Rollback failed' }));

      // Transaction should abort on failure
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        try {
          await callback(tx);
        } catch (e) {
          throw e;
        }
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes');

      expect(result.success).toBe(false);
      expect(result.errors).toContain('Failed to undo update on Test Page: Rollback failed');
    });

    it('aborts transaction when activity cannot be rolled back', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'create', resourceTitle: 'New Thing' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(
        createMockPreview({
          canExecute: false,
          reason: "Cannot rollback 'create' operations",
        })
      );

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        // Not a bare `{}` any more: the transaction takes the conversation row
        // lock before the rollback loop, so `tx.select` is reached even on the
        // path where the first rollback refuses.
        const tx = makeUndoTx();
        try {
          await callback(tx);
        } catch (e) {
          throw e;
        }
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes');

      expect(result.success).toBe(false);
      expect(result.errors[0]).toContain('Cannot undo create on New Thing');
    });

    it('proceeds when force=true and requiresForce=true', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'update' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(
        createMockPreview({ canExecute: false, requiresForce: true, hasConflict: true, reason: 'Resource modified' })
      );
      mockExecuteRollback.mockResolvedValue(createMockRollbackResult());

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes', undefined, { force: true });

      expect(result.success).toBe(true);
      expect(result.activitiesRolledBack).toBe(1);
    });

    it('throws when force=true but requiresForce=false', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [
        createMockActivity({ id: 'act_1', operation: 'create', resourceTitle: 'New Item' }),
      ];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(
        createMockPreview({ canExecute: false, requiresForce: false, reason: "Cannot rollback 'create'" })
      );

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        try {
          await callback(makeUndoTx());
        } catch (e) {
          throw e;
        }
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes', undefined, { force: true });

      expect(result.success).toBe(false);
      expect(result.errors[0]).toContain('Cannot undo create on New Item');
    });

    it('logs conversation undo with rolled back activity IDs', async () => {
      const mockMessage = createMockMessage();
      const mockActivities = [createMockActivity({ id: 'act_1' })];

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1 || selectCallCount === 3) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue(mockActivities),
            };
          }),
        }),
      }));

      mockPreviewRollback.mockResolvedValue(createMockPreview({ canExecute: true }));
      mockExecuteRollback.mockResolvedValue(createMockRollbackResult());

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_and_changes');

      const undoArgs2 = vi.mocked(logConversationUndo).mock.calls[0];
      expect(undoArgs2[0]).toBe(mockUserId);
      expect(undoArgs2[1]).toBe(mockConversationId);
      expect(undoArgs2[2]).toBe(mockMessageId);
      expect(undoArgs2[3]).toEqual({ actorEmail: 'test@example.com', actorDisplayName: 'Test User' });
      const undoOptions2 = undoArgs2[4] as Record<string, unknown>;
      expect(undoOptions2.mode).toBe('messages_and_changes');
      expect(undoOptions2.activitiesRolledBack).toBe(1);
      expect(undoOptions2.rolledBackActivityIds).toEqual(['act_1']);
    });
  });

  // ============================================
  // Error handling
  // ============================================

  describe('error handling', () => {
    it('returns failure on unexpected error', async () => {
      mockDb.query.messages.findFirst.mockRejectedValue(new Error('Unexpected error'));

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.success).toBe(false);
      expect(result.errors).toContain('Message not found or preview failed');
    });

    it('handles transaction error gracefully', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            return [{ id: 'msg_1' }];
          }),
        }),
      }));

      // Override for activities
      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      mockDb.transaction.mockRejectedValue(new Error('Transaction failed'));

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.success).toBe(false);
      expect(result.errors).toContain('Transaction failed');
    });
  });

  // ============================================
  // Edge cases
  // ============================================

  describe('edge cases', () => {
    it('handles message with no subsequent messages', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: mockMessageId }]; // Only the message itself
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        const tx = makeUndoTx();
        await callback(tx);
      });

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.success).toBe(true);
      expect(result.messagesDeleted).toBe(1);
    });

    it('returns success without side effects when message already inactive (idempotent)', async () => {
      mockDb.query.messages.findFirst.mockResolvedValue(
        createMockMessage({ isActive: false })
      );

      const result = await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      expect(result.success).toBe(true);
      expect(result.messagesDeleted).toBe(0);
      expect(result.activitiesRolledBack).toBe(0);
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('handles page without driveId (global assistant)', async () => {
      const mockMessage = createMockMessage();

      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: null });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) {
              return [{ id: 'msg_1' }];
            }
            return {
              orderBy: vi.fn().mockResolvedValue([]),
            };
          }),
        }),
      }));

      const result = await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      expect(result).not.toBeNull();
      expect(result!.driveId).toBeNull();
    });
  });

  // ============================================
  // Undo excludes in-flight streaming rows (#2022 safe default — D.2)
  //
  // The implementation is real (previewAiUndo's count query and both of executeAiUndo's
  // soft-delete updates already add ne(table.status, 'streaming') — see the SAFE DEFAULT
  // comments in ai-undo-service.ts). It was previously claimed "tested" with zero assertions
  // on the actual where-clause: the only prior diff to this file was a one-line `ne` mock
  // addition so the changed source didn't throw on an unmocked import. These tests close that
  // gap by asserting the mocked `where(...)` call actually carries the ne(status,'streaming')
  // condition, mirroring the rigor already applied to the sibling 409-mutation-guard tests.
  // ============================================

  describe('undo excludes in-flight streaming rows (#2022 safe default — D.2)', () => {
    it("previewAiUndo's affected-message count query excludes status='streaming' rows", async () => {
      const mockMessage = createMockMessage();
      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      const whereMock = vi.fn().mockImplementation(() =>
        whereMock.mock.calls.length === 1 ? [] : { orderBy: vi.fn().mockResolvedValue([]) }
      );
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({ where: whereMock }),
      }));

      await previewAiUndo(mockMessageId, credentialActor(mockUserId, null));

      const affectedMessagesConds = whereMock.mock.calls[0][0] as unknown[];
      expect(affectedMessagesConds).toContainEqual({ field: 'status', op: 'ne', value: 'streaming' });
    });

    it("executeAiUndo's primary-table soft-delete update excludes status='streaming' rows", async () => {
      const mockMessage = createMockMessage();
      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) return [{ id: 'msg_1' }];
            return { orderBy: vi.fn().mockResolvedValue([]) };
          }),
        }),
      }));

      const updateWhereMock = vi.fn().mockResolvedValue(undefined);
      const updateSetMock = vi.fn().mockReturnValue({ where: updateWhereMock });
      const updateMock = vi.fn().mockReturnValue({ set: updateSetMock });
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        // Spread in the standard handle for `select` (the row lock and the
        // surviving-message read), keeping this test's own `update` spy.
        await callback({ ...makeUndoTx(), update: updateMock });
      });

      await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      // The one and only update() call: the unified table.
      const primaryConds = updateWhereMock.mock.calls[0][0] as unknown[];
      expect(primaryConds).toContainEqual({ field: 'status', op: 'ne', value: 'streaming' });
    });

    it('issues exactly ONE soft-delete update — the frozen legacy leg gets none', async () => {
      // This used to assert the SECOND update (the legacy mirror) carried the
      // same streaming exclusion. Phase 4 PR 14 removed that statement, so
      // what is worth pinning is that it stayed removed: a second update to
      // `messages` here is a resurrected legacy writer.
      //
      // Counted PER TABLE rather than in total, because the transaction now
      // legitimately issues a second statement against a DIFFERENT table — the
      // in-transaction `conversations` rev bump. A bare call count would have
      // to be relaxed to 2 and would then stop noticing the legacy leg coming
      // back at all.
      const mockMessage = createMockMessage();
      mockDb.query.messages.findFirst.mockResolvedValue(mockMessage);
      mockDb.query.pages.findFirst.mockResolvedValue({ driveId: mockDriveId });

      let selectCallCount = 0;
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            selectCallCount++;
            if (selectCallCount === 1) return [{ id: 'msg_1' }];
            return { orderBy: vi.fn().mockResolvedValue([]) };
          }),
        }),
      }));

      const updatedTables: unknown[] = [];
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<void>) => {
        await callback(makeUndoTx(updatedTables));
      });

      await executeAiUndo(mockMessageId, credentialActor(mockUserId, null), 'messages_only');

      const { messages: unifiedTable, conversations: conversationsTable } =
        await import('@pagespace/db/schema/conversations');
      expect(updatedTables.filter((t) => t === unifiedTable)).toHaveLength(1);
      // And the bump is in there with it, on the same transaction handle.
      expect(updatedTables.filter((t) => t === conversationsTable)).toHaveLength(1);
    });
  });
});
