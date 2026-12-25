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
  canUserDeletePage: vi.fn(),
  canUserViewPage: vi.fn(),
  isDriveOwnerOrAdmin: vi.fn(),
}));
vi.mock('../conversation-access', () => ({ canAccessConversation: vi.fn() }));
vi.mock('../drive-relationship-loader', () => ({ loadDriveLeadAuthority: vi.fn() }));
vi.mock('../../services/drive-member-service', () => ({ checkDriveAccess: vi.fn() }));
// Each check reads one row: the page, the drive, or the message with its conversation. rollback-access.integration.test.ts
// in apps/web runs the same rules against real Postgres.
const { row } = vi.hoisted(() => ({
  row: {
    driveId: 'drive_123', parentId: null, isPrivate: false, isTrashed: false, userScopedAccess: false, ownerId: 'user_456',
    userId: 'user_123', pageId: 'page_123', aiMeta: null, isShared: false, isActive: true, type: 'page', contextId: 'page_123', agentPageId: null,
  },
}));
vi.mock('@pagespace/db/db', () => {
  const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit: async () => [row] };
  return { db: { select: () => chain } };
});

import { canUserDeletePage, canUserEditPage, canUserSharePage, canUserViewPage, isDriveOwnerOrAdmin } from '../permissions';
import { canAccessConversation } from '../conversation-access';
import { loadDriveLeadAuthority } from '../drive-relationship-loader';
import { checkDriveAccess } from '../../services/drive-member-service';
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
  rollbackSourceOperation: null,
  metadata: null,
  writes: {},
  ...overrides,
});

describe('rollback-permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('present access', () => {
    const none = { edit: false, share: false, remove: false, view: false, admin: false, owner: false, lead: false, chat: false };
    const all = { edit: true, share: true, remove: true, view: true, admin: true, owner: true, lead: true, chat: true };
    const drive = { resourceType: 'drive', pageId: null } as const;
    const message = { resourceType: 'message' } as const;
    const channel = { ...message, metadata: { conversationType: 'channel' } };
    it.each([
      ['a page change', {}, { ...none, edit: true }, true],
      ['a page change without edit', {}, { ...all, edit: false }, false],
      ['a page change whose page is gone, by an admin', { pageId: null }, { ...none, admin: true }, true],
      ['a page change whose page is gone', { pageId: null }, { ...all, admin: false }, false],
      ['a page change with neither page nor drive', { pageId: null, driveId: null }, all, false],
      ['a visibility change', { writes: { isPrivate: true } }, { ...none, edit: true, share: true }, true],
      ['a visibility change without share', { writes: { isPrivate: true } }, { ...all, share: false }, false],
      ['a visibility write that changes nothing', { writes: { isPrivate: false } }, { ...none, edit: true }, true],
      ['putting a page in the trash', { writes: { isTrashed: true } }, { ...none, edit: true, remove: true }, true],
      ['putting a page in the trash without delete', { writes: { isTrashed: true } }, { ...all, remove: false }, false],
      ['taking a page out of the trash without delete', { operation: 'trash', writes: { isTrashed: false }, inTrash: true }, { ...all, remove: false }, false],
      ['taking a page out of the trash', { operation: 'trash', writes: { isTrashed: false }, inTrash: true }, { ...none, edit: true, remove: true }, true],
      ['their own new page, by edit', { operation: 'create', writes: { isTrashed: true } }, { ...none, edit: true }, true],
      ['their own new page without view or edit', { operation: 'create', writes: { isTrashed: true } }, none, false],
      ['an agent change', { resourceType: 'agent' }, { ...none, edit: true }, true],
      ['an agent change without edit', { resourceType: 'agent' }, { ...all, edit: false }, false],
      ['the reach of an agent', { resourceType: 'agent', writes: { userScopedAccess: true } }, { ...none, edit: true, owner: true }, true],
      ['the reach of an agent without owning the drive', { resourceType: 'agent', writes: { userScopedAccess: true } }, { ...all, owner: false }, false],
      ['a sharing change', { resourceType: 'permission' }, { ...none, share: true }, true],
      ['a sharing change without share', { resourceType: 'permission' }, { ...all, share: false }, false],
      ['a member change', { resourceType: 'member', pageId: null }, { ...none, admin: true }, true],
      ['a member change without an admin role', { resourceType: 'member', pageId: null }, { ...all, admin: false }, false],
      ['a role change without an admin role', { resourceType: 'role', pageId: null }, { ...all, admin: false }, false],
      ['a drive change', { ...drive, writes: { name: 'Before' } }, { ...none, admin: true }, true],
      ['a drive change without an admin role', drive, { ...all, admin: false }, false],
      ['the owner of a drive', { ...drive, writes: { ownerId: 'user_789' } }, { ...none, admin: true, lead: true }, true],
      ['the owner of a drive without lead authority', { ...drive, writes: { ownerId: 'user_789' } }, { ...all, lead: false }, false],
      ['an AI chat message', message, { ...none, edit: true, chat: true }, true],
      ['an AI chat message without its conversation', message, { ...all, chat: false }, false],
      ['an AI chat message without edit on its page', message, { ...all, edit: false }, false],
      ['their own channel message', channel, { ...none, edit: true }, true],
      ['their own channel message without edit on the channel', channel, { ...all, edit: false }, false],
      ['a type with no rule', { resourceType: 'user' }, all, false],
    ] satisfies [string, Partial<ActivityForPermissionCheck> & { inTrash?: boolean }, typeof none, boolean][])(
      'given their own change, %s, should answer from the access held now',
      async (_what, { inTrash = false, ...activity }: Partial<ActivityForPermissionCheck> & { inTrash?: boolean }, access, expected) => {
        row.isTrashed = inTrash;
        (canUserEditPage as Mock).mockResolvedValue(access.edit);
        (canUserSharePage as Mock).mockResolvedValue(access.share);
        (canUserDeletePage as Mock).mockResolvedValue(access.remove);
        (canUserViewPage as Mock).mockResolvedValue(access.view);
        (isDriveOwnerOrAdmin as Mock).mockResolvedValue(access.admin);
        (checkDriveAccess as Mock).mockResolvedValue({ isOwner: access.owner });
        (loadDriveLeadAuthority as Mock).mockResolvedValue({ allowed: access.lead });
        (canAccessConversation as Mock).mockResolvedValue(access.chat);
        for (const context of ['user_dashboard', 'ai_tool'] as const) {
          const result = await canUserRollback(credentialActor(mockUserId, null), createActivity({ isAiGenerated: true, ...activity }), context);
          expect(result.canRollback).toBe(expected);
        }
      },
    );

    it.each([
      ["someone else's shared chat", mockOtherUserId, true, true],
      ["someone else's shared chat that was deleted", mockOtherUserId, false, false],
      ['their own chat that was deleted', mockUserId, false, true],
    ])('given a message in %s, should answer from the chat as it is now', async (_what, chatOwnerId, isActive, expected) => {
      const before = { ...row };
      Object.assign(row, { userId: chatOwnerId, isActive, isShared: true });
      try {
        (canUserEditPage as Mock).mockResolvedValue(true);
        (canAccessConversation as Mock).mockResolvedValue(true);
        const result = await canUserRollback(credentialActor(mockUserId, null), createActivity(message), 'page');
        expect(result.canRollback).toBe(expected);
      } finally {
        Object.assign(row, before);
      }
    });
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
