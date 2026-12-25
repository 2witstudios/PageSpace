import { describe, it, expect, vi, beforeEach } from 'vitest';
// The org sign-in gate (D-OW-45) reads policies through its own module; these tests are about the
// resolvers behind it, so no org here sets a sign-in policy. Plain functions: a mock reset must not undo them.
vi.mock('../actor-authentication', () => ({
  checkActorDriveAuthentication: vi.fn(async () => ({ allowed: true })),
  checkActorResourceAuthentication: async () => ({ allowed: true }),
  filterDrivesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  filterResourcesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  explainOrgAuthenticationDenial: async () => null,
}));

// ---------------------------------------------------------------------------
// Mocks (must be declared before imports)
// ---------------------------------------------------------------------------

const { mockDb } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: () => ({ where: async () => undefined }),
    transaction: vi.fn(),
    query: {
      drives: { findFirst: vi.fn() },
      pages: { findFirst: vi.fn() },
    },
  };
  return { mockDb };
});

vi.mock('@pagespace/db/db', () => ({ db: mockDb }));
// [D-OW-33] the lapse guard: no org (null) unless a test lapses the drive.
const checkDriveMayLoosen = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('../org-lapse-guard', () => ({ checkDriveMayLoosen }));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((a, b) => ({ op: 'eq', a, b })),
  and: vi.fn((...args) => ({ op: 'and', args })),
  or: vi.fn((...args) => ({ op: 'or', args })),
  isNull: vi.fn((a) => ({ op: 'isNull', a })),
  gt: vi.fn((a, b) => ({ op: 'gt', a, b })),
  lte: vi.fn((a, b) => ({ op: 'lte', a, b })),
  isNotNull: vi.fn((a) => ({ op: 'isNotNull', a })),
  sql: vi.fn((s) => s),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  drives: { id: 'drives.id', ownerId: 'drives.ownerId', name: 'drives.name' },
  pages: { id: 'pages.id', driveId: 'pages.driveId', title: 'pages.title' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: {
    id: 'dm.id', driveId: 'dm.driveId', userId: 'dm.userId',
    role: 'dm.role', customRoleId: 'dm.customRoleId',
    acceptedAt: 'dm.acceptedAt', invitedBy: 'dm.invitedBy',
    invitedAt: 'dm.invitedAt',
  },
  driveRoles: {
    id: 'dr.id', driveId: 'dr.driveId', name: 'dr.name', color: 'dr.color',
  },
  pagePermissions: {
    id: 'pp.id', pageId: 'pp.pageId', userId: 'pp.userId',
    canView: 'pp.canView', canEdit: 'pp.canEdit', canShare: 'pp.canShare',
    canDelete: 'pp.canDelete', grantedBy: 'pp.grantedBy', grantedAt: 'pp.grantedAt',
  },
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'users.id', displayName: 'users.displayName' },
}));
vi.mock('@pagespace/db/schema/share-links', () => ({
  driveShareLinks: {
    id: 'dsl.id', driveId: 'dsl.driveId', token: 'dsl.token',
    role: 'dsl.role', customRoleId: 'dsl.customRoleId',
    createdBy: 'dsl.createdBy', createdAt: 'dsl.createdAt',
    expiresAt: 'dsl.expiresAt', isActive: 'dsl.isActive', useCount: 'dsl.useCount',
  },
  pageShareLinks: {
    id: 'psl.id', pageId: 'psl.pageId', token: 'psl.token',
    permissions: 'psl.permissions', createdBy: 'psl.createdBy', createdAt: 'psl.createdAt',
    expiresAt: 'psl.expiresAt', isActive: 'psl.isActive', useCount: 'psl.useCount',
  },
}));
// POL-3: the share-link service reads the drive's org policies; these unit tests are about a drive with no org.
vi.mock('../../organizations/policy-reader', () => ({ getDrivePolicies: vi.fn().mockResolvedValue(null) }));

