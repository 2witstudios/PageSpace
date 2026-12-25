/**
 * Contract tests for rollback-permissions.ts
 *
 * Tests for:
 * - Pure functions: isRollbackableOperation, isRollbackableResourceType, isActivityEligibleForRollback
 * - Permission logic: canUserRollback with various contexts
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
// The org sign-in gate (D-OW-45) reads policies through its own module; these tests are about the
// resolvers behind it, so no org here sets a sign-in policy. Plain functions: a mock reset must not undo them.
vi.mock('../actor-authentication', () => ({
  checkActorDriveAuthentication: async () => ({ allowed: true }),
  checkActorResourceAuthentication: async () => ({ allowed: true }),
  filterDrivesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  filterResourcesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  explainOrgAuthenticationDenial: async () => null,
}));
import {
  canUserRollback,
  isRollbackableOperation,
  isRollbackableResourceType,
  isActivityEligibleForRollback,
  type RollbackContext,
  type ActivityForPermissionCheck,
} from '../rollback-permissions';

// Mock the permission functions at the boundary
vi.mock('../permissions', () => ({
  canUserEditPage: vi.fn(),
  canUserSharePage: vi.fn(),
  isDriveOwnerOrAdmin: vi.fn(),
}));

import { canUserEditPage, canUserSharePage, isDriveOwnerOrAdmin } from '../permissions';
import { credentialActor } from '../access-actor';

// Test fixtures
const mockUserId = 'user_123';
const mockOtherUserId = 'user_456';
const mockPageId = 'page_123';
const mockDriveId = 'drive_123';

const createActivity = (overrides: Partial<ActivityForPermissionCheck> = {}): ActivityForPermissionCheck => ({
  id: 'activity_123',
  userId: mockUserId,
  resourceType: 'page',
  resourceId: mockPageId,
  driveId: mockDriveId,
  pageId: mockPageId,
  isAiGenerated: false,
  operation: 'update',
  ...overrides,
});

describe('rollback-permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('present access', () => {
    const none = { edit: false, share: false, admin: false };
    it.each([
      ['a page change', { resourceType: 'page' }, { ...none, edit: true }, true],
      ['a page change without edit', { resourceType: 'page' }, { ...none, share: true, admin: true }, false],
      ['an agent change without edit', { resourceType: 'agent' }, none, false],
      ['a page change whose page is gone, by an admin', { resourceType: 'page', pageId: null }, { ...none, admin: true }, true],
      ['a page change whose page is gone', { resourceType: 'page', pageId: null }, none, false],
      ['a page change with neither page nor drive', { resourceType: 'page', pageId: null, driveId: null }, { edit: true, share: true, admin: true }, false],
      ['a sharing change', { resourceType: 'permission' }, { ...none, share: true }, true],
      ['a sharing change with edit only', { resourceType: 'permission' }, { ...none, edit: true }, false],
      ['a member change', { resourceType: 'member', pageId: null }, { ...none, admin: true }, true],
      ['a member change without an admin role', { resourceType: 'member', pageId: null }, { ...none, edit: true }, false],
      ['a role change without an admin role', { resourceType: 'role', pageId: null }, none, false],
      ['a drive change without an admin role', { resourceType: 'drive', pageId: null }, none, false],
      ['a message on a page without edit', { resourceType: 'message' }, none, false],
      ['a global assistant message', { resourceType: 'message', pageId: null, driveId: null }, none, true],
    ] satisfies [string, Partial<ActivityForPermissionCheck>, typeof none, boolean][])(
      'given their own change, %s, should answer from the access held now',
      async (_what, activity, access, expected) => {
        (canUserEditPage as Mock).mockResolvedValue(access.edit);
        (canUserSharePage as Mock).mockResolvedValue(access.share);
        (isDriveOwnerOrAdmin as Mock).mockResolvedValue(access.admin);
        for (const context of ['user_dashboard', 'ai_tool'] as const) {
          const result = await canUserRollback(credentialActor(mockUserId, null), createActivity({ isAiGenerated: true, ...activity }), context);
          expect(result.canRollback).toBe(expected);
        }
      },
    );
  });

  // ============================================
  // PURE FUNCTION TESTS (no mocking needed)
  // ============================================

  describe('isRollbackableOperation', () => {
    describe('rollbackable operations', () => {
      const rollbackableOps = [
        'create',
        'update',
        'delete',
        'trash',
        'move',
        'reorder',
        'permission_grant',
        'permission_update',
        'permission_revoke',
        'agent_config_update',
        'member_add',
        'member_remove',
        'member_role_change',
        'role_reorder',
        'message_update',
        'message_delete',
        'ownership_transfer',
        'rollback', // Rollback activities can themselves be rolled back (undo the undo)
      ];

      it.each(rollbackableOps)('returns true for %s operation', (operation) => {
        expect(isRollbackableOperation(operation)).toBe(true);
      });
    });

    describe('non-rollbackable operations', () => {
      const nonRollbackableOps = [
        'signup',
        'login',
        'logout',
        'email_change',
        'token_create',
        'token_revoke',
        'upload',
        'convert',
        'account_delete',
        'profile_update',
        'avatar_update',
        'conversation_undo',
        'conversation_undo_with_changes',
        'restore',
      ];

      it.each(nonRollbackableOps)('returns false for %s operation', (operation) => {
        expect(isRollbackableOperation(operation)).toBe(false);
      });
    });

    it('returns false for unknown operations', () => {
      expect(isRollbackableOperation('unknown_op')).toBe(false);
    });
  });

  describe('isRollbackableResourceType', () => {
    describe('rollbackable resource types', () => {
      const rollbackableTypes = ['page', 'drive', 'permission', 'agent', 'member', 'role', 'message'];

      it.each(rollbackableTypes)('returns true for %s resource type', (type) => {
        expect(isRollbackableResourceType(type as any)).toBe(true);
      });
    });

    describe('non-rollbackable resource types', () => {
      const nonRollbackableTypes = ['user', 'file', 'token', 'device', 'conversation'];

      it.each(nonRollbackableTypes)('returns false for %s resource type', (type) => {
        expect(isRollbackableResourceType(type as any)).toBe(false);
      });
    });
  });

  describe('isActivityEligibleForRollback', () => {
    it('returns true when operation is rollbackable and previousValues exists', () => {
      const activity = {
        operation: 'update',
        previousValues: { title: 'Old Title' },
        contentSnapshot: null,
      };

      expect(isActivityEligibleForRollback(activity)).toBe(true);
    });

    it('returns true when operation is rollbackable and contentSnapshot exists', () => {
      const activity = {
        operation: 'update',
        previousValues: null,
        contentSnapshot: '<p>Old content</p>',
      };

      expect(isActivityEligibleForRollback(activity)).toBe(true);
    });

    it('returns true when both previousValues and contentSnapshot exist', () => {
      const activity = {
        operation: 'update',
        previousValues: { title: 'Old Title' },
        contentSnapshot: '<p>Old content</p>',
      };

      expect(isActivityEligibleForRollback(activity)).toBe(true);
    });

    it('returns false when operation is not rollbackable', () => {
      const activity = {
        operation: 'signup',
        previousValues: { title: 'Title' },
        contentSnapshot: null,
      };

      expect(isActivityEligibleForRollback(activity)).toBe(false);
    });

    it('returns false when no previousValues or contentSnapshot', () => {
      const activity = {
        operation: 'update',
        previousValues: null,
        contentSnapshot: null,
      };

      expect(isActivityEligibleForRollback(activity)).toBe(false);
    });

    it('returns true for create operations even without previousValues', () => {
      const activity = {
        operation: 'create',
        previousValues: null,
        contentSnapshot: null,
      };

      expect(isActivityEligibleForRollback(activity)).toBe(true);
    });

    it('returns true for rollback operations (can undo a rollback)', () => {
      const activity = {
        operation: 'rollback',
        previousValues: { title: 'Old Title' },
        contentSnapshot: null,
      };

      expect(isActivityEligibleForRollback(activity)).toBe(true);
    });
  });

  // ============================================
  // PERMISSION CHECK TESTS (mocking at seams)
  // ============================================

  describe('canUserRollback', () => {
    describe('non-rollbackable operations rejection', () => {
      const nonRollbackableOps = ['signup', 'login', 'logout'];

      it.each(nonRollbackableOps)(
        'denies rollback for %s operation regardless of context',
        async (operation) => {
          const activity = createActivity({ operation });

          const result = await canUserRollback(credentialActor(mockUserId, null), activity, 'page');

          expect(result.canRollback).toBe(false);
          expect(result.reason).toContain(`Cannot rollback '${operation}'`);
        }
      );
    });

    it('allows rollback of rollback operations (undo the undo)', async () => {
      (canUserEditPage as Mock).mockResolvedValue(true);
      const activity = createActivity({ operation: 'rollback' });

      const result = await canUserRollback(credentialActor(mockUserId, null), activity, 'page');

      expect(result.canRollback).toBe(true);
    });

    describe('ai_tool context', () => {
      const context: RollbackContext = 'ai_tool';

      it('allows rollback of own AI-generated changes', async () => {
        const activity = createActivity({
          userId: mockUserId,
          isAiGenerated: true,
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(true);
        expect(result.reason).toBeUndefined();
      });

      it('denies rollback of other users AI-generated changes', async () => {
        const activity = createActivity({
          userId: mockOtherUserId,
          isAiGenerated: true,
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('only rollback your own changes');
      });

      it('denies rollback of non-AI changes in AI context', async () => {
        const activity = createActivity({
          userId: mockUserId,
          isAiGenerated: false,
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('Only AI-generated changes');
      });
    });

    describe('page context', () => {
      const context: RollbackContext = 'page';

      it('allows rollback when user has edit permission', async () => {
        (canUserEditPage as Mock).mockResolvedValue(true);
        const activity = createActivity({ operation: 'update' });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(true);
        expect(canUserEditPage).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }), mockPageId);
      });

      it('denies rollback when user lacks edit permission', async () => {
        (canUserEditPage as Mock).mockResolvedValue(false);
        const activity = createActivity({ operation: 'update' });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('need edit permission');
      });

      it('denies rollback when activity has no pageId', async () => {
        const activity = createActivity({ pageId: null });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('not associated with a page');
      });
    });

    describe('drive context', () => {
      const context: RollbackContext = 'drive';

      it('allows drive admin to rollback any change in drive', async () => {
        (isDriveOwnerOrAdmin as Mock).mockResolvedValue(true);
        (canUserEditPage as Mock).mockResolvedValue(true);
        const activity = createActivity({
          userId: mockOtherUserId, // Different user's activity
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(true);
        expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }), mockDriveId);
      });

      it('denies rollback for non-admin users', async () => {
        (isDriveOwnerOrAdmin as Mock).mockResolvedValue(false);
        const activity = createActivity({ operation: 'update' });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('owners and admins');
      });

      it('denies rollback when activity has no driveId', async () => {
        const activity = createActivity({ driveId: null });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('not associated with a drive');
      });
    });

    describe('user_dashboard context', () => {
      const context: RollbackContext = 'user_dashboard';

      it('allows user to rollback their own changes', async () => {
        (canUserEditPage as Mock).mockResolvedValue(true);
        const activity = createActivity({
          userId: mockUserId,
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(true);
      });

      it('denies rollback of other users changes', async () => {
        const activity = createActivity({
          userId: mockOtherUserId,
          operation: 'update',
        });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, context);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toContain('only rollback your own changes');
      });
    });

    describe('unknown context', () => {
      it('denies rollback for unknown context', async () => {
        const activity = createActivity({ operation: 'update' });

        const result = await canUserRollback(credentialActor(mockUserId, null), activity, 'unknown' as RollbackContext);

        expect(result.canRollback).toBe(false);
        expect(result.reason).toBe('Unknown rollback context');
      });
    });
  });
});
