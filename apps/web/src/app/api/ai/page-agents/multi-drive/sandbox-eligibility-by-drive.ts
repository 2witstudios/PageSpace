import { computeTierForDrive, isSandboxAvailable } from '@pagespace/lib/billing/sandbox-eligibility';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { checkDriveEnvAllowance } from '@pagespace/lib/services/sandbox/quota';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { isDriveLead, type DriveRelationship } from '@pagespace/lib/permissions/drive-relationship';
import { applyOpenDriveFloor } from '@pagespace/lib/permissions/open-drive-floor';
import type { OpenRoleFloor } from '@pagespace/lib/organizations/policies-core';

/**
 * Per-drive sandbox availability for THE REQUESTER: the payer's tier (the
 * drive's OWNER — not the requester's own plan) AND the requester's ability
 * to actually use it — drive edit access plus the code-execution kill switch
 * (review #2326: payer tier alone advertised shell affordances to
 * viewer-role members, and while the kill switch is off, that every
 * enforcement point then 403s). Pure so the batching/dedup logic is
 * unit-testable without a database: `multi-drive/route.ts` supplies the DB
 * reads (accessible drives, the distinct set of their owners' rows, the
 * requester's edit-capable memberships) already done.
 *
 * WAL-9: an ORG drive's payer is the org, not its owner: it is advertised on the org's tier
 * (the same `computeTierForDrive` every enforcement point resolves), never on the lead's own
 * plan. Whether the org pool can pay is decided by the hold at run time, not advertised here.
 *
 * A Free owner's HOME drive is `'home'`: its Home env runs code, and an ephemeral sandbox or
 * another env there does not.
 */
export function computeSandboxEligibilityByDrive(
  driveOwners: readonly { id: string; ownerId: string; orgId: string | null; kind: string }[],
  ownerRows: readonly { id: string; subscriptionTier: string | null }[],
  actor: {
    userId: string;
    /** Drives where the requester holds an edit-capable membership (ADMIN/MEMBER role). Ownership is checked separately from `driveOwners`. */
    editableDriveIds: ReadonlySet<string>;
    codeExecutionEnabled: boolean;
  },
  /** SEAT-9 / WAL-8: the orgs of these drives that are lapsed — their drives offer no sandbox (review #2761). */
  lapsedOrgIds: ReadonlySet<string>,
): Map<string, boolean | 'home'> {
  const tierByOwnerId = new Map(ownerRows.map((row) => [row.id, toPersonalSubscriptionTier(row.subscriptionTier)]));
  return new Map(
    driveOwners.map((drive) => {
      const mayRun = actor.codeExecutionEnabled && (isDriveLead(actor.userId, drive) || actor.editableDriveIds.has(drive.id));
      if (!mayRun) return [drive.id, false];
      const tier = computeTierForDrive(drive, tierByOwnerId.get(drive.ownerId) ?? 'free', drive.orgId !== null && lapsedOrgIds.has(drive.orgId));
      return [drive.id, isSandboxAvailable(tier) || (isSandboxAvailable(tier, { homeEnv: isHomeDrive(drive) }) && 'home')];
    }),
  );
}

/**
 * The drives whose PAYER's plan allows no created environment, cloud or a connected computer: the
 * answer `createDriveEnv` would refuse `tier_ineligible` with, asked of the same
 * `checkDriveEnvAllowance`. Only the plan is asked, so nothing is counted: a payer at their ceiling
 * is told so on creating, not shown an upgrade. A lapsed org is left out for the same reason: its
 * remedy is billing, which the create says.
 */
export async function findDrivesWithoutEnvironmentPlan(
  driveOwners: readonly { id: string; ownerId: string; orgId: string | null }[],
  ownerRows: readonly { id: string; subscriptionTier: string | null }[],
  lapsedOrgIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const tierByOwnerId = new Map(ownerRows.map((row) => [row.id, toPersonalSubscriptionTier(row.subscriptionTier)]));
  const refused = await Promise.all(
    driveOwners.map(async (drive) => {
      if (drive.orgId !== null && lapsedOrgIds.has(drive.orgId)) return null;
      const allowance = await checkDriveEnvAllowance({
        payerId: drive.ownerId,
        tier: computeTierForDrive(drive, tierByOwnerId.get(drive.ownerId) ?? 'free', false),
        countEnvsOwnedBy: async () => 0,
      });
      return !allowance.allowed && allowance.reason === 'tier_ineligible' ? drive.id : null;
    }),
  );
  return new Set(refused.filter((id): id is string => id !== null));
}

/**
 * Which of the requester's memberships carry DRIVE-WIDE edit — the same
 * answer `getUserDrivePermissions` gives, computed from batched rows so the
 * multi-drive listing needs two queries, not one per drive (codex round 13):
 * ADMINs always edit; a plain MEMBER edits; a MEMBER with a custom role
 * edits only when that role's driveWidePermissions grant canEdit explicitly
 * (an unresolvable role fails closed). Keyed strictly by (roleId, driveId)
 * so a role can never apply outside its own drive. POL-6: an implicit Open-drive
 * member's org floor (`openDriveFloor`) lifts that answer to edit under an edit floor.
 */
export function resolveEditableDriveIds(
  membershipRows: readonly { driveId: string; role: string; customRoleId: string | null; openDriveFloor: OpenRoleFloor | null }[],
  customRoleRows: readonly { id: string; driveId: string; driveWidePermissions: { canEdit?: boolean } | null }[],
): Set<string> {
  const driveWideEditByRole = new Map(
    customRoleRows.map((row) => [`${row.id}:${row.driveId}`, row.driveWidePermissions?.canEdit === true]),
  );
  return new Set(
    membershipRows
      .filter((row) => {
        if (row.role === 'ADMIN') return true;
        if (row.role !== 'MEMBER') return false;
        const canEdit = !row.customRoleId || driveWideEditByRole.get(`${row.customRoleId}:${row.driveId}`) === true;
        return applyOpenDriveFloor({ canView: true, canEdit, canShare: false, canDelete: false }, row.openDriveFloor, { isPrivate: false })?.canEdit === true;
      })
      .map((row) => row.driveId),
  );
}

/**
 * The requester's effective memberships (loadDriveRelationships: accepted rows only, org
 * Owner/Admin power as ADMIN, an implicit Open member with the drive's default role, stale org
 * rows counting for nothing) as the rows resolveEditableDriveIds reads. The lead has no row: its
 * edit access is the ownership check in computeSandboxEligibilityByDrive.
 */
export function membershipRowsOf(
  relationships: ReadonlyMap<string, DriveRelationship>,
): { driveId: string; role: string; customRoleId: string | null; openDriveFloor: OpenRoleFloor | null }[] {
  return [...relationships].flatMap(([driveId, { membership }]) =>
    membership ? [{ driveId, role: membership.role, customRoleId: membership.customRoleId, openDriveFloor: membership.openDriveFloor }] : [],
  );
}
