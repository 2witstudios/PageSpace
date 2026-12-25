/**
 * Contract tests for /api/pages/[pageId]/permissions
 *
 * These tests verify the route handler's contract:
 * - Request validation → appropriate error responses
 * - Zero-trust function delegation → correct parameters passed
 * - Response mapping → function results mapped to HTTP responses
 * - Side effects → notifications with correct payload essentials
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { GET, POST, DELETE } from '../route';
import type { SessionAuthResult, AuthError, EnforcedAuthError, EnforcedAuthSuccess } from '@/lib/auth';
import type {
  GetPermissionsResult,
  PermissionEntry,
} from '@/services/api';
import type { GrantResult, RevokeResult } from '@pagespace/lib/permissions/permission-mutations';

// Mock service boundary for GET (still uses permissionManagementService)
vi.mock('@/services/api', () => ({
  permissionManagementService: {
    canUserViewPermissions: vi.fn(),
    getPagePermissions: vi.fn(),
  },
  rolePermissionService: {
    getPageRoleGrants: vi.fn().mockResolvedValue([]),
  },
}));

// Mock auth boundary - different auth for GET vs POST/DELETE
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  authenticateWithEnforcedContext: vi.fn(),
  isAuthError: vi.fn((result) => 'error' in result),
  isEnforcedAuthError: vi.fn((result) => 'error' in result),
}));

vi.mock('@pagespace/lib/notifications/notifications', () => ({
    createPermissionNotification: vi.fn(),
}));

// Mock zero-trust functions
vi.mock('@pagespace/lib/audit/audit-log', () => ({
    audit: vi.fn(),
    auditRequest: vi.fn(),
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
vi.mock('@pagespace/lib/permissions/permission-mutations', () => ({
    grantPagePermission: vi.fn(),
    revokePagePermission: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      pages: {
        findFirst: vi.fn().mockResolvedValue({ driveId: 'drive_123', title: 'Test Page' }),
      },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
}));

// Mock websocket utilities for broadcast. Revocation kicking is now
// centralized inside revokePagePermission itself (#2158,
// @pagespace/lib/permissions/revocation-kick) — the route no longer calls a
// kick function directly, so revokePagePermission's own mock below is what
// this route's kick behavior delegates to.
vi.mock('@/lib/websocket', () => ({
  broadcastPageEvent: vi.fn().mockResolvedValue(undefined),
  broadcastPageTreeChanged: vi.fn().mockResolvedValue(undefined),
  createPageEventPayload: vi.fn((driveId, pageId, operation) => ({ driveId, pageId, operation })),
}));

import { permissionManagementService } from '@/services/api';
import { authenticateRequestWithOptions, authenticateWithEnforcedContext } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { broadcastPageTreeChanged } from '@/lib/websocket';
import { createPermissionNotification } from '@pagespace/lib/notifications/notifications';
import { grantPagePermission, revokePagePermission } from '@pagespace/lib/permissions/permission-mutations';

// Test helpers
const mockUserId = 'cluser123456789012345';
const mockPageId = 'clpage123456789012345';
const mockTargetUserId = 'cltarget12345678901234';

const mockWebAuth = (userId: string): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const mockEnforcedAuth = (userId: string): EnforcedAuthSuccess => ({
  ctx: {
    userId,
    sessionId: 'test-session-id',
    userRole: 'user',
    tokenVersion: 0,
    adminRoleVersion: 0,
    scopes: ['*'],
  } as unknown as EnforcedAuthSuccess['ctx'],
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const mockEnforcedAuthError = (status = 401): EnforcedAuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const mockOwner = {
  id: 'owner_123',
  name: 'Owner',
  email: 'owner@example.com',
  image: null,
  accountType: 'human' as const,
};

const mockPermission: PermissionEntry = {
  id: 'perm_123',
  userId: mockTargetUserId,
  canView: true,
  canEdit: false,
  canShare: false,
  canDelete: false,
  grantedBy: 'owner_123',
  grantedAt: new Date(),
  user: {
    id: mockTargetUserId,
    name: 'User',
    email: 'user@example.com',
    image: null,
    accountType: 'human' as const,
  },
};

describe('GET /api/pages/[pageId]/permissions', () => {
  const createRequest = () => {
    return new Request(`https://example.com/api/pages/${mockPageId}/permissions`, {
      method: 'GET',
    });
  };

  const mockParams = Promise.resolve({ pageId: mockPageId });

  const successResult: GetPermissionsResult = {
    success: true,
    owner: mockOwner,
    permissions: [mockPermission],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(permissionManagementService.canUserViewPermissions).mockResolvedValue(true);
    vi.mocked(permissionManagementService.getPagePermissions).mockResolvedValue(successResult);
  });

  describe('authentication', () => {
    it('returns 401 when user is not authenticated', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const response = await GET(createRequest(), { params: mockParams });

      expect(response.status).toBe(401);
      expect(permissionManagementService.getPagePermissions).not.toHaveBeenCalled();
    });
  });

  describe('authorization', () => {
    it('returns 403 when user lacks share permission', async () => {
      vi.mocked(permissionManagementService.canUserViewPermissions).mockResolvedValue(false);

      const response = await GET(createRequest(), { params: mockParams });
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/share|permission/i);
      expect(permissionManagementService.getPagePermissions).not.toHaveBeenCalled();
    });
  });

  describe('permission retrieval', () => {
    it('returns 404 when page does not exist', async () => {
      vi.mocked(permissionManagementService.getPagePermissions).mockResolvedValue({
        success: false,
        error: 'Page not found',
        status: 404,
      });

      const response = await GET(createRequest(), { params: mockParams });
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toMatch(/not found/i);
    });

    it('returns owner and permissions list on success', async () => {
      const response = await GET(createRequest(), { params: mockParams });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.owner.id).toBe('owner_123');
      expect(body.owner.name).toBe('Owner');
      expect(body.owner.email).toBe('owner@example.com');
      expect(body.permissions).toHaveLength(1);
    });

    it('returns empty permissions array when no permissions exist', async () => {
      vi.mocked(permissionManagementService.getPagePermissions).mockResolvedValue({
        success: true,
        owner: mockOwner,
        permissions: [],
      });

      const response = await GET(createRequest(), { params: mockParams });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.permissions).toHaveLength(0);
    });
  });

  describe('error handling', () => {
    it('returns 500 when service throws', async () => {
      vi.mocked(permissionManagementService.canUserViewPermissions).mockRejectedValueOnce(new Error('Service error'));

      const response = await GET(createRequest(), { params: mockParams });
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toMatch(/failed/i);
    });
  });
});

describe('POST /api/pages/[pageId]/permissions', () => {
  const createRequest = (body: Record<string, unknown>) => {
    return new Request(`https://example.com/api/pages/${mockPageId}/permissions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  };

  const mockParams = Promise.resolve({ pageId: mockPageId });

  const grantSuccessResult: GrantResult = {
    ok: true,
    data: { permissionId: 'perm_123', isUpdate: false },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateWithEnforcedContext).mockResolvedValue(mockEnforcedAuth(mockUserId));
    vi.mocked(grantPagePermission).mockResolvedValue(grantSuccessResult);
  });

  describe('authentication', () => {
    it('returns 401 when user is not authenticated', async () => {
      vi.mocked(authenticateWithEnforcedContext).mockResolvedValue(mockEnforcedAuthError(401));

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(401);
      expect(grantPagePermission).not.toHaveBeenCalled();
    });
  });

  describe('validation', () => {
    it('returns 400 when userId is missing', async () => {
      const response = await POST(
        createRequest({ canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 400 when permission flags are invalid types', async () => {
      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: 'yes' }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });
  });

  describe('authorization', () => {
    it('returns 403 when user cannot share page (PAGE_NOT_ACCESSIBLE)', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'PAGE_NOT_ACCESSIBLE', pageId: mockPageId },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/permission|share/i);
    });
  });

  describe('zero-trust function delegation', () => {
    it('passes correct parameters to grantPagePermission', async () => {
      await POST(
        createRequest({
          userId: mockTargetUserId,
          canView: true,
          canEdit: true,
          canShare: false,
          canDelete: false,
        }),
        { params: mockParams }
      );

      expect(grantPagePermission).toHaveBeenCalledWith(
        expect.objectContaining({ userId: mockUserId }),
        expect.objectContaining({
          pageId: mockPageId,
          targetUserId: mockTargetUserId,
          permissions: {
            canView: true,
            canEdit: true,
            canShare: false,
            canDelete: false,
          },
        })
      );
    });
  });

  describe('permission creation', () => {
    it('returns 201 when creating new permission', async () => {
      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(201);
    });

    it('returns 200 when updating existing permission', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: true,
        data: { permissionId: 'perm_123', isUpdate: true },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(200);
    });
  });

  describe('side effects (notifications)', () => {
    it('sends granted notification for new permission', async () => {
      await POST(
        createRequest({
          userId: mockTargetUserId,
          canView: true,
          canEdit: false,
          canShare: false,
          canDelete: false,
        }),
        { params: mockParams }
      );

      expect(createPermissionNotification).toHaveBeenCalledWith(
        mockTargetUserId,
        mockPageId,
        'granted',
        expect.objectContaining({ canView: true }),
        mockUserId
      );
    });

    it('sends updated notification when updating existing permission', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: true,
        data: { permissionId: 'perm_123', isUpdate: true },
      });

      await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(createPermissionNotification).toHaveBeenCalledWith(
        mockTargetUserId,
        mockPageId,
        'updated',
        { canView: true, canEdit: false, canShare: false, canDelete: false },
        mockUserId
      );
    });

    it.each([[false, 1], [true, 0]])('with canView %s, asks the person to reload the drive\'s page tree %i time(s)', async (canView, times) => {
      vi.mocked(broadcastPageTreeChanged).mockClear();
      // @ts-expect-error - partial mock: only the drive is read
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ driveId: 'drive_1' });

      await POST(createRequest({ userId: mockTargetUserId, canView }), { params: mockParams });

      expect(vi.mocked(broadcastPageTreeChanged).mock.calls).toEqual(Array(times).fill(['drive_1', [mockTargetUserId]]));
    });

    it('does NOT send notification when authorization fails', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'PAGE_NOT_ACCESSIBLE', pageId: mockPageId },
      });

      await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(createPermissionNotification).not.toHaveBeenCalled();
    });
  });

  describe('the org guests policy', () => {
    it('POL-2 (partial) X-6 (partial) guests OFF: 403 naming the policy, and no notification', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({ ok: false, error: { code: 'GUEST_POLICY_OFF', message: 'no guests' } });

      const response = await POST(createRequest({ userId: mockTargetUserId, canView: true }), { params: mockParams });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'no guests', code: 'org_policy', policy: 'guests' });
      expect(createPermissionNotification).not.toHaveBeenCalled();
    });

    it('SEAT-9 (partial) [D-OW-33] a lapsed org: 402 org_lapsed with the lapse copy; nothing granted, nothing notified', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({ ok: false, error: { code: 'ORG_LAPSED', message: 'lapsed copy' } });

      const response = await POST(createRequest({ userId: mockTargetUserId, canView: true }), { params: mockParams });

      expect(response.status).toBe(402);
      expect(await response.json()).toEqual({ error: 'lapsed copy', code: 'org_lapsed' });
      expect(createPermissionNotification).not.toHaveBeenCalled();
    });

    it('POL-2 (partial) guests APPROVE: 202 pending approval with the request id; nothing is granted, so nothing is notified', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({ ok: false, error: { code: 'GUEST_APPROVAL_PENDING', holdId: 'hold_1', message: 'waiting' } });

      const response = await POST(createRequest({ userId: mockTargetUserId, canView: true }), { params: mockParams });

      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ kind: 'pending_approval', holdId: 'hold_1', message: 'waiting' });
      expect(createPermissionNotification).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('returns 400 for VALIDATION_FAILED error', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'VALIDATION_FAILED', issues: [{ message: 'Invalid data' }] },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 400 for INVALID_PERMISSION_COMBINATION error', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'INVALID_PERMISSION_COMBINATION', message: 'Cannot grant edit without view' },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: false, canEdit: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 400 for SELF_PERMISSION_DENIED error', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'SELF_PERMISSION_DENIED', reason: 'Cannot modify own permissions' },
      });

      const response = await POST(
        createRequest({ userId: mockUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 403 for INSUFFICIENT_PERMISSION error', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'INSUFFICIENT_PERMISSION' },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(403);
    });

    it('returns 500 for unknown error code (default case)', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'UNKNOWN_ERROR' },
      } as never);

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Permission operation failed');
    });

    it('returns 404 when target user not found', async () => {
      vi.mocked(grantPagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'USER_NOT_FOUND', userId: mockTargetUserId },
      });

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );

      expect(response.status).toBe(404);
    });

    it('returns 500 when function throws', async () => {
      vi.mocked(grantPagePermission).mockRejectedValueOnce(new Error('Service error'));

      const response = await POST(
        createRequest({ userId: mockTargetUserId, canView: true }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toMatch(/failed/i);
    });
  });
});

describe('DELETE /api/pages/[pageId]/permissions', () => {
  const createRequest = (body: Record<string, unknown>) => {
    return new Request(`https://example.com/api/pages/${mockPageId}/permissions`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  };

  const mockParams = Promise.resolve({ pageId: mockPageId });

  const revokeSuccessResult: RevokeResult = {
    ok: true,
    data: { revoked: true, permissionId: 'perm_123' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateWithEnforcedContext).mockResolvedValue(mockEnforcedAuth(mockUserId));
    vi.mocked(revokePagePermission).mockResolvedValue(revokeSuccessResult);
  });

  describe('authentication', () => {
    it('returns 401 when user is not authenticated', async () => {
      vi.mocked(authenticateWithEnforcedContext).mockResolvedValue(mockEnforcedAuthError(401));

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(response.status).toBe(401);
      expect(revokePagePermission).not.toHaveBeenCalled();
    });
  });

  describe('authorization', () => {
    it('returns 403 when user cannot manage page (PAGE_NOT_ACCESSIBLE)', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'PAGE_NOT_ACCESSIBLE', pageId: mockPageId },
      });

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toMatch(/permission|manage/i);
    });
  });

  describe('zero-trust function delegation', () => {
    it('passes correct parameters to revokePagePermission', async () => {
      await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(revokePagePermission).toHaveBeenCalledWith(
        expect.objectContaining({ userId: mockUserId }),
        expect.objectContaining({
          pageId: mockPageId,
          targetUserId: mockTargetUserId,
        })
      );
    });
  });

  describe('permission deletion', () => {
    it('returns 200 with success on successful deletion', async () => {
      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it('returns 200 even when permission did not exist (idempotent)', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: true,
        data: { revoked: false, reason: 'not_found' },
      });

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });
  });

  describe('side effects (notifications)', () => {
    it('sends revoked notification on successful deletion', async () => {
      await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(createPermissionNotification).toHaveBeenCalledWith(
        mockTargetUserId,
        mockPageId,
        'revoked',
        {},
        mockUserId
      );
    });

    it('does NOT send notification when permission did not exist', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: true,
        data: { revoked: false, reason: 'not_found' },
      });

      await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(createPermissionNotification).not.toHaveBeenCalled();
    });

    it('does NOT send notification when authorization fails', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'PAGE_NOT_ACCESSIBLE', pageId: mockPageId },
      });

      await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(createPermissionNotification).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('returns 400 for VALIDATION_FAILED error', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'VALIDATION_FAILED', issues: [{ message: 'Missing userId' }] },
      });

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 400 for SELF_PERMISSION_DENIED error', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'SELF_PERMISSION_DENIED', reason: 'Cannot revoke own permissions' },
      });

      const response = await DELETE(
        createRequest({ userId: mockUserId }),
        { params: mockParams }
      );

      expect(response.status).toBe(400);
    });

    it('returns 403 for INSUFFICIENT_PERMISSION error', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'INSUFFICIENT_PERMISSION' },
      });

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );

      expect(response.status).toBe(403);
    });

    it('returns 500 for unknown error code (default case)', async () => {
      vi.mocked(revokePagePermission).mockResolvedValue({
        ok: false,
        error: { code: 'UNKNOWN_ERROR' },
      } as never);

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Permission operation failed');
    });

    it('returns 500 when function throws', async () => {
      vi.mocked(revokePagePermission).mockRejectedValueOnce(new Error('Service error'));

      const response = await DELETE(
        createRequest({ userId: mockTargetUserId }),
        { params: mockParams }
      );
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toMatch(/failed/i);
    });
  });
});
