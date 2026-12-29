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

vi.mock('@pagespace/db/db', () => ({
  db: { select: vi.fn() },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', isPrivate: 'isPrivate', isTrashed: 'isTrashed', type: 'type' },
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  mcpTokens: { id: 'id', userId: 'userId' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  mcpTokenDrives: {
    id: 'id',
    tokenId: 'tokenId',
    driveId: 'driveId',
    role: 'role',
    customRoleId: 'customRoleId',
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
  inArray: vi.fn((_a: unknown, _b: unknown) => 'inArray'),
}));
// User-side oracle, mocked: inherit MUST delegate to these with the OWNER's id.
vi.mock('../permissions', () => ({
  getUserAccessLevel: vi.fn(),
  getBatchPagePermissions: vi.fn(),
  getUserDrivePermissions: vi.fn(),
  isUserDriveMember: vi.fn(),
  getUserAccessiblePagesInDriveWithDetails: vi.fn(),
}));

import {
  getAppAccessLevel,
  getAppBatchPagePermissions,
  hasAppDriveMembership,
  getAppDriveMembership,
  getEffectiveScopedDriveMembership,
  getAppDriveAccessLevel,
  getAppAccessiblePagesInDrive,
  resolveExplicitAppRoleAccess,
  getScopedAccessLevel,
  hasScopedDriveMembership,
  getScopedDriveMembership,
  getScopedDriveAccessLevel,
  intersectPermissionLevels,
  getScopedAccessiblePagesInDrive,
} from '../app-permissions';
import type { DriveScopeRow } from '../../auth/oauth/scopes';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import {
  getUserAccessLevel,
  getBatchPagePermissions,
  getUserDrivePermissions,
  isUserDriveMember,
  getUserAccessiblePagesInDriveWithDetails,
} from '../permissions';
import { credentialActor } from '../access-actor';

const TOKEN_ID = 'mcp_aaaaaaaaaaaaaaaaaaaaaa';
const OWNER_ID = 'user_oooooooooooooooooooo';
const OWNER = credentialActor(OWNER_ID, null);
const PAGE_ID = 'page_bbbbbbbbbbbbbbbbbbbbbbb';
const DRIVE_ID = 'drive_cccccccccccccccccccccc';
const CUSTOM_ROLE_ID = 'role_dddddddddddddddddddddd';

const FULL = { canView: true, canEdit: true, canShare: true, canDelete: true };
const VIEW_ONLY = { canView: true, canEdit: false, canShare: false, canDelete: false };

// Review #2849 P1: an explicit-role key resolves as the INTERSECTION with its owner's own access. By default the owner
// reaches everything (full access, every page these tests list), so a test exercises the role; the owner-bound tests
// below narrow it.
beforeEach(() => {
  vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
  // The owner leads the drive by default, so an explicit role is not clamped; the r3 P1-B tests demote them.
  vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: true, isAdmin: true, isMember: true, canEdit: true } as never);
  vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockImplementation(async () =>
    ['doc', 'chan', 'p1', 'id'].map((id) => ({ id, title: '', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false, permissions: FULL })),
  );
});
const NONE = { canView: false, canEdit: false, canShare: false, canDelete: false };

// select().from().where().limit() → rows  (page target, custom role)
function stubSelect(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as unknown as ReturnType<typeof db.select>;
}

// select().from().innerJoin().where().limit() → rows  (membership + owner join)
function stubSelectJoin(rows: unknown[] | Promise<unknown[]>) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue(Promise.resolve(rows)),
        }),
      }),
    }),
  } as unknown as ReturnType<typeof db.select>;
}

// select().from().where() → rows  (page enumeration)
function stubSelectList(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  } as unknown as ReturnType<typeof db.select>;
}

const membershipRow = (role: 'OWNER' | 'ADMIN' | 'MEMBER' | null, customRoleId: string | null = null) =>
  ({ role, customRoleId, ownerUserId: OWNER_ID });

