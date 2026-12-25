import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  getUserAccessLevel: vi.fn(),
  canUserViewPage: vi.fn(),
  canUserEditPage: vi.fn(),
  canUserDeletePage: vi.fn(),
  canUserSharePage: vi.fn(),
  isUserDriveMember: vi.fn(),
  isDriveOwnerOrAdmin: vi.fn(),
  getUserDriveAccess: vi.fn(),
  getDriveIdsForUser: vi.fn(),
  getUserAccessiblePagesInDriveWithDetails: vi.fn(),
  getBatchPagePermissions: vi.fn(),
  getUserDrivePermissions: vi.fn(),
}));
vi.mock('@pagespace/lib/permissions/membership-queries', () => ({
  getMemberCustomRoleId: vi.fn(),
}));
vi.mock('@pagespace/lib/permissions/app-permissions', () => ({
  getAppAccessLevel: vi.fn(),
  getAppBatchPagePermissions: vi.fn(),
  getAppDriveMembership: vi.fn(),
  getAppDriveAccessLevel: vi.fn(),
  getAppAccessiblePagesInDrive: vi.fn(),
  hasAppDriveMembership: vi.fn(),
  getScopedAccessLevel: vi.fn(),
  getScopedDriveMembership: vi.fn(),
  // Review #2849 r3: authority reads the scope clamped to its owner; here it delegates to the raw-scope mock, and the
  // clamp itself is tested in lib (app-permissions, org-lapse-loosening.integration).
  getEffectiveScopedDriveMembership: vi.fn(),
  getScopedDriveAccessLevel: vi.fn(),
  getScopedAccessiblePagesInDrive: vi.fn(),
  getScopedBatchPagePermissions: vi.fn(),
  hasScopedDriveMembership: vi.fn(),
}));

const mockPagesFindFirst = vi.fn();
const mockUsersFindFirst = vi.fn();
vi.mock('@pagespace/db/db', () => ({
  db: { query: {
    pages: { findFirst: (...args: unknown[]) => mockPagesFindFirst(...args) },
    users: { findFirst: (...args: unknown[]) => mockUsersFindFirst(...args) },
  } },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: (a: unknown, b: unknown) => ({ a, b }) }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: { id: 'pages.id' } }));

import {
  isScopedMCPAuth,
  isScopedOAuthAuth,
  getPrincipalAccessLevel,
  canPrincipalViewPage,
  canPrincipalEditPage,
  canPrincipalDeletePage,
  canPrincipalSharePage,
  isPrincipalDriveMember,
  getPrincipalDriveAccess,
  isPrincipalDriveOwnerOrAdmin,
  getPrincipalDriveIds,
  getPrincipalAccessiblePagesInDrive,
  getPrincipalBatchPagePermissions,
  canManagePageWebhooks,
  getPrincipalDriveAccessLevel,
  getPrincipalDriveMembership,
} from '../principal-permissions';
import { loadServicePrincipal, type AuthResult } from '../index';
import {
  getUserAccessLevel,
  canUserViewPage,
  canUserEditPage,
  canUserDeletePage,
  canUserSharePage,
  isUserDriveMember,
  isDriveOwnerOrAdmin,
  getUserDriveAccess,
  getDriveIdsForUser,
  getUserAccessiblePagesInDriveWithDetails,
  getBatchPagePermissions,
  getUserDrivePermissions,
} from '@pagespace/lib/permissions/permissions';
import { getMemberCustomRoleId } from '@pagespace/lib/permissions/membership-queries';
import {
  getAppAccessLevel,
  getAppBatchPagePermissions,
  getAppDriveAccessLevel,
  getAppDriveMembership,
  getScopedDriveAccessLevel,
  getAppAccessiblePagesInDrive,
  hasAppDriveMembership,
  getScopedAccessLevel,
  getScopedDriveMembership,
  getEffectiveScopedDriveMembership,
  getScopedAccessiblePagesInDrive,
  getScopedBatchPagePermissions,
  hasScopedDriveMembership,
} from '@pagespace/lib/permissions/app-permissions';
import { manageKeysScopedAuthResult } from './manage-keys-fixture';

const USER_ID = 'user_aaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_ID = 'tok_bbbbbbbbbbbbbbbbbbbbbb';
const PAGE_ID = 'page_cccccccccccccccccccccc';
const DRIVE_ID = 'drive_dddddddddddddddddddd';

const base = { role: 'user' as const, tokenVersion: 1, adminRoleVersion: 1 };
const sessionAuth: AuthResult = { ...base, userId: USER_ID, tokenType: 'session', sessionId: 'sess-1' };
const unscopedMcpAuth: AuthResult = { ...base, userId: USER_ID, tokenType: 'mcp', tokenId: TOKEN_ID, allowedDriveIds: [] };
const scopedMcpAuth: AuthResult = { ...base, userId: USER_ID, tokenType: 'mcp', tokenId: TOKEN_ID, allowedDriveIds: [DRIVE_ID] };

const DRIVE_SCOPES = [{ driveId: DRIVE_ID, role: null, customRoleId: null }];
const accountOAuthAuth: AuthResult = {
  ...base, userId: USER_ID, tokenType: 'oauth', tokenId: TOKEN_ID,
  scopes: { account: true, offlineAccess: false, drives: new Map(), manageKeys: false, allDrives: false, updateKeyId: null, activateKeyId: null, newKeyName: null },
  driveScopes: [], allowedDriveIds: [],
};
const scopedOAuthAuth: AuthResult = {
  ...base, userId: USER_ID, tokenType: 'oauth', tokenId: TOKEN_ID,
  scopes: { account: false, offlineAccess: false, drives: new Map([[DRIVE_ID, { kind: 'drive' as const, driveId: DRIVE_ID, role: { kind: 'inherit' as const } }]]), manageKeys: false, allDrives: false, updateKeyId: null, activateKeyId: null, newKeyName: null },
  driveScopes: DRIVE_SCOPES, allowedDriveIds: [DRIVE_ID],
};

