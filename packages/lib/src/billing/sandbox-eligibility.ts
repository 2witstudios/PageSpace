/**
 * Shared compute eligibility and resource ceilings. Personal cloud plans and org
 * entitlements retain their tier. Billing-disabled installations derive capability
 * from the deployment, never from a synthetic personal subscription record.
 */

import { getDeploymentMode, type DeploymentMode } from '../deployment-mode';
import { deploymentCapabilityTier } from './deployment-capability';
import { resolveSessionPayer, type LookupDriveBillingFacts } from './sandbox-payer';
import { computeChargeFor, computeChargeTier } from './compute-charge';
import { orgEntitlementTier } from './spend-target';
import type { SubscriptionTier } from './subscription-tiers';

/**
 * Tiers whose plan covers ANY cloud machine: ephemeral sandboxes and every env. The Free
 * plan covers exactly one, the payer's Home env (§ {@link isSandboxAvailable}).
 */
export const SANDBOX_ELIGIBLE_TIERS: readonly SubscriptionTier[] = ['pro', 'business'];

/**
 * PURE tier-table check: does this tier's PLAN include cloud machines?
 *
 * This is the pricing/display question ("does Pro include the sandbox?"), not the
 * runtime gate. Gates must call {@link isSandboxAvailable} instead, which asks the
 * deployment-aware question. Exported for surfaces that genuinely describe the
 * cloud price list (marketing pricing table) rather than authorizing a request.
 */
export function isSandboxTierEligible(tier: SubscriptionTier): boolean {
  return SANDBOX_ELIGIBLE_TIERS.includes(tier);
}

/**
 * Pure deployment capability resolution, shared by admission and quota checks.
 * Tenant and on-prem have no personal Stripe billing. Their users store Free,
 * while configured compute (including local bridge binding) keeps Business limits.
 * Kill-switches, permissions, provider configuration and org policies remain required.
 */
export function resolveEffectiveSandboxTierForMode(
  tier: SubscriptionTier,
  mode: DeploymentMode,
): SubscriptionTier {
  return deploymentCapabilityTier(tier, mode);
}

/** {@link resolveEffectiveSandboxTierForMode} against the running deployment's mode. */
export function resolveEffectiveSandboxTier(tier: SubscriptionTier): SubscriptionTier {
  return resolveEffectiveSandboxTierForMode(tier, getDeploymentMode());
}

/**
 * Operator switch for the Free plan's Home compute, OFF by default for a staged rollout. Only
 * `FREE_HOME_COMPUTE_ENABLED=true`, on web AND realtime, turns it on. While it is off a Free
 * payer is refused everywhere, in the same words as before Home was included; paid plans and
 * billing-disabled installations are unaffected either way.
 *
 * Read from `process.env` directly because realtime's lean env cannot use `getValidatedEnv()`.
 */
export function isFreeHomeComputeEnabled(): boolean {
  return process.env.FREE_HOME_COMPUTE_ENABLED?.trim().toLowerCase() === 'true';
}

/**
 * The GATE: may a payer holding this stored tier have cloud machines here?
 *
 * Paid plans may use any machine. A Free payer may use one: their own Home env. `homeEnv`
 * says the run is in it, and a caller may only pass true off the env's row
 * (`services/drive-envs/home-env.ts`), never off a request. Omitted is false, so a call
 * site that has not been told about Home refuses Free as before. The operator switches it on
 * (§ {@link isFreeHomeComputeEnabled}).
 *
 * On billing-disabled installations capability follows the deployment, so the stored
 * personal tier is normalized away first (§ {@link resolveEffectiveSandboxTier}).
 */
export function isSandboxAvailable(tier: SubscriptionTier, { homeEnv = false }: { homeEnv?: boolean } = {}): boolean {
  return isSandboxTierEligible(resolveEffectiveSandboxTier(tier)) || (homeEnv && isFreeHomeComputeEnabled());
}