describe('getAppBatchPagePermissions', () => {
  it.each([
    { driveIds: [], pageIds: [PAGE_ID] },
    { driveIds: [DRIVE_ID], pageIds: [] },
  ])('skips scope and owner reads when the scope or page batch is empty (%j)', async ({ driveIds, pageIds }) => {
    vi.mocked(db.select).mockClear();
    vi.mocked(getBatchPagePermissions).mockClear();

    expect(await getAppBatchPagePermissions(OWNER, TOKEN_ID, driveIds, pageIds)).toEqual(new Map());
    expect(db.select).not.toHaveBeenCalled();
    expect(getBatchPagePermissions).not.toHaveBeenCalled();
  });

  it.each([true, false])('grants a custom-role page only while the key role resolves (%s)', async (roleExists) => {
    const privatePage = { id: PAGE_ID, driveId: DRIVE_ID, isPrivate: true, type: 'AI_CHAT' };
    const pageGrant = { canView: true, canEdit: false, canShare: false };
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectList([privatePage]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER', CUSTOM_ROLE_ID)]))
      .mockReturnValueOnce(stubSelect(roleExists ? [{ permissions: { [PAGE_ID]: pageGrant }, driveWidePermissions: null }] : []));
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([[PAGE_ID, FULL]]));

    const result = await getAppBatchPagePermissions(OWNER, TOKEN_ID, [DRIVE_ID], [PAGE_ID]);
    expect(result.get(PAGE_ID)).toEqual(roleExists ? VIEW_ONLY : undefined);
  });

  it('keeps exact owner grants for an inheriting key, including when an owner grant is missing', async () => {
    const missingPageId = 'missing-owner-grant';
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectList([
        { id: PAGE_ID, driveId: DRIVE_ID, isPrivate: true, type: 'AI_CHAT' },
        { id: missingPageId, driveId: DRIVE_ID, isPrivate: false, type: 'AI_CHAT' },
      ]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([[PAGE_ID, VIEW_ONLY]]));

    const result = await getAppBatchPagePermissions(OWNER, TOKEN_ID, [DRIVE_ID], [PAGE_ID, missingPageId]);
    expect(result).toEqual(new Map([[PAGE_ID, VIEW_ONLY]]));
  });

  it('checks live scope rows concurrently and preserves explicit owner denies and the key role cap', async () => {
    const deniedPageId = 'denied-agent';
    const revokedPageId = 'revoked-agent';
    const revokedDriveId = 'revoked-drive';
    let finishFirstDrive!: (rows: ReturnType<typeof membershipRow>[]) => void;
    const firstDrive = new Promise<ReturnType<typeof membershipRow>[]>((resolve) => { finishFirstDrive = resolve; });

    vi.mocked(db.select).mockClear()
      .mockReturnValueOnce(stubSelectList([
        { id: PAGE_ID, driveId: DRIVE_ID, isPrivate: false, type: 'AI_CHAT' },
        { id: deniedPageId, driveId: DRIVE_ID, isPrivate: false, type: 'AI_CHAT' },
        { id: revokedPageId, driveId: revokedDriveId, isPrivate: false, type: 'AI_CHAT' },
      ]))
      .mockReturnValueOnce(stubSelectJoin(firstDrive))
      .mockReturnValueOnce(stubSelectJoin([]));
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([[PAGE_ID, FULL], [deniedPageId, NONE]]));

    const pending = getAppBatchPagePermissions(
      OWNER, TOKEN_ID, [DRIVE_ID, revokedDriveId], [PAGE_ID, deniedPageId, revokedPageId],
    );
    await Promise.resolve();
    const started = vi.mocked(db.select).mock.calls.length;
    finishFirstDrive([membershipRow('MEMBER')]);
    const result = await pending;

    expect(started).toBe(3);
    expect(getBatchPagePermissions).toHaveBeenCalledWith(
      OWNER, [PAGE_ID, deniedPageId], new Map([[PAGE_ID, DRIVE_ID], [deniedPageId, DRIVE_ID]]), {},
    );
    expect(result.get(PAGE_ID)).toEqual(VIEW_ONLY);
    expect(result.get(deniedPageId)?.canView ?? false).toBe(false);
    expect(result.has(revokedPageId)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Pure parity resolver — table-driven, ZERO mocks. The oracle is
// getUserAccessLevel's member semantics (permissions.ts:92-280).
// ---------------------------------------------------------------------------

describe('resolveExplicitAppRoleAccess (pure user-parity table)', () => {
  const base = {
    customRole: null,
    customRoleUnresolved: false,
    targetPageId: PAGE_ID,
    isDriveRoot: false,
  };

  it.each([
    // [description, input, expected]
    ['MEMBER on non-private DOCUMENT → view-only', { role: 'MEMBER', pageType: 'DOCUMENT', isPrivate: false }, VIEW_ONLY],
    ['MEMBER on non-private CHANNEL → canEdit (Discord/Slack member posting)', { role: 'MEMBER', pageType: 'CHANNEL', isPrivate: false }, { ...VIEW_ONLY, canEdit: true }],
    ['MEMBER on private page → null (no access)', { role: 'MEMBER', pageType: 'DOCUMENT', isPrivate: true }, null],
    ['ADMIN on private page → full (admins see private, same as user admins)', { role: 'ADMIN', pageType: 'DOCUMENT', isPrivate: true }, FULL],
    ['OWNER on CHANNEL → full', { role: 'OWNER', pageType: 'CHANNEL', isPrivate: false }, FULL],
  ] as const)('%s', (_desc, input, expected) => {
    expect(resolveExplicitAppRoleAccess({ ...base, ...input })).toEqual(expected);
  });

  it.each([
    ['MEMBER at drive root → view+edit (members may create root pages)', 'MEMBER', { canView: true, canEdit: true, canShare: false, canDelete: false }],
    ['ADMIN at drive root → full', 'ADMIN', FULL],
  ] as const)('%s', (_desc, role, expected) => {
    expect(
      resolveExplicitAppRoleAccess({ ...base, role, pageType: null, isPrivate: false, isDriveRoot: true }),
    ).toEqual(expected);
  });

  it('custom role per-page grant wins; canDelete forced false', () => {
    expect(
      resolveExplicitAppRoleAccess({
        ...base,
        role: 'MEMBER',
        customRole: { permissions: { [PAGE_ID]: { canView: true, canEdit: true, canShare: false } }, driveWidePermissions: null },
        pageType: 'DOCUMENT',
        isPrivate: false,
      }),
    ).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });

  it('custom role driveWide fallback never grants PRIVATE pages', () => {
    expect(
      resolveExplicitAppRoleAccess({
        ...base,
        role: 'MEMBER',
        customRole: { permissions: {}, driveWidePermissions: { canView: true, canEdit: false, canShare: false } },
        pageType: 'DOCUMENT',
        isPrivate: true,
      }),
    ).toBeNull();
  });

  it('custom role with no grant for the page → all-false (explicit-list semantics)', () => {
    expect(
      resolveExplicitAppRoleAccess({
        ...base,
        role: 'MEMBER',
        customRole: { permissions: { other: { canView: true, canEdit: false, canShare: false } }, driveWidePermissions: null },
        pageType: 'DOCUMENT',
        isPrivate: false,
      }),
    ).toEqual(NONE);
  });

  it('custom role id set but unresolvable → all-false', () => {
    expect(
      resolveExplicitAppRoleAccess({
        ...base,
        role: 'MEMBER',
        customRoleUnresolved: true,
        pageType: 'DOCUMENT',
        isPrivate: false,
      }),
    ).toEqual(NONE);
  });
});

// ---------------------------------------------------------------------------
// getAppAccessLevel — dispatch: inherit → owner's access; explicit → resolver
// ---------------------------------------------------------------------------

describe('getAppAccessLevel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns null when token has no membership in the drive', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]))
      .mockReturnValueOnce(stubSelectJoin([]));

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toBeNull();
    expect(getUserAccessLevel).not.toHaveBeenCalled();
  });

  it('INHERIT (role null) → delegates to the OWNER\'s user access for the page', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, PAGE_ID);
  });

  it('explicit MEMBER on a CHANNEL → canEdit true (parity, end to end)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toEqual({ ...VIEW_ONLY, canEdit: true });
    // Review #2849 P1: an explicit key is bounded by its owner, whose access is read for the same page.
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, PAGE_ID);
  });

  it('explicit MEMBER on a private page → null', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: true, type: 'DOCUMENT' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toBeNull();
  });

  it('drive-as-root target (no page row): explicit MEMBER may create (view+edit)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, DRIVE_ID)).toEqual({
      canView: true, canEdit: true, canShare: false, canDelete: false,
    });
  });

  it('explicit custom role resolves through fetchCustomRolePermissions', async () => {
    const perms = { [PAGE_ID]: { canView: true, canEdit: true, canShare: false } };
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER', CUSTOM_ROLE_ID)]))
      .mockReturnValueOnce(stubSelect([{ permissions: perms, driveWidePermissions: null }]));

    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toEqual({
      canView: true, canEdit: true, canShare: false, canDelete: false,
    });
  });
});