vi.mock('../permissions', () => ({
  isDriveOwnerOrAdmin: vi.fn(),
  canUserSharePage: vi.fn(),
  isUserDriveMember: vi.fn(),
}));
vi.mock('../../auth/token-utils', () => ({
  generateToken: vi.fn(() => ({ token: 'ps_share_testtoken', tokenPrefix: 'ps_share_te' })),
  hashToken: vi.fn((t: string) => `hash:${t}`),
}));
// hashToken is mocked but must never be called by share-link-service — tests assert this.
vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn(() => 'new-link-id'),
}));

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import {
  createDriveShareLink,
  revokeDriveShareLink,
  listDriveShareLinks,
  redeemDriveShareLink,
  createPageShareLink,
  revokePageShareLink,
  listPageShareLinks,
  redeemPageShareLink,
  resolveShareToken,
  completeApprovedLinkAdmission,
} from '../share-link-service';
import { EnforcedAuthContext } from '../enforced-context';
import { isDriveOwnerOrAdmin, canUserSharePage, isUserDriveMember } from '../permissions';
import { checkActorDriveAuthentication } from '../actor-authentication';
import { getDrivePolicies } from '../../organizations/policy-reader';
import { DEFAULT_ORG_POLICIES } from '../../organizations/policies-core';
import type { ClaimedGuestApproval } from '../guest-holds';
import { hashToken } from '../../auth/token-utils';
import type { SessionClaims } from '../../auth/session-service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACTOR_ID = 'clactorxxxxxxxxxxxxxxxxxx';
const DRIVE_ID = 'cldrivexxxxxxxxxxxxxxxxxx';
const PAGE_ID = 'clpagexxxxxxxxxxxxxxxxxx1';
const LINK_ID = 'cllinkxxxxxxxxxxxxxxxxxx1';

function makeCtx(userId = ACTOR_ID): EnforcedAuthContext {
  const claims: SessionClaims = {
    sessionId: 'sess', userId, userRole: 'user', tokenVersion: 1,
    adminRoleVersion: 0, type: 'user', scopes: ['*'],
    expiresAt: new Date(Date.now() + 3600_000),
    driveId: undefined,
  };
  return EnforcedAuthContext.fromSession(claims);
}

function makeSelectChain(result: unknown[]) {
  const terminal = {
    then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(result).then(resolve, reject),
    limit: vi.fn().mockResolvedValue(result),
    orderBy: vi.fn().mockReturnThis(),
    // Claimed approvals name this valid org/drive pair; component tests exercise scope refusals.
    for: vi.fn(async () => [{ id: 'org', orgId: 'org' }]),
  };
  const chain = {
    from: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnValue(terminal),
    limit: vi.fn().mockResolvedValue(result),
    orderBy: vi.fn().mockReturnThis(),
  };
  mockDb.select.mockReturnValue(chain);
  return chain;
}

function makeInsertChain(result: unknown[] = []) {
  const chain = {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(result),
    onConflictDoNothing: vi.fn().mockReturnThis(),
    onConflictDoUpdate: vi.fn().mockReturnThis(),
  };
  mockDb.insert.mockReturnValue(chain);
  return chain;
}

function makeUpdateChain(result: unknown[] = []) {
  const chain = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(result),
  };
  mockDb.update.mockReturnValue(chain);
  return chain;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkActorDriveAuthentication).mockReset().mockResolvedValue({ allowed: true });
  vi.mocked(getDrivePolicies).mockReset().mockResolvedValue(null);
  // Default: drives are STANDARD (not Home), pages have a drive
  mockDb.query.drives.findFirst.mockResolvedValue({ kind: 'STANDARD' });
  mockDb.query.pages.findFirst.mockResolvedValue({ driveId: DRIVE_ID });
  // POL-2: a redemption's writes run in a transaction that re-asks the guests policy (a drive with no org here).
  mockDb.transaction.mockImplementation(async (fn: (tx: typeof mockDb) => Promise<unknown>) => fn(mockDb));
});

