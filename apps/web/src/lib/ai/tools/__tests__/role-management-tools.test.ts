import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      pages: { findFirst: vi.fn() },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId' },
}));

vi.mock('@pagespace/lib/services/drive-role-service', async () => {
  // `roleNotFoundMessage` stays REAL: it is a pure string function with no DB
  // reach, and the point of the assertions below is exactly what it says.
  const actual = await vi.importActual<typeof import('@pagespace/lib/services/drive-role-service')>(
    '@pagespace/lib/services/drive-role-service',
  );
  return {
    roleNotFoundMessage: actual.roleNotFoundMessage,
    checkDriveAccessForRoles: vi.fn(),
    listDriveRoles: vi.fn(),
    getRoleById: vi.fn(),
    createDriveRole: vi.fn(),
    updateDriveRole: vi.fn(),
    deleteDriveRole: vi.fn(),
  };
});

vi.mock('@pagespace/lib/services/drive-member-service', () => ({
  getDriveRecipientUserIds: vi.fn().mockResolvedValue(['owner1', 'user1']),
}));

vi.mock('../actor-permissions', () => ({
  toolActor: (ctx: { userId: string; accessActor?: unknown }) => ctx.accessActor ?? { via: 'credential', userId: ctx.userId, authentication: null },
  driveDeniedByAppToken: vi.fn(),
}));

vi.mock('../task-helpers', () => ({
  getAiContextWithActor: vi.fn().mockResolvedValue({ source: 'ai' }),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  logRoleActivityWithTx: vi.fn(),
}));

// Its behaviour is covered by app/api/drives/[driveId]/__tests__/role-change-live-access.integration.test.ts
vi.mock('@/services/api/close-role-access', () => ({
  closingLostPages: (_driveId: string, write: () => Promise<unknown>) => write(),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastDriveEvent: vi.fn(),
  createDriveEventPayload: vi.fn(),
}));

import { roleManagementTools } from '../role-management-tools';
import {
  checkDriveAccessForRoles,
  listDriveRoles,
  getRoleById,
  createDriveRole,
  updateDriveRole,
  deleteDriveRole,
} from '@pagespace/lib/services/drive-role-service';
import { driveDeniedByAppToken } from '../actor-permissions';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { broadcastDriveEvent } from '@/lib/websocket';
import { db } from '@pagespace/db/db';
import type { ToolExecutionContext } from '../../core/types';

const mockCheckAccess = vi.mocked(checkDriveAccessForRoles);
const mockListRoles = vi.mocked(listDriveRoles);
const mockGetRole = vi.mocked(getRoleById);
const mockCreateRole = vi.mocked(createDriveRole);
const mockUpdateRole = vi.mocked(updateDriveRole);
const mockDeleteRole = vi.mocked(deleteDriveRole);
const mockDenied = vi.mocked(driveDeniedByAppToken);
const mockFindPage = vi.mocked(db.query.pages.findFirst);

const makeContext = (userId?: string) => ({
  toolCallId: '1',
  messages: [],
  experimental_context: (userId ? { userId } : {}) as ToolExecutionContext,
});

const drive = { id: 'drive1', name: 'Test Drive', slug: 'test-drive', ownerId: 'owner1' };

const memberAccess = { isOwner: false, isAdmin: false, isMember: true, drive };
const adminAccess = { isOwner: false, isAdmin: true, isMember: true, drive };

