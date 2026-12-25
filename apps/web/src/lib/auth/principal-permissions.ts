/**
 * Principal-aware permission dispatch.
 *
 * A request principal is either a user (session auth, an unscoped MCP token,
 * or an account-scoped OAuth token acting as its owning user) or an "app
 * member" (a drive-scoped MCP token with an mcp_token_drives row per drive,
 * or a drive-scoped OAuth access token carrying an equivalent DriveScopeRow[]
 * — see ADR 0002 Decision 2).
 *
 * Model: a key is the user it belongs to, narrowed by scope, optionally
 * weakened by an explicit role. Scope rows default to role NULL = INHERIT (the
 * token resolves with its owner's access); an explicit role is an opt-in
 * downgrade/override that means exactly what the same role means for a human
 * drive member. Inherit/explicit dispatch lives in
 * @pagespace/lib/permissions/app-permissions — these helpers only choose
 * between the user path (sessions, unscoped tokens) and the app path (scoped
 * tokens).
 *
 * Every MCP-accepting route should authorize through these helpers instead of
 * calling the canUser… / getUser… functions directly.
 */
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
  type PermissionLevel,
  type PageWithPermissions,
} from '@pagespace/lib/permissions/permissions';
import { getMemberCustomRoleId } from '@pagespace/lib/permissions/membership-queries';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import {
  getAppAccessLevel,
  getAppBatchPagePermissions,
  getScopedBatchPagePermissions,
  getAppDriveAccessLevel,
  getAppDriveMembership,
  getAppAccessiblePagesInDrive,
  hasAppDriveMembership,
  getScopedAccessLevel,
  getScopedDriveAccessLevel,
  getEffectiveScopedDriveMembership,
  getScopedAccessiblePagesInDrive,
  hasScopedDriveMembership,
} from '@pagespace/lib/permissions/app-permissions';
import { getAllowedDriveIds, isMCPAuthResult, isOAuthAuthResult, isManageKeysOnly, type AuthResult, type MCPAuthResult, type OAuthAuthResult } from './index';
// Every lib access function asks the org's sign-in policy (SEC-2/3) of the request's actor, so nothing here checks
// it separately. A dispatched worker's service credential carries the dispatching credential's evidence.
import { actorFromAuth } from './request-actor';

/**
 * A scoped MCP token acts as an app member (its allowedDriveIds are exactly its
 * mcp_token_drives memberships). Unscoped tokens and sessions act as the user.
 */
export function isScopedMCPAuth(auth: AuthResult): auth is MCPAuthResult {
  return isMCPAuthResult(auth) && auth.allowedDriveIds.length > 0;
}

/**
 * Whether the credential is confined to a set of drives AT ALL, whatever its
 * shape — for the callers that only need the yes/no.
 *
 * `isScopedMCPAuth` cannot answer this: it is a TYPE GUARD that narrows to
 * `MCPAuthResult` because most of its ~30 callers go on to read MCP-specific
 * fields. A dispatched worker runs under service auth carrying an inherited
 * ceiling, which is drive-scoped in every sense that matters to a tool-set
 * filter but is not an MCP result and must not be narrowed to one.
 *
 * Reads through `getAllowedDriveIds`, so it stays correct for every credential
 * shape by construction — including the manage-keys sentinel, which is scoped to
 * a drive set of exactly nothing.
 */
export function isDriveScopedPrincipal(auth: AuthResult): boolean {
  return getAllowedDriveIds(auth).length > 0;
}

/**
 * A drive-scoped OAuth access token (any scope short of `account`) acts as an
 * app member, exactly like a scoped MCP token — an account-scoped OAuth token
 * is a full-user credential and acts as the user instead.
 */
export function isScopedOAuthAuth(auth: AuthResult): auth is OAuthAuthResult {
  return isOAuthAuthResult(auth) && !auth.scopes.account;
}

