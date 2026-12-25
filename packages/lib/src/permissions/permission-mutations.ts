/**
 * Zero-Trust Permission Mutations
 *
 * Security checks happen at the last possible moment before the side effect (DB write).
 * EnforcedAuthContext cannot be spoofed - private constructor, frozen object.
 * grantedBy is derived from ctx.userId, never accepted as parameter.
 */

import { checkActorResourceAuthentication } from './actor-authentication';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { and, eq, isNotNull } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages, drives } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { createId } from '@paralleldrive/cuid2';
import { EnforcedAuthContext } from './enforced-context';
import { GrantInputSchema, RevokeInputSchema, type PermissionFlags } from './schemas';
import { logPermissionActivity, getActorInfo } from '../monitoring/activity-logger';
import { isHomeDrive, homeDriveActionError } from '../services/drive-guards';
import { kickForPagePermissionRevocation } from './revocation-kick';
import { loadEffectiveDriveMembership } from './org-drive-membership';
import { decideOrgDriveAdmission } from './guest-admission';
import { requestGuestApproval } from './guest-holds';
import { dropEndedGrant, grantHasEnded, grantRuns } from './page-grant-end';
import { GUESTS_HELD_MESSAGE, GUESTS_OFF_MESSAGE, pageGrantWidensAccess } from '../organizations/sharing-decisions';
import { ORG_LAPSED_MESSAGE } from '../organizations/status-core';
import { checkDriveMayLoosen } from './org-lapse-guard';
import { transactionWithOrgAudit } from '../audit/org-audit';
import { loggers } from '../logging/logger-config';
import type { AccessActor } from './access-actor';

// ============================================================================
// Error Types
// ============================================================================

export type PermissionMutationError =
  | { code: 'VALIDATION_FAILED'; issues: z.ZodIssue[] }
  | { code: 'INVALID_PERMISSION_COMBINATION'; message: string }
  | { code: 'PAGE_NOT_ACCESSIBLE'; pageId: string }
  | { code: 'USER_NOT_FOUND'; userId: string }
  | { code: 'INSUFFICIENT_PERMISSION'; required: 'share' | 'admin' }
  | { code: 'SELF_PERMISSION_DENIED'; reason: string }
  | { code: 'HOME_DRIVE'; message: string }
  // POL-2: the org's guests policy is OFF and the grant would admit an outsider. Nothing is written.
  | { code: 'GUEST_POLICY_OFF'; message: string }
  // POL-2: the policy is APPROVE; the grant waits for an Owner or Admin (holdId) and nothing is written yet.
  | { code: 'GUEST_APPROVAL_PENDING'; holdId: string; message: string }
  // [D-OW-33] the drive's org is lapsed and the grant would give someone more. Nothing is written.
  | { code: 'ORG_LAPSED'; message: string };

// ============================================================================
// Result Types
// ============================================================================

/** `isUpdate`: the person still had a grant, which this one changed. */
export type GrantResult =
  | { ok: true; data: { permissionId: string; isUpdate: boolean } }
  | { ok: false; error: PermissionMutationError };

export type RevokeResult =
  | { ok: true; data: { revoked: true; permissionId: string } }
  | { ok: true; data: { revoked: false; reason: 'not_found' } }
  | { ok: false; error: PermissionMutationError };

// ============================================================================
// Business Rule Validators (Pure Functions)
// ============================================================================

function validatePermissionCombination(
  permissions: PermissionFlags
): PermissionMutationError | null {
  if (
    !permissions.canView &&
    (permissions.canEdit || permissions.canShare || permissions.canDelete)
  ) {
    return {
      code: 'INVALID_PERMISSION_COMBINATION',
      message: 'Cannot grant edit/share/delete without view permission',
    };
  }
  return null;
}

function validateNotSelfGrant(
  actorId: string,
  targetUserId: string
): PermissionMutationError | null {
  if (actorId === targetUserId) {
    return {
      code: 'SELF_PERMISSION_DENIED',
      reason: 'Cannot modify your own permissions',
    };
  }
  return null;
}

// ============================================================================
// Helper: getPageIfCanShare
// ============================================================================

interface PageForSharing {
  pageId: string;
  driveId: string;
  driveKind: string | null;
}

/**
 * Combined existence + authorization check.
 * Returns PAGE_NOT_ACCESSIBLE for both missing page and unauthorized user.
 * This prevents information leakage about page existence.
 */
