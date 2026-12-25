import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { GET, PATCH, DELETE } from '../route';
import type { SessionAuthResult, AuthError } from '@/lib/auth';
import type { DriveRoleAccessInfo, DriveRole, RolePermissions } from '@pagespace/lib/services/drive-role-service';

// ============================================================================
// Contract Tests for /api/drives/[driveId]/roles/[roleId]
//
// These tests mock at the SERVICE SEAM level, NOT at the ORM/query-builder level.
// ============================================================================

vi.mock('@pagespace/lib/audit/audit-log', () => ({
    audit: vi.fn(),
    auditRequest: vi.fn(),
}));
vi.mock('@pagespace/lib/services/drive-role-service', async () => {
    const actual = await vi.importActual<typeof import('@pagespace/lib/services/drive-role-service')>(
      '@pagespace/lib/services/drive-role-service'
    );
    return {
      ...actual,
      checkDriveAccessForRoles: vi.fn(),
      getRoleById: vi.fn(),
      updateDriveRole: vi.fn(),
      deleteDriveRole: vi.fn(),
      validateRolePermissions: vi.fn(),
    };
});

// Its behaviour is covered by ../../../__tests__/role-change-live-access.integration.test.ts
vi.mock('@/services/api/close-role-access', () => ({
  closingLostPages: (_driveId: string, write: () => Promise<unknown>) => write(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  checkMCPDriveScope: vi.fn(),
}));

import { checkDriveAccessForRoles, getRoleById, updateDriveRole, deleteDriveRole, validateRolePermissions, OpenRoleFloorError } from '@pagespace/lib/services/drive-role-service';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope } from '@/lib/auth';

// ============================================================================
// Test Fixtures
// ============================================================================

const mockWebAuth = (userId: string, tokenVersion = 0): SessionAuthResult => ({
  userId,
  tokenVersion,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const createDriveFixture = (overrides: { id: string; name: string; ownerId?: string }) => ({
  id: overrides.id,
  name: overrides.name,
  slug: overrides.name.toLowerCase().replace(/\s+/g, '-'),
  ownerId: overrides.ownerId ?? 'user_123',
});

const createAccessFixture = (overrides: Partial<DriveRoleAccessInfo>): DriveRoleAccessInfo => ({
  isOwner: overrides.isOwner ?? false,
  isAdmin: overrides.isAdmin ?? false,
  isMember: overrides.isMember ?? false,
  drive: overrides.drive ?? null,
});

const createRoleFixture = (overrides: {
  id: string;
  name: string;
  driveId: string;
  position?: number;
  isDefault?: boolean;
  permissions?: RolePermissions;
}): DriveRole => ({
  id: overrides.id,
  driveId: overrides.driveId,
  name: overrides.name,
  description: null,
  color: '#000000',
  isDefault: overrides.isDefault ?? false,
  permissions: overrides.permissions ?? { page_1: { canView: true, canEdit: false, canShare: false } },
  driveWidePermissions: null,
  position: overrides.position ?? 0,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
});

const createContext = (driveId: string, roleId: string) => ({
  params: Promise.resolve({ driveId, roleId }),
});

// ============================================================================
// GET /api/drives/[driveId]/roles/[roleId] - Contract Tests
// ============================================================================

describe('GET /api/drives/[driveId]/roles/[roleId]', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';
  const mockRoleId = 'role_xyz';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(401);
    });
  });

  describe('authorization', () => {
    it('should return 404 when drive not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({ drive: null }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Drive not found');
    });

    it('should return 403 when user is not owner or member', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isMember: false,
        drive: createDriveFixture({ id: mockDriveId, name: 'Other', ownerId: 'other_user' }),
      }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Not a member of this drive');
    });
  });

  describe('service integration', () => {
    it('should call checkDriveAccessForRoles with driveId and userId', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Test', driveId: mockDriveId })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      await GET(request, createContext(mockDriveId, mockRoleId));

      expect(checkDriveAccessForRoles).toHaveBeenCalledWith(mockDriveId, expect.objectContaining({ userId: mockUserId }));
    });

    it('should call getRoleById with driveId and roleId', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Test', driveId: mockDriveId })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      await GET(request, createContext(mockDriveId, mockRoleId));

      expect(getRoleById).toHaveBeenCalledWith(mockDriveId, mockRoleId);
    });
  });

  describe('response contract', () => {
    it('should return 404 when role not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(null);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe(`Role "${mockRoleId}" not found in this drive`);
    });

    // Issue #2470: `get_drive_role "member"` / `roles get <driveId> member` can
    // only ever miss here — system roles are not rows in drive_roles — so the
    // 404 names where they do live rather than leaving a dead end.
    it('should point a SYSTEM role name at where system roles actually live', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(null);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/member`);
      const response = await GET(request, createContext(mockDriveId, 'member'));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toMatch(/system role/i);
      expect(body.error).toMatch(/drive membership/i);
    });

    it('should return role when user is owner', async () => {
      const role = createRoleFixture({ id: mockRoleId, name: 'Editor', driveId: mockDriveId });

      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(role);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.role).toMatchObject({
        id: mockRoleId,
        name: 'Editor',
      });
    });

    it('should return role when user is member', async () => {
      const role = createRoleFixture({ id: mockRoleId, name: 'Viewer', driveId: mockDriveId });

      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Shared', ownerId: 'other_user' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(role);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(200);
    });
  });

  describe('error handling', () => {
    it('should return 500 when service throws', async () => {
      vi.mocked(checkDriveAccessForRoles).mockRejectedValueOnce(new Error('Database error'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`);
      const response = await GET(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to fetch role');
    });
  });
});