// ---------------------------------------------------------------------------
// hasAppDriveMembership — dangling-inherit denial (Story 5)
// ---------------------------------------------------------------------------

describe('hasAppDriveMembership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('false when no row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([]));
    expect(await hasAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBe(false);
  });

  it('review #2849 r4 P1: an explicit role row counts ONLY while the owner is a current drive member; dangling → false', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]));
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(true);
    expect(await hasAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBe(true);
    expect(isUserDriveMember).toHaveBeenCalledWith(OWNER, DRIVE_ID);
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(false);
    expect(await hasAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBe(false);
  });

  it('inherit row counts ONLY while the owner still has drive access', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(isUserDriveMember).mockResolvedValue(true);
    expect(await hasAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBe(true);
    expect(isUserDriveMember).toHaveBeenCalledWith(OWNER, DRIVE_ID);
  });

  it('DANGLING inherit row (owner removed) → false', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    expect(await hasAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getAppDriveMembership / getAppDriveAccessLevel
// ---------------------------------------------------------------------------

describe('getAppDriveMembership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns nullable role + ownerUserId', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(true);
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    expect(await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toEqual({
      role: null, customRoleId: null, ownerUserId: OWNER_ID,
    });
  });

  it('review #2849 r6: null for any row (inherit or explicit) once its owner is no longer a drive member; the OAuth scope likewise', async () => {
    for (const role of [null, 'MEMBER', 'ADMIN', 'OWNER'] as const) {
      vi.mocked(isUserDriveMember).mockResolvedValueOnce(false);
      vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(role)]));
      expect(await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBeNull();
      expect(isUserDriveMember).toHaveBeenLastCalledWith(OWNER, DRIVE_ID);
    }
    for (const role of [null, 'MEMBER', 'ADMIN'] as const) {
      vi.mocked(isUserDriveMember).mockResolvedValueOnce(false);
      expect(await getEffectiveScopedDriveMembership([scopeRow(DRIVE_ID, role)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBeNull();
    }
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(true);
    expect(await getEffectiveScopedDriveMembership([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual({ role: 'MEMBER', customRoleId: null });
  });

  it('returns null when no membership row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([]));
    expect(await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID)).toBeNull();
  });
});

describe('getAppDriveAccessLevel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('null when token has no membership', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([]));
    expect(await getAppDriveAccessLevel(OWNER, TOKEN_ID, DRIVE_ID)).toBeNull();
  });

  it('INHERIT → owner\'s drive-root access via getUserAccessLevel', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    expect(await getAppDriveAccessLevel(OWNER, TOKEN_ID, DRIVE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, DRIVE_ID, {});
  });

  it.each([null, 'MEMBER'] as const)('with throwOnError, role %s: a failed check throws instead of reading as no access', async (role) => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(role)]));
    vi.mocked(getUserAccessLevel).mockImplementationOnce(async (_actor, _id, options) => {
      if (options?.throwOnError) throw new Error('database away');
      return null;
    });
    await expect(getAppDriveAccessLevel(OWNER, TOKEN_ID, DRIVE_ID, { throwOnError: true })).rejects.toThrow('database away');
  });

  it('explicit MEMBER → view+edit (user drive-root parity: members create root pages/events)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));
    expect(await getAppDriveAccessLevel(OWNER, TOKEN_ID, DRIVE_ID)).toEqual({
      canView: true, canEdit: true, canShare: false, canDelete: false,
    });
  });

  it('explicit ADMIN → full', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]));
    expect(await getAppDriveAccessLevel(OWNER, TOKEN_ID, DRIVE_ID)).toEqual(FULL);
  });
});