async function getPageIfCanShare(
  actor: AccessActor,
  pageId: string
): Promise<{ ok: true; page: PageForSharing } | { ok: false; error: PermissionMutationError }> {
  // SEC-2/3: a credential the page's org refuses cannot share it, exactly as if it could not see it.
  if (!(await checkActorResourceAuthentication(actor, pageId)).allowed) {
    return { ok: false, error: { code: 'PAGE_NOT_ACCESSIBLE', pageId } };
  }
  const { userId } = actor;
  // Get page with drive info
  const pageWithDrive = await db
    .select({
      id: pages.id,
      driveId: pages.driveId,
      driveOwnerId: drives.ownerId,
      driveKind: drives.kind,
      driveOrgId: drives.orgId,
      driveOrgVisibility: drives.orgVisibility,
      createdBy: pages.createdBy,
    })
    .from(pages)
    .leftJoin(drives, eq(pages.driveId, drives.id))
    .where(eq(pages.id, pageId))
    .limit(1);

  if (pageWithDrive.length === 0 || !pageWithDrive[0].driveId) {
    // Page doesn't exist - same error as unauthorized
    return {
      ok: false,
      error: { code: 'PAGE_NOT_ACCESSIBLE', pageId },
    };
  }

  const page = pageWithDrive[0];

  // Check if user is drive owner (can share)
  if (page.driveOwnerId === userId) {
    return {
      ok: true,
      page: { pageId: page.id, driveId: page.driveId, driveKind: page.driveKind },
    };
  }

  // The shared org-aware membership decides both the creator and the admin branch.
  const membership = await loadEffectiveDriveMembership(userId, {
    id: page.driveId,
    orgId: page.driveOrgId,
    orgVisibility: page.driveOrgVisibility,
  });

  // Check if user is the page creator AND still has active drive membership
  if (page.createdBy === userId && membership !== null) {
    return {
      ok: true,
      page: { pageId: page.id, driveId: page.driveId, driveKind: page.driveKind },
    };
  }

  // Check if user is drive admin (can share)
  if (membership?.role === 'ADMIN') {
    return {
      ok: true,
      page: { pageId: page.id, driveId: page.driveId, driveKind: page.driveKind },
    };
  }

  // Check if user has explicit share permission on the page, from a grant that still runs
  const sharePermission = await db
    .select({ canShare: pagePermissions.canShare })
    .from(pagePermissions)
    .where(
      and(
        eq(pagePermissions.pageId, pageId),
        eq(pagePermissions.userId, userId),
        grantRuns()
      )
    )
    .limit(1);

  if (sharePermission.length > 0 && sharePermission[0].canShare) {
    return {
      ok: true,
      page: { pageId: page.id, driveId: page.driveId, driveKind: page.driveKind },
    };
  }

  // User cannot share - same error as page not found
  return {
    ok: false,
    error: { code: 'PAGE_NOT_ACCESSIBLE', pageId },
  };
}

// ============================================================================
// Helper: Check Target User Exists
// ============================================================================

async function checkUserExists(userId: string): Promise<boolean> {
  const user = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user.length > 0;
}

// ============================================================================
// Main Functions
// ============================================================================

/**
 * Grant or update permissions for a user on a page.
 *
 * Zero-trust:
 * - ctx.userId is used as grantedBy (cannot be spoofed)
 * - Authorization check happens at point of mutation
 * - Returns Result type (authorization failures are expected, not exceptional)
 *
 * A grant that has ended counts as none, for the org's rules too: the new one is a first grant, without an end date.
 * One that still runs keeps its end date.
 */