// ============================================================================
// PATCH /api/drives/[driveId]/roles/[roleId] - Contract Tests
// ============================================================================

describe('PATCH /api/drives/[driveId]/roles/[roleId]', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';
  const mockRoleId = 'role_xyz';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(validateRolePermissions).mockReturnValue(true);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(401);
    });

    it('should require CSRF for write operations', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockResolvedValue({
        role: createRoleFixture({ id: mockRoleId, name: 'Updated', driveId: mockDriveId }),
        previousRole: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(authenticateRequestWithOptions).toHaveBeenCalledWith(
        request,
        { allow: ['session', 'mcp'], requireCSRF: true }
      );
    });
  });

  describe('authorization', () => {
    it('should return 404 when drive not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({ drive: null }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Drive not found');
    });

    it('should return 403 when user is not owner or admin', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isAdmin: false,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Other', ownerId: 'other_user' }),
      }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Only owners and admins can update roles');
    });

    it('should allow admin to update role', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isAdmin: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Shared', ownerId: 'other_user' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockResolvedValue({
        role: createRoleFixture({ id: mockRoleId, name: 'Updated', driveId: mockDriveId }),
        previousRole: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(200);
    });
  });

  describe('validation', () => {
    beforeEach(() => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
    });

    it('should reject empty name', async () => {
      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: '   ' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Role name must be between 1 and 50 characters');
    });

    it('should reject name longer than 50 characters', async () => {
      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'a'.repeat(51) }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Role name must be between 1 and 50 characters');
    });

    it('should reject invalid permissions structure', async () => {
      vi.mocked(validateRolePermissions).mockReturnValue(false);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ permissions: 'invalid' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid permissions structure');
    });
  });

  describe('service integration', () => {
    it('should call updateDriveRole with correct parameters', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockResolvedValue({
        role: createRoleFixture({ id: mockRoleId, name: 'Updated', driveId: mockDriveId }),
        previousRole: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Updated',
          description: 'New description',
          color: '#ff0000',
          isDefault: true,
        }),
      });
      await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(updateDriveRole).toHaveBeenCalledWith(mockDriveId, mockRoleId, {
        name: 'Updated',
        description: 'New description',
        color: '#ff0000',
        isDefault: true,
        permissions: undefined,
      }, expect.any(Function));
    });
  });

  // ==========================================================================
  // permissionsPatch (read-merge-write) — regression coverage for #1765:
  // a single-page PATCH must never wipe another page's per-page grant.
  // ==========================================================================
  describe('permissionsPatch (read-merge-write)', () => {
    beforeEach(() => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(updateDriveRole).mockResolvedValue({
        role: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }),
        previousRole: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });
    });

    it('forwards permissionsPatch to updateDriveRole untouched so the merge happens under the service\'s row lock, not against this unlocked read', async () => {
      // updateDriveRole now merges permissionsPatch against the role row it
      // locks inside its own transaction; the route must not pre-merge
      // against `existingRole` (an unlocked read) and pass a full `permissions`
      // replace, which would reintroduce the read-modify-write race permissionsPatch
      // exists to prevent (#1425).
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({
          id: mockRoleId,
          name: 'Original',
          driveId: mockDriveId,
          permissions: {
            page_1: { canView: true, canEdit: true, canShare: false },
          },
        })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          permissionsPatch: {
            page_2: { canView: true, canEdit: false, canShare: false },
          },
        }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(200);
      expect(updateDriveRole).toHaveBeenCalledWith(mockDriveId, mockRoleId, expect.objectContaining({
        permissionsPatch: {
          page_2: { canView: true, canEdit: false, canShare: false },
        },
      }), expect.any(Function));
      const call = vi.mocked(updateDriveRole).mock.calls[0][2];
      expect(call.permissions).toBeUndefined();
    });

    it('forwards a null patch entry (prune) to updateDriveRole untouched', async () => {
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({
          id: mockRoleId,
          name: 'Original',
          driveId: mockDriveId,
          permissions: {
            page_1: { canView: true, canEdit: true, canShare: false },
            page_2: { canView: true, canEdit: false, canShare: false },
          },
        })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          permissionsPatch: { page_1: null },
        }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(200);
      expect(updateDriveRole).toHaveBeenCalledWith(mockDriveId, mockRoleId, expect.objectContaining({
        permissionsPatch: { page_1: null },
      }), expect.any(Function));
    });

    it('rejects a request specifying both permissions and permissionsPatch', async () => {
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          permissions: { page_1: { canView: true, canEdit: false, canShare: false } },
          permissionsPatch: { page_2: { canView: true, canEdit: false, canShare: false } },
        }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Cannot specify both permissions and permissionsPatch');
      expect(updateDriveRole).not.toHaveBeenCalled();
    });

    it('rejects an invalid permissionsPatch structure', async () => {
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          permissionsPatch: { page_1: { canView: 'yes' } },
        }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid permissionsPatch structure');
      expect(updateDriveRole).not.toHaveBeenCalled();
    });
  });

  describe('response contract', () => {
    it('should return 404 when role not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(null);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe(`Role "${mockRoleId}" not found in this drive`);
    });

    it('should return updated role on success', async () => {
      const updatedRole = createRoleFixture({ id: mockRoleId, name: 'Updated', driveId: mockDriveId });

      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockResolvedValue({ role: updatedRole, previousRole: createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId }), replacedDefaultRoleId: null, wasDefault: false });

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.role.name).toBe('Updated');
    });
  });

  describe('error handling', () => {
    it('should return 409 for duplicate name', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockRejectedValueOnce(new Error('unique constraint'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Duplicate' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toBe('A role with this name already exists');
    });

    it('POL-6 (partial) a default role below the org floor is refused 403 naming the policy', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockRejectedValueOnce(new OpenRoleFloorError('edit'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ isDefault: true }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'org_policy', policy: 'openDriveRoleFloor' });
    });

    it('should say to try again when Postgres ended the write to break a deadlock', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.error).toBe('Something else changed at the same time. Try again.');
    });

    it('should return 500 for other errors', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'Original', driveId: mockDriveId })
      );
      vi.mocked(updateDriveRole).mockRejectedValueOnce(new Error('Connection lost'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Updated' }),
      });
      const response = await PATCH(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to update role');
    });
  });
});

