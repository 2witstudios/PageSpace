/**
 * @scaffold - ORM chain mocks present. Pending drive-repository seam extraction
 * to replace select().from().where() chains with a mockable repository interface.
 *
 * REVIEW: listAccessibleDrives.setupMocks uses mockResolvedValueOnce chains that
 * encode internal query order (owned drives first, then shared drives). This is
 * an order-dependent mock ladder — it will break if the implementation reorders
 * its DB calls even though the observable contract (returned drives) is unchanged.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
// The org sign-in gate (D-OW-45) reads policies through its own module; these tests are about the
// resolvers behind it, so no org here sets a sign-in policy. Plain functions: a mock reset must not undo them.
vi.mock('../../permissions/actor-authentication', () => ({
  checkActorDriveAuthentication: async () => ({ allowed: true }),
  checkActorResourceAuthentication: async () => ({ allowed: true }),
  filterDrivesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  filterResourcesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  explainOrgAuthenticationDenial: async () => null,
}));

// Mock the db module
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      drives: {
        findMany: vi.fn(),
        findFirst: vi.fn(),
      },
      pages: {
        findFirst: vi.fn(),
      },
    },
    selectDistinct: vi.fn(),
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  drives: { id: 'drives.id', ownerId: 'drives.ownerId', isTrashed: 'drives.isTrashed' },
  pages: { driveId: 'pages.driveId', id: 'pages.id', isTrashed: 'pages.isTrashed' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { driveId: 'driveMembers.driveId', userId: 'driveMembers.userId', role: 'driveMembers.role' },
  pagePermissions: { pageId: 'pagePermissions.pageId', userId: 'pagePermissions.userId', canView: 'pagePermissions.canView' },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((a, b) => ({ op: 'eq', a, b })),
  ne: vi.fn((a, b) => ({ op: 'ne', a, b })),
  and: vi.fn((...args) => ({ op: 'and', args })),
  not: vi.fn((a) => ({ op: 'not', a })),
  or: vi.fn((...args) => ({ op: 'or', args })),
  inArray: vi.fn((a, b) => ({ op: 'inArray', a, b })),
  isNotNull: vi.fn((a) => ({ op: 'isNotNull', a })),
  isNull: vi.fn((a) => ({ op: 'isNull', a })),
  like: vi.fn((a, b) => ({ op: 'like', a, b })),
  gt: vi.fn((a, b) => ({ op: 'gt', a, b })),
  asc: vi.fn(() => ({ op: 'asc' })),
}));
vi.mock('../../permissions/membership-queries', () => ({
  customRoleBelongsToDrive: vi.fn().mockResolvedValue(true),
  getMemberCustomRoleId: vi.fn().mockResolvedValue(null),
  // Review #2849 P1: a role's grants, read to bound a key by its owner (null: no such role).
  fetchCustomRolePermissions: vi.fn().mockResolvedValue(null),
  resolveDriveWideCanEdit: vi.fn(),
}));

// Its effect on the rows is proven against Postgres in apps/web's trashed-page-triggers.integration.test.ts
vi.mock('../trashed-task-triggers', () => ({ disableTriggersOfTrashedDrive: vi.fn(async () => undefined) }));

import { db } from '@pagespace/db/db';
vi.mock('../trashed-drive-workflows', () => ({ passOverRunsMissedInTrash: vi.fn(async () => undefined) }));
import { passOverRunsMissedInTrash } from '../trashed-drive-workflows';
import { disableTriggersOfTrashedDrive } from '../trashed-task-triggers';
import { eq, and } from '@pagespace/db/operators';
import { customRoleBelongsToDrive, fetchCustomRolePermissions, getMemberCustomRoleId, resolveDriveWideCanEdit } from '../../permissions/membership-queries';

// Drizzle transaction callback receives a tx whose type is the inner parameter of db.transaction.
type MockTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
import {
  listAccessibleDrives,
  createDrive,
  getDriveById,
  getDriveAccess,
  getDriveAccessWithDrive,
  getDriveWithAccess,
  updateDrive,
  trashDrive,
  restoreDrive,
  isValidDriveHomePage,
  validateDriveScopeAccess,
} from '../drive-service';
import { credentialActor } from '../../permissions/access-actor';

// ============================================================================
// Test Helpers
// ============================================================================

const createMockDrive = (overrides: { id: string; name: string; ownerId?: string; isTrashed?: boolean }) => ({
  id: overrides.id,
  name: overrides.name,
  slug: overrides.name.toLowerCase().replace(/\s+/g, '-'),
  ownerId: overrides.ownerId ?? 'owner_123',
  kind: 'STANDARD' as const,
  orgId: null,
  orgVisibility: 'OPEN' as const,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
  isTrashed: overrides.isTrashed ?? false,
  trashedAt: null,
  drivePrompt: null,
  publishSubdomain: null,
  homePageId: null,
  publishDefaultOgImageUrl: null,
  notFoundPageId: null,
  publishFaviconUrl: null,
  avatarUrl: null,
  color: null,
});

// ============================================================================
// listAccessibleDrives
// ============================================================================

describe('listAccessibleDrives', () => {
  beforeEach(() => {
    vi.resetAllMocks(); // Reset mock implementations including mockResolvedValueOnce queue
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  const setupMocks = (
    ownedDrives: ReturnType<typeof createMockDrive>[],
    memberDrives: Array<{ driveId: string; role: string }>,
    permissionDrives: Array<{ driveId: string | null }>,
    sharedDrivesData: ReturnType<typeof createMockDrive>[]
  ) => {
    // Mock owned drives query (first call) and shared drives query (second call)
    // Only use mockResolvedValueOnce to ensure correct sequence
    vi.mocked(db.query.drives.findMany)
      .mockResolvedValueOnce(ownedDrives)
      .mockResolvedValueOnce(sharedDrivesData);

    // Page-only shares use a separate selectDistinct query.
    // Accepted personal memberships and the always-on org membership lookup.
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(memberDrives.map(row => ({ customRoleId: null, source: 'invite', ...row }))) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>);
    vi.mocked(db.selectDistinct).mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(memberDrives),
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(permissionDrives),
        }),
      }),
    } as unknown as ReturnType<typeof db.selectDistinct>));
  };

  it('should return empty array when user has no drives', async () => {
    setupMocks([], [], [], []);

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result).toEqual([]);
  });

  it('should return owned drives with isOwned=true and role=OWNER', async () => {
    const ownedDrive = createMockDrive({ id: 'drive_1', name: 'My Drive', ownerId: 'user_123' });
    setupMocks([ownedDrive], [], [], []);

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'drive_1',
      name: 'My Drive',
      isOwned: true,
      role: 'OWNER',
    });
  });

  it('should return shared drives with correct role from membership', async () => {
    const sharedDrive = createMockDrive({ id: 'drive_shared', name: 'Shared Drive', ownerId: 'other_user' });
    setupMocks(
      [],
      [{ driveId: 'drive_shared', role: 'ADMIN' }],
      [],
      [sharedDrive]
    );

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'drive_shared',
      isOwned: false,
      role: 'ADMIN',
    });
  });

  it('should return drives from page permissions with MEMBER role when not a drive member', async () => {
    const permDrive = createMockDrive({ id: 'drive_perm', name: 'Permission Drive', ownerId: 'other_user' });
    setupMocks(
      [],
      [],
      [{ driveId: 'drive_perm' }],
      [permDrive]
    );

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'drive_perm',
      isOwned: false,
      role: 'MEMBER',
    });
  });

  it('should prefer membership role over page permission default', async () => {
    const drive = createMockDrive({ id: 'drive_both', name: 'Both Sources', ownerId: 'other_user' });
    setupMocks(
      [],
      [{ driveId: 'drive_both', role: 'ADMIN' }],
      [{ driveId: 'drive_both' }], // Same drive in both sources
      [drive]
    );

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('ADMIN'); // Membership role takes precedence
  });

  it('should deduplicate drives from multiple sources', async () => {
    const drive = createMockDrive({ id: 'drive_dup', name: 'Duplicate', ownerId: 'other_user' });
    setupMocks(
      [],
      [{ driveId: 'drive_dup', role: 'MEMBER' }],
      [{ driveId: 'drive_dup' }],
      [drive]
    );

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    // Should only return one instance of the drive
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('drive_dup');
  });
});

// ============================================================================
// createDrive
// ============================================================================

describe('createDrive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should create drive with generated slug', async () => {
    const newDrive = createMockDrive({ id: 'drive_new', name: 'New Project', ownerId: 'user_123' });
    const returningMock = vi.fn().mockResolvedValue([newDrive]);
    const valuesMock = vi.fn().mockReturnValue({ returning: returningMock });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as unknown as ReturnType<typeof db.insert>);
    // allocatePublishSubdomain early-return: the drive already has a subdomain after
    // this select, so the retry/update path is not exercised here.
    const limitMock = vi.fn().mockResolvedValue([{ subdomain: 'new-project' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereMock }) } as unknown as ReturnType<typeof db.select>);
    // createDrive wraps insert + allocation in a transaction; proxy tx → db so existing mocks apply.
    vi.mocked(db.transaction).mockImplementation(async (cb: (tx: MockTx) => Promise<unknown>) => cb(db as unknown as MockTx));

    const result = await createDrive('user_123', { name: 'New Project' });

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'New Project' }));
    expect(result.isOwned).toBe(true);
    expect(result.role).toBe('OWNER');
  });

  it('should return drive with isOwned=true and role=OWNER', async () => {
    const newDrive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'user_123' });
    const returningMock = vi.fn().mockResolvedValue([newDrive]);
    const valuesMock = vi.fn().mockReturnValue({ returning: returningMock });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as unknown as ReturnType<typeof db.insert>);
    const limitMock = vi.fn().mockResolvedValue([{ subdomain: 'test' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereMock }) } as unknown as ReturnType<typeof db.select>);
    vi.mocked(db.transaction).mockImplementation(async (cb: (tx: MockTx) => Promise<unknown>) => cb(db as unknown as MockTx));

    const result = await createDrive('user_123', { name: 'Test' });

    expect(result.isOwned).toBe(true);
    expect(result.role).toBe('OWNER');
  });
});

// ============================================================================
// getDriveById
// ============================================================================

describe('getDriveById', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should return drive when found', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const result = await getDriveById('drive_123');

    expect(result).toEqual(drive);
  });

  it('should return null when drive not found', async () => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

    const result = await getDriveById('nonexistent');

    expect(result).toBeNull();
  });
});

// ============================================================================
// getDriveAccess
// ============================================================================

describe('getDriveAccess', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should return owner access when user is drive owner', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'user_123' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const result = await getDriveAccess('drive_123', credentialActor('user_123', null));

    expect(result).toEqual({
      isOwner: true,
      isAdmin: true,
      isMember: true,
      role: 'OWNER',
      customRoleId: null,
    });
  });

  it('should return admin access when user is admin member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([{ role: 'ADMIN' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccess('drive_123', credentialActor('user_123', null));

    expect(result).toEqual({
      isOwner: false,
      isAdmin: true,
      isMember: true,
      role: 'ADMIN',
      customRoleId: null,
    });
  });

  it('should return member access when user is regular member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([{ role: 'MEMBER' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccess('drive_123', credentialActor('user_123', null));

    expect(result).toEqual({
      isOwner: false,
      isAdmin: false,
      isMember: true,
      role: 'MEMBER',
      customRoleId: null,
    });
  });

  it('should return no access when user is not owner or member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccess('drive_123', credentialActor('user_123', null));

    expect(result).toEqual({
      isOwner: false,
      isAdmin: false,
      isMember: false,
      role: null,
      customRoleId: null,
    });
  });

  it('should return no access when drive not found', async () => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

    const result = await getDriveAccess('nonexistent', credentialActor('user_123', null));

    expect(result).toEqual({
      isOwner: false,
      isAdmin: false,
      isMember: false,
      role: null,
      customRoleId: null,
    });
  });
});

// ============================================================================
// validateDriveScopeAccess
// ============================================================================

describe('validateDriveScopeAccess', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(customRoleBelongsToDrive).mockResolvedValue(true);
    vi.mocked(getMemberCustomRoleId).mockResolvedValue(null);
  });

  const mockOwnerAccess = (driveId: string, userId: string) => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(
      createMockDrive({ id: driveId, name: 'Test', ownerId: userId })
    );
  };

  const mockMemberAccess = (driveId: string, role: 'ADMIN' | 'MEMBER') => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(
      createMockDrive({ id: driveId, name: 'Test', ownerId: 'other_user' })
    );
    const limitMock = vi.fn().mockResolvedValue([{ role }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);
  };

  const mockNoAccess = (driveId: string) => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(
      createMockDrive({ id: driveId, name: 'Test', ownerId: 'other_user' })
    );
    const limitMock = vi.fn().mockResolvedValue([]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);
  };

  it('returns all-empty for a valid owner-scoped drive', async () => {
    mockOwnerAccess('drive_123', 'user_123');

    const result = await validateDriveScopeAccess([{ id: 'drive_123', role: null }], credentialActor('user_123', null));

    expect(result).toEqual({
      invalidDriveIds: [],
      unauthorizedRoles: [],
      invalidCustomRoles: [],
      unauthorizedCustomRoles: [],
      explicitRoleWithoutMembership: [],
    });
  });

  it('flags drives the user has no access to', async () => {
    mockNoAccess('forbidden-drive');

    const result = await validateDriveScopeAccess([{ id: 'forbidden-drive', role: null }], credentialActor('user_123', null));

    expect(result.invalidDriveIds).toEqual(['forbidden-drive']);
  });

  it('flags a MEMBER attempting to grant ADMIN', async () => {
    mockMemberAccess('drive_123', 'MEMBER');

    const result = await validateDriveScopeAccess([{ id: 'drive_123', role: 'ADMIN' }], credentialActor('user_123', null));

    expect(result.unauthorizedRoles).toEqual(['drive_123']);
  });

  it('flags a custom role that does not belong to the drive', async () => {
    mockOwnerAccess('drive_123', 'user_123');
    vi.mocked(customRoleBelongsToDrive).mockResolvedValue(false);

    const result = await validateDriveScopeAccess(
      [{ id: 'drive_123', role: 'MEMBER', customRoleId: 'role-other-drive' }],
      credentialActor('user_123', null)
    );

    expect(result.invalidCustomRoles).toEqual(['drive_123']);
  });

  it('flags a MEMBER using a custom role not assigned to them', async () => {
    mockMemberAccess('drive_123', 'MEMBER');
    vi.mocked(getMemberCustomRoleId).mockResolvedValue('role-assigned');

    const result = await validateDriveScopeAccess(
      [{ id: 'drive_123', role: 'MEMBER', customRoleId: 'role-other' }],
      credentialActor('user_123', null)
    );

    expect(result.unauthorizedCustomRoles).toEqual(['drive_123']);
  });

  it('allows a MEMBER to use their own assigned custom role', async () => {
    mockMemberAccess('drive_123', 'MEMBER');
    vi.mocked(getMemberCustomRoleId).mockResolvedValue('role-xyz');

    const result = await validateDriveScopeAccess(
      [{ id: 'drive_123', role: 'MEMBER', customRoleId: 'role-xyz' }],
      credentialActor('user_123', null)
    );

    expect(result.unauthorizedCustomRoles).toEqual([]);
  });

  it('review #2849 P1: a MEMBER a custom role restricts cannot mint the plain MEMBER role (it would read more than they do); the same role passes', async () => {
    mockMemberAccess('drive_123', 'MEMBER');
    vi.mocked(getMemberCustomRoleId).mockResolvedValue('role-locked');
    vi.mocked(fetchCustomRolePermissions).mockImplementation(async (roleId: string) =>
      roleId === 'role-locked' ? { permissions: { secret: { canView: false, canEdit: false, canShare: false } }, driveWidePermissions: { canView: true, canEdit: false, canShare: false } } : null);

    const plain = await validateDriveScopeAccess([{ id: 'drive_123', role: 'MEMBER' }], credentialActor('user_123', null));
    expect(plain.unauthorizedCustomRoles).toEqual(['drive_123']);
    const own = await validateDriveScopeAccess([{ id: 'drive_123', role: 'MEMBER', customRoleId: 'role-locked' }], credentialActor('user_123', null));
    expect(own.unauthorizedCustomRoles).toEqual([]);
    // A plain member (no custom role) may still mint the plain role.
    vi.mocked(getMemberCustomRoleId).mockResolvedValue(null);
    expect((await validateDriveScopeAccess([{ id: 'drive_123', role: 'MEMBER' }], credentialActor('user_123', null))).unauthorizedCustomRoles).toEqual([]);
  });

  it('allows an ADMIN to use any custom role without checking assignment', async () => {
    mockMemberAccess('drive_123', 'ADMIN');

    const result = await validateDriveScopeAccess(
      [{ id: 'drive_123', role: 'MEMBER', customRoleId: 'any-role' }],
      credentialActor('user_123', null)
    );

    expect(result.unauthorizedCustomRoles).toEqual([]);
    expect(getMemberCustomRoleId).not.toHaveBeenCalled();
  });
});

// ============================================================================
// getDriveAccessWithDrive
// ============================================================================

describe('getDriveAccessWithDrive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should return drive and owner access when user is drive owner', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'user_123' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const result = await getDriveAccessWithDrive('drive_123', credentialActor('user_123', null));

    expect(result).not.toBeNull();
    expect(result?.drive).toEqual(drive);
    expect(result?.access).toEqual({
      isOwner: true,
      isAdmin: true,
      isMember: true,
      role: 'OWNER',
      customRoleId: null,
    });
  });

  it('should return drive and admin access when user is admin member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([{ role: 'ADMIN' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccessWithDrive('drive_123', credentialActor('user_123', null));

    expect(result).not.toBeNull();
    expect(result?.drive).toEqual(drive);
    expect(result?.access).toEqual({
      isOwner: false,
      isAdmin: true,
      isMember: true,
      role: 'ADMIN',
      customRoleId: null,
    });
  });

  it('should return drive and member access when user is regular member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([{ role: 'MEMBER' }]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccessWithDrive('drive_123', credentialActor('user_123', null));

    expect(result).not.toBeNull();
    expect(result?.drive).toEqual(drive);
    expect(result?.access).toEqual({
      isOwner: false,
      isAdmin: false,
      isMember: true,
      role: 'MEMBER',
      customRoleId: null,
    });
  });

  it('should return drive and no access when user is not owner or member', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveAccessWithDrive('drive_123', credentialActor('user_123', null));

    expect(result).not.toBeNull();
    expect(result?.drive).toEqual(drive);
    expect(result?.access).toEqual({
      isOwner: false,
      isAdmin: false,
      isMember: false,
      role: null,
      customRoleId: null,
    });
  });

  it('should return null when drive not found', async () => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

    const result = await getDriveAccessWithDrive('nonexistent', credentialActor('user_123', null));

    expect(result).toBeNull();
  });
});

// ============================================================================
// getDriveWithAccess
// ============================================================================

describe('getDriveWithAccess', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should return drive with access info for owner', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'user_123' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const result = await getDriveWithAccess('drive_123', credentialActor('user_123', null));

    expect(result).toMatchObject({
      id: 'drive_123',
      name: 'Test',
      isOwned: true,
      isMember: true,
      role: 'OWNER',
    });
  });

  it('should return null when user has no access', async () => {
    const drive = createMockDrive({ id: 'drive_123', name: 'Test', ownerId: 'other_user' });
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(drive);

    const limitMock = vi.fn().mockResolvedValue([]);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.select).mockReturnValue({ from: fromMock } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveWithAccess('drive_123', credentialActor('user_123', null));

    expect(result).toBeNull();
  });

  it('should return null when drive not found', async () => {
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined);

    const result = await getDriveWithAccess('nonexistent', credentialActor('user_123', null));

    expect(result).toBeNull();
  });
});

// ============================================================================
// updateDrive
// ============================================================================

describe('updateDrive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should update drive name and regenerate slug', async () => {
    const updatedDrive = createMockDrive({ id: 'drive_123', name: 'Updated Name' });
    const returningMock = vi.fn().mockResolvedValue([updatedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    const result = await updateDrive('drive_123', { name: 'Updated Name' });

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Updated Name',
      slug: 'updated-name',
    }));
    expect(result).toEqual(updatedDrive);
  });

  it('should update drivePrompt without changing slug', async () => {
    const updatedDrive = createMockDrive({ id: 'drive_123', name: 'Test' });
    const returningMock = vi.fn().mockResolvedValue([updatedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    await updateDrive('drive_123', { drivePrompt: 'New prompt' });

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      drivePrompt: 'New prompt',
    }));
    const setCallArg = setMock.mock.calls[0][0] as Record<string, unknown>;
    expect(setCallArg).not.toHaveProperty('slug');
  });

  it('should return null when update returns nothing', async () => {
    const returningMock = vi.fn().mockResolvedValue([]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    const result = await updateDrive('nonexistent', { name: 'Test' });

    expect(result).toBeNull();
  });

  it('should include homePageId in the set payload when setting', async () => {
    const updatedDrive = { ...createMockDrive({ id: 'drive_123', name: 'Test' }), homePageId: 'page_1' };
    const returningMock = vi.fn().mockResolvedValue([updatedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    const result = await updateDrive('drive_123', { homePageId: 'page_1' });

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      homePageId: 'page_1',
    }));
    expect(result).toEqual(updatedDrive);
  });

  it('should include homePageId: null in the set payload when clearing', async () => {
    const updatedDrive = createMockDrive({ id: 'drive_123', name: 'Test' });
    const returningMock = vi.fn().mockResolvedValue([updatedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    await updateDrive('drive_123', { homePageId: null });

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      homePageId: null,
    }));
  });

  it('should not include a homePageId key when the input omits it', async () => {
    const updatedDrive = createMockDrive({ id: 'drive_123', name: 'X' });
    const returningMock = vi.fn().mockResolvedValue([updatedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    await updateDrive('drive_123', { name: 'X' });

    const setCallArg = setMock.mock.calls[0][0] as Record<string, unknown>;
    expect(setCallArg).not.toHaveProperty('homePageId');
  });
});

// ============================================================================
// isValidDriveHomePage
// ============================================================================

describe('isValidDriveHomePage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resetAllMocks clears the operator factory implementations; restore them
    // so the where-clause composition is observable in the recorded call.
    (eq as unknown as ReturnType<typeof vi.fn>).mockImplementation((a: unknown, b: unknown) => ({ op: 'eq', a, b }));
    (and as unknown as ReturnType<typeof vi.fn>).mockImplementation((...args: unknown[]) => ({ op: 'and', args }));
  });

  it('should return true when a non-trashed page exists in the drive', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: 'page_1' } as never);

    const result = await isValidDriveHomePage('drive_123', 'page_1');

    expect(result).toBe(true);
    // The trash + drive-membership filtering must be enforced by the QUERY
    // itself, not by JS filtering after the fact.
    expect(db.query.pages.findFirst).toHaveBeenCalledWith({
      where: {
        op: 'and',
        args: [
          { op: 'eq', a: 'pages.id', b: 'page_1' },
          { op: 'eq', a: 'pages.driveId', b: 'drive_123' },
          { op: 'eq', a: 'pages.isTrashed', b: false },
        ],
      },
    });
  });

  it('should return false when no matching page exists', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined as never);

    const result = await isValidDriveHomePage('drive_123', 'page_gone');

    expect(result).toBe(false);
  });
});

// ============================================================================
// trashDrive
// ============================================================================

describe('trashDrive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should set isTrashed=true and trashedAt', async () => {
    const trashedDrive = { ...createMockDrive({ id: 'drive_123', name: 'Test' }), isTrashed: true };
    const returningMock = vi.fn().mockResolvedValue([trashedDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    vi.mocked(db.transaction).mockImplementation(async (run) => run(db as unknown as MockTx));

    const result = await trashDrive('drive_123');

    expect(disableTriggersOfTrashedDrive).toHaveBeenCalledWith(db, 'drive_123');

    const setCallArg = setMock.mock.calls[0][0] as Record<string, unknown>;
    expect(setCallArg.isTrashed).toBe(true);
    expect(setCallArg.trashedAt).toBeInstanceOf(Date);
    expect(result?.isTrashed).toBe(true);
  });
});

// ============================================================================
// restoreDrive
// ============================================================================

describe('restoreDrive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  it('should set isTrashed=false and trashedAt=null', async () => {
    const restoredDrive = createMockDrive({ id: 'drive_123', name: 'Test', isTrashed: false });
    const returningMock = vi.fn().mockResolvedValue([restoredDrive]);
    const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);

    vi.mocked(db.transaction).mockImplementation(async (run) => run(db as unknown as MockTx));

    const result = await restoreDrive('drive_123');

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      isTrashed: false,
      trashedAt: null,
    }));
    expect(passOverRunsMissedInTrash).toHaveBeenCalledWith(db, 'drive_123');
    expect(result?.isTrashed).toBe(false);
  });
});


// ============================================================================
// listAccessibleDrives — canCreatePages (#2627)
// ============================================================================

describe('listAccessibleDrives — canCreatePages', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // resolveDriveWideCanEdit drives canCreatePages; default to fail-closed.
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());
  });

  const setup = (
    owned: ReturnType<typeof createMockDrive>[],
    member: Array<{ driveId: string; role: string; customRoleId?: string | null }>,
    permOnly: Array<{ driveId: string | null }>,
    shared: ReturnType<typeof createMockDrive>[],
  ) => {
    vi.mocked(db.query.drives.findMany)
      .mockResolvedValueOnce(owned)
      .mockResolvedValueOnce(shared);
    // Accepted personal memberships and the always-on org membership lookup.
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(member.map(row => ({ customRoleId: null, source: 'invite', ...row }))) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>);
    vi.mocked(db.selectDistinct).mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(member),
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(permOnly),
        }),
      }),
    } as unknown as ReturnType<typeof db.selectDistinct>));
  };

  it('given an owned drive, should retain OWNER access and canCreatePages without a shared-member role', async () => {
    setup([createMockDrive({ id: 'drive_own', name: 'Mine', ownerId: 'user_123' })], [], [], []);
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map([['drive_own', true]]));

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result[0].canCreatePages).toBe(true);
    expect(result[0]).toMatchObject({ id: 'drive_own', role: 'OWNER', isOwned: true });
    expect(resolveDriveWideCanEdit).toHaveBeenCalledWith([]);
  });

  it('given a shared plain-member drive, should resolve canCreatePages through the drive-wide rule', async () => {
    setup(
      [],
      [{ driveId: 'drive_shared', role: 'MEMBER', customRoleId: null }],
      [],
      [createMockDrive({ id: 'drive_shared', name: 'Shared', ownerId: 'other_user' })],
    );
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map([['drive_shared', true]]));

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result[0].canCreatePages).toBe(true);
    expect(resolveDriveWideCanEdit).toHaveBeenCalledWith([
      { driveId: 'drive_shared', role: 'MEMBER', customRoleId: null, openDriveFloor: null },
    ]);
  });

  it('given a view-only custom-role member, should set canCreatePages false', async () => {
    setup(
      [],
      [{ driveId: 'drive_shared', role: 'MEMBER', customRoleId: 'role_view' }],
      [],
      [createMockDrive({ id: 'drive_shared', name: 'Shared', ownerId: 'other_user' })],
    );
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map([['drive_shared', false]]));

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result[0].canCreatePages).toBe(false);
  });

  it('given a page-collaborator-only drive (no membership), should fail closed with canCreatePages false', async () => {
    setup(
      [],
      [],
      [{ driveId: 'drive_perm' }],
      [createMockDrive({ id: 'drive_perm', name: 'Perm', ownerId: 'other_user' })],
    );
    vi.mocked(resolveDriveWideCanEdit).mockResolvedValue(new Map());

    const result = await listAccessibleDrives(credentialActor('user_123', null));

    expect(result[0].canCreatePages).toBe(false);
    expect(resolveDriveWideCanEdit).toHaveBeenCalledWith([]);
  });
});