export async function grantPagePermission(
  ctx: EnforcedAuthContext,
  input: unknown
): Promise<GrantResult> {
  // 1. Parse (Zod validation)
  const parseResult = GrantInputSchema.safeParse(input);
  if (!parseResult.success) {
    return {
      ok: false,
      error: { code: 'VALIDATION_FAILED', issues: parseResult.error.issues },
    };
  }

  const { pageId, targetUserId, permissions } = parseResult.data;

  // 2. Business rules - permission combination
  const combinationError = validatePermissionCombination(permissions);
  if (combinationError) {
    return { ok: false, error: combinationError };
  }

  // 3. Business rules - self-grant prevention
  const selfGrantError = validateNotSelfGrant(ctx.userId, targetUserId);
  if (selfGrantError) {
    return { ok: false, error: selfGrantError };
  }

  // 4. Authorization - can user share this page?
  const pageResult = await getPageIfCanShare(ctx.actor, pageId);
  if (!pageResult.ok) {
    return { ok: false, error: pageResult.error };
  }

  const { page } = pageResult;

  // 4.5. Home drive guard — Home is an exfiltration boundary: no direct
  // permission grants, mirroring the invite/share-link/publish blocks.
  if (isHomeDrive({ kind: page.driveKind })) {
    return {
      ok: false,
      error: {
        code: 'HOME_DRIVE',
        message: homeDriveActionError({ kind: page.driveKind }, 'share')!,
      },
    };
  }

  // 5. Target user existence check
  const userExists = await checkUserExists(targetUserId);
  if (!userExists) {
    return {
      ok: false,
      error: { code: 'USER_NOT_FOUND', userId: targetUserId },
    };
  }

  // 6. Transaction - upsert permission (insert-first to prevent race conditions)
  const outcome = await transactionWithOrgAudit(async (tx, audit) => {
    // POL-2, at the moment the grant would be written: a grant that gives an outsider more than they hold admits
    // them to the org drive's content, so the org's guests policy decides it. Off writes nothing; approve queues
    // exactly this grant for an Owner or Admin and writes nothing. Narrowing a grant is never asked.
    const [previous] = await tx
      .select({
        canView: pagePermissions.canView,
        canEdit: pagePermissions.canEdit,
        canShare: pagePermissions.canShare,
        canDelete: pagePermissions.canDelete,
        grantedBy: pagePermissions.grantedBy,
        note: pagePermissions.note,
        expiresAt: pagePermissions.expiresAt,
      })
      .from(pagePermissions)
      .where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, targetUserId)))
      .limit(1);
    const ended = previous !== undefined && grantHasEnded(previous.expiresAt);
    if (pageGrantWidensAccess(ended ? null : previous ?? null, permissions)) {
      const admission = await decideOrgDriveAdmission({ driveId: page.driveId, userId: targetUserId }, tx);
      if (admission.decision === 'refuse' && admission.refusal === 'org_lapsed') return { kind: 'lapsed' } as const;
      if (admission.decision === 'refuse') return { kind: 'refused' } as const;
      if (admission.decision === 'hold' && admission.orgId) {
        const item = await requestGuestApproval({
          orgId: admission.orgId,
          driveId: page.driveId,
          userId: targetUserId,
          origin: 'page_grant',
          request: { permissions: [{ pageId, ...permissions }], invitedBy: ctx.userId },
          requestedBy: ctx.userId,
        }, tx);
        // AUD-1: the queued grant and its event commit together.
        await audit({
          orgId: admission.orgId,
          eventType: 'org.guest.requested',
          actorId: ctx.userId,
          resourceType: 'drive',
          resourceId: page.driveId,
          driveId: page.driveId,
          details: { holdId: item.holdId, origin: 'page_grant', target: 'user' },
        });
        return { kind: 'held', orgId: admission.orgId, holdId: item.holdId } as const;
      }
      // [D-OW-33] a wider grant loosens access, for an org member too: refused while the drive's org is lapsed.
      if (await checkDriveMayLoosen(tx, page.driveId, true)) return { kind: 'lapsed' } as const;
    }

    if (ended) await dropEndedGrant(tx, pageId, targetUserId);

    const newId = createId();

    // Attempt insert first - onConflictDoNothing handles race conditions
    const inserted = await tx
      .insert(pagePermissions)
      .values({
        id: newId,
        pageId,
        userId: targetUserId,
        canView: permissions.canView,
        canEdit: permissions.canEdit,
        canShare: permissions.canShare,
        canDelete: permissions.canDelete,
        grantedBy: ctx.userId,
        grantedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [pagePermissions.pageId, pagePermissions.userId],
      })
      .returning({ id: pagePermissions.id, expiresAt: pagePermissions.expiresAt });

    if (inserted.length > 0) {
      // Insert succeeded - new permission created
      return { kind: 'granted', permissionId: inserted[0].id, isUpdate: false, previous, expiresAt: inserted[0].expiresAt } as const;
    }

    // Conflict occurred - update existing permission
    const [updated] = await tx
      .update(pagePermissions)
      .set({
        canView: permissions.canView,
        canEdit: permissions.canEdit,
        canShare: permissions.canShare,
        canDelete: permissions.canDelete,
        grantedBy: ctx.userId,
        grantedAt: new Date(),
      })
      .where(
        and(
          eq(pagePermissions.pageId, pageId),
          eq(pagePermissions.userId, targetUserId)
        )
      )
      .returning({ id: pagePermissions.id, expiresAt: pagePermissions.expiresAt });

    return { kind: 'granted', permissionId: updated.id, isUpdate: true, previous, expiresAt: updated.expiresAt } as const;
  });

  if (outcome.kind === 'refused') return { ok: false, error: { code: 'GUEST_POLICY_OFF', message: GUESTS_OFF_MESSAGE } };
  if (outcome.kind === 'lapsed') return { ok: false, error: { code: 'ORG_LAPSED', message: ORG_LAPSED_MESSAGE } };
  if (outcome.kind === 'held') {
    return { ok: false, error: { code: 'GUEST_APPROVAL_PENDING', holdId: outcome.holdId, message: GUESTS_HELD_MESSAGE } };
  }
  const result = { permissionId: outcome.permissionId, isUpdate: outcome.isUpdate };
  const { previous, expiresAt } = outcome;

  // 7. Audit log (fire-and-forget). A row that was there is recorded with its end date, ended or not, so that an undo
  // puts it back as it was.
  getActorInfo(ctx.userId).then((actorInfo) => {
    logPermissionActivity(
      ctx.userId,
      result.isUpdate || previous ? 'permission_update' : 'permission_grant',
      {
        pageId,
        driveId: page.driveId,
        targetUserId,
        permissions: previous ? { ...permissions, expiresAt } : permissions,
      },
      {
        actorEmail: actorInfo.actorEmail,
        actorDisplayName: actorInfo.actorDisplayName,
        ...(previous && { previousValues: previous }),
      }
    );
  });

  return { ok: true, data: result };
}