describe('createDriveShareLink', () => {
  it('returns UNAUTHORIZED when caller is not owner/admin', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);
    const ctx = makeCtx();

    const result = await createDriveShareLink(ctx, DRIVE_ID, {});

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('creates link and returns rawToken when caller is owner/admin', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeInsertChain([{ id: LINK_ID }]);
    const ctx = makeCtx();

    const result = await createDriveShareLink(ctx, DRIVE_ID, { role: 'MEMBER' });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.id).toBe(LINK_ID);
      expect(result.data.rawToken).toBe('ps_share_testtoken');
    }
  });

  it('SEAT-9 (partial) [D-OW-33] while the drive\'s org is lapsed no link is created: ORG_LAPSED with the lapse copy, nothing inserted', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeInsertChain([{ id: LINK_ID }]);
    checkDriveMayLoosen.mockResolvedValueOnce({ ok: false, code: 'org_lapsed', status: 402, message: 'lapsed copy' });

    const result = await createDriveShareLink(makeCtx(), DRIVE_ID, { role: 'MEMBER' });

    expect(result).toEqual({ ok: false, error: 'ORG_LAPSED', message: 'lapsed copy' });
    expect(checkDriveMayLoosen).toHaveBeenCalledWith(expect.anything(), DRIVE_ID, true);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when customRoleId does not belong to the drive', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeSelectChain([]); // role lookup returns empty — role is from a different drive
    const ctx = makeCtx();

    const result = await createDriveShareLink(ctx, DRIVE_ID, {
      role: 'MEMBER',
      customRoleId: 'role-from-other-drive',
    });

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('creates link with customRoleId when role belongs to the drive', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeSelectChain([{ id: 'role-custom-1' }]); // role exists in this drive
    makeInsertChain([{ id: LINK_ID }]);
    const ctx = makeCtx();

    const result = await createDriveShareLink(ctx, DRIVE_ID, {
      role: 'MEMBER',
      customRoleId: 'role-custom-1',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.id).toBe(LINK_ID);
    }
  });

  it('ignores customRoleId when role is ADMIN', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeInsertChain([{ id: LINK_ID }]);
    const ctx = makeCtx();

    // customRoleId is provided but role=ADMIN — it should be nulled out, no DB lookup
    const result = await createDriveShareLink(ctx, DRIVE_ID, {
      role: 'ADMIN',
      customRoleId: 'role-custom-1',
    });

    expect(result.ok).toBe(true);
    expect(mockDb.select).not.toHaveBeenCalled();
  });
});

describe('revokeDriveShareLink', () => {
  it('returns NOT_FOUND when link does not exist', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeSelectChain([]);
    const ctx = makeCtx();

    const result = await revokeDriveShareLink(ctx, LINK_ID);

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('returns UNAUTHORIZED when caller is not owner/admin of the link drive', async () => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID }]);
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);
    const ctx = makeCtx();

    const result = await revokeDriveShareLink(ctx, LINK_ID);

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('sets isActive=false when caller owns the drive', async () => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID }]);
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeUpdateChain();
    const ctx = makeCtx();

    const result = await revokeDriveShareLink(ctx, LINK_ID);

    expect(result).toEqual({ ok: true, data: undefined });
    expect(mockDb.update).toHaveBeenCalled();
  });
});

describe('listDriveShareLinks', () => {
  it('returns UNAUTHORIZED for non-owner/admin', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);

    const result = await listDriveShareLinks(makeCtx(), DRIVE_ID);

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('returns link list with expected view fields', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    makeSelectChain([
      { id: LINK_ID, role: 'MEMBER', useCount: 3, expiresAt: null, createdAt: new Date(), token: 'ps_share_testtoken' },
    ]);

    const result = await listDriveShareLinks(makeCtx(), DRIVE_ID);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data[0].id).toBe(LINK_ID);
      expect(result.data[0].useCount).toBe(3);
      expect(result.data[0].role).toBe('MEMBER');
      expect(result.data[0].token).toBe('ps_share_testtoken');
    }
  });
});

