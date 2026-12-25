/**
 * Approved page grants (Spec POL-2): replay a direct page grant that the guests policy queued for approval.
 *
 * Sharing a page with an outsider (the page Share dialog, or a share-invite to an address that already has an
 * account) writes a page grant, which admits that person to the org drive's content as much as a drive invite does.
 * Under `approve` the grant is queued (origin `page_grant`, the flags in `request.permissions`) and nothing is
 * written; when an Owner or Admin approves, this writes exactly the grant that was asked, as the original sharer.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { pagePermissions } from '@pagespace/db/schema/members';
import { checkDriveMayLoosen } from './org-lapse-guard';
import { lockApprovedGuestDriveScope } from './approved-guest-scope';
import { getDrivePolicies } from '../organizations/policy-reader';
import { dropEndedGrant, recordedDate } from './page-grant-end';
import { grantStillLive, reinsertHeldAccess, type ClaimedGuestApproval } from './guest-holds';
import { publishOrgAuditEvents, stageOrgAuditEvents, type OrgAuditEvent, type StagedOrgAuditEvent } from '../audit/org-audit';

export type ApprovedPageGrant =
  | { ok: true; driveId: string; userId: string; pageIds: string[]; /** Less than was asked: a custom role in the request was deleted meanwhile. */ roleGone?: true }
  | { ok: false; error: 'NOT_A_PAGE_GRANT' | 'POLICY_OFF' | 'PAGE_GONE' | 'ROLE_GONE' | 'SCOPE_CHANGED' }
  | { ok: false; error: 'ORG_LAPSED'; message: string };

/**
 * The queue row is already claimed by the caller, so nothing here can grant the same request twice. The org's
 * guests policy is read again (it may have turned off since the request) and only pages still in the drive are
 * granted; if none is left, nothing is.
 */
/**
 * `approval` (AUD-1): the approver's `org.guest.approved` event, staged inside this grant's transaction, so it commits
 * exactly when the grant does, and published after.
 */
export async function completeApprovedPageGrant(claim: ClaimedGuestApproval, approval?: OrgAuditEvent): Promise<ApprovedPageGrant> {
  const asked = claim.request.permissions ?? [];
  const member = claim.request.member ?? null;
  const tokenScopes = claim.request.tokenScopes ?? [];
  if (claim.origin !== 'page_grant' || !claim.userId || (asked.length === 0 && !member && tokenScopes.length === 0)) return { ok: false, error: 'NOT_A_PAGE_GRANT' };
  const userId = claim.userId;

  let staged: StagedOrgAuditEvent[] = [];
  const granted = await db.transaction(async (tx) => {
    staged = [];
    if (!(await lockApprovedGuestDriveScope(tx, claim))) return { ok: false, error: 'SCOPE_CHANGED' } as const;
    const lapsed = await checkDriveMayLoosen(tx, claim.driveId, true);
    if (lapsed) return { ok: false, error: 'ORG_LAPSED', message: lapsed.message } as const;
    // Read under the org row's share lock: a concurrent switch to OFF either parks this grant or is seen here.
    const policies = (await getDrivePolicies(claim.driveId, tx, { forShare: true }))?.policies ?? null;
    if (policies?.guests === 'off') return { ok: false, error: 'POLICY_OFF' } as const;

    const live = new Set(
      (asked.length === 0 ? [] : await tx.select({ id: pages.id }).from(pages).where(and(inArray(pages.id, asked.map((p) => p.pageId)), eq(pages.driveId, claim.driveId)))).map((p) => p.id),
    );
    // A grant that expired while it waited gives nothing and is not written; one that has not keeps its expiry (N1).
    const grants = asked.filter((p) => live.has(p.pageId) && grantStillLive(p.expiresAt));
    if (grants.length === 0 && !member && tokenScopes.length === 0) return { ok: false, error: 'PAGE_GONE' } as const;
    // Access the person already held before it was queued (a drive or pages moved into the org, a restore): their
    // member row and token scopes come back as they were.
    const back = member || tokenScopes.length > 0 ? await reinsertHeldAccess(tx, claim.driveId, { member, grants: [], tokenScopes }) : null;
    // Nothing was written then, and nobody was let in: no approval is recorded.
    if (back?.roleGone && !back.member && back.keys === 0 && grants.length === 0) return { ok: false, error: 'ROLE_GONE' } as const;
    // The sharer may have deleted their account while the request waited; the grant then has no granter, as a live
    // grant would after ON DELETE SET NULL.
    const invitedBy = claim.request.invitedBy ?? null;
    const sharer = invitedBy && (await tx.select({ id: users.id }).from(users).where(eq(users.id, invitedBy)).limit(1)).length > 0 ? invitedBy : null;
    for (const p of grants) {
      const expiresAt = recordedDate(p.expiresAt);
      const flags = { canView: p.canView, canEdit: p.canEdit, canShare: p.canShare, canDelete: p.canDelete ?? false, ...(expiresAt && { expiresAt }) };
      const grantedBy = sharer;
      await dropEndedGrant(tx, p.pageId, userId);
      await tx
        .insert(pagePermissions)
        .values({ pageId: p.pageId, userId, ...flags, grantedBy, grantedAt: new Date() })
        .onConflictDoUpdate({ target: [pagePermissions.pageId, pagePermissions.userId], set: { ...flags, grantedBy, grantedAt: new Date() } });
    }
    if (approval) staged = await stageOrgAuditEvents(tx, [approval]);
    return { ok: true, driveId: claim.driveId, userId, pageIds: grants.map((p) => p.pageId), ...(back?.roleGone && { roleGone: true as const }) } as const;
  });
  await publishOrgAuditEvents(staged);
  return granted;
}
