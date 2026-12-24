import { describe, it, expect, vi, beforeEach } from 'vitest';
// The org sign-in gate (D-OW-45) reads policies through its own module; these tests are about the
// resolvers behind it, so no org here sets a sign-in policy. Plain functions: a mock reset must not undo them.
vi.mock('../actor-authentication', () => ({
  checkActorDriveAuthentication: async () => ({ allowed: true }),
  checkActorResourceAuthentication: async () => ({ allowed: true }),
  filterDrivesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  filterResourcesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  dropWithheldDerivedPages: async (_actor: unknown, ids: readonly string[]) => [...ids],
  explainOrgAuthenticationDenial: async () => null,
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn(),
    query: {
      drives: { findFirst: vi.fn() },
    },
  },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId' },
  drives: { id: 'id', ownerId: 'ownerId' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { driveId: 'driveId', userId: 'userId', role: 'role', id: 'id', acceptedAt: 'acceptedAt', customRoleId: 'customRoleId' },
  pagePermissions: {
    pageId: 'pageId', userId: 'userId', canView: 'canView', canEdit: 'canEdit',
    canShare: 'canShare', canDelete: 'canDelete', expiresAt: 'expiresAt', id: 'id',
  },
  driveRoles: { id: 'id', driveId: 'driveId', permissions: 'permissions' },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((_a, _b) => 'eq'),
  and: vi.fn((...args) => ({ and: args })),
  or: vi.fn((...args) => ({ or: args })),
  isNull: vi.fn((a) => ({ isNull: a })),
  isNotNull: vi.fn((a) => ({ isNotNull: a })),
  gt: vi.fn((a, b) => ({ gt: { a, b } })),
  inArray: vi.fn((a, b) => ({ inArray: { a, b } })),
}));

vi.mock('../../logging/logger-config', () => ({
  loggers: {
    api: {
      debug: vi.fn(),
      error: vi.fn(),
    },
  },
}));