describe('redeemDriveShareLink', () => {
  it('does not hash the token — looks up by plaintext token directly', async () => {
    makeSelectChain([]);

    await redeemDriveShareLink(makeCtx(), 'some-token');

    expect(vi.mocked(hashToken)).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND for unknown token', async () => {
    makeSelectChain([]);

    const result = await redeemDriveShareLink(makeCtx(), 'unknown-token');

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('returns NOT_FOUND for expired token', async () => {
    const past = new Date(Date.now() - 1000);
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER', isActive: true, suspendedByPolicy: null, expiresAt: past }]);

    const result = await redeemDriveShareLink(makeCtx(), 'some-token');

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('returns NOT_FOUND for revoked token (isActive=false)', async () => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER', isActive: false, expiresAt: null }]);

    const result = await redeemDriveShareLink(makeCtx(), 'some-token');

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('returns ALREADY_MEMBER with driveId without mutation when user is already a member', async () => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER', isActive: true, suspendedByPolicy: null, expiresAt: null }]);
    vi.mocked(isUserDriveMember).mockResolvedValue(true);

    const result = await redeemDriveShareLink(makeCtx(), 'some-token');

    expect(result).toEqual({ ok: false, error: 'ALREADY_MEMBER', driveId: DRIVE_ID });
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('creates drive membership and increments useCount for valid token', async () => {
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([{
        id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER',
        isActive: true, suspendedByPolicy: null, expiresAt: null, driveName: 'Test Drive',
        createdBy: 'creator-user-id',
      }]),
    }));
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    makeInsertChain([{ id: 'new-member-id' }]);
    makeUpdateChain();

    const result = await redeemDriveShareLink(makeCtx(), 'valid-token');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.driveId).toBe(DRIVE_ID);
      expect(result.data.linkId).toBe(LINK_ID);
      expect(result.data.memberId).toBe('new-member-id');
      expect(result.data.driveName).toBe('Test Drive');
      expect(result.data.role).toBe('MEMBER');
      expect(result.data.createdBy).toBe('creator-user-id');
    }
    expect(mockDb.insert).toHaveBeenCalled();
    expect(mockDb.update).toHaveBeenCalled();
  });

  it('ADMIN role preservation: onConflictDoUpdate is called with role-preserving SQL when upserting membership', async () => {
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([{
        id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER',
        isActive: true, suspendedByPolicy: null, expiresAt: null, driveName: 'Admin Drive',
        createdBy: 'creator-id',
      }]),
    }));
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    const insertChain = makeInsertChain([{ id: 'existing-admin-member-id' }]);
    makeUpdateChain();

    await redeemDriveShareLink(makeCtx(), 'member-share-token');

    expect(insertChain.onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.arrayContaining([expect.anything(), expect.anything()]),
        set: expect.objectContaining({
          role: expect.anything(),
        }),
      })
    );
  });
});