/**
 * Collapse a dispatched worker's SERVICE credential back onto the credential the
 * chain actually started from.
 *
 * A worker turn arrives as `ServiceAuthResult`. That is a fourth `AuthResult`
 * variant, and every branch in this file was written against the first three —
 * so without this, a service turn fell through every `isScopedMCPAuth` check to
 * the plain-user path and executed with the OWNING USER's full permissions,
 * discarding the ceiling the signed dispatch went to the trouble of carrying
 * (PR review, three independent P1 findings). A VIEWER-scoped token could clear
 * the page-chat edit gate through its owner's broader access.
 *
 * The fix is normalization rather than thirteen extra branches, deliberately:
 * the failure mode was a NEW VARIANT SILENTLY FALLING THROUGH, and thirteen
 * branches would leave the fourteenth to be forgotten the same way. Rewriting
 * the principal at the door means every check here — and every check added
 * later — sees a credential shape it already knows how to refuse.
 *
 * It is a re-labelling, not an escalation: a dispatch under an MCP token IS that
 * token acting, so it gets exactly that token's `tokenId` and `allowedDriveIds`
 * and therefore exactly its `mcp_token_drives` role. A chain that started from a
 * session or an UNSCOPED token has no `originatingMcpTokenId`, stays a service
 * result, and correctly resolves as the user (an unscoped token is its owner).
 */
function resolveDispatchedPrincipal(auth: AuthResult): AuthResult {
  // The DISCRIMINANT directly, not the `isServiceAuthResult` guard from
  // `./index`. `auth` is already a success result here, so the tag is all the
  // narrowing needed — and this module is partially mocked by several route
  // suites that delegate to the real dispatch, so every symbol imported from
  // `./index` is one more thing those mocks must remember to provide or fail
  // with an opaque 500 (caught by `mcp/documents/route.security.test.ts`).
  if (auth.tokenType !== 'service' || !auth.originatingMcpTokenId) return auth;
  return {
    tokenType: 'mcp',
    tokenId: auth.originatingMcpTokenId,
    authentication: auth.authentication,
    allowedDriveIds: auth.allowedDriveIds,
    userId: auth.userId,
    role: auth.role,
    tokenVersion: auth.tokenVersion,
    adminRoleVersion: auth.adminRoleVersion,
  };
}

export async function getPrincipalAccessLevel(
  auth: AuthResult,
  pageId: string,
): Promise<PermissionLevel | null> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return null;
  if (isScopedMCPAuth(auth)) {
    return getAppAccessLevel(actorFromAuth(auth), auth.tokenId, pageId);
  }
  if (isScopedOAuthAuth(auth)) {
    return getScopedAccessLevel(auth.driveScopes, actorFromAuth(auth), pageId);
  }
  return getUserAccessLevel(actorFromAuth(auth), pageId);
}

export async function canPrincipalViewPage(auth: AuthResult, pageId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    const level = await getAppAccessLevel(actorFromAuth(auth), auth.tokenId, pageId);
    return level?.canView ?? false;
  }
  if (isScopedOAuthAuth(auth)) {
    const level = await getScopedAccessLevel(auth.driveScopes, actorFromAuth(auth), pageId);
    return level?.canView ?? false;
  }
  return canUserViewPage(actorFromAuth(auth), pageId);
}

export async function canPrincipalEditPage(auth: AuthResult, pageId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    const level = await getAppAccessLevel(actorFromAuth(auth), auth.tokenId, pageId);
    return level?.canEdit ?? false;
  }
  if (isScopedOAuthAuth(auth)) {
    const level = await getScopedAccessLevel(auth.driveScopes, actorFromAuth(auth), pageId);
    return level?.canEdit ?? false;
  }
  return canUserEditPage(actorFromAuth(auth), pageId);
}

export async function canPrincipalDeletePage(auth: AuthResult, pageId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    const level = await getAppAccessLevel(actorFromAuth(auth), auth.tokenId, pageId);
    return level?.canDelete ?? false;
  }
  if (isScopedOAuthAuth(auth)) {
    const level = await getScopedAccessLevel(auth.driveScopes, actorFromAuth(auth), pageId);
    return level?.canDelete ?? false;
  }
  return canUserDeletePage(actorFromAuth(auth), pageId);
}