const makeRole = (overrides: Record<string, unknown> = {}) => ({
  id: 'role1',
  driveId: 'drive1',
  name: 'Editors',
  description: null,
  color: null,
  isDefault: false,
  permissions: {},
  driveWidePermissions: null,
  position: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

describe('role-management-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDenied.mockResolvedValue(false);
  });

  describe('list_drive_roles', () => {
    it('throws when userId is missing', async () => {
      await expect(
        roleManagementTools.list_drive_roles.execute!({ driveId: 'drive1' }, makeContext())
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when drive not found', async () => {
      mockCheckAccess.mockResolvedValueOnce({ isOwner: false, isAdmin: false, isMember: false, drive: null });

      const result = await roleManagementTools.list_drive_roles.execute!(
        { driveId: 'missing' },
        makeContext('user1')
      );

      expect(result).toMatchObject({ success: false, error: 'Drive not found' });
    });

    it('returns error when user is not a drive member', async () => {
      mockCheckAccess.mockResolvedValueOnce({ isOwner: false, isAdmin: false, isMember: false, drive });

      const result = await roleManagementTools.list_drive_roles.execute!(
        { driveId: 'drive1' },
        makeContext('outsider')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('member');
    });

    it('returns roles for a member when drive has 3 roles', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);
      mockListRoles.mockResolvedValueOnce([
        makeRole({ id: 'r1', name: 'A' }),
        makeRole({ id: 'r2', name: 'B' }),
        makeRole({ id: 'r3', name: 'C' }),
      ]);

      const result = await roleManagementTools.list_drive_roles.execute!(
        { driveId: 'drive1' },
        makeContext('user1')
      ) as { success: boolean; roles: unknown[]; summary: string };

      expect(result.success).toBe(true);
      expect(result.roles).toHaveLength(3);
      expect(result.summary).toContain('3');
    });

    it('returns empty list when drive has 0 roles', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);
      mockListRoles.mockResolvedValueOnce([]);

      const result = await roleManagementTools.list_drive_roles.execute!(
        { driveId: 'drive1' },
        makeContext('user1')
      ) as { success: boolean; roles: unknown[]; summary: string };

      expect(result.success).toBe(true);
      expect(result.roles).toEqual([]);
      expect(result.summary).toContain('0');
    });
  });

  describe('get_drive_role', () => {
    it('returns the full role for a valid member and roleId', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);
      mockGetRole.mockResolvedValueOnce(
        makeRole({
          permissions: { page1: { canView: true, canEdit: false, canShare: false } },
          driveWidePermissions: { canView: true, canEdit: false, canShare: false },
        })
      );

      const result = await roleManagementTools.get_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1' },
        makeContext('user1')
      ) as { success: boolean; role: Record<string, unknown> };

      expect(result.success).toBe(true);
      expect(result.role).toMatchObject({
        id: 'role1',
        name: 'Editors',
        permissions: { page1: { canView: true, canEdit: false, canShare: false } },
        driveWidePermissions: { canView: true, canEdit: false, canShare: false },
      });
    });

    it('returns error when roleId is not found in this drive', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);
      mockGetRole.mockResolvedValueOnce(null);

      const result = await roleManagementTools.get_drive_role.execute!(
        { driveId: 'drive1', roleId: 'nope' },
        makeContext('user1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    // Issue #2470: the honest dead end. A system role name can never resolve
    // here, so the refusal has to say where those live instead of stopping at
    // "not found in this drive".
    it('tells a caller asking for a SYSTEM role where system roles actually live', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);
      mockGetRole.mockResolvedValueOnce(null);

      const result = await roleManagementTools.get_drive_role.execute!(
        { driveId: 'drive1', roleId: 'member' },
        makeContext('user1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/system role/i);
      expect(result.error).toMatch(/drive membership/i);
      expect(result.error).toContain('pagespace keys describe');
    });
  });

  describe('create_drive_role', () => {
    it('rejects a plain member (not admin)', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Editors' },
        makeContext('user1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('admin');
    });

    it('creates a role for an admin with a valid name', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockResolvedValueOnce({ role: makeRole({ id: 'newrole', name: 'Editors' }), replacedDefaultRoleId: null });

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Editors' },
        makeContext('admin1')
      ) as { success: boolean; role: Record<string, unknown> };

      expect(result.success).toBe(true);
      expect(result.role).toMatchObject({ id: 'newrole', name: 'Editors' });
    });

    it('returns error when the name already exists in the drive', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockRejectedValueOnce(new Error('A role named "Editors" already exists'));

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Editors' },
        makeContext('admin1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('already exists');
    });

    it('says to try again when Postgres ended the write to break a deadlock', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));

      expect(await roleManagementTools.create_drive_role.execute!({ driveId: 'drive1', name: 'Editors' }, makeContext('admin1')))
        .toEqual({ success: false, error: 'Something else changed at the same time. Try again.' });
    });

    it('passes provided driveWidePermissions through to the created role', async () => {
      const dwp = { canView: true, canEdit: true, canShare: false };
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockImplementationOnce(async (_driveId, input) =>
        ({ role: makeRole({ id: 'r9', name: input.name, driveWidePermissions: input.driveWidePermissions ?? null }), replacedDefaultRoleId: null })
      );

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Viewers', driveWidePermissions: dwp },
        makeContext('admin1')
      ) as { success: boolean; role: { driveWidePermissions: unknown } };

      expect(result.success).toBe(true);
      expect(result.role.driveWidePermissions).toEqual(dwp);
    });

    it('still succeeds and logs activity when the broadcast fails after the role is created', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockResolvedValueOnce({ role: makeRole({ id: 'r11', name: 'Survivors' }), replacedDefaultRoleId: null });
      vi.mocked(getDriveRecipientUserIds).mockRejectedValueOnce(new Error('socket down'));

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Survivors' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      expect(mockCreateRole).toHaveBeenLastCalledWith('drive1', expect.anything(), expect.any(Function));
    });

    it('still succeeds when broadcastDriveEvent itself rejects', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockResolvedValueOnce({ role: makeRole({ id: 'r12', name: 'Resilient' }), replacedDefaultRoleId: null });
      vi.mocked(broadcastDriveEvent).mockRejectedValueOnce(new Error('emit failed'));

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Resilient' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      expect(mockCreateRole).toHaveBeenLastCalledWith('drive1', expect.anything(), expect.any(Function));
    });

    it('defaults driveWidePermissions to null when omitted', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockCreateRole.mockImplementationOnce(async (_driveId, input) =>
        ({ role: makeRole({ id: 'r10', name: input.name, driveWidePermissions: input.driveWidePermissions ?? null }), replacedDefaultRoleId: null })
      );

      const result = await roleManagementTools.create_drive_role.execute!(
        { driveId: 'drive1', name: 'Plain' },
        makeContext('admin1')
      ) as { success: boolean; role: { driveWidePermissions: unknown } };

      expect(result.success).toBe(true);
      expect(result.role.driveWidePermissions).toBeNull();
    });
  });

  describe('update_drive_role', () => {
    it('rejects a plain member', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);

      const result = await roleManagementTools.update_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1', name: 'Renamed' },
        makeContext('user1')
      ) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it('updates a role for an admin with a valid roleId', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockUpdateRole.mockResolvedValueOnce({
        role: makeRole({ name: 'Renamed' }),
        previousRole: makeRole(),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const result = await roleManagementTools.update_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1', name: 'Renamed' },
        makeContext('admin1')
      ) as { success: boolean; role: Record<string, unknown> };

      expect(result.success).toBe(true);
      expect(result.role).toMatchObject({ name: 'Renamed' });
    });

    it('returns error when roleId is not in this drive', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockUpdateRole.mockRejectedValueOnce(new Error('Role not found'));

      const result = await roleManagementTools.update_drive_role.execute!(
        { driveId: 'drive1', roleId: 'ghost', name: 'X' },
        makeContext('admin1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });
  });

  describe('delete_drive_role', () => {
    it('rejects a plain member', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);

      const result = await roleManagementTools.delete_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1' },
        makeContext('user1')
      ) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it('deletes a role for an admin', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockDeleteRole.mockResolvedValueOnce(makeRole());

      const result = await roleManagementTools.delete_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
    });

    it('leaves a role in use alone, never confirming for the user, and passes on why', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockDeleteRole.mockRejectedValueOnce(new Error('This role is in use by 1 agent.'));

      const result = await roleManagementTools.delete_drive_role.execute!(
        { driveId: 'drive1', roleId: 'role1' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result).toEqual({ success: false, error: 'This role is in use by 1 agent.' });
      expect(mockDeleteRole).toHaveBeenLastCalledWith('drive1', 'role1', { log: expect.any(Function) });
    });
  });

  describe('set_role_page_permissions', () => {
    const input = { driveId: 'drive1', roleId: 'role1', pageId: 'page1', canView: true, canEdit: true, canShare: false };

    it('rejects a plain member', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);

      const result = await roleManagementTools.set_role_page_permissions.execute!(
        input,
        makeContext('user1')
      ) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it('sends a single-page permissionsPatch for an admin', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockGetRole.mockResolvedValueOnce(
        makeRole({ permissions: { existing: { canView: true, canEdit: false, canShare: false } } })
      );
      mockFindPage.mockResolvedValueOnce({ id: 'page1', driveId: 'drive1' } as never);
      mockUpdateRole.mockResolvedValueOnce({
        role: makeRole({
          permissions: {
            existing: { canView: true, canEdit: false, canShare: false },
            page1: { canView: true, canEdit: true, canShare: false },
          },
        }),
        previousRole: makeRole(),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const result = await roleManagementTools.set_role_page_permissions.execute!(
        input,
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      // permissionsPatch merges just this page atomically inside updateDriveRole
      // — not a full `permissions` replace computed from the getRoleById read.
      expect(mockUpdateRole).toHaveBeenCalledWith('drive1', 'role1', {
        permissionsPatch: { page1: { canView: true, canEdit: true, canShare: false } },
      }, expect.any(Function));
    });

    it('returns error when pageId is not in this drive', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockGetRole.mockResolvedValueOnce(makeRole());
      mockFindPage.mockResolvedValueOnce(undefined as never);

      const result = await roleManagementTools.set_role_page_permissions.execute!(
        input,
        makeContext('admin1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('returns error when roleId is not in this drive', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockGetRole.mockResolvedValueOnce(null);

      const result = await roleManagementTools.set_role_page_permissions.execute!(
        input,
        makeContext('admin1')
      ) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });
  });

  describe('set_role_drive_wide_permissions', () => {
    it('rejects a plain member', async () => {
      mockCheckAccess.mockResolvedValueOnce(memberAccess);

      const result = await roleManagementTools.set_role_drive_wide_permissions.execute!(
        { driveId: 'drive1', roleId: 'role1', canView: true, canEdit: false, canShare: false },
        makeContext('user1')
      ) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it('sets driveWidePermissions for an admin', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockUpdateRole.mockResolvedValueOnce({
        role: makeRole({ driveWidePermissions: { canView: true, canEdit: false, canShare: false } }),
        previousRole: makeRole(),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const result = await roleManagementTools.set_role_drive_wide_permissions.execute!(
        { driveId: 'drive1', roleId: 'role1', canView: true, canEdit: false, canShare: false },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      expect(mockUpdateRole).toHaveBeenCalledWith('drive1', 'role1', {
        driveWidePermissions: { canView: true, canEdit: false, canShare: false },
      }, expect.any(Function));
    });

    it('accepts an all-false grant (clears effective drive-wide access)', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockUpdateRole.mockResolvedValueOnce({
        role: makeRole({ driveWidePermissions: { canView: false, canEdit: false, canShare: false } }),
        previousRole: makeRole(),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const result = await roleManagementTools.set_role_drive_wide_permissions.execute!(
        { driveId: 'drive1', roleId: 'role1', canView: false, canEdit: false, canShare: false },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      expect(mockUpdateRole).toHaveBeenCalledWith('drive1', 'role1', {
        driveWidePermissions: { canView: false, canEdit: false, canShare: false },
      }, expect.any(Function));
    });
  });

  describe('remove_role_page_permissions', () => {
    it('removes an existing page grant for an admin', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockGetRole.mockResolvedValueOnce(
        makeRole({
          permissions: {
            page1: { canView: true, canEdit: true, canShare: false },
            page2: { canView: true, canEdit: false, canShare: false },
          },
        })
      );
      mockUpdateRole.mockResolvedValueOnce({
        role: makeRole({ permissions: { page2: { canView: true, canEdit: false, canShare: false } } }),
        previousRole: makeRole(),
        replacedDefaultRoleId: null,
        wasDefault: false,
      });

      const result = await roleManagementTools.remove_role_page_permissions.execute!(
        { driveId: 'drive1', roleId: 'role1', pageId: 'page1' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
      // permissionsPatch with a null entry prunes just this page atomically —
      // not a full `permissions` replace computed from the getRoleById read.
      expect(mockUpdateRole).toHaveBeenCalledWith('drive1', 'role1', {
        permissionsPatch: { page1: null },
      }, expect.any(Function));
    });

    it('is idempotent when the pageId has no grant on the role', async () => {
      mockCheckAccess.mockResolvedValueOnce(adminAccess);
      mockGetRole.mockResolvedValueOnce(makeRole({ permissions: {} }));

      const result = await roleManagementTools.remove_role_page_permissions.execute!(
        { driveId: 'drive1', roleId: 'role1', pageId: 'ghost' },
        makeContext('admin1')
      ) as { success: boolean };

      expect(result.success).toBe(true);
    });
  });
});