describe('createPageShareLink', () => {
  it('returns INVALID_PERMISSIONS when EDIT is specified without VIEW', async () => {
    const result = await createPageShareLink(makeCtx(), PAGE_ID, { permissions: ['EDIT'] });

    expect(result).toEqual({ ok: false, error: 'INVALID_PERMISSIONS' });
    expect(canUserSharePage).not.toHaveBeenCalled();
  });

  it('returns INVALID_PERMISSIONS when empty permissions array is specified', async () => {
    const result = await createPageShareLink(makeCtx(), PAGE_ID, { permissions: [] });

    expect(result).toEqual({ ok: false, error: 'INVALID_PERMISSIONS' });
    expect(canUserSharePage).not.toHaveBeenCalled();
  });

  it('returns UNAUTHORIZED when caller lacks canShare', async () => {
    vi.mocked(canUserSharePage).mockResolvedValue(false);

    const result = await createPageShareLink(makeCtx(), PAGE_ID, { permissions: ['VIEW'] });

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('defaults permissions to [VIEW] when omitted', async () => {
    vi.mocked(canUserSharePage).mockResolvedValue(true);
    makeInsertChain([{ id: LINK_ID }]);

    const result = await createPageShareLink(makeCtx(), PAGE_ID, {});

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.rawToken).toBe('ps_share_testtoken');
  });

  it('creates link with VIEW+EDIT permissions', async () => {
    vi.mocked(canUserSharePage).mockResolvedValue(true);
    makeInsertChain([{ id: LINK_ID }]);

    const result = await createPageShareLink(makeCtx(), PAGE_ID, { permissions: ['VIEW', 'EDIT'] });

    expect(result.ok).toBe(true);
  });
});

describe('revokePageShareLink', () => {
  it('returns NOT_FOUND when link does not exist', async () => {
    makeSelectChain([]);

    const result = await revokePageShareLink(makeCtx(), LINK_ID);

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('returns UNAUTHORIZED when caller lacks canShare on the page', async () => {
    makeSelectChain([{ id: LINK_ID, pageId: PAGE_ID }]);
    vi.mocked(canUserSharePage).mockResolvedValue(false);

    const result = await revokePageShareLink(makeCtx(), LINK_ID);

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('sets isActive=false when caller has canShare', async () => {
    makeSelectChain([{ id: LINK_ID, pageId: PAGE_ID }]);
    vi.mocked(canUserSharePage).mockResolvedValue(true);
    makeUpdateChain();

    const result = await revokePageShareLink(makeCtx(), LINK_ID);

    expect(result).toEqual({ ok: true, data: undefined });
    expect(mockDb.update).toHaveBeenCalled();
  });
});

describe('listPageShareLinks', () => {
  it('returns UNAUTHORIZED when caller lacks canShare', async () => {
    vi.mocked(canUserSharePage).mockResolvedValue(false);

    const result = await listPageShareLinks(makeCtx(), PAGE_ID);

    expect(result).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });

  it('returns link list with expected view fields', async () => {
    vi.mocked(canUserSharePage).mockResolvedValue(true);
    makeSelectChain([
      { id: LINK_ID, permissions: ['VIEW'], useCount: 1, expiresAt: null, createdAt: new Date(), token: 'ps_share_testtoken' },
    ]);

    const result = await listPageShareLinks(makeCtx(), PAGE_ID);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data[0].id).toBe(LINK_ID);
      expect(result.data[0].permissions).toEqual(['VIEW']);
      expect(result.data[0].useCount).toBe(1);
      expect(result.data[0].token).toBe('ps_share_testtoken');
    }
  });
});

describe('redeemPageShareLink', () => {
  it('does not hash the token — looks up by plaintext token directly', async () => {
    makeSelectChain([]);

    await redeemPageShareLink(makeCtx(), 'bad-token');

    expect(vi.mocked(hashToken)).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND for invalid/revoked/expired token', async () => {
    makeSelectChain([]);

    const result = await redeemPageShareLink(makeCtx(), 'bad-token');

    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  it('creates a GUEST membership row, and never overwrites an existing row', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{
            id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID,
            permissions: ['VIEW'], isActive: true, suspendedByPolicy: null, expiresAt: null,
          }]);
        }
        return Promise.resolve([]);
      }),
    }));
    const memberInsert = {
      values: vi.fn().mockReturnThis(),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    };
    mockDb.insert.mockReturnValueOnce(memberInsert).mockReturnValue({
      values: vi.fn().mockReturnThis(),
      returning: vi.fn().mockResolvedValue([{ id: 'new-pp-id' }]),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    });
    makeUpdateChain();

    const result = await redeemPageShareLink(makeCtx(), 'valid-token');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.pageId).toBe(PAGE_ID);
      expect(result.data.linkId).toBe(LINK_ID);
    }
    expect(mockDb.insert).toHaveBeenCalledTimes(2);
    expect(memberInsert.values).toHaveBeenCalledWith(expect.objectContaining({ driveId: DRIVE_ID, role: 'GUEST' }));
    // A pending invite or a real membership is left exactly as it is.
    expect(memberInsert.onConflictDoNothing).toHaveBeenCalledOnce();
    expect(memberInsert.onConflictDoUpdate).not.toHaveBeenCalled();
  });

  it('maps SHARE and DELETE permissions from link into pagePermissions insert', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{
            id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID,
            permissions: ['VIEW', 'SHARE', 'DELETE'], isActive: true, suspendedByPolicy: null, expiresAt: null,
          }]);
        }
        return Promise.resolve([]);
      }),
    }));
    const valuesCapture = vi.fn().mockReturnThis();
    mockDb.insert.mockReturnValue({
      values: valuesCapture,
      returning: vi.fn().mockResolvedValue([{ id: 'new-pp-id' }]),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    });
    makeUpdateChain();

    await redeemPageShareLink(makeCtx(), 'valid-token');

    // Second insert call is pagePermissions — check its values contain canShare and canDelete
    const allCalls = valuesCapture.mock.calls;
    const pagePermCall = allCalls.find((args) => {
      const v = args[0];
      return typeof v === 'object' && v !== null && 'canView' in v;
    });
    expect(pagePermCall).toBeDefined();
    expect(pagePermCall![0]).toMatchObject({
      canView: true,
      canShare: true,
      canDelete: true,
    });
  });

  it('does not grant SHARE or DELETE when link only has VIEW+EDIT', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{
            id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID,
            permissions: ['VIEW', 'EDIT'], isActive: true, suspendedByPolicy: null, expiresAt: null,
          }]);
        }
        return Promise.resolve([]);
      }),
    }));
    const valuesCapture = vi.fn().mockReturnThis();
    mockDb.insert.mockReturnValue({
      values: valuesCapture,
      returning: vi.fn().mockResolvedValue([{ id: 'new-pp-id' }]),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    });
    makeUpdateChain();

    await redeemPageShareLink(makeCtx(), 'valid-token');

    const allCalls = valuesCapture.mock.calls;
    const pagePermCall = allCalls.find((args) => {
      const v = args[0];
      return typeof v === 'object' && v !== null && 'canView' in v;
    });
    expect(pagePermCall).toBeDefined();
    expect(pagePermCall![0]).toMatchObject({
      canView: true,
      canEdit: true,
      canShare: false,
      canDelete: false,
    });
  });

  it('skips useCount increment when user already has canView access', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{
            id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID,
            permissions: ['VIEW'], isActive: true, suspendedByPolicy: null, expiresAt: null,
          }]);
        }
        // existingPerms query returns a row with canView=true
        return Promise.resolve([{ canView: true }]);
      }),
    }));
    mockDb.insert.mockReturnValue({
      values: vi.fn().mockReturnThis(),
      returning: vi.fn().mockResolvedValue([{ id: 'new-pp-id' }]),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    });
    makeUpdateChain();

    const result = await redeemPageShareLink(makeCtx(), 'valid-token');

    expect(result.ok).toBe(true);
    // useCount update must NOT be called because user already had access
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe('resolveShareToken', () => {
  it('does not hash the token — looks up by plaintext token directly', async () => {
    makeSelectChain([]);

    await resolveShareToken('any-token');

    expect(vi.mocked(hashToken)).not.toHaveBeenCalled();
  });

  it('returns null for not-found token (no throw)', async () => {
    makeSelectChain([]);

    const result = await resolveShareToken('nonexistent');

    expect(result).toBeNull();
  });

  it('returns null for expired token without throwing', async () => {
    makeSelectChain([{
      id: LINK_ID, driveId: DRIVE_ID, isActive: true, suspendedByPolicy: null,
      expiresAt: new Date(Date.now() - 1000), driveName: 'My Drive', creatorName: 'Bob',
    }]);

    const result = await resolveShareToken('expired-token');

    expect(result).toBeNull();
  });

  it('returns drive info for valid drive share token', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{
            id: LINK_ID, driveId: DRIVE_ID, role: 'MEMBER',
            isActive: true, suspendedByPolicy: null, expiresAt: null, useCount: 5,
            driveName: 'My Drive', creatorName: 'Alice',
          }]);
        }
        return Promise.resolve([]);
      }),
    }));

    const result = await resolveShareToken('valid-drive-token');

    expect(result).not.toBeNull();
    expect(result?.type).toBe('drive');
    expect(result?.driveName).toBe('My Drive');
    expect(result?.creatorName).toBe('Alice');
  });

  it('returns page info for valid page share token when drive lookup returns nothing', async () => {
    let callCount = 0;
    mockDb.select.mockImplementation(() => ({
      from: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve([]);
        return Promise.resolve([{
          id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID,
          permissions: ['VIEW'], isActive: true, suspendedByPolicy: null, expiresAt: null,
          useCount: 2, pageTitle: 'My Page', driveName: 'My Drive', creatorName: 'Bob',
        }]);
      }),
    }));

    const result = await resolveShareToken('valid-page-token');

    expect(result).not.toBeNull();
    expect(result?.type).toBe('page');
    expect(result?.pageTitle).toBe('My Page');
  });
});