export async function canPrincipalSharePage(auth: AuthResult, pageId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    const level = await getAppAccessLevel(actorFromAuth(auth), auth.tokenId, pageId);
    return level?.canShare ?? false;
  }
  if (isScopedOAuthAuth(auth)) {
    const level = await getScopedAccessLevel(auth.driveScopes, actorFromAuth(auth), pageId);
    return level?.canShare ?? false;
  }
  return canUserSharePage(actorFromAuth(auth), pageId);
}

export async function isPrincipalDriveMember(auth: AuthResult, driveId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    return hasAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
  }
  if (isScopedOAuthAuth(auth)) {
    return hasScopedDriveMembership(auth.driveScopes, actorFromAuth(auth), driveId);
  }
  return isUserDriveMember(actorFromAuth(auth), driveId);
}

export async function getPrincipalDriveAccess(auth: AuthResult, driveId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    return hasAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
  }
  if (isScopedOAuthAuth(auth)) {
    return hasScopedDriveMembership(auth.driveScopes, actorFromAuth(auth), driveId);
  }
  return getUserDriveAccess(actorFromAuth(auth), driveId);
}

export async function isPrincipalDriveOwnerOrAdmin(auth: AuthResult, driveId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth)) {
    // getAppDriveMembership clamps an explicit role to the owner's CURRENT authority (review #2849 r3 P1-B), so a
    // demoted admin's ADMIN key is not admin here.
    const membership = await getAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
    if (!membership) return false;
    // Inherit: the key is its owner — the owner's own authority decides.
    if (membership.role === null) return isDriveOwnerOrAdmin(actorFromAuth(auth), driveId);
    return membership.role === 'OWNER' || membership.role === 'ADMIN';
  }
  if (isScopedOAuthAuth(auth)) {
    // Review #2849 r3 P1-B: an explicit ADMIN scope is admin only while its owner is (clamped).
    const membership = await getEffectiveScopedDriveMembership(auth.driveScopes, actorFromAuth(auth), driveId);
    if (!membership) return false;
    if (membership.role === null) return isDriveOwnerOrAdmin(actorFromAuth(auth), driveId);
    return membership.role === 'ADMIN';
  }
  return isDriveOwnerOrAdmin(actorFromAuth(auth), driveId);
}

/**
 * Whether the principal may manage (create/update/delete) incoming webhooks
 * on a page. Deliberately stricter than canPrincipalEditPage: a page may be
 * edit-by-default for any drive member (e.g. posting a channel message), but
 * minting an unattended write path into a page is reserved for the drive's
 * owner/admin. Scoped MCP/OAuth tokens are rejected outright in v1 — this is
 * a human console action, not something a scoped agent token should do
 * unsupervised.
 */
export async function canManagePageWebhooks(auth: AuthResult, pageId: string): Promise<boolean> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return false;
  if (isScopedMCPAuth(auth) || isScopedOAuthAuth(auth)) return false;

  const page = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { driveId: true },
  });
  if (!page?.driveId) return false;

  return isDriveOwnerOrAdmin(actorFromAuth(auth), page.driveId);
}

/**
 * The principal's DRIVE-level access — the four-flag answer for the drive as a
 * whole, the same shape `getPrincipalAccessLevel` gives for a page.
 *
 * Exists so a credential can be told what it may do without having to find out
 * by attempting a write and reading the refusal (issue #2470). Every branch
 * delegates to the resolver the matching content route already authorizes
 * through — `getAppDriveAccessLevel` for a scoped key, `getScopedDriveAccessLevel`
 * for a drive-scoped OAuth token, `getUserAccessLevel` (drive-as-root-node) for a
 * user principal — so what this reports and what a request is actually allowed to
 * do cannot drift apart. Nothing here computes a permission itself.
 */