vi.mock('../../validators/id-validators', () => ({
  parseUserId: vi.fn(),
  parsePageId: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import {
  getDriveIdsForUser,
  getUserAccessLevel,
  canUserViewPage,
  canUserEditPage,
  canUserSharePage,
  canUserDeletePage,
  isDriveOwnerOrAdmin,
  isUserDriveMember,
  getUserAccessiblePagesInDrive,
  getUserAccessiblePagesInDriveWithDetails,
  getUserDriveAccess,
} from '../permissions';
import { db } from '@pagespace/db/db';
import { parseUserId, parsePageId } from '../../validators/id-validators';
import { loggers } from '../../logging/logger-config';
import { credentialActor } from '../access-actor';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_USER = 'clxxxxxxxxxxxxxxxxxxxxxxx';
const VALID_PAGE = 'clyyyyyyyyyyyyyyyyyyyyyyy';
const VALID_DRIVE = 'clzzzzzzzzzzzzzzzzzzzzzzz';

function mockValidators(userOk = true, pageOk = true) {
  if (userOk) {
    vi.mocked(parseUserId).mockReturnValue({ success: true, data: VALID_USER });
  } else {
    vi.mocked(parseUserId).mockReturnValue({
      success: false,
      error: Object.assign(new Error('invalid userId'), { code: 'INVALID_ID_FORMAT' as const, field: 'userId', name: 'IdValidationError' as const }),
    });
  }

  if (pageOk) {
    vi.mocked(parsePageId).mockReturnValue({ success: true, data: VALID_PAGE });
  } else {
    vi.mocked(parsePageId).mockReturnValue({
      success: false,
      error: Object.assign(new Error('invalid pageId'), { code: 'INVALID_ID_FORMAT' as const, field: 'pageId', name: 'IdValidationError' as const }),
    });
  }
}

function makeSelectChain(rows: unknown[]) {
  const limitFn = vi.fn().mockResolvedValue(rows);
  const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
  const leftJoinFn = vi.fn().mockReturnValue({ where: whereFn });
  const innerJoinFn = vi.fn().mockReturnValue({ where: whereFn });
  const fromFn = vi.fn().mockReturnValue({ leftJoin: leftJoinFn, innerJoin: innerJoinFn, where: whereFn });
  vi.mocked(db.select).mockReturnValue({ from: fromFn } as unknown as ReturnType<typeof db.select>);
  return { limitFn, whereFn, fromFn };
}

// ---------------------------------------------------------------------------
// getDriveIdsForUser
// ---------------------------------------------------------------------------
describe('getDriveIdsForUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns union of owned drives, member drives, and page permission drives', async () => {
    const ownedDrive = [{ id: 'drive-owned' }];
    const memberDrive = [{ driveId: 'drive-member', role: 'MEMBER', customRoleId: null, source: 'invite' }];
    const pageDrive = [{ driveId: 'drive-page-perm' }];

    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(ownedDrive) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(memberDrive) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(pageDrive),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>);

    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([
      { id: 'drive-member', orgId: null, orgVisibility: 'OPEN' },
      { id: 'drive-page-perm', orgId: null, orgVisibility: 'OPEN' },
    ]) }) } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveIdsForUser(credentialActor('user-1', null));

    expect(result).toContain('drive-owned');
    expect(result).toContain('drive-member');
    expect(result).toContain('drive-page-perm');
    expect(result).toHaveLength(3);
  });

  it('deduplicates when same drive appears in multiple sources', async () => {
    const sameId = 'drive-same';

    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: sameId }]) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ driveId: sameId }]) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ driveId: sameId }]),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveIdsForUser(credentialActor('user-1', null));
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(sameId);
  });

  it('skips null driveId from page permissions', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ driveId: null }]),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as unknown as ReturnType<typeof db.select>);

    const result = await getDriveIdsForUser(credentialActor('user-1', null));
    expect(result).toHaveLength(0);
  });

  it.each([false, true])('preserves org admin and page-grant reachability when includeUnlisted is %s', async (includeUnlisted) => {
    const adminDrive = { id: 'admin-drive', orgId: 'admin-org', orgVisibility: 'PRIVATE' };
    const sharedDrive = { id: 'shared-drive', orgId: 'other-org', orgVisibility: 'RESTRICTED' };
    const selectRows = (rows: unknown[]) => {
      const query = { from: () => query, leftJoin: () => query, where: async () => rows };
      return query as unknown as ReturnType<typeof db.select>;
    };

    vi.mocked(db.select)
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ driveId: sharedDrive.id }]))
      .mockReturnValueOnce(selectRows([{ orgId: adminDrive.orgId, role: 'ADMIN' }]))
      .mockReturnValueOnce(selectRows([adminDrive]))
      .mockReturnValueOnce(selectRows([adminDrive, sharedDrive]));

    const result = await getDriveIdsForUser(credentialActor('user-1', null), { includeUnlisted });
    expect(result.sort()).toEqual(includeUnlisted ? [adminDrive.id, sharedDrive.id] : []);
  });
});