describe('share-link refusal boundaries', () => {
  it.each(['drive', 'page'] as const)('refuses creation of a %s link under the live org sharing policy without writing', async kind => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    vi.mocked(canUserSharePage).mockResolvedValue(true);
    vi.mocked(getDrivePolicies).mockResolvedValue({ orgId: 'org_policy', policies: { ...DEFAULT_ORG_POLICIES, publicShareLinks: false } });
    const result = kind === 'drive' ? await createDriveShareLink(makeCtx(), DRIVE_ID, {}) : await createPageShareLink(makeCtx(), PAGE_ID, {});
    expect(result).toMatchObject({ ok: false, error: 'POLICY_FORBIDDEN' });
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  for (const kind of ['drive', 'page'] as const) {
    it.each(['revoked', 'expired', 'paused', 'policy_off', 'weak_credential'] as const)('a %s '+kind+' link discloses no target and grants no access', async refusal => {
      makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, pageId: PAGE_ID, role: 'MEMBER', permissions: ['VIEW'],
        isActive: refusal !== 'revoked', expiresAt: refusal === 'expired' ? new Date(0) : null,
        suspendedByPolicy: refusal === 'paused' ? 'publicShareLinks' : null }]);
      if (refusal === 'policy_off') vi.mocked(getDrivePolicies).mockResolvedValue({ orgId: 'org_policy', policies: { ...DEFAULT_ORG_POLICIES, publicShareLinks: false } });
      if (refusal === 'weak_credential') vi.mocked(checkActorDriveAuthentication).mockResolvedValue({ allowed: false, code: 'org_strong_sign_in_required' });
      const result = kind === 'drive' ? await redeemDriveShareLink(makeCtx(), 'refused-token') : await redeemPageShareLink(makeCtx(), 'refused-token');
      expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });
  }

  it.each(['drive', 'page'] as const)('a valid %s landing link retains its real expiry and creator identity', async kind => {
    const expiry = new Date(Date.now() + 60_000);
    let call = 0;
    mockDb.select.mockImplementation(() => ({ from: vi.fn().mockReturnThis(), leftJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      limit: vi.fn(async () => kind === 'page' && ++call === 1 ? [] : [{ id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID, isActive: true, expiresAt: expiry, suspendedByPolicy: null, driveName: 'Shared drive', pageTitle: 'Shared page', creatorName: 'Test creator' }]),
    }));
    expect(await resolveShareToken('valid-token')).toMatchObject({ type: kind, driveId: DRIVE_ID, expiresAt: expiry, creatorName: 'Test creator' });
  });

  it.each(['drive', 'page'] as const)('a paused %s landing link does not disclose resource or creator names', async kind => {
    let call = 0;
    mockDb.select.mockImplementation(() => ({ from: vi.fn().mockReturnThis(), leftJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      limit: vi.fn(async () => kind === 'page' && ++call === 1 ? [] : [{ id: LINK_ID, pageId: PAGE_ID, driveId: DRIVE_ID, isActive: true, expiresAt: null, suspendedByPolicy: 'publicShareLinks', driveName: 'Private drive', creatorName: 'Private creator' }]),
    }));
    expect(await resolveShareToken('paused-token')).toBeNull();
  });
});