// ---------------------------------------------------------------------------
// getAppAccessiblePagesInDrive
// ---------------------------------------------------------------------------

describe('getAppAccessiblePagesInDrive', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns [] when the token has no membership', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([]));
    expect(await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID)).toEqual([]);
  });

  it('INHERIT → exactly the owner\'s accessible set', async () => {
    const ownerSet = [
      { id: 'p1', title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false, permissions: FULL },
    ];
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow(null)]));
    vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockResolvedValue(ownerSet);

    expect(await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID)).toBe(ownerSet);
    expect(getUserAccessiblePagesInDriveWithDetails).toHaveBeenCalledWith(OWNER, DRIVE_ID);
  });

  it('explicit plain MEMBER: non-private pages, channels editable', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]))
      .mockReturnValueOnce(stubSelectList([
        { id: 'doc', title: 'Doc', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
        { id: 'chan', title: 'General', type: 'CHANNEL', parentId: null, position: 1, isTrashed: false },
      ]));

    const result = await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID);
    expect(result.find((p) => p.id === 'doc')?.permissions).toEqual(VIEW_ONLY);
    expect(result.find((p) => p.id === 'chan')?.permissions).toEqual({ ...VIEW_ONLY, canEdit: true });
    expect(eq).toHaveBeenCalledWith('isPrivate', false);
  });

  it('explicit ADMIN: every page, full access', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]))
      .mockReturnValueOnce(stubSelectList([
        { id: 'p1', title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
      ]));

    const result = await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID);
    expect(result).toHaveLength(1);
    expect(result[0].permissions).toEqual(FULL);
  });

  it('explicit custom role without drive-wide view → only granted pages', async () => {
    const perms = {
      p1: { canView: true, canEdit: true, canShare: false },
      p2: { canView: false, canEdit: false, canShare: false },
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER', CUSTOM_ROLE_ID)]))
      .mockReturnValueOnce(stubSelect([{ permissions: perms, driveWidePermissions: null }]))
      .mockReturnValueOnce(stubSelectList([
        { id: 'p1', title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
      ]));

    const result = await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID);
    expect(result).toHaveLength(1);
    expect(result[0].permissions).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });
});