// ============================================================================
// DELETE /api/drives/[driveId]/roles/[roleId] - Contract Tests
// ============================================================================

describe('DELETE /api/drives/[driveId]/roles/[roleId]', () => {
  const mockUserId = 'user_123';
  const mockDriveId = 'drive_abc';
  const mockRoleId = 'role_xyz';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(checkMCPDriveScope).mockReturnValue(null);
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(401);
    });

    it('should require CSRF for delete operations', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockResolvedValue(createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      await DELETE(request, createContext(mockDriveId, mockRoleId));

      expect(authenticateRequestWithOptions).toHaveBeenCalledWith(
        request,
        { allow: ['session', 'mcp'], requireCSRF: true }
      );
    });
  });

  describe('authorization', () => {
    it('should return 404 when drive not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({ drive: null }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Drive not found');
    });

    it('should return 403 when user is not owner or admin', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isAdmin: false,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Other', ownerId: 'other_user' }),
      }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Only owners and admins can delete roles');
    });

    it('should allow admin to delete role', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: false,
        isAdmin: true,
        isMember: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Shared', ownerId: 'other_user' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockResolvedValue(createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(200);
    });
  });

  describe('service integration', () => {
    it('should call deleteDriveRole with driveId and roleId', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockResolvedValue(createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      await DELETE(request, createContext(mockDriveId, mockRoleId));

      expect(deleteDriveRole).toHaveBeenCalledWith(mockDriveId, mockRoleId, { confirmed: false, log: expect.any(Function) });
    });
  });

  describe('response contract', () => {
    it('should return 404 when role not found', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test', ownerId: mockUserId }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(null);

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe(`Role "${mockRoleId}" not found in this drive`);
    });

    it('should return success=true on successful deletion', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockResolvedValue(createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
    });
  });

  describe('error handling', () => {
    it('POL-6 (partial) deleting the default of an Open drive under an edit floor is refused 403 naming the policy', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockRejectedValueOnce(new OpenRoleFloorError('edit'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'org_policy', policy: 'openDriveRoleFloor' });
    });

    it('should say to try again when Postgres ended the write to break a deadlock', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.error).toBe('Something else changed at the same time. Try again.');
    });

    it('should return 500 when delete fails', async () => {
      vi.mocked(checkDriveAccessForRoles).mockResolvedValue(createAccessFixture({
        isOwner: true,
        drive: createDriveFixture({ id: mockDriveId, name: 'Test' }),
      }));
      vi.mocked(getRoleById).mockResolvedValue(
        createRoleFixture({ id: mockRoleId, name: 'ToDelete', driveId: mockDriveId })
      );
      vi.mocked(deleteDriveRole).mockRejectedValueOnce(new Error('Delete failed'));

      const request = new Request(`https://example.com/api/drives/${mockDriveId}/roles/${mockRoleId}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, createContext(mockDriveId, mockRoleId));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to delete role');
    });
  });
});
