import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { POST } from '../route';
import type { DriveRelationship } from '@pagespace/lib/permissions/drive-relationship';
import { loadUserDriveRelationships } from '@pagespace/lib/permissions/drive-relationship-loader';

const NONE: DriveRelationship = { isOwner: false, membership: null };
const asMember = (role: 'OWNER' | 'ADMIN' | 'MEMBER', source: 'invite' | 'org' = 'invite'): DriveRelationship => ({
  isOwner: false,
  membership: { role, customRoleId: null, source, auditOrgAdminPrivateAccess: false, openDriveFloor: null },
});
/** What loadUserDriveRelationships answers for the transfer target (the lead is always the lead). */
let targetRelationship: DriveRelationship = NONE;
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock dependencies
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      drives: {
        findFirst: vi.fn(),
      },
      driveMembers: {
        findFirst: vi.fn(),
      },
    },
    delete: vi.fn(),
    update: vi.fn(),
    // The drive delete runs in a transaction now — its chat history has to go
    // with it, and the two must not be able to half-happen. The tx exposes the
    // same `delete` mock the assertions already inspect.
    transaction: vi.fn(),
  },
}));
// A collaborator with its own live-DB coverage — see
// `apps/web/src/lib/repositories/__tests__/chat-mutation-matrix.integration.test.ts`.
const { mockReattributeOwnerStorage, mockLockedDrive } = vi.hoisted(() => ({ mockReattributeOwnerStorage: vi.fn(), mockLockedDrive: vi.fn() }));
vi.mock('@pagespace/lib/services/storage-limits', () => ({ reattributeDriveOwnerStorageInTx: mockReattributeOwnerStorage }));
vi.mock('@pagespace/lib/repositories/conversation-cleanup', () => ({
  deleteConversationsForDrive: vi.fn().mockResolvedValue({ conversations: 0, messages: 0 }),
}));
// The transfer write (owner change + the previous owner's Imago grant revocation)
// has its own live-DB coverage in
// `packages/lib/src/agents/__tests__/grant-imago-agents.integration.test.ts`.
// Covered in lib/canvas/__tests__/remove-published-files.integration.test.ts.
// Covered on real Postgres in lib/canvas/__tests__/remove-published-files.integration.test.ts.
vi.mock('@pagespace/lib/repositories/still-published', () => ({ lockUnpublishedDrives: vi.fn(), DriveStillPublishedError: class extends Error {} }));
vi.mock('@/lib/drives/drive-trash-sites', () => ({ purgeDriveSites: vi.fn() }));
vi.mock('@pagespace/lib/services/drive-service', () => ({
  transferDriveOwnership: vi.fn(),
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ field, value, type: 'eq' })),
  and: vi.fn((...args: unknown[]) => ({ args, type: 'and' })),
  isNotNull: vi.fn((field: unknown) => ({ field, type: 'isNotNull' })),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  drives: {},
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { acceptedAt: 'driveMembers.acceptedAt' },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: {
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

// The org-aware relationship answers who is an ADMIN (its pure role decisions stay real).
vi.mock('@pagespace/lib/permissions/drive-relationship-loader', () => ({
  loadUserDriveRelationships: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
}));

vi.mock('@/lib/auth/request-actor', () => ({ actorFromAuth: vi.fn(() => ({ userId: 'user_123' })) }));

const mockMintDriveAvatarToken = vi.hoisted(() => vi.fn());
const mockCallDriveAvatarStorage = vi.hoisted(() => vi.fn());
vi.mock('@/lib/drives/drive-avatar-storage', () => ({
  mintDriveAvatarToken: (...args: unknown[]) => mockMintDriveAvatarToken(...args),
  callDriveAvatarStorage: (...args: unknown[]) => mockCallDriveAvatarStorage(...args),
}));

// Mock activity logger (boundary)
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn(),
  logDriveActivity: vi.fn(),
}));

import { db } from '@pagespace/db/db';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { getActorInfo, logDriveActivity } from '@pagespace/lib/monitoring/activity-logger';
import { transferDriveOwnership } from '@pagespace/lib/services/drive-service';