const FULL = { canView: true, canEdit: true, canShare: true, canDelete: true };
const VIEW_ONLY = { canView: true, canEdit: false, canShare: false, canDelete: false };

beforeEach(() => {
  vi.mocked(getEffectiveScopedDriveMembership).mockImplementation(async (scopes, _ownerUserId, driveId) =>
    vi.mocked(getScopedDriveMembership)(scopes, driveId));
});

describe('isScopedMCPAuth', () => {
  it('is true only for MCP auth with non-empty allowedDriveIds', () => {
    expect(isScopedMCPAuth(sessionAuth)).toBe(false);
    expect(isScopedMCPAuth(unscopedMcpAuth)).toBe(false);
    expect(isScopedMCPAuth(scopedMcpAuth)).toBe(true);
  });

  it('is false for OAuth auth (even drive-scoped)', () => {
    expect(isScopedMCPAuth(accountOAuthAuth)).toBe(false);
    expect(isScopedMCPAuth(scopedOAuthAuth)).toBe(false);
  });
});

describe('isScopedOAuthAuth', () => {
  it('is true only for OAuth auth without the account scope', () => {
    expect(isScopedOAuthAuth(sessionAuth)).toBe(false);
    expect(isScopedOAuthAuth(unscopedMcpAuth)).toBe(false);
    expect(isScopedOAuthAuth(scopedMcpAuth)).toBe(false);
    expect(isScopedOAuthAuth(accountOAuthAuth)).toBe(false);
    expect(isScopedOAuthAuth(scopedOAuthAuth)).toBe(true);
  });
});

describe('dispatch matrix — page-level checks', () => {
  beforeEach(() => vi.clearAllMocks());

  it('getPrincipalAccessLevel: scoped token → app path with tokenId', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue(VIEW_ONLY);
    expect(await getPrincipalAccessLevel(scopedMcpAuth, PAGE_ID)).toEqual(VIEW_ONLY);
    expect(getAppAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, PAGE_ID);
    expect(getUserAccessLevel).not.toHaveBeenCalled();
  });

  it('getPrincipalAccessLevel: unscoped token → user path', async () => {
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    expect(await getPrincipalAccessLevel(unscopedMcpAuth, PAGE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), PAGE_ID);
    expect(getAppAccessLevel).not.toHaveBeenCalled();
  });

  it('getPrincipalAccessLevel: session → user path', async () => {
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    expect(await getPrincipalAccessLevel(sessionAuth, PAGE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), PAGE_ID);
    expect(getAppAccessLevel).not.toHaveBeenCalled();
  });

  it('canPrincipalViewPage: scoped token uses token role, not the owning user', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue(VIEW_ONLY);
    expect(await canPrincipalViewPage(scopedMcpAuth, PAGE_ID)).toBe(true);
    expect(canUserViewPage).not.toHaveBeenCalled();
  });

  it('canPrincipalEditPage: scoped MEMBER token is denied even though the user could edit', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue(VIEW_ONLY);
    vi.mocked(canUserEditPage).mockResolvedValue(true);
    expect(await canPrincipalEditPage(scopedMcpAuth, PAGE_ID)).toBe(false);
    expect(canUserEditPage).not.toHaveBeenCalled();
  });

  it('canPrincipalEditPage: scoped token denied when app access is null (outside membership)', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue(null);
    expect(await canPrincipalEditPage(scopedMcpAuth, PAGE_ID)).toBe(false);
  });

  it('canPrincipalEditPage: unscoped token falls through to the user check', async () => {
    vi.mocked(canUserEditPage).mockResolvedValue(true);
    expect(await canPrincipalEditPage(unscopedMcpAuth, PAGE_ID)).toBe(true);
    expect(canUserEditPage).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), PAGE_ID);
  });

  it('canPrincipalDeletePage / canPrincipalSharePage: scoped token keyed to app flags', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue({ ...FULL, canDelete: false, canShare: true });
    expect(await canPrincipalDeletePage(scopedMcpAuth, PAGE_ID)).toBe(false);
    expect(await canPrincipalSharePage(scopedMcpAuth, PAGE_ID)).toBe(true);
    expect(canUserDeletePage).not.toHaveBeenCalled();
    expect(canUserSharePage).not.toHaveBeenCalled();
  });

  it('getPrincipalAccessLevel: drive-scoped OAuth token → scoped path with driveScopes+userId, indistinguishable from a scoped MCP token', async () => {
    vi.mocked(getScopedAccessLevel).mockResolvedValue(VIEW_ONLY);
    expect(await getPrincipalAccessLevel(scopedOAuthAuth, PAGE_ID)).toEqual(VIEW_ONLY);
    expect(getScopedAccessLevel).toHaveBeenCalledWith(DRIVE_SCOPES, expect.objectContaining({ userId: USER_ID }), PAGE_ID);
    expect(getUserAccessLevel).not.toHaveBeenCalled();
    expect(getAppAccessLevel).not.toHaveBeenCalled();
  });

  it('getPrincipalAccessLevel: account-scoped OAuth token → user path (full-user credential, like an unscoped MCP token)', async () => {
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    expect(await getPrincipalAccessLevel(accountOAuthAuth, PAGE_ID)).toEqual(FULL);
    expect(getUserAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), PAGE_ID);
    expect(getScopedAccessLevel).not.toHaveBeenCalled();
  });

  it('canPrincipalEditPage: scoped OAuth MEMBER-equivalent denied even though the user could edit', async () => {
    vi.mocked(getScopedAccessLevel).mockResolvedValue(VIEW_ONLY);
    vi.mocked(canUserEditPage).mockResolvedValue(true);
    expect(await canPrincipalEditPage(scopedOAuthAuth, PAGE_ID)).toBe(false);
    expect(canUserEditPage).not.toHaveBeenCalled();
  });

  it('canPrincipalDeletePage / canPrincipalSharePage: scoped OAuth token keyed to scoped-app flags', async () => {
    vi.mocked(getScopedAccessLevel).mockResolvedValue({ ...FULL, canDelete: false, canShare: true });
    expect(await canPrincipalDeletePage(scopedOAuthAuth, PAGE_ID)).toBe(false);
    expect(await canPrincipalSharePage(scopedOAuthAuth, PAGE_ID)).toBe(true);
  });
});