/** What a `tier_ineligible` refusal says once Free includes Home. */
export const SANDBOX_TIER_INELIGIBLE_MESSAGE =
  "This workspace is on the Free plan, which runs code only in its owner's Home environment. Running it here requires a Pro plan or above.";

/**
 * The words for a `tier_ineligible` refusal: Home is named only where Free includes it.
 * `withoutHome` is the surface's own wording for when it does not. Call it when refusing, never
 * at module load, so it follows the switch.
 */
export function sandboxTierIneligibleMessage(withoutHome: string): string {
  return isFreeHomeComputeEnabled() ? SANDBOX_TIER_INELIGIBLE_MESSAGE : withoutHome;
}

/** What a `no_credits` refusal says, everywhere it is said. */
export const SANDBOX_NO_CREDITS_MESSAGE =
  "There are no credits available to start this machine. Its files are kept. Add credits to run code again; in an organization's drive, an Owner or Admin can check its wallet.";

export interface ResolveSandboxPayerTierInput {
  /** The session's own drive; null for a user-scoped global-assistant session. */
  driveId: string | null;
  /** The session's own owner — the fallback payer, and the ONLY payer when `driveId` is null. */
  ownerId: string;
}

export interface ResolveSandboxPayerTierDeps {
  lookupDriveBillingFacts: LookupDriveBillingFacts;
  getUserSubscriptionTier: (userId: string) => Promise<SubscriptionTier>;
  /**
   * SEAT-9 / WAL-8: whether the paying org is LAPSED (it then confers no tier). Production passes
   * the org's status read (can-run-code's default deps); a caller that omits it reads every org as paid.
   */
  isOrgLapsed?: (orgId: string) => Promise<boolean>;
}

/**
 * Resolves the session's payer (§ `resolveSessionPayer`), then the tier its compute follows: an
 * org drive's session runs on the ORG's entitlement (SEAT-8, WAL-9) — whatever the lead's or the
 * member's own plan — and is billed to the org pool; a personal session on its payer's own tier.
 * An org payer never falls back to a person's tier.
 */
export async function resolveSandboxPayerTier(
  input: ResolveSandboxPayerTierInput,
  deps: ResolveSandboxPayerTierDeps,
): Promise<SubscriptionTier> {
  const payer = await resolveSessionPayer({
    driveId: input.driveId,
    ownerId: input.ownerId,
    lookupDriveBillingFacts: deps.lookupDriveBillingFacts,
  });
  // A drive session whose drive cannot be resolved has no payer, so no paid tier (WAL-9): the
  // run it would gate is refused anyway, and no person's plan stands in for the drive's.
  if (payer === null) return 'free';
  if (payer.kind === 'org') {
    const lapsed = deps.isOrgLapsed ? await deps.isOrgLapsed(payer.orgId) : false;
    return computeChargeTier(computeChargeFor(payer, input.ownerId), 'free', lapsed);
  }
  return deps.getUserSubscriptionTier(payer.userId);
}

/**
 * The tier a drive's compute follows, for the sites that already hold the drive row and the
 * paying person's stored tier (quota ceilings, env allowance, slot eligibility): the ORG's
 * entitlement for an org drive (WAL-9, SEAT-8) — never the lead's own plan — else `ownerTier`.
 * A LAPSED org confers no paid tier (SEAT-9, WAL-8): `orgLapsed` is REQUIRED (review #2761) — read it
 * with `isOrgLapsedForDrive` (organizations/status); it is ignored for a personal drive.
 * A driveless (global-assistant) session passes no drive and keeps its owner's tier.
 */
export function computeTierForDrive(
  drive: { orgId: string | null } | null | undefined,
  ownerTier: SubscriptionTier,
  orgLapsed: boolean,
): SubscriptionTier {
  return drive?.orgId ? orgEntitlementTier(orgLapsed) : ownerTier;
}
