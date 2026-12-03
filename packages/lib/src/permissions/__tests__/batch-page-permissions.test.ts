import { describe, it, expect, vi, beforeEach } from 'vitest';
// The org sign-in gate (D-OW-45) reads policies through its own module; these tests are about the
// resolvers behind it, so no org here sets a sign-in policy. Plain functions: a mock reset must not undo them.
vi.mock('../actor-authentication', () => ({
  checkActorDriveAuthentication: async () => ({ allowed: true }),
  checkActorResourceAuthentication: async () => ({ allowed: true }),
  filterDrivesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  filterResourcesForActor: async (_actor: unknown, ids: readonly string[]) => new Set(ids),
  explainOrgAuthenticationDenial: async () => null,
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('@pagespace/db/db', () => ({
  db: { select: vi.fn() },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', isTrashed: 'isTrashed', type: 'type' },
  drives: { id: 'id', ownerId: 'ownerId' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: {
    id: 'id',
    driveId: 'driveId',
    userId: 'userId',
    role: 'role',
    acceptedAt: 'acceptedAt',
    customRoleId: 'customRoleId',
  },
  pagePermissions: {
    pageId: 'pageId',
    userId: 'userId',
    canView: 'canView',
    canEdit: 'canEdit',
    canShare: 'canShare',
    canDelete: 'canDelete',
    expiresAt: 'expiresAt',
  },
  driveRoles: {
    id: 'id',
    driveId: 'driveId',
    permissions: 'permissions',
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((_a: unknown, _b: unknown) => 'eq'),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => args.length > 0 ? { or: args } : undefined),
  isNull: vi.fn((a: unknown) => ({ isNull: a })),
  isNotNull: vi.fn((a: unknown) => ({ isNotNull: a })),
  gt: vi.fn((a: unknown, b: unknown) => ({ gt: { a, b } })),
  inArray: vi.fn((a: unknown, b: unknown) => ({ inArray: { a, b } })),
}));

vi.mock('../../logging/logger-config', () => ({
  loggers: {
    api: {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    },
  },
}));

vi.mock('../../validators/id-validators', () => ({
  parseUserId: vi.fn(),
  parsePageId: vi.fn(),
}));

import { getBatchPagePermissions } from '../permissions';
import { db } from '@pagespace/db/db';
import { eq, isNotNull } from '@pagespace/db/operators';
import { loggers } from '../../logging/logger-config';
import { credentialActor } from '../access-actor';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const USER = 'user_abc';

interface Row {
  driveId: string;
  driveOrgId: string | null;
  memberCustomRoleId: string | null;
  pageId: string;
  isTrashed: boolean;
  isPrivate: boolean;
  pageType: string | null;
  driveOwnerId: string | null;
  memberRole: string | null;
  explicitCanView: boolean | null;
  explicitCanEdit: boolean | null;
  explicitCanShare: boolean | null;
  explicitCanDelete: boolean | null;
  customRolePerms: Record<string, { canView: boolean; canEdit: boolean; canShare: boolean }> | null;
  customRoleDriveWidePerms: { canView: boolean; canEdit: boolean; canShare: boolean } | null;
}

const FULL = { canView: true, canEdit: true, canShare: true, canDelete: true };
const NONE = { canView: false, canEdit: false, canShare: false, canDelete: false };
const READ_ONLY = { canView: true, canEdit: false, canShare: false, canDelete: false };

function makeRow(overrides: Partial<Row> & { pageId: string }): Row {
  return {
    driveId: 'drive_personal',
    driveOrgId: null,
    memberCustomRoleId: overrides.customRolePerms || overrides.customRoleDriveWidePerms ? 'role_personal' : null,
    isTrashed: false,
    isPrivate: false,
    pageType: null,
    driveOwnerId: null,
    memberRole: null,
    explicitCanView: null,
    explicitCanEdit: null,
    explicitCanShare: null,
    explicitCanDelete: null,
    customRolePerms: null,
    customRoleDriveWidePerms: null,
    ...overrides,
  };
}

/**
 * Stubs the Drizzle chain:
 *   db.select({...})
 *     .from(pages)
 *     .leftJoin(drives, ...)
 *     .leftJoin(driveMembers, ...)
 *     .leftJoin(pagePermissions, ...)
 *     .leftJoin(driveRoles, ...)
 *     .where(...)
 *
 * The terminal `.where(...)` resolves to the provided rows.
 */
function stubQueryRows(rows: Row[]) {
  const where = vi.fn().mockResolvedValue(rows);
  const leftJoin4 = vi.fn().mockReturnValue({ where });
  const leftJoin3 = vi.fn().mockReturnValue({ leftJoin: leftJoin4, where });
  const leftJoin2 = vi.fn().mockReturnValue({ leftJoin: leftJoin3, where });
  const leftJoin1 = vi.fn().mockReturnValue({ leftJoin: leftJoin2, where });
  const from = vi.fn().mockReturnValue({ leftJoin: leftJoin1, where });
  vi.mocked(db.select).mockReturnValueOnce(
    { from } as unknown as ReturnType<typeof db.select>
  );
  return where;
}

// ---------------------------------------------------------------------------
// Tests — acceptance criteria for the collapsed CTE
// ---------------------------------------------------------------------------

describe('getBatchPagePermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Guard rail: one DB round-trip per batch — not a loop over canUserViewPage.
  it('given a batch of pageIds, should issue exactly one db.select call', async () => {
    stubQueryRows([]);

    await getBatchPagePermissions(credentialActor(USER, null), ['p1', 'p2', 'p3', 'p4']);

    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('given an empty pageIds array, should return an empty map without querying the DB', async () => {
    const result = await getBatchPagePermissions(credentialActor(USER, null), []);

    expect(result.size).toBe(0);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('given owner access, should grant all four permissions', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', driveOwnerId: USER })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(FULL);
  });

  it('reads grants with each requested page grouped under its admitted drive', async () => {
    const where = stubQueryRows([
      makeRow({ pageId: 'p1', driveId: 'drive-a', driveOwnerId: USER }),
      makeRow({ pageId: 'p2', driveId: 'drive-a', driveOwnerId: USER }),
    ]);
    const result = await getBatchPagePermissions(
      credentialActor(USER, null), ['p1', 'p2', 'p3', 'unbound'],
      new Map([['p1', 'drive-a'], ['p2', 'drive-a'], ['p3', 'drive-b']]),
    );

    expect(eq).toHaveBeenCalledWith('driveId', 'drive-a');
    expect(eq).toHaveBeenCalledWith('driveId', 'drive-b');
    expect(where).toHaveBeenCalledWith({ or: [
      { and: ['eq', { inArray: { a: 'id', b: ['p1', 'p2'] } }] },
      { and: ['eq', { inArray: { a: 'id', b: ['p3'] } }] },
    ] });
    expect(result.get('p1')).toEqual(FULL);
    expect(result.get('p3')).toEqual(NONE);
    expect(result.get('unbound')).toEqual(NONE);
  });

  it('uses an empty page predicate when none of the inputs has an expected drive', async () => {
    const where = stubQueryRows([]);
    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1'], new Map());

    expect(where).toHaveBeenCalledWith({ inArray: { a: 'id', b: [] } });
    expect(result.get('p1')).toEqual(NONE);
  });

  it('given an accepted ADMIN member, should grant all four permissions', async () => {
    // drive_members LEFT JOIN filters acceptedAt IS NOT NULL, so memberRole = 'ADMIN'
    // encodes an accepted admin.
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: 'ADMIN' })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(FULL);
  });

  it('given an unaccepted invite (memberRole null), should fall through to explicit-grant check', async () => {
    // The drive_members LEFT JOIN's acceptedAt IS NOT NULL predicate causes
    // unaccepted invites to yield memberRole = null. With no explicit grant,
    // this degrades to all-false.
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: null })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given an explicit grant with unexpired expires_at, should return the grant verbatim', async () => {
    // The pagePermissions LEFT JOIN filters expired rows out at the SQL
    // level, so an unexpired row shows up with its explicit* fields
    // populated.
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        explicitCanView: true,
        explicitCanEdit: true,
        explicitCanShare: false,
        explicitCanDelete: false,
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({
      canView: true,
      canEdit: true,
      canShare: false,
      canDelete: false,
    });
  });

  it('given an explicit grant with expired expires_at, should return all four false', async () => {
    // Expired grants are filtered out by the CTE's WHERE clause on the
    // pagePermissions join, so they surface as all-null explicit* fields.
    stubQueryRows([makeRow({ pageId: 'p1' })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given a trashed page, should return all four false even when the user is drive owner', async () => {
    stubQueryRows([
      makeRow({ pageId: 'p1', isTrashed: true, driveOwnerId: USER }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given an accepted MEMBER on a non-private page, should grant read-only access', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: 'MEMBER' })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(READ_ONLY);
  });

  it('given an accepted MEMBER on a non-private CHANNEL page, should grant canEdit access', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: 'MEMBER', pageType: 'CHANNEL' })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });

  it('given an accepted MEMBER on a non-private DOCUMENT page, should grant read-only access', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: 'MEMBER', pageType: 'DOCUMENT' })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(READ_ONLY);
  });

  it('given an accepted MEMBER on a private page, should deny access', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', memberRole: 'MEMBER', isPrivate: true })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given an inaccessible pageId (row exists, no grants, private page), should return all four false', async () => {
    stubQueryRows([makeRow({ pageId: 'p1', isPrivate: true })]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given a non-existent pageId, should return all four false by seeded default', async () => {
    // The CTE WHERE pages.id = ANY($pageIds) filters out non-existent pages,
    // so they never appear in rows. The implementation seeds every input
    // pageId with NONE before iterating rows so callers still get an entry.
    stubQueryRows([]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['missing']);

    expect(result.get('missing')).toEqual(NONE);
  });

  it('given a mixed batch, should classify each pageId independently', async () => {
    stubQueryRows([
      makeRow({ pageId: 'owned', driveOwnerId: USER }),
      makeRow({ pageId: 'admin', memberRole: 'ADMIN' }),
      makeRow({
        pageId: 'granted',
        explicitCanView: true,
        explicitCanEdit: false,
        explicitCanShare: false,
        explicitCanDelete: false,
      }),
      makeRow({ pageId: 'trashed', isTrashed: true, driveOwnerId: USER }),
      makeRow({ pageId: 'member_open', memberRole: 'MEMBER' }),
      makeRow({ pageId: 'member_private', memberRole: 'MEMBER', isPrivate: true }),
      makeRow({ pageId: 'denied', isPrivate: true }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), [
      'owned',
      'admin',
      'granted',
      'trashed',
      'member_open',
      'member_private',
      'denied',
      'missing',
    ]);

    expect(result.get('owned')).toEqual(FULL);
    expect(result.get('admin')).toEqual(FULL);
    expect(result.get('granted')).toEqual({
      canView: true,
      canEdit: false,
      canShare: false,
      canDelete: false,
    });
    expect(result.get('trashed')).toEqual(NONE);
    expect(result.get('member_open')).toEqual(READ_ONLY);
    expect(result.get('member_private')).toEqual(NONE);
    expect(result.get('denied')).toEqual(NONE);
    expect(result.get('missing')).toEqual(NONE);
    expect(result.size).toBe(8);
  });

  it('should filter drive_members join on acceptedAt IS NOT NULL (matches single-page path)', async () => {
    stubQueryRows([]);

    await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(vi.mocked(isNotNull)).toHaveBeenCalledWith('acceptedAt');
  });

  it('given MEMBER with custom role entry {canView:true, canEdit:true} on a PRIVATE page, should grant custom role permissions', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: true,
        customRolePerms: { 'p1': { canView: true, canEdit: true, canShare: false } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });

  it('given MEMBER with custom role entry {canView:true, canEdit:true} on a NON-PRIVATE page, should grant custom role permissions instead of read-only', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: false,
        customRolePerms: { 'p1': { canView: true, canEdit: true, canShare: false } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });

  it('given MEMBER with custom role but NO entry for this page on a non-private page, should fall through to Rule 4', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: false,
        customRolePerms: { 'other-page': { canView: true, canEdit: true, canShare: false } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: true, canEdit: false, canShare: false, canDelete: false });
  });

  it('given MEMBER with custom role but NO entry for this page on a private page, should deny access', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: true,
        customRolePerms: { 'other-page': { canView: true, canEdit: true, canShare: false } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: false, canEdit: false, canShare: false, canDelete: false });
  });

  it('given MEMBER whose custom role has drive-wide canView but NO entry for a PRIVATE page, should deny access', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: true,
        customRolePerms: {},
        customRoleDriveWidePerms: { canView: true, canEdit: true, canShare: true },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given MEMBER whose custom role has drive-wide canView AND a per-page entry for a PRIVATE page, should grant the entry', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: true,
        customRolePerms: { p1: { canView: true, canEdit: false, canShare: false } },
        customRoleDriveWidePerms: { canView: true, canEdit: true, canShare: true },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(READ_ONLY);
  });

  it('given MEMBER with custom role entry {canView:false} on a non-private page, should deny access (explicit deny beats Rule 4)', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        isPrivate: false,
        customRolePerms: { 'p1': { canView: false, canEdit: false, canShare: false } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual({ canView: false, canEdit: false, canShare: false, canDelete: false });
  });

  it('given MEMBER with custom role entry {canView:false, canEdit:true}, should grant nothing (no edit without view)', async () => {
    stubQueryRows([
      makeRow({
        pageId: 'p1',
        memberRole: 'MEMBER',
        pageType: 'DOCUMENT',
        customRolePerms: { p1: { canView: false, canEdit: true, canShare: true } },
      }),
    ]);

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1']);

    expect(result.get('p1')).toEqual(NONE);
  });

  it('given a DB failure, should return the pre-seeded deny map (fail-closed) and log', async () => {
    const where = vi.fn().mockRejectedValue(new Error('DB down'));
    const leftJoin4 = vi.fn().mockReturnValue({ where });
    const leftJoin3 = vi.fn().mockReturnValue({ leftJoin: leftJoin4, where });
    const leftJoin2 = vi.fn().mockReturnValue({ leftJoin: leftJoin3, where });
    const leftJoin1 = vi.fn().mockReturnValue({ leftJoin: leftJoin2, where });
    const from = vi.fn().mockReturnValue({ leftJoin: leftJoin1, where });
    vi.mocked(db.select).mockReturnValueOnce(
      { from } as unknown as ReturnType<typeof db.select>
    );

    const result = await getBatchPagePermissions(credentialActor(USER, null), ['p1', 'p2']);

    expect(result.get('p1')).toEqual(NONE);
    expect(result.get('p2')).toEqual(NONE);
    // Lock in the observability contract: callers shouldn't swallow fail-closed
    // silently — the DB failure must surface as an error log.
    expect(loggers.api.error).toHaveBeenCalledWith(
      '[BATCH_PERMISSIONS] Error in batch permission check',
      expect.objectContaining({ userId: USER, pageCount: 2, error: 'DB down' })
    );
  });
});