describe('dispatch matrix — drive-level checks', () => {
  beforeEach(() => vi.clearAllMocks());

  it('isPrincipalDriveMember: scoped token → token membership', async () => {
    vi.mocked(hasAppDriveMembership).mockResolvedValue(true);
    expect(await isPrincipalDriveMember(scopedMcpAuth, DRIVE_ID)).toBe(true);
    expect(hasAppDriveMembership).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, DRIVE_ID);
    expect(isUserDriveMember).not.toHaveBeenCalled();
  });

  it('isPrincipalDriveMember: session → user membership', async () => {
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    expect(await isPrincipalDriveMember(sessionAuth, DRIVE_ID)).toBe(false);
    expect(isUserDriveMember).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('getPrincipalDriveAccess: scoped token → token membership; unscoped → user access', async () => {
    vi.mocked(hasAppDriveMembership).mockResolvedValue(true);
    expect(await getPrincipalDriveAccess(scopedMcpAuth, DRIVE_ID)).toBe(true);
    vi.mocked(getUserDriveAccess).mockResolvedValue(true);
    expect(await getPrincipalDriveAccess(unscopedMcpAuth, DRIVE_ID)).toBe(true);
    expect(getUserDriveAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('isPrincipalDriveOwnerOrAdmin: scoped token with explicit role requires OWNER/ADMIN', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue({ role: 'MEMBER', customRoleId: null, ownerUserId: USER_ID });
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true); // owning user IS admin — must not leak through
    expect(await isPrincipalDriveOwnerOrAdmin(scopedMcpAuth, DRIVE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();

    vi.mocked(getAppDriveMembership).mockResolvedValue({ role: 'ADMIN', customRoleId: null, ownerUserId: USER_ID });
    expect(await isPrincipalDriveOwnerOrAdmin(scopedMcpAuth, DRIVE_ID)).toBe(true);
  });

  it('isPrincipalDriveOwnerOrAdmin: INHERITED row (role null) uses the owner\'s own authority', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue({ role: null, customRoleId: null, ownerUserId: USER_ID });
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await isPrincipalDriveOwnerOrAdmin(scopedMcpAuth, DRIVE_ID)).toBe(true);
    expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);

    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);
    expect(await isPrincipalDriveOwnerOrAdmin(scopedMcpAuth, DRIVE_ID)).toBe(false);
  });

  it('isPrincipalDriveOwnerOrAdmin: no membership row → false (no user fallback)', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue(null);
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await isPrincipalDriveOwnerOrAdmin(scopedMcpAuth, DRIVE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });

  it('getPrincipalDriveIds: scoped token → its allowedDriveIds, NOT the user drive list', async () => {
    vi.mocked(getDriveIdsForUser).mockResolvedValue(['other-drive']);
    expect(await getPrincipalDriveIds(scopedMcpAuth)).toEqual([DRIVE_ID]);
    expect(getDriveIdsForUser).not.toHaveBeenCalled();

    expect(await getPrincipalDriveIds(unscopedMcpAuth)).toEqual(['other-drive']);
    expect(getDriveIdsForUser).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), undefined);
    await getPrincipalDriveIds(sessionAuth, { includeUnlisted: true });
    expect(getDriveIdsForUser).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: USER_ID }), { includeUnlisted: true },
    );
  });

  it('getPrincipalAccessiblePagesInDrive: dispatches per principal', async () => {
    vi.mocked(getAppAccessiblePagesInDrive).mockResolvedValue([]);
    await getPrincipalAccessiblePagesInDrive(scopedMcpAuth, DRIVE_ID);
    expect(getAppAccessiblePagesInDrive).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, DRIVE_ID);

    vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockResolvedValue([]);
    await getPrincipalAccessiblePagesInDrive(sessionAuth, DRIVE_ID);
    expect(getUserAccessiblePagesInDriveWithDetails).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('isPrincipalDriveMember: drive-scoped OAuth token → scoped membership via driveScopes+userId', async () => {
    vi.mocked(hasScopedDriveMembership).mockResolvedValue(true);
    expect(await isPrincipalDriveMember(scopedOAuthAuth, DRIVE_ID)).toBe(true);
    expect(hasScopedDriveMembership).toHaveBeenCalledWith(DRIVE_SCOPES, expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
    expect(isUserDriveMember).not.toHaveBeenCalled();
  });

  it('getPrincipalDriveAccess: account-scoped OAuth token → user access (full-user credential)', async () => {
    vi.mocked(getUserDriveAccess).mockResolvedValue(true);
    expect(await getPrincipalDriveAccess(accountOAuthAuth, DRIVE_ID)).toBe(true);
    expect(getUserDriveAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('isPrincipalDriveOwnerOrAdmin: scoped OAuth token with explicit ADMIN role → true; MEMBER → false', async () => {
    vi.mocked(getScopedDriveMembership).mockReturnValue({ role: 'MEMBER', customRoleId: null });
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true); // owning user IS admin — must not leak through
    expect(await isPrincipalDriveOwnerOrAdmin(scopedOAuthAuth, DRIVE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();

    vi.mocked(getScopedDriveMembership).mockReturnValue({ role: 'ADMIN', customRoleId: null });
    expect(await isPrincipalDriveOwnerOrAdmin(scopedOAuthAuth, DRIVE_ID)).toBe(true);
  });

  it('isPrincipalDriveOwnerOrAdmin: INHERITED OAuth scope row (role null) uses the owner\'s own authority', async () => {
    vi.mocked(getScopedDriveMembership).mockReturnValue({ role: null, customRoleId: null });
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await isPrincipalDriveOwnerOrAdmin(scopedOAuthAuth, DRIVE_ID)).toBe(true);
    expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('isPrincipalDriveOwnerOrAdmin: no matching OAuth scope row → false (no user fallback)', async () => {
    vi.mocked(getScopedDriveMembership).mockReturnValue(null);
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await isPrincipalDriveOwnerOrAdmin(scopedOAuthAuth, DRIVE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });

  it('getPrincipalDriveIds: drive-scoped OAuth token → its allowedDriveIds, NOT the user drive list', async () => {
    vi.mocked(getDriveIdsForUser).mockResolvedValue(['other-drive']);
    expect(await getPrincipalDriveIds(scopedOAuthAuth)).toEqual([DRIVE_ID]);
    expect(getDriveIdsForUser).not.toHaveBeenCalled();
  });

  it('getPrincipalAccessiblePagesInDrive: drive-scoped OAuth token dispatches to getScopedAccessiblePagesInDrive', async () => {
    vi.mocked(getScopedAccessiblePagesInDrive).mockResolvedValue([]);
    await getPrincipalAccessiblePagesInDrive(scopedOAuthAuth, DRIVE_ID);
    expect(getScopedAccessiblePagesInDrive).toHaveBeenCalledWith(DRIVE_SCOPES, expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });
});

describe('getPrincipalBatchPagePermissions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('session/unscoped → user batch path', async () => {
    const expected = new Map([[PAGE_ID, FULL]]);
    vi.mocked(getBatchPagePermissions).mockResolvedValue(expected);
    expect(await getPrincipalBatchPagePermissions(sessionAuth, [PAGE_ID])).toBe(expected);
    expect(getBatchPagePermissions).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), [PAGE_ID]);
  });

  it('scoped MCP batches against the authenticated scope and denies omitted pages', async () => {
    const pageIds = [PAGE_ID, 'page_outside'];
    vi.mocked(getAppBatchPagePermissions).mockResolvedValue(new Map([[PAGE_ID, VIEW_ONLY]]));

    const result = await getPrincipalBatchPagePermissions(scopedMcpAuth, pageIds);
    expect(getAppBatchPagePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }), TOKEN_ID, [DRIVE_ID], pageIds,
    );
    expect(result.get(PAGE_ID)).toEqual(VIEW_ONLY);
    expect(result.get('page_outside')).toEqual({ canView: false, canEdit: false, canShare: false, canDelete: false });
    expect(getBatchPagePermissions).not.toHaveBeenCalled();
  });

  it('scoped token with empty input returns an empty map without queries', async () => {
    const result = await getPrincipalBatchPagePermissions(scopedMcpAuth, []);
    expect(result.size).toBe(0);
    expect(getAppBatchPagePermissions).not.toHaveBeenCalled();
  });

  it('drive-scoped OAuth token → resolves via getScopedAccessiblePagesInDrive, denying everything else', async () => {
    vi.mocked(getScopedAccessiblePagesInDrive).mockResolvedValue([
      { id: PAGE_ID, title: 'A', type: 'DOCUMENT', parentId: null, position: 0, isTrashed: false, permissions: VIEW_ONLY },
    ]);

    const result = await getPrincipalBatchPagePermissions(scopedOAuthAuth, [PAGE_ID, 'page_outside']);
    expect(result.get(PAGE_ID)).toEqual(VIEW_ONLY);
    expect(result.get('page_outside')).toEqual({ canView: false, canEdit: false, canShare: false, canDelete: false });
    expect(getScopedAccessiblePagesInDrive).toHaveBeenCalledWith(DRIVE_SCOPES, expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
    expect(getBatchPagePermissions).not.toHaveBeenCalled();
  });

  it('should let the caller see a failed check when it asks for that, for every kind of credential', async () => {
    const down = new Error('database down');
    vi.mocked(getBatchPagePermissions).mockRejectedValueOnce(down);
    vi.mocked(getAppBatchPagePermissions).mockRejectedValueOnce(down);
    vi.mocked(getScopedBatchPagePermissions).mockRejectedValueOnce(down);

    for (const auth of [accountOAuthAuth, scopedMcpAuth, scopedOAuthAuth]) {
      await expect(getPrincipalBatchPagePermissions(auth, [PAGE_ID], { throwOnError: true })).rejects.toBe(down);
    }
    const asked = { throwOnError: true };
    expect(getBatchPagePermissions).toHaveBeenCalledWith(expect.anything(), [PAGE_ID], undefined, asked);
    expect(getAppBatchPagePermissions).toHaveBeenCalledWith(expect.anything(), TOKEN_ID, [DRIVE_ID], [PAGE_ID], asked);
    expect(getScopedBatchPagePermissions).toHaveBeenCalledWith(DRIVE_SCOPES, expect.anything(), [PAGE_ID], asked);
  });

  it('account-scoped OAuth token → user batch path (full-user credential)', async () => {
    const expected = new Map([[PAGE_ID, FULL]]);
    vi.mocked(getBatchPagePermissions).mockResolvedValue(expected);
    expect(await getPrincipalBatchPagePermissions(accountOAuthAuth, [PAGE_ID])).toBe(expected);
    expect(getBatchPagePermissions).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), [PAGE_ID]);
  });
});