/**
 * Revoke permissions for a user on a page.
 *
 * Zero-trust:
 * - ctx.userId is verified for share rights
 * - Authorization check happens at point of mutation
 * - Idempotent: "permission no longer exists" is success
 */
export async function revokePagePermission(
  ctx: EnforcedAuthContext,
  input: unknown
): Promise<RevokeResult> {
  // 1. Parse (Zod validation)
  const parseResult = RevokeInputSchema.safeParse(input);
  if (!parseResult.success) {
    return {
      ok: false,
      error: { code: 'VALIDATION_FAILED', issues: parseResult.error.issues },
    };
  }

  const { pageId, targetUserId } = parseResult.data;

  // 2. Business rules - self-revoke prevention
  const selfRevokeError = validateNotSelfGrant(ctx.userId, targetUserId);
  if (selfRevokeError) {
    return { ok: false, error: selfRevokeError };
  }

  // 3. Authorization - can user share (and thus revoke) this page?
  const pageResult = await getPageIfCanShare(ctx.actor, pageId);
  if (!pageResult.ok) {
    return { ok: false, error: pageResult.error };
  }

  const { page } = pageResult;

  // 4. Find existing permission
  const existing = await db
    .select({
      id: pagePermissions.id,
      canView: pagePermissions.canView,
      canEdit: pagePermissions.canEdit,
      canShare: pagePermissions.canShare,
      canDelete: pagePermissions.canDelete,
      grantedBy: pagePermissions.grantedBy,
      expiresAt: pagePermissions.expiresAt,
    })
    .from(pagePermissions)
    .where(
      and(
        eq(pagePermissions.pageId, pageId),
        eq(pagePermissions.userId, targetUserId)
      )
    )
    .limit(1);

  if (existing.length === 0) {
    // Idempotent success - permission doesn't exist
    return { ok: true, data: { revoked: false, reason: 'not_found' } };
  }

  const previousPermission = existing[0];

  // 5. Delete permission
  await db
    .delete(pagePermissions)
    .where(eq(pagePermissions.id, previousPermission.id));

  // 5.5. Revocation→kick hook (#2158): evict the target's sockets from the
  // page rooms here — at the mutation, not in each calling route — so no
  // revocation path can forget it. Awaited (not fire-and-forget): the prior
  // per-route callers awaited their kicks before responding, and firing this
  // without awaiting would let the HTTP response return, and a subsequent
  // broadcast go out, before the kick request even starts — reopening the
  // stale-delivery window this centralization is meant to close. Safe to
  // await unconditionally: kickForPagePermissionRevocation is best-effort
  // internally (room membership is a delivery optimization; the per-event
  // recheck stays authoritative) and never throws, so this cannot fail the
  // mutation — it only waits for the kick attempt to finish.
  await kickForPagePermissionRevocation({
    userId: targetUserId,
    pageId,
    reason: 'permission_revoked',
  });

  // 6. Audit log with previousValues (fire-and-forget)
  getActorInfo(ctx.userId).then((actorInfo) => {
    logPermissionActivity(
      ctx.userId,
      'permission_revoke',
      {
        pageId,
        driveId: page.driveId,
        targetUserId,
      },
      {
        actorEmail: actorInfo.actorEmail,
        actorDisplayName: actorInfo.actorDisplayName,
        previousValues: {
          canView: previousPermission.canView,
          canEdit: previousPermission.canEdit,
          canShare: previousPermission.canShare,
          canDelete: previousPermission.canDelete,
          grantedBy: previousPermission.grantedBy,
          expiresAt: previousPermission.expiresAt,
        },
      }
    );
  });

  return { ok: true, data: { revoked: true, permissionId: previousPermission.id } };
}