// ---------------------------------------------------------------------------
// getUserAccessLevel
// ---------------------------------------------------------------------------
describe('getUserAccessLevel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null for invalid userId', async () => {
    mockValidators(false, true);
    const result = await getUserAccessLevel(credentialActor('bad-id', null), VALID_PAGE);
    expect(result).toBeNull();
  });

  it('returns null for invalid pageId', async () => {
    mockValidators(true, false);
    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), 'bad-id');
    expect(result).toBeNull();
  });

  it('logs debug message for invalid userId when silent=false', async () => {
    mockValidators(false, true);
    await getUserAccessLevel(credentialActor('bad-id', null), VALID_PAGE, { silent: false });
    expect(loggers.api.debug).toHaveBeenCalled();
  });

  it('logs debug message for invalid pageId when silent=false', async () => {
    mockValidators(true, false);
    await getUserAccessLevel(credentialActor(VALID_USER, null), 'bad-id', { silent: false });
    expect(loggers.api.debug).toHaveBeenCalled();
  });

  it('returns null when page not found and not a drive id either', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      // page lookup → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // drive fallback → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBeNull();
  });

  it('logs page not found debug when silent=false and id is not a drive', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE, { silent: false });
    expect(loggers.api.debug).toHaveBeenCalled();
  });

  it('returns full access when user is drive owner', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: VALID_USER }];
    const limitFn = vi.fn().mockResolvedValue(page);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const leftJoinFn = vi.fn().mockReturnValue({ where: whereFn });
    const fromFn = vi.fn().mockReturnValue({ leftJoin: leftJoinFn });
    vi.mocked(db.select).mockReturnValue({ from: fromFn } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: true, canDelete: true });
  });

  it('returns full access when user is drive admin', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: 'other-owner' }];
    const membership = [{ role: 'ADMIN', customRoleId: null }];

    vi.mocked(db.select)
      // First call: page lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // Second call: combined membership query
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(membership) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: true, canDelete: true });
  });

  it('returns explicit permissions when user has them', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: 'other-owner' }];
    const explicitPerm = [{ canView: true, canEdit: false, canShare: false, canDelete: false }];

    vi.mocked(db.select)
      // page lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // combined membership query (MEMBER, no custom role)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(explicitPerm) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toEqual({ canView: true, canEdit: false, canShare: false, canDelete: false });
  });

  it('returns null when no explicit permissions found (expired or missing)', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: 'other-owner' }];

    vi.mocked(db.select)
      // page lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // combined membership query → not a member at all
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions → none
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBeNull();
  });

  it('logs no-permissions message when silent=false and no explicit permissions and not a drive member', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: 'other-owner', isPrivate: false }];

    vi.mocked(db.select)
      // page + drive lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // combined membership query → not a member
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit pagePermissions → none
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE, { silent: false });
    expect(result).toBeNull();
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('No explicit permissions found')
    );
  });

  it('logs found-permissions message when silent=false and has explicit permissions', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: 'other-owner' }];
    const explicitPerm = [{ canView: true, canEdit: false, canShare: false, canDelete: false }];

    vi.mocked(db.select)
      // page lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // combined membership query (MEMBER, no custom role)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(explicitPerm) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE, { silent: false });
    expect(result).toEqual({ canView: true, canEdit: false, canShare: false, canDelete: false });
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('Found explicit permissions')
    );
  });

  it('returns null and logs error when DB throws', async () => {
    mockValidators(true, true);

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockRejectedValue(new Error('DB error')) }),
        }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBeNull();
    expect(loggers.api.error).toHaveBeenCalled();
  });

  it('returns null when page has no driveId (admin check skipped)', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: null, driveOwnerId: 'other-owner' }];

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(page) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions - empty
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBeNull();
  });

  it('logs verbose debug when silent=false and user is drive owner', async () => {
    mockValidators(true, true);
    const page = [{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: VALID_USER }];
    const limitFn = vi.fn().mockResolvedValue(page);
    const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
    const leftJoinFn = vi.fn().mockReturnValue({ where: whereFn });
    const fromFn = vi.fn().mockReturnValue({ leftJoin: leftJoinFn });
    vi.mocked(db.select).mockReturnValue({ from: fromFn } as unknown as ReturnType<typeof db.select>);

    await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_PAGE, { silent: false });
    expect(loggers.api.debug).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Drive-as-root-node: nodeId is a drive ID
  // -------------------------------------------------------------------------

  it('returns full access when nodeId is a drive and user is the drive owner', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      // page lookup → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // drive fallback → owner
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: VALID_USER }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: true, canDelete: true });
  });

  it('returns full access when nodeId is a drive and user is an ADMIN member', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      // page lookup → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // drive fallback → found, different owner
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-owner' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // membership lookup → ADMIN
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'ADMIN' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: true, canDelete: true });
  });

  it('returns member access (canEdit: true, canDelete: false) when nodeId is a drive and user is a MEMBER', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      // page lookup → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // drive fallback → found, different owner
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-owner' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // membership lookup → MEMBER
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });

  it('returns null when nodeId is a drive and user has no membership', async () => {
    mockValidators(true, true);
    vi.mocked(db.select)
      // page lookup → not found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // drive fallback → found
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-owner' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // membership lookup → none
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessLevel(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// canUserViewPage / canUserEditPage / canUserSharePage / canUserDeletePage
// ---------------------------------------------------------------------------

function setupAccessLevel(perms: { canView: boolean; canEdit: boolean; canShare: boolean; canDelete: boolean } | null) {
  mockValidators(true, true);
  if (perms === null) {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      }),
    } as unknown as ReturnType<typeof db.select>);
  } else {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: VALID_PAGE, driveId: VALID_DRIVE, driveOwnerId: VALID_USER }]),
          }),
        }),
      }),
    } as unknown as ReturnType<typeof db.select>);
  }
}