export async function getPrincipalDriveAccessLevel(
  auth: AuthResult,
  driveId: string,
): Promise<PermissionLevel | null> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return null;
  if (isScopedMCPAuth(auth)) {
    return getAppDriveAccessLevel(actorFromAuth(auth), auth.tokenId, driveId);
  }
  if (isScopedOAuthAuth(auth)) {
    return getScopedDriveAccessLevel(auth.driveScopes, actorFromAuth(auth), driveId);
  }
  return getUserAccessLevel(actorFromAuth(auth), driveId);
}

/**
 * How the principal holds its access in a drive, as granted rather than as
 * resolved — the input side of {@link getPrincipalDriveAccessLevel}.
 *
 * `role: null` means INHERIT for a scoped credential (the key acts as its owner
 * there); for a USER principal it means no drive-level membership at all. The
 * two are told apart by the caller having asked for a drive the principal can
 * reach in the first place — `getPrincipalDriveAccessLevel` returns null for a
 * drive it cannot reach, which is the check worth branching on.
 */
export interface PrincipalDriveMembership {
  readonly role: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  readonly customRoleId: string | null;
}

export async function getPrincipalDriveMembership(
  auth: AuthResult,
  driveId: string,
): Promise<PrincipalDriveMembership | null> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return null;
  if (isScopedMCPAuth(auth)) {
    const membership = await getAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
    return membership && { role: membership.role, customRoleId: membership.customRoleId };
  }
  if (isScopedOAuthAuth(auth)) {
    const membership = await getEffectiveScopedDriveMembership(auth.driveScopes, actorFromAuth(auth), driveId);
    return membership && { role: membership.role, customRoleId: membership.customRoleId };
  }

  // User principal: the system role lives on `drive_members.role` (or on the
  // drive's `ownerId`), which is what getUserDrivePermissions reads. Its result
  // carries no custom-role id, so that comes from the one query that answers
  // exactly this — never a second membership lookup written here.
  const permissions = await getUserDrivePermissions(actorFromAuth(auth), driveId);
  if (!permissions?.hasAccess) return null;
  const role = permissions.isOwner ? 'OWNER' : permissions.isAdmin ? 'ADMIN' : 'MEMBER';
  return { role, customRoleId: role === 'OWNER' ? null : await getMemberCustomRoleId(driveId, auth.userId) };
}

/**
 * The principal's drive universe: a scoped token's drive memberships (mcp_token_drives, or the OAuth grant's drive
 * scopes), otherwise the user's drives. Review #2849 r6 (P1): a scoped drive counts only while the key's OWNER is a
 * CURRENT member of it (hasAppDriveMembership / hasScopedDriveMembership), whatever role the row holds, so every
 * reader of this universe (calendar, tasks, search, key introspection) inherits the owner bound.
 */
export async function getPrincipalDriveIds(
  auth: AuthResult,
  options?: { includeUnlisted?: boolean },
): Promise<string[]> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return [];
  const actor = actorFromAuth(auth);
  if (isScopedMCPAuth(auth)) {
    const { tokenId } = auth;
    return keepDrives(auth.allowedDriveIds, (driveId) => hasAppDriveMembership(actor, tokenId, driveId));
  }
  if (isScopedOAuthAuth(auth)) {
    const { driveScopes } = auth;
    return keepDrives(auth.allowedDriveIds, (driveId) => hasScopedDriveMembership(driveScopes, actor, driveId));
  }
  return getDriveIdsForUser(actor, options);
}

async function keepDrives(driveIds: readonly string[], isMember: (driveId: string) => Promise<boolean>): Promise<string[]> {
  const kept = await Promise.all(driveIds.map(async (driveId) => ((await isMember(driveId)) ? driveId : null)));
  return kept.filter((driveId): driveId is string => driveId !== null);
}


export async function getPrincipalAccessiblePagesInDrive(
  auth: AuthResult,
  driveId: string,
): Promise<PageWithPermissions[]> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return [];
  if (isScopedMCPAuth(auth)) {
    return getAppAccessiblePagesInDrive(actorFromAuth(auth), auth.tokenId, driveId);
  }
  if (isScopedOAuthAuth(auth)) {
    return getScopedAccessiblePagesInDrive(auth.driveScopes, actorFromAuth(auth), driveId);
  }
  return getUserAccessiblePagesInDriveWithDetails(actorFromAuth(auth), driveId);
}