// =============================================================================
// MANAGE-KEYS-ONLY CREDENTIAL — deny-first short-circuit
// =============================================================================
//
// isScopedOAuthAuth returns true for a manage-keys-only credential too
// (scopes.account is false), so absent an explicit guard every function here
// would dispatch to the scoped/app path — which today happens to deny
// because driveScopes/allowedDriveIds are empty for a well-formed manage-keys
// credential. That's caller convention, not a guarantee this module itself
// provides: a credential violating the manage_keys/account exclusivity
// invariant (e.g. a future bug producing account:true + manageKeys:true) has
// `!auth.scopes.account` false, so isScopedOAuthAuth is false too, and it
// would fall through to the "acts as the user" branch — full unrestricted
// access. These tests pin down that the explicit isManageKeysOnly check
// denies first, regardless of the other scope fields.
describe('manage-keys-only credential — deny-first short-circuit', () => {
  beforeEach(() => vi.clearAllMocks());

  const manageKeysAuth = manageKeysScopedAuthResult();

  // Simulates a future invariant violation: manageKeys + account both true,
  // plus a non-empty allowedDriveIds — proves the guard doesn't rely on
  // scopes.account being false or allowedDriveIds being empty.
  const brokenManageKeysAuth = manageKeysScopedAuthResult({
    scopes: { account: true, offlineAccess: false, drives: new Map(), manageKeys: true, allDrives: false, updateKeyId: null, activateKeyId: null, newKeyName: null },
    allowedDriveIds: ['drive-should-never-be-reachable'],
  });

  const cases: Array<[string, AuthResult]> = [
    ['well-formed manage-keys credential', manageKeysAuth],
    ['invariant-violated manage-keys credential (account=true, non-empty allowedDriveIds)', brokenManageKeysAuth],
  ];

  it.each(cases)('getPrincipalAccessLevel denies (%s)', async (_label, auth) => {
    expect(await getPrincipalAccessLevel(auth, PAGE_ID)).toBeNull();
    expect(getUserAccessLevel).not.toHaveBeenCalled();
    expect(getAppAccessLevel).not.toHaveBeenCalled();
    expect(getScopedAccessLevel).not.toHaveBeenCalled();
  });

  it.each(cases)('canPrincipalViewPage denies (%s)', async (_label, auth) => {
    expect(await canPrincipalViewPage(auth, PAGE_ID)).toBe(false);
    expect(canUserViewPage).not.toHaveBeenCalled();
  });

  it.each(cases)('canPrincipalEditPage denies (%s)', async (_label, auth) => {
    expect(await canPrincipalEditPage(auth, PAGE_ID)).toBe(false);
    expect(canUserEditPage).not.toHaveBeenCalled();
  });

  it.each(cases)('canPrincipalDeletePage denies (%s)', async (_label, auth) => {
    expect(await canPrincipalDeletePage(auth, PAGE_ID)).toBe(false);
    expect(canUserDeletePage).not.toHaveBeenCalled();
  });

  it.each(cases)('canPrincipalSharePage denies (%s)', async (_label, auth) => {
    expect(await canPrincipalSharePage(auth, PAGE_ID)).toBe(false);
    expect(canUserSharePage).not.toHaveBeenCalled();
  });

  it.each(cases)('isPrincipalDriveMember denies (%s)', async (_label, auth) => {
    expect(await isPrincipalDriveMember(auth, DRIVE_ID)).toBe(false);
    expect(isUserDriveMember).not.toHaveBeenCalled();
    expect(hasAppDriveMembership).not.toHaveBeenCalled();
    expect(hasScopedDriveMembership).not.toHaveBeenCalled();
  });

  it.each(cases)('isPrincipalDriveOwnerOrAdmin denies (%s)', async (_label, auth) => {
    expect(await isPrincipalDriveOwnerOrAdmin(auth, DRIVE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
    expect(getAppDriveMembership).not.toHaveBeenCalled();
    expect(getScopedDriveMembership).not.toHaveBeenCalled();
  });

  it.each(cases)('getPrincipalDriveIds returns empty, never the owning user\'s drive list (%s)', async (_label, auth) => {
    expect(await getPrincipalDriveIds(auth)).toEqual([]);
    expect(getDriveIdsForUser).not.toHaveBeenCalled();
  });

  it.each(cases)('getPrincipalDriveAccess denies (%s)', async (_label, auth) => {
    expect(await getPrincipalDriveAccess(auth, DRIVE_ID)).toBe(false);
    expect(getUserDriveAccess).not.toHaveBeenCalled();
    expect(hasAppDriveMembership).not.toHaveBeenCalled();
    expect(hasScopedDriveMembership).not.toHaveBeenCalled();
  });

  it.each(cases)('getPrincipalAccessiblePagesInDrive returns empty, never the owning user\'s pages (%s)', async (_label, auth) => {
    expect(await getPrincipalAccessiblePagesInDrive(auth, DRIVE_ID)).toEqual([]);
    expect(getUserAccessiblePagesInDriveWithDetails).not.toHaveBeenCalled();
    expect(getAppAccessiblePagesInDrive).not.toHaveBeenCalled();
    expect(getScopedAccessiblePagesInDrive).not.toHaveBeenCalled();
  });

  it.each(cases)('getPrincipalBatchPagePermissions denies every requested page, never the owning user\'s batch (%s)', async (_label, auth) => {
    const result = await getPrincipalBatchPagePermissions(auth, [PAGE_ID]);
    expect(result.get(PAGE_ID)).toEqual({ canView: false, canEdit: false, canShare: false, canDelete: false });
    expect(getBatchPagePermissions).not.toHaveBeenCalled();
    expect(getAppBatchPagePermissions).not.toHaveBeenCalled();
    expect(getScopedAccessiblePagesInDrive).not.toHaveBeenCalled();
  });
});

describe('canManagePageWebhooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPagesFindFirst.mockResolvedValue({ driveId: DRIVE_ID });
  });

  it('session principal who is drive owner/admin is allowed', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await canManagePageWebhooks(sessionAuth, PAGE_ID)).toBe(true);
    expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('session principal who is a plain drive member is denied', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);
    expect(await canManagePageWebhooks(sessionAuth, PAGE_ID)).toBe(false);
  });

  it('a scoped MCP token is rejected outright — never even resolves the drive', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true); // the owning user IS admin — must not leak through
    expect(await canManagePageWebhooks(scopedMcpAuth, PAGE_ID)).toBe(false);
    expect(mockPagesFindFirst).not.toHaveBeenCalled();
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });

  it('a scoped OAuth token is rejected outright — never even resolves the drive', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await canManagePageWebhooks(scopedOAuthAuth, PAGE_ID)).toBe(false);
    expect(mockPagesFindFirst).not.toHaveBeenCalled();
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });

  it('an unscoped MCP token (acts as the full user) is evaluated on the user\'s own drive role', async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(true);
    expect(await canManagePageWebhooks(unscopedMcpAuth, PAGE_ID)).toBe(true);
    expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('a manage-keys-only credential is denied without resolving the page', async () => {
    expect(await canManagePageWebhooks(manageKeysScopedAuthResult(), PAGE_ID)).toBe(false);
    expect(mockPagesFindFirst).not.toHaveBeenCalled();
  });

  it('a page with no resolvable drive is denied', async () => {
    mockPagesFindFirst.mockResolvedValue(null);
    expect(await canManagePageWebhooks(sessionAuth, PAGE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });
});

describe('a dispatched worker is authorized as the credential that STARTED the chain', () => {
  // A worker turn arrives as `ServiceAuthResult` — a fourth AuthResult variant.
  // Every branch in principal-permissions was written against the first three,
  // so a service result fell through every `isScopedMCPAuth` check to the plain
  // USER path and ran with the owning user's full permissions, discarding the
  // ceiling the signed dispatch carried. Three reviewers found this
  // independently (PR review, P1). The fix normalizes at the door.
  const serviceFromScopedToken: AuthResult = {
    ...base,
    userId: USER_ID,
    tokenType: 'service',
    service: 'agent-dispatch',
    allowedDriveIds: [DRIVE_ID],
    originatingMcpTokenId: TOKEN_ID,
  };

  const serviceFromSession: AuthResult = {
    ...base,
    userId: USER_ID,
    tokenType: 'service',
    service: 'agent-dispatch',
    allowedDriveIds: [],
  };

  beforeEach(() => vi.clearAllMocks());

  it('resolves page access through the ORIGINATING TOKEN, never the owning user', async () => {
    vi.mocked(getAppAccessLevel).mockResolvedValue({ canView: true, canEdit: false, canShare: false, canDelete: false });

    const level = await getPrincipalAccessLevel(serviceFromScopedToken, PAGE_ID);

    expect(getAppAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, PAGE_ID);
    expect(getUserAccessLevel).not.toHaveBeenCalled();
    expect(level?.canEdit).toBe(false);
  });

  it('a VIEWER-scoped token cannot clear the edit gate through its owner', async () => {
    // The concrete escalation: pass the page-chat edit gate on the owner's
    // broader access, append a message, and run the agent.
    vi.mocked(getAppAccessLevel).mockResolvedValue({ canView: true, canEdit: false, canShare: false, canDelete: false });
    vi.mocked(canUserEditPage).mockResolvedValue(true);

    expect(await canPrincipalEditPage(serviceFromScopedToken, PAGE_ID)).toBe(false);
    expect(canUserEditPage).not.toHaveBeenCalled();
  });

  it('applies the token ceiling to drive membership and drive enumeration too', async () => {
    vi.mocked(hasAppDriveMembership).mockResolvedValue(true);
    vi.mocked(isUserDriveMember).mockResolvedValue(true);

    expect(await isPrincipalDriveMember(serviceFromScopedToken, DRIVE_ID)).toBe(true);
    expect(hasAppDriveMembership).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, DRIVE_ID);
    expect(isUserDriveMember).not.toHaveBeenCalled();

    expect(await getPrincipalDriveIds(serviceFromScopedToken)).toEqual([DRIVE_ID]);
    expect(getDriveIdsForUser).not.toHaveBeenCalled();
  });

  it('a chain that started from a SESSION still resolves as the user', async () => {
    // An unscoped chain has no ceiling to inherit and no token to resolve
    // against — the normalization must not invent one.
    vi.mocked(canUserViewPage).mockResolvedValue(true);

    expect(await canPrincipalViewPage(serviceFromSession, PAGE_ID)).toBe(true);
    expect(canUserViewPage).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), PAGE_ID);
    expect(getAppAccessLevel).not.toHaveBeenCalled();
  });

  it('webhook management stays refused for a service turn from a scoped token', async () => {
    mockPagesFindFirst.mockResolvedValue({ driveId: DRIVE_ID });

    expect(await canManagePageWebhooks(serviceFromScopedToken, PAGE_ID)).toBe(false);
    expect(isDriveOwnerOrAdmin).not.toHaveBeenCalled();
  });
});