describe('canUserViewPage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user has view access', async () => {
    setupAccessLevel({ canView: true, canEdit: false, canShare: false, canDelete: false });
    const result = await canUserViewPage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(true);
  });

  it('returns false when user has no access', async () => {
    setupAccessLevel(null);
    const result = await canUserViewPage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(false);
  });
});

describe('canUserEditPage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user is owner (edit=true)', async () => {
    setupAccessLevel({ canView: true, canEdit: true, canShare: true, canDelete: true });
    const result = await canUserEditPage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(true);
  });

  it('returns false when user has no access', async () => {
    setupAccessLevel(null);
    const result = await canUserEditPage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(false);
  });
});

describe('canUserSharePage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user is owner (share=true)', async () => {
    setupAccessLevel({ canView: true, canEdit: true, canShare: true, canDelete: true });
    const result = await canUserSharePage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(true);
  });

  it('returns false when no access', async () => {
    setupAccessLevel(null);
    const result = await canUserSharePage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(false);
  });
});

describe('canUserDeletePage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user is owner (delete=true)', async () => {
    setupAccessLevel({ canView: true, canEdit: true, canShare: true, canDelete: true });
    const result = await canUserDeletePage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(true);
  });

  it('returns false when no access', async () => {
    setupAccessLevel(null);
    const result = await canUserDeletePage(credentialActor(VALID_USER, null), VALID_PAGE);
    expect(result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isDriveOwnerOrAdmin
// ---------------------------------------------------------------------------
describe('isDriveOwnerOrAdmin', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user is drive owner', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: VALID_USER }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isDriveOwnerOrAdmin(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns true when user is admin member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'ADMIN', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isDriveOwnerOrAdmin(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns false when user is neither owner nor admin', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isDriveOwnerOrAdmin(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(false);
  });

  it('returns false when drive not found, without reading membership', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isDriveOwnerOrAdmin(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isUserDriveMember
// ---------------------------------------------------------------------------
describe('isUserDriveMember', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns true when user is drive owner', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: VALID_USER }]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await isUserDriveMember(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns true when user is a drive member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isUserDriveMember(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns false when user is neither owner nor member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await isUserDriveMember(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getUserAccessiblePagesInDrive
// ---------------------------------------------------------------------------
describe('getUserAccessiblePagesInDrive', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns all page IDs when user is drive owner', async () => {
    const allPageIds = [{ id: 'page-1' }, { id: 'page-2' }];
    vi.mocked(db.select)
      // drive lookup
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: VALID_USER }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // all pages
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(allPageIds) }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDrive(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual(['page-1', 'page-2']);
  });

  it('returns all page IDs when user is admin', async () => {
    const allPageIds = [{ id: 'page-1' }];
    vi.mocked(db.select)
      // drive lookup (not owner)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // effective membership: ADMIN
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'ADMIN', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // all pages
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(allPageIds) }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDrive(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual(['page-1']);
  });

  it('returns non-private pages plus explicit pages for drive member', async () => {
    const nonPrivatePageIds = [{ id: 'non-private-page' }];
    const permPages = [{ pageId: 'page-with-perm', canView: true }];
    vi.mocked(db.select)
      // drive lookup (not owner)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // effective membership → a member (no custom role)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // non-private pages visible to all members
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(nonPrivatePageIds),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(permPages) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDrive(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toContain('non-private-page');
    expect(result).toContain('page-with-perm');
  });

  it('returns only explicit pages for non-member without drive membership', async () => {
    const permPages = [{ pageId: 'page-with-perm', canView: true }];
    vi.mocked(db.select)
      // drive lookup (not owner)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // effective membership → none
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit permissions
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(permPages) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDrive(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual(['page-with-perm']);
  });
});

// ---------------------------------------------------------------------------
// getUserAccessiblePagesInDriveWithDetails
// ---------------------------------------------------------------------------
describe('getUserAccessiblePagesInDriveWithDetails', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns empty array when drive not found', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDriveWithDetails(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toEqual([]);
  });

  it('returns all pages with full permissions for drive owner', async () => {
    const allPages = [
      { id: 'page-1', title: 'Page 1', type: 'DOCUMENT', parentId: null, position: 1, isTrashed: false },
    ];
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: VALID_USER }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(allPages),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDriveWithDetails(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toHaveLength(1);
    expect(result[0].permissions).toEqual({ canView: true, canEdit: true, canShare: true, canDelete: true });
  });

  it('returns non-private pages with default read and explicit pages with their grants for drive member', async () => {
    const nonPrivatePages = [
      { id: 'non-private-1', title: 'Open Page', type: 'DOCUMENT', parentId: null, position: 1, isTrashed: false },
    ];
    const permPages = [
      { id: 'page-with-perm', title: 'Edit Page', type: 'DOCUMENT', parentId: null, position: 2, isTrashed: false,
        canView: true, canEdit: true, canShare: false, canDelete: false },
    ];
    vi.mocked(db.select)
      // drive lookup (not owner)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // effective membership → a member (no custom role)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // non-private pages (MEMBER default read)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(nonPrivatePages),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // explicit pages with permission join
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(permPages) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserAccessiblePagesInDriveWithDetails(credentialActor(VALID_USER, null), VALID_DRIVE);
    const openPage = result.find(p => p.id === 'non-private-1');
    const editPage = result.find(p => p.id === 'page-with-perm');
    expect(openPage?.permissions).toEqual({ canView: true, canEdit: false, canShare: false, canDelete: false });
    expect(editPage?.permissions).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });
});

// ---------------------------------------------------------------------------
// getUserDriveAccess
// ---------------------------------------------------------------------------
describe('getUserDriveAccess', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns false when drive not found', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(false);
  });

  it('returns true when user is drive owner', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: VALID_USER }]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns true when user is a drive member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns true when user has page permissions in the drive', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // membership check: not member
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // page access check
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'perm-row' }]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(true);
  });

  it('returns false when user has no access', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(false);
  });

  it('returns false and logs error on exception', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockRejectedValue(new Error('DB failure')) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE);
    expect(result).toBe(false);
    expect(loggers.api.error).toHaveBeenCalled();
  });

  it('logs owner grant message when silent=false and user is owner', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: VALID_USER }]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE, { silent: false });
    expect(result).toBe(true);
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('User is drive owner')
    );
  });

  it('logs membership message when silent=false and user is a drive member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ role: 'MEMBER', customRoleId: null, source: 'invite' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE, { silent: false });
    expect(result).toBe(true);
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('User is a drive member')
    );
  });

  it('logs debug messages when silent=false', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as unknown as ReturnType<typeof db.select>);

    await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE, { silent: false });
    expect(loggers.api.debug).toHaveBeenCalled();
  });

  it('logs page access check messages when silent=false and user is not a member', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: VALID_DRIVE, ownerId: 'other-user' }]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // membership check: not member
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as unknown as ReturnType<typeof db.select>)
      // page access check: has access
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'perm-row' }]) }),
          }),
        }),
      } as unknown as ReturnType<typeof db.select>);

    const result = await getUserDriveAccess(credentialActor(VALID_USER, null), VALID_DRIVE, { silent: false });
    expect(result).toBe(true);
    // Should have logged "not a drive member - checking page permissions" and "Page access check result"
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('not a drive member')
    );
    expect(loggers.api.debug).toHaveBeenCalledWith(
      expect.stringContaining('Page access check result')
    );
  });
});