/**
 * What the principal may do on each page of a tree, the trash included: for every page the answer canPrincipalEditPage
 * and canPrincipalDeletePage give, in a number of queries that depends on the drives, not on the pages. A page it
 * leaves out gets no access. Listings use getPrincipalBatchPagePermissions, which says no for a page in the trash.
 */
export async function getPrincipalTreePermissions(
  auth: AuthResult,
  pageIds: string[],
): Promise<ReadonlyMap<string, PermissionLevel>> {
  auth = resolveDispatchedPrincipal(auth);
  if (isManageKeysOnly(auth)) return new Map();
  const actor = actorFromAuth(auth);
  if (isScopedMCPAuth(auth)) {
    return getAppBatchPagePermissions(actor, auth.tokenId, auth.allowedDriveIds, pageIds, { trashedToo: true });
  }
  if (isScopedOAuthAuth(auth)) {
    return getScopedBatchPagePermissions(auth.driveScopes, actor, pageIds, { trashedToo: true });
  }
  return getBatchPagePermissions(actor, pageIds, undefined, { trashedToo: true });
}

/**
 * Batch page permissions for the principal. Like getBatchPagePermissions, the
 * result has an all-false entry for every requested id, so callers can read
 * `map.get(pageId)?.canView` without missing-entry handling.
 * A failed check reads as no access; with `throwOnError` it throws instead.
 */
export async function getPrincipalBatchPagePermissions(
  auth: AuthResult,
  pageIds: string[],
  { throwOnError = false }: { throwOnError?: boolean } = {},
): Promise<Map<string, PermissionLevel>> {
  auth = resolveDispatchedPrincipal(auth);
  const deny: PermissionLevel = { canView: false, canEdit: false, canShare: false, canDelete: false };

  if (isManageKeysOnly(auth)) {
    const results = new Map<string, PermissionLevel>();
    for (const pageId of pageIds) {
      results.set(pageId, { ...deny });
    }
    return results;
  }

  if (!isScopedMCPAuth(auth) && !isScopedOAuthAuth(auth)) {
    return throwOnError
      ? getBatchPagePermissions(actorFromAuth(auth), pageIds, undefined, { throwOnError })
      : getBatchPagePermissions(actorFromAuth(auth), pageIds);
  }

  const results = new Map<string, PermissionLevel>();
  for (const pageId of pageIds) {
    results.set(pageId, { ...deny });
  }
  if (pageIds.length === 0) return results;

  const actor = actorFromAuth(auth);
  if (isScopedMCPAuth(auth)) {
    const scopedPermissions = throwOnError
      ? await getAppBatchPagePermissions(actor, auth.tokenId, auth.allowedDriveIds, pageIds, { throwOnError })
      : await getAppBatchPagePermissions(actor, auth.tokenId, auth.allowedDriveIds, pageIds);
    for (const [pageId, permissions] of scopedPermissions) {
      results.set(pageId, permissions);
    }
    return results;
  }

  // The drive listing below answers a failure with an empty list, so a caller that must know asks per page.
  if (throwOnError) {
    const scopedPermissions = await getScopedBatchPagePermissions(auth.driveScopes, actor, pageIds, { throwOnError });
    for (const [pageId, permissions] of scopedPermissions) {
      results.set(pageId, permissions);
    }
    return results;
  }

  // OAuth scopes are already resolved on the principal. Pages outside the
  // listed drives retain the default deny.
  const requested = new Set(pageIds);
  const { allowedDriveIds, driveScopes } = auth;
  const pagesByDrive = await Promise.all(
    allowedDriveIds.map((driveId) => getScopedAccessiblePagesInDrive(driveScopes, actor, driveId)),
  );
  for (const accessible of pagesByDrive) {
    for (const page of accessible) {
      if (requested.has(page.id)) {
        results.set(page.id, { ...page.permissions });
      }
    }
  }
  return results;
}