/**
 * The drive-level pair behind `GET /api/auth/key` (issue #2470). What matters
 * is that each credential class routes to the resolver its CONTENT requests
 * already go through — if this file grew its own permission arithmetic, the
 * self-description could tell an agent it may write while the write path said
 * otherwise.
 */
describe('getPrincipalDriveAccessLevel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resolves a scoped MCP token through the app-member resolver, keyed by the TOKEN', async () => {
    vi.mocked(getAppDriveAccessLevel).mockResolvedValue(VIEW_ONLY);
    await expect(getPrincipalDriveAccessLevel(scopedMcpAuth, DRIVE_ID)).resolves.toEqual(VIEW_ONLY);
    expect(getAppDriveAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), TOKEN_ID, DRIVE_ID);
    expect(getUserAccessLevel).not.toHaveBeenCalled();
  });

  it('resolves a drive-scoped OAuth token through the scope resolver', async () => {
    vi.mocked(getScopedDriveAccessLevel).mockResolvedValue(VIEW_ONLY);
    await expect(getPrincipalDriveAccessLevel(scopedOAuthAuth, DRIVE_ID)).resolves.toEqual(VIEW_ONLY);
    expect(getScopedDriveAccessLevel).toHaveBeenCalledWith(DRIVE_SCOPES, expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
  });

  it('resolves a session, an unscoped key and an account OAuth token as the user (drive-as-root-node)', async () => {
    for (const auth of [sessionAuth, unscopedMcpAuth, accountOAuthAuth]) {
      vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
      await expect(getPrincipalDriveAccessLevel(auth, DRIVE_ID)).resolves.toEqual(FULL);
      expect(getUserAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), DRIVE_ID);
    }
  });
});