describe('approved share links retain the original admission boundaries', () => {
  beforeEach(() => vi.mocked(getDrivePolicies).mockResolvedValue({ orgId: 'org', policies: { ...DEFAULT_ORG_POLICIES, guests: 'approve' } }));
  const claim = (origin: 'drive_link' | 'page_link'): ClaimedGuestApproval => ({ holdId: 'hold', driveId: DRIVE_ID, userId: ACTOR_ID, email: null, origin, createdAt: new Date(), orgId: 'org', request: { linkId: LINK_ID }, requestedBy: null });

  it.each(['no_account', 'no_offer', 'non_link_request'] as const)('refuses an approval with %s without granting access', invalid => {
    const request = claim('drive_link');
    if (invalid === 'no_account') request.userId = null;
    if (invalid === 'no_offer') request.request = {};
    if (invalid === 'non_link_request') request.origin = 'invite';
    return expect(completeApprovedLinkAdmission(request)).resolves.toEqual({ ok: false, error: 'NOT_A_LINK_REQUEST' });
  });

  it.each(['drive_link', 'page_link'] as const)('an approved %s cannot bypass a later guests-off policy', async origin => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, pageId: PAGE_ID, isActive: true, expiresAt: null, suspendedByPolicy: null }]);
    vi.mocked(getDrivePolicies).mockResolvedValue({ orgId: 'org', policies: { ...DEFAULT_ORG_POLICIES, guests: 'off' } });
    expect(await completeApprovedLinkAdmission(claim(origin))).toEqual({ ok: false, error: 'POLICY_OFF' });
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it.each(['drive_link', 'page_link'] as const)('an approved %s with a revoked offer cannot restore access', async origin => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, pageId: PAGE_ID, isActive: false, expiresAt: null, suspendedByPolicy: null }]);
    expect(await completeApprovedLinkAdmission(claim(origin))).toEqual({ ok: false, error: 'LINK_GONE' });
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it.each(['drive_link', 'page_link'] as const)('an approved %s still refuses a lapse that occurs before the write', async origin => {
    makeSelectChain([{ id: LINK_ID, driveId: DRIVE_ID, pageId: PAGE_ID, isActive: true, expiresAt: null, suspendedByPolicy: null }]);
    checkDriveMayLoosen.mockResolvedValueOnce({ message: 'Lapsed' });
    expect(await completeApprovedLinkAdmission(claim(origin))).toEqual({ ok: false, error: 'POLICY_OFF' });
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});