// Helper to create mock SessionAuthResult
const mockWebAuth = (userId: string, tokenVersion = 0): SessionAuthResult => ({
  userId,
  tokenVersion,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

// Helper to create mock AuthError
const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

// Helper to create mock drive
const mockDrive = (overrides: { id: string; name: string; ownerId?: string }) => ({
  id: overrides.id,
  name: overrides.name,
  slug: overrides.id,
  ownerId: overrides.ownerId ?? 'user_123',
  createdAt: new Date(),
  updatedAt: new Date(),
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

describe('POST /api/account/handle-drive', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';
  const mockNewOwnerId = 'admin_456';

  // Helper to setup the ownership transfer mock
  const setupTransferMock = () => {
    vi.mocked(transferDriveOwnership).mockResolvedValue(undefined);
    return vi.mocked(transferDriveOwnership);
  };

  // Helper to setup update mock. The route updates inside a transaction, so
  // the tx handed to the callback carries the same `update` chain — the
  // assertions below inspect that one mock either way.
  const setupUpdateMock = () => {
    const whereMock = vi.fn().mockResolvedValue(undefined);
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);
    return whereMock;
  };

  // Helper to setup delete mock. The route deletes inside a transaction, so
  // the tx handed to the callback carries the same `delete` chain — the
  // assertions below inspect that one mock either way.
  const setupDeleteMock = () => {
    const whereMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.delete).mockReturnValue({ where: whereMock } as unknown as ReturnType<typeof db.delete>);
    return whereMock;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockMintDriveAvatarToken.mockResolvedValue(null);

    // The transfer re-reads the drive row under FOR UPDATE inside its transaction (D-OW-64).
    const lockedSelect = { from: () => ({ where: () => ({ for: () => mockLockedDrive() }) }) };
    vi.mocked(db.transaction).mockImplementation(async (fn) =>
      fn({ delete: db.delete, update: db.update, select: () => lockedSelect } as unknown as Parameters<typeof fn>[0]),
    );
    mockReattributeOwnerStorage.mockResolvedValue([]);
    mockLockedDrive.mockResolvedValue([{ ownerId: 'user_123', orgId: null }]);

    // Setup default auth success
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(
      mockWebAuth(mockUserId)
    );
    vi.mocked(isAuthError).mockReturnValue(false);

    // Setup default drive owned by user
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(
      mockDrive({ id: mockDriveId, name: 'Test Drive', ownerId: mockUserId })
    );

    // Setup default: the transfer target is an accepted ADMIN
    targetRelationship = asMember('ADMIN');
    vi.mocked(loadUserDriveRelationships).mockImplementation(async (userId, drives) => new Map(drives.map((drive) => [drive.id,
      drive.ownerId === userId ? { isOwner: true, membership: null } : targetRelationship])));

    // Setup default database operations
    setupTransferMock();
    setupDeleteMock();

    // Setup default actor info for activity logging
    vi.mocked(getActorInfo).mockResolvedValue({
      actorEmail: 'test@example.com',
      actorDisplayName: 'Test User',
    });
  });

  describe('validation', () => {
    it('should reject request without driveId', async () => {
      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ action: 'delete' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Drive ID and action are required');
    });

    it('should reject request without action', async () => {
      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Drive ID and action are required');
    });

    it('should reject invalid action', async () => {
      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'archive' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid action. Must be "delete" or "transfer"');
    });

    it('should reject transfer without newOwnerId', async () => {
      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'transfer' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('New owner ID is required for transfer action');
    });
  });

  describe('authentication and authorization', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(
        mockAuthError(401)
      );

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      });

      const response = await POST(request);

      expect(response.status).toBe(401);
    });

    it('should return 404 when drive not found', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Drive not found');
    });

    it('should return 403 when user is not drive owner', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(
        mockDrive({ id: mockDriveId, name: 'Test Drive', ownerId: 'different_user' })
      );

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('You are not the owner of this drive');
    });
  });

  describe('transfer action', () => {
    it('should successfully transfer ownership to admin', async () => {
      const transferMock = setupTransferMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.action).toBe('transfer');
      expect(body.message).toContain('transferred successfully');
      expect(transferMock).toHaveBeenCalledTimes(1);
      expect(transferMock).toHaveBeenCalledWith(mockDriveId, mockUserId, mockNewOwnerId, expect.anything());
      expect(loggers.auth.info).toHaveBeenCalledWith(
        `Drive ownership transferred: drive_abc from user_123 to admin_456`
      );
    });

    it('WAL-9 (partial) a drive moved into an org (or handed elsewhere) between the check and the write is refused 409 under the row lock — no owner change, no bytes moved (D-OW-64)', async () => {
      const updateMock = setupUpdateMock();
      mockLockedDrive.mockResolvedValue([{ ownerId: 'user_123', orgId: 'org-northwind' }]);

      const response = await POST(new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'transfer', newOwnerId: mockNewOwnerId }),
      }));

      expect(response.status).toBe(409);
      expect(updateMock).not.toHaveBeenCalled();
      expect(mockReattributeOwnerStorage).not.toHaveBeenCalled();
    });

    it('WAL-9 (partial) moves the personal drive\'s stored bytes to the new owner\'s quota in the same transaction as the owner change', async () => {
      setupUpdateMock();

      const response = await POST(new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'transfer', newOwnerId: mockNewOwnerId }),
      }));

      expect(response.status).toBe(200);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(mockReattributeOwnerStorage).toHaveBeenCalledWith(expect.anything(), { driveId: mockDriveId, fromUserId: mockUserId, toUserId: mockNewOwnerId });
    });

    it('rejects transfer of a Home drive with 403 (Home stays bound to its owner)', async () => {
      const transferMock = setupTransferMock();
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({
        ...mockDrive({ id: mockDriveId, name: 'Home', ownerId: mockUserId }),
        kind: 'HOME' as const,
      });

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Your Home drive cannot be transferred to another user.');
      expect(transferMock).not.toHaveBeenCalled();
    });

    it.each(['delete', 'transfer'] as const)(
      'D-OW-7 refuses to %s an org drive the person leads: it passes to the org Owner instead',
      async (action) => {
        const updateMock = setupUpdateMock();
        const deleteMock = setupDeleteMock();
        vi.mocked(db.query.drives.findFirst).mockResolvedValue({
          ...mockDrive({ id: mockDriveId, name: 'Product', ownerId: mockUserId }),
          orgId: 'org-northwind',
        });

        const request = new Request('https://example.com/api/account/handle-drive', {
          method: 'POST',
          body: JSON.stringify({ driveId: mockDriveId, action, newOwnerId: mockNewOwnerId }),
        });

        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(409);
        expect(body.error).toBe(
          'This drive belongs to an organization. When you delete your account, the organization Owner becomes its lead.'
        );
        expect(updateMock).not.toHaveBeenCalled();
        expect(deleteMock).not.toHaveBeenCalled();
      }
    );

    it('still allows DELETE of a Home drive (account-deletion prep; cascade would remove it anyway)', async () => {
      const deleteMock = setupDeleteMock();
      vi.mocked(db.query.drives.findFirst).mockResolvedValue({
        ...mockDrive({ id: mockDriveId, name: 'Home', ownerId: mockUserId }),
        kind: 'HOME' as const,
      });

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });

    it('should reject transfer when new owner is not an admin', async () => {
      targetRelationship = NONE;

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('The new owner must be an admin of the drive');
    });

    it('should reject transfer when new owner is not admin role', async () => {
      // NOTE: The production code uses WHERE clause with role='ADMIN'.
      // Mocks don't evaluate WHERE clauses, so we return undefined to simulate
      // what the database returns when no matching ADMIN record is found.
      targetRelationship = NONE;

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('The new owner must be an admin of the drive');
    });

    it('should reject transfer when new owner is in different drive', async () => {
      // NOTE: The production code uses WHERE clause with driveId filter.
      // Mocks don't evaluate WHERE clauses, so we return undefined to simulate
      // what the database returns when no matching record is found for this drive.
      targetRelationship = NONE;

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);

      // The query filters by driveId, so this should return null
      expect(response.status).toBe(400);
    });

    // Review C2 — borderline-CRIT. A leaving owner used to be able to transfer
    // ownership to a never-accepted invitee. This test pins the gate that
    // refuses pending admins as transfer targets.
    it('rejects transfer to pending admin (acceptedAt IS NULL) — adversarial drive-ownership-transfer-to-pending-admin path', async () => {
      // Simulate the gate filtering the pending row out — the query now
      // requires acceptedAt IS NOT NULL so the pending admin is invisible.
      targetRelationship = NONE;

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);

      // The org-aware relationship reads ACCEPTED rows only: a pending ADMIN is no membership.
      expect(response.status).toBe(400);
      expect(db.query.driveMembers.findFirst).not.toHaveBeenCalled();
    });

    it('rejects transfer to a plain MEMBER, and to a personal drive\'s former OWNER row (only an ADMIN qualifies, as before)', async () => {
      for (const rel of [asMember('MEMBER'), asMember('OWNER')]) {
        targetRelationship = rel;
        const response = await POST(new Request('https://example.com/api/account/handle-drive', {
          method: 'POST',
          body: JSON.stringify({ driveId: mockDriveId, action: 'transfer', newOwnerId: mockNewOwnerId }),
        }));
        expect(response.status).toBe(400);
      }
    });

    it('asks the relationship about the transfer target on the drive row it loaded', async () => {
      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'transfer', newOwnerId: mockNewOwnerId }),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(loadUserDriveRelationships).toHaveBeenCalledWith(mockNewOwnerId, [expect.objectContaining({ id: mockDriveId, ownerId: mockUserId })]);
      expect(db.query.driveMembers.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('delete action', () => {
    it('should successfully delete drive', async () => {
      const deleteMock = setupDeleteMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'delete',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.action).toBe('delete');
      expect(body.message).toContain('deleted successfully');
      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(loggers.auth.info).toHaveBeenCalledWith(
        `Drive deleted during account deletion preparation: drive_abc by user_123`
      );
    });

    it('should empty the drive image folder once the drive is gone', async () => {
      const deleteMock = setupDeleteMock();
      mockMintDriveAvatarToken.mockResolvedValueOnce('drive-token');
      mockCallDriveAvatarStorage.mockResolvedValueOnce(new Response(null, { status: 200 }));

      const response = await POST(new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      }));

      expect(response.status).toBe(200);
      expect(mockCallDriveAvatarStorage).toHaveBeenCalledWith(mockDriveId, 'drive-token', { method: 'DELETE' });
      expect(deleteMock.mock.invocationCallOrder[0]).toBeLessThan(mockCallDriveAvatarStorage.mock.invocationCallOrder[0]);
    });

    it('should still delete the drive when its image folder cannot be emptied', async () => {
      const deleteMock = setupDeleteMock();
      mockMintDriveAvatarToken.mockResolvedValueOnce('drive-token');
      mockCallDriveAvatarStorage.mockRejectedValueOnce(new Error('processor down'));

      const response = await POST(new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({ driveId: mockDriveId, action: 'delete' }),
      }));

      expect(response.status).toBe(200);
      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(loggers.auth.warn).toHaveBeenCalledWith('Drive avatar folder was not removed', { driveId: mockDriveId });
    });

    it('should not require newOwnerId for delete action', async () => {
      const deleteMock = setupDeleteMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'delete',
          // No newOwnerId
        }),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(deleteMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('error handling', () => {
    it('should handle database errors gracefully', async () => {
      const whereMock = vi.fn().mockRejectedValueOnce(new Error('Database connection lost'));
      vi.mocked(db.delete).mockReturnValue({ where: whereMock } as unknown as ReturnType<typeof db.delete>);

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'delete',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to handle drive');
      const errorCallArgs = vi.mocked(loggers.auth.error).mock.calls[0];
      expect(errorCallArgs[0]).toBe('Error handling drive:');
      expect(errorCallArgs[1]).toBeInstanceOf(Error);
      expect((errorCallArgs[1] as Error).message).toBe('Database connection lost');
    });

    it('should handle transfer database errors', async () => {
      vi.mocked(transferDriveOwnership).mockRejectedValueOnce(new Error('Update failed'));

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to handle drive');
    });
  });

  describe('activity logging boundary', () => {
    it('should log ownership_transfer with previous and new ownerId on successful transfer', async () => {
      setupTransferMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(logDriveActivity).toHaveBeenCalledWith(
        mockUserId,
        'ownership_transfer',
        {
          id: mockDriveId,
          name: 'Test Drive',
        },
        {
          actorEmail: 'test@example.com',
          actorDisplayName: 'Test User',
          previousValues: { ownerId: mockUserId },
          newValues: { ownerId: mockNewOwnerId },
        }
      );
    });

    it('should call getActorInfo with userId on transfer', async () => {
      setupTransferMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(getActorInfo).toHaveBeenCalledWith(mockUserId);
    });

    it('should NOT log activity when authentication fails', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(logDriveActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when drive not found', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(logDriveActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when user is not drive owner', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(
        mockDrive({ id: mockDriveId, name: 'Test Drive', ownerId: 'different_user' })
      );

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(logDriveActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when new owner is not admin', async () => {
      targetRelationship = NONE;

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'transfer',
          newOwnerId: mockNewOwnerId,
        }),
      });

      await POST(request);

      expect(logDriveActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity for delete action', async () => {
      setupDeleteMock();

      const request = new Request('https://example.com/api/account/handle-drive', {
        method: 'POST',
        body: JSON.stringify({
          driveId: mockDriveId,
          action: 'delete',
        }),
      });

      await POST(request);

      expect(logDriveActivity).not.toHaveBeenCalled();
    });
  });
});