describe('getPrincipalDriveMembership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the scoped key\'s own mcp_token_drives grant', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue({ role: 'MEMBER', customRoleId: null, ownerUserId: USER_ID });
    await expect(getPrincipalDriveMembership(scopedMcpAuth, DRIVE_ID)).resolves.toEqual({ role: 'MEMBER', customRoleId: null });
  });

  it('preserves a null role as INHERIT rather than collapsing it to "no membership"', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue({ role: null, customRoleId: null, ownerUserId: USER_ID });
    await expect(getPrincipalDriveMembership(scopedMcpAuth, DRIVE_ID)).resolves.toEqual({ role: null, customRoleId: null });
  });

  it('returns null when a scoped key has no grant in the drive', async () => {
    vi.mocked(getAppDriveMembership).mockResolvedValue(null);
    await expect(getPrincipalDriveMembership(scopedMcpAuth, DRIVE_ID)).resolves.toBeNull();
  });

  it('reads a drive-scoped OAuth token\'s membership from its scope rows', async () => {
    vi.mocked(getScopedDriveMembership).mockReturnValue({ role: 'ADMIN', customRoleId: null });
    await expect(getPrincipalDriveMembership(scopedOAuthAuth, DRIVE_ID)).resolves.toEqual({ role: 'ADMIN', customRoleId: null });
  });

  it('maps a user principal through getUserDrivePermissions, pairing it with the member\'s custom role', async () => {
    vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: false, isAdmin: false, isMember: true, canEdit: true });
    vi.mocked(getMemberCustomRoleId).mockResolvedValue('role-1');
    await expect(getPrincipalDriveMembership(sessionAuth, DRIVE_ID)).resolves.toEqual({ role: 'MEMBER', customRoleId: 'role-1' });
  });

  it('reports a drive owner as OWNER and never looks for a custom role', async () => {
    vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: true, isAdmin: false, isMember: false, canEdit: true });
    await expect(getPrincipalDriveMembership(sessionAuth, DRIVE_ID)).resolves.toEqual({ role: 'OWNER', customRoleId: null });
    expect(getMemberCustomRoleId).not.toHaveBeenCalled();
  });

  it('returns null for a user with no drive access', async () => {
    vi.mocked(getUserDrivePermissions).mockResolvedValue(null);
    await expect(getPrincipalDriveMembership(sessionAuth, DRIVE_ID)).resolves.toBeNull();
  });
});