// ---------------------------------------------------------------------------
// getScopedAccessLevel / hasScopedDriveMembership / getScopedDriveAccessLevel /
// getScopedAccessiblePagesInDrive — the OAuth-token entry points (task 10).
// Membership comes from an in-memory DriveScopeRow[] (scopeSetToDriveScopes
// output), NOT a DB join — no mcp_token_drives row exists for an OAuth
// access token. These must reuse the exact same resolver
// (resolveExplicitAppRoleAccess) and DB helpers (fetchPageTarget,
// fetchCustomRolePermissions, getUserAccessLevel) as the MCP-token path, so
// an OAuth token with drive-narrowed scope is indistinguishable in capability
// from an equivalent scoped MCP token.
// ---------------------------------------------------------------------------

const scopeRow = (driveId: string, role: 'ADMIN' | 'MEMBER' | null, customRoleId: string | null = null): DriveScopeRow => ({
  driveId,
  role,
  customRoleId,
});

describe('getScopedAccessLevel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns null when no drive-scope row matches the target drive', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]));

    expect(await getScopedAccessLevel([scopeRow('other-drive', null)], credentialActor(OWNER_ID, null), PAGE_ID)).toBeNull();
    expect(getUserAccessLevel).not.toHaveBeenCalled();
  });

  it('INHERIT (role null) → delegates to the owning user\'s access, same as the MCP path', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]));
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);

    expect(await getScopedAccessLevel([scopeRow(DRIVE_ID, null)], credentialActor(OWNER_ID, null), PAGE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, PAGE_ID);
  });

  it('explicit MEMBER on a CHANNEL → canEdit true, identical to the MCP-token resolver', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]));

    expect(await getScopedAccessLevel([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), PAGE_ID)).toEqual({ ...VIEW_ONLY, canEdit: true });
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, PAGE_ID);
  });

  it('explicit ADMIN on a private page → full (parity with a scoped MCP ADMIN token)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: true, type: 'DOCUMENT' }]));

    expect(await getScopedAccessLevel([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), PAGE_ID)).toEqual(FULL);
  });

  it('custom role: per-page grant wins, canDelete forced false', async () => {
    const perms = { [PAGE_ID]: { canView: true, canEdit: true, canShare: false } };
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'DOCUMENT' }]))
      .mockReturnValueOnce(stubSelect([{ permissions: perms, driveWidePermissions: null }]));

    const result = await getScopedAccessLevel([scopeRow(DRIVE_ID, 'MEMBER', CUSTOM_ROLE_ID)], credentialActor(OWNER_ID, null), PAGE_ID);
    expect(result).toEqual({ canView: true, canEdit: true, canShare: false, canDelete: false });
  });
});

