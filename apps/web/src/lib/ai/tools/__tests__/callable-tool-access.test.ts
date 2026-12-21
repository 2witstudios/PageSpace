// @vitest-environment node
/**
 * The management tools' drive checks apply the caller's whole ceiling: a scoped token's drives
 * and role, the model policy, and the actor's own reach. Not only the user's drive rights.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolExecutionContext } from '../../core/types';

const { driveDeniedByAppToken, filterDriveIdsByAppTokenScope, isDriveOwnerOrAdmin, getMemberDriveIds } = vi.hoisted(() => ({
  driveDeniedByAppToken: vi.fn(async (_ctx: unknown, _driveId: string, _need: 'view' | 'edit' | 'manage'): Promise<boolean> => false),
  filterDriveIdsByAppTokenScope: vi.fn(async (_ctx: unknown, ids: string[]) => ids),
  isDriveOwnerOrAdmin: vi.fn(async (): Promise<boolean> => true),
  getMemberDriveIds: vi.fn(async (): Promise<string[]> => ['drv_a', 'drv_b']),
}));

vi.mock('@pagespace/db/db', () => ({ db: {} }));
vi.mock('../actor-permissions', () => ({
  canActorViewPage: vi.fn(async () => true),
  driveDeniedByAppToken,
  filterDriveIdsByAppTokenScope,
  toolActor: () => ({ userId: 'usr_1' }),
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ isDriveOwnerOrAdmin, isUserDriveMember: vi.fn() }));
vi.mock('@pagespace/lib/permissions/member-drives', () => ({ getMemberDriveIds }));

import { callableToolAccess } from '../callable-tool-tools-runtime';

const ctx = { userId: 'usr_1' } as ToolExecutionContext;

describe('callableToolAccess', () => {
  beforeEach(() => {
    driveDeniedByAppToken.mockReset().mockResolvedValue(false);
    isDriveOwnerOrAdmin.mockReset().mockResolvedValue(true);
  });

  it('given a token whose role on the drive cannot manage it, should refuse management even for a drive admin', async () => {
    driveDeniedByAppToken.mockImplementation(async (_c, _d, need) => need === 'manage');
    expect(await callableToolAccess.canManageDrive(ctx, 'drv_b')).toBe(false);
  });

  it('given a drive out of the caller\'s reach (token scope, model policy), should refuse management and report it denied', async () => {
    driveDeniedByAppToken.mockImplementation(async (_c, _d, need) => need === 'view');
    expect(await callableToolAccess.canManageDrive(ctx, 'drv_b')).toBe(false);
    expect(await callableToolAccess.driveDenied(ctx, 'drv_b')).toBe(true);
  });

  it('given a drive admin inside every ceiling, should allow management', async () => {
    expect(await callableToolAccess.canManageDrive(ctx, 'drv_a')).toBe(true);
  });

  it('should list tools only from member drives that pass the token and model ceilings', async () => {
    filterDriveIdsByAppTokenScope.mockResolvedValueOnce(['drv_a']);
    expect(await callableToolAccess.memberDriveIds(ctx)).toEqual(['drv_a']);
    expect(filterDriveIdsByAppTokenScope).toHaveBeenCalledWith(ctx, ['drv_a', 'drv_b']);
  });
});