describe('SEC-2 (partial) SEC-3 (partial) principal policy enforcement', () => {
  const evidence = { authenticatedAtMs: 1700000000000, assurance: 'single_factor' as const };
  const actorOf = (auth: AuthResult) => ({ via: 'credential', userId: auth.userId, authentication: auth.authentication ?? null });

  it.each([sessionAuth, unscopedMcpAuth, scopedMcpAuth, accountOAuthAuth, scopedOAuthAuth])('asks every lib access function as the $tokenType credential, its ceremony evidence included', async (base) => {
    vi.clearAllMocks();
    const auth = { ...base, authentication: evidence } as AuthResult;
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);
    vi.mocked(getAppAccessLevel).mockResolvedValue(FULL);
    vi.mocked(getScopedAccessLevel).mockResolvedValue(FULL);
    await getPrincipalAccessLevel(auth, PAGE_ID);
    const calls = [
      ...vi.mocked(getUserAccessLevel).mock.calls.map((c) => c[0]),
      ...vi.mocked(getAppAccessLevel).mock.calls.map((c) => c[0]),
      ...vi.mocked(getScopedAccessLevel).mock.calls.map((c) => c[1]),
    ];
    expect(calls).toEqual([actorOf(auth)]);
  });

  it.each([sessionAuth, unscopedMcpAuth, scopedMcpAuth, accountOAuthAuth, scopedOAuthAuth])('denies page and drive capabilities when the lib refuses a $tokenType credential', async (base) => {
    const auth = { ...base, authentication: evidence } as AuthResult;
    // The lib access functions apply the org sign-in policy themselves: a refused credential reads as no access.
    vi.mocked(getUserAccessLevel).mockResolvedValue(null);
    vi.mocked(getAppAccessLevel).mockResolvedValue(null);
    vi.mocked(getAppBatchPagePermissions).mockResolvedValue(new Map());
    vi.mocked(getScopedAccessLevel).mockResolvedValue(null);
    vi.mocked(getAppDriveAccessLevel).mockResolvedValue(null);
    vi.mocked(getScopedDriveAccessLevel).mockResolvedValue(null);
    vi.mocked(getAppDriveMembership).mockResolvedValue(null);
    vi.mocked(getEffectiveScopedDriveMembership).mockResolvedValue(null);
    vi.mocked(getAppAccessiblePagesInDrive).mockResolvedValue([]);
    vi.mocked(getScopedAccessiblePagesInDrive).mockResolvedValue([]);
    vi.mocked(hasAppDriveMembership).mockResolvedValue(false);
    vi.mocked(hasScopedDriveMembership).mockResolvedValue(false);
    vi.mocked(canUserViewPage).mockResolvedValue(false);
    vi.mocked(canUserEditPage).mockResolvedValue(false);
    vi.mocked(canUserDeletePage).mockResolvedValue(false);
    vi.mocked(canUserSharePage).mockResolvedValue(false);
    vi.mocked(isUserDriveMember).mockResolvedValue(false);
    vi.mocked(getUserDriveAccess).mockResolvedValue(false);
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(getUserDrivePermissions).mockResolvedValue(null);
    vi.mocked(getUserAccessiblePagesInDriveWithDetails).mockResolvedValue([]);
    vi.mocked(getDriveIdsForUser).mockResolvedValue([]);
    const deny = { canView: false, canEdit: false, canShare: false, canDelete: false };
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([[PAGE_ID, deny]]));
    expect(await getPrincipalAccessLevel(auth, PAGE_ID)).toBeNull();
    for (const check of [canPrincipalViewPage, canPrincipalEditPage, canPrincipalDeletePage, canPrincipalSharePage]) {
      expect(await check(auth, PAGE_ID)).toBe(false);
    }
    for (const check of [isPrincipalDriveMember, getPrincipalDriveAccess, isPrincipalDriveOwnerOrAdmin]) {
      expect(await check(auth, DRIVE_ID)).toBe(false);
    }
    expect(await getPrincipalDriveAccessLevel(auth, DRIVE_ID)).toBeNull();
    expect(await getPrincipalDriveMembership(auth, DRIVE_ID)).toBeNull();
    expect(await getPrincipalAccessiblePagesInDrive(auth, DRIVE_ID)).toEqual([]);
    expect(await getPrincipalDriveIds(auth)).toEqual([]);
    expect((await getPrincipalBatchPagePermissions(auth, [PAGE_ID])).get(PAGE_ID)).toEqual(deny);
  });

  it('SEC-2 (partial) SEC-3 (partial) a dispatched worker asks org content with the evidence its signed dispatch carried, as loadServicePrincipal loads it', async () => {
    const authentication = { authenticatedAtMs: 1700000000000, assurance: 'user_verified_passkey' as const };
    mockUsersFindFirst.mockResolvedValue({ id: USER_ID, role: 'user', tokenVersion: 1, adminRoleVersion: 1, suspendedAt: null });
    const auth = await loadServicePrincipal({
      userId: USER_ID, service: 'agent-dispatch', allowedDriveIds: [DRIVE_ID], originatingMcpTokenId: TOKEN_ID, authentication,
    });
    vi.mocked(getAppAccessLevel).mockResolvedValue(FULL);

    await getPrincipalAccessLevel(auth!, PAGE_ID);

    expect(getAppAccessLevel).toHaveBeenCalledWith({ via: 'credential', userId: USER_ID, authentication }, TOKEN_ID, PAGE_ID);
  });

  it('SEC-2 (partial) a dispatch that carried no evidence resolves as a credential without any, which every org sign-in policy refuses', async () => {
    mockUsersFindFirst.mockResolvedValue({ id: USER_ID, role: 'user', tokenVersion: 1, adminRoleVersion: 1, suspendedAt: null });
    const auth = await loadServicePrincipal({
      userId: USER_ID, service: 'agent-dispatch', allowedDriveIds: [], authentication: null,
    });
    vi.mocked(getUserAccessLevel).mockResolvedValue(FULL);

    await getPrincipalAccessLevel(auth!, PAGE_ID);

    expect(getUserAccessLevel).toHaveBeenCalledWith({ via: 'credential', userId: USER_ID, authentication: null }, PAGE_ID);
  });
});