describe('hasScopedDriveMembership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('false when no scope row matches the drive', async () => {
    expect(await hasScopedDriveMembership([scopeRow('other-drive', null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(false);
  });

  it('review #2849 r4 P1: an explicit OAuth scope counts ONLY while the owner is a current drive member; dangling → false', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(true);
    expect(await hasScopedDriveMembership([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(true);
    expect(isUserDriveMember).toHaveBeenCalledWith(OWNER, DRIVE_ID);
    vi.mocked(isUserDriveMember).mockResolvedValueOnce(false);
    expect(await hasScopedDriveMembership([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(false);
  });

  it('inherit row counts ONLY while the owner still has drive access', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValue(true);
    expect(await hasScopedDriveMembership([scopeRow(DRIVE_ID, null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(true);
    expect(isUserDriveMember).toHaveBeenCalledWith(OWNER, DRIVE_ID);
  });

  it('DANGLING inherit row (owner removed) → false', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    expect(await hasScopedDriveMembership([scopeRow(DRIVE_ID, null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(false);
  });
});

describe('getScopedDriveMembership', () => {
  it('returns nullable role + customRoleId for a matching row', () => {
    expect(getScopedDriveMembership([scopeRow(DRIVE_ID, 'ADMIN', null)], DRIVE_ID)).toEqual({
      role: 'ADMIN', customRoleId: null,
    });
  });

  it('returns null when no row matches', () => {
    expect(getScopedDriveMembership([scopeRow('other-drive', null)], DRIVE_ID)).toBeNull();
  });
});

describe('getScopedDriveAccessLevel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('null when no scope row matches the drive', async () => {
    expect(await getScopedDriveAccessLevel([scopeRow('other-drive', null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBeNull();
  });

  it('INHERIT → owner\'s drive-root access via getUserAccessLevel', async () => {
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    expect(await getScopedDriveAccessLevel([scopeRow(DRIVE_ID, null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(OWNER, DRIVE_ID);
  });

  it('explicit MEMBER → view+edit (no delete/share)', async () => {
    expect(await getScopedDriveAccessLevel([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual({
      canView: true, canEdit: true, canShare: false, canDelete: false,
    });
  });

  it('explicit ADMIN → full', async () => {
    expect(await getScopedDriveAccessLevel([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual(FULL);
  });
});

describe('getScopedAccessiblePagesInDrive', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns [] when no scope row matches the drive', async () => {
    expect(await getScopedAccessiblePagesInDrive([scopeRow('other-drive', null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('INHERIT → exactly the owner\'s accessible set', async () => {
    const ownerSet = [
      { id: 'p1', title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false, permissions: FULL },
    ];
    vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockResolvedValue(ownerSet);

    expect(await getScopedAccessiblePagesInDrive([scopeRow(DRIVE_ID, null)], credentialActor(OWNER_ID, null), DRIVE_ID)).toBe(ownerSet);
    expect(getUserAccessiblePagesInDriveWithDetails).toHaveBeenCalledWith(OWNER, DRIVE_ID);
  });

  it('explicit plain MEMBER: non-private pages, channels editable — same body as the MCP path', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectList([
      { id: 'doc', title: 'Doc', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
      { id: 'chan', title: 'General', type: 'CHANNEL', parentId: null, position: 1, isTrashed: false },
    ]));

    const result = await getScopedAccessiblePagesInDrive([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), DRIVE_ID);
    expect(result.find((p) => p.id === 'doc')?.permissions).toEqual(VIEW_ONLY);
    expect(result.find((p) => p.id === 'chan')?.permissions).toEqual({ ...VIEW_ONLY, canEdit: true });
  });

  it('explicit ADMIN: every page, full access', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelectList([
      { id: 'p1', title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
    ]));

    const result = await getScopedAccessiblePagesInDrive([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), DRIVE_ID);
    expect(result).toHaveLength(1);
    expect(result[0].permissions).toEqual(FULL);
  });
});

describe('review #2849 P1: an explicit key never reaches past its owner', () => {
  beforeEach(() => vi.clearAllMocks());

  it('intersectPermissionLevels keeps only what both grant, and nothing when either side grants nothing', () => {
    expect(intersectPermissionLevels(FULL, VIEW_ONLY)).toEqual(VIEW_ONLY);
    expect(intersectPermissionLevels({ ...VIEW_ONLY, canEdit: true }, FULL)).toEqual({ ...VIEW_ONLY, canEdit: true });
    expect(intersectPermissionLevels(FULL, null)).toBeNull();
    expect(intersectPermissionLevels(null, FULL)).toBeNull();
    expect(intersectPermissionLevels({ canView: false, canEdit: false, canShare: false, canDelete: false }, FULL)).toBeNull();
  });

  it('an explicit plain MEMBER key on a page its owner cannot read resolves to nothing; on a page the owner only views, to view', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));
    vi.mocked(getUserAccessLevel).mockResolvedValueOnce(null);
    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toBeNull();

    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]))
      .mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));
    vi.mocked(getUserAccessLevel).mockResolvedValueOnce(VIEW_ONLY);
    expect(await getAppAccessLevel(OWNER, TOKEN_ID, PAGE_ID)).toEqual(VIEW_ONLY);
  });

  it('an explicit ADMIN key reaches only the pages its owner reaches, at the weaker of the two; drive level is bounded too', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]))
      .mockReturnValueOnce(stubSelectList([
        { id: 'doc', title: 'Doc', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false },
        { id: 'chan', title: 'General', type: 'CHANNEL', parentId: null, position: 1, isTrashed: false },
      ]));
    vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockResolvedValueOnce([
      { id: 'doc', title: 'Doc', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false, permissions: VIEW_ONLY },
    ]);
    const result = await getAppAccessiblePagesInDrive(OWNER, TOKEN_ID, DRIVE_ID);
    expect(result.map((p) => [p.id, p.permissions])).toEqual([['doc', VIEW_ONLY]]);

    vi.mocked(getUserAccessLevel).mockResolvedValueOnce(VIEW_ONLY);
    expect(await getScopedDriveAccessLevel([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), DRIVE_ID)).toEqual(VIEW_ONLY);
  });

  it('review #2849 r3 P3: an explicit OAuth MEMBER scope is bounded by its owner at page level too (owner reads nothing → nothing; owner views → view)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]));
    vi.mocked(getUserAccessLevel).mockResolvedValueOnce(null);
    expect(await getScopedAccessLevel([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), PAGE_ID)).toBeNull();

    vi.mocked(db.select).mockReturnValueOnce(stubSelect([{ driveId: DRIVE_ID, isPrivate: false, type: 'CHANNEL' }]));
    vi.mocked(getUserAccessLevel).mockResolvedValueOnce(VIEW_ONLY);
    expect(await getScopedAccessLevel([scopeRow(DRIVE_ID, 'MEMBER')], credentialActor(OWNER_ID, null), PAGE_ID)).toEqual(VIEW_ONLY);
    expect(getUserAccessLevel).toHaveBeenLastCalledWith(OWNER, PAGE_ID);
  });

  it('review #2849 r3 P1-B: a key\'s stored ADMIN/OWNER role is authority only while its owner holds it now (MCP and OAuth)', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValue(true);
    // Owner demoted to a plain member: the ADMIN key is a MEMBER.
    vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: false, isAdmin: false, isMember: true, canEdit: false } as never);
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]));
    expect((await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID))?.role).toBe('MEMBER');
    expect((await getEffectiveScopedDriveMembership([scopeRow(DRIVE_ID, 'ADMIN')], credentialActor(OWNER_ID, null), DRIVE_ID))?.role).toBe('MEMBER');
    // Owner still an admin (not the lead): an OWNER key counts as ADMIN; an ADMIN key stays ADMIN.
    vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: false, isAdmin: true, isMember: true, canEdit: true } as never);
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('OWNER')]));
    expect((await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID))?.role).toBe('ADMIN');
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]));
    expect((await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID))?.role).toBe('ADMIN');
    // Owner still a member but with no drive authority read back: MEMBER (r6: an owner gone from the drive is null, above).
    vi.mocked(getUserDrivePermissions).mockResolvedValue(null);
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('ADMIN')]));
    expect((await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID))?.role).toBe('MEMBER');
    // Inherit and explicit MEMBER are never re-read.
    vi.mocked(getUserDrivePermissions).mockClear();
    vi.mocked(db.select).mockReturnValueOnce(stubSelectJoin([membershipRow('MEMBER')]));
    expect((await getAppDriveMembership(OWNER, TOKEN_ID, DRIVE_ID))?.role).toBe('MEMBER');
    expect(getUserDrivePermissions).not.toHaveBeenCalled();
  });
});
