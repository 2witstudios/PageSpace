/**
 * compute-charge — the PURE decisions behind charging compute (Spec WAL-9): sandbox runtime,
 * the terminal, browsers, environments and published apps.
 *
 * The payer seam (`sandbox-payer.ts`) answers WHO pays: the org for an org drive, else the
 * drive's owner. This module turns that into the charge a compute site holds and settles:
 *
 * - A personal payer charges that person's personal root wallet, exactly as before wallets.
 * - An org payer charges the ORG POOL (WAL-2: the org-owned root wallet) — never the drive
 *   wallet, never a seat (WAL-9: wallets do not change compute billing), and never a person.
 *   A hold and a usage row must still name a person (credit_holds.userId and
 *   credit_ledger.userId are NOT NULL), so an org charge carries `userId`: the person who ran
 *   it, or the drive lead for an accrual no person ran. That person is who the row is
 *   RECORDED under; the money moves on the org pool alone.
 *
 * INVARIANT: zero I/O. The shell is `compute-gate.ts`.
 */

import type { BillingPayer } from './sandbox-payer';
import type { CreditGateResult } from './credit-gate';
import { orgEntitlementTier } from './spend-target';
import { ORG_LAPSED_MESSAGE } from '../organizations/status-core';
import type { SubscriptionTier } from './subscription-tiers';
import type { SpendKind } from '@pagespace/db/schema/credits';
import { chargeMillicents } from './credit-core';

/**
 * What one compute charge debits. `userId` is always a real person: the payer themselves for a
 * personal charge; for an org charge, only who the hold and usage rows are recorded under.
 */
export type ComputeCharge =
  | { kind: 'user'; userId: string }
  /**
   * `accrual` marks an ENV or APP accrual (env/app storage, wakes, awake time), recorded under the
   * env's cost owner — its creator, else the drive lead ([D-OW-28]). Absent = compute the recorded
   * person ran. Both count toward the recorded person's per-consumer cap on the pool (WAL-2); the
   * mark only labels the row ('drive_compute' vs 'compute').
   */
  | { kind: 'org'; orgId: string; userId: string; accrual?: true };

/**
 * The charge for `payer`, recorded under `recordedUserId` when the payer is an org. A personal
 * payer is charged as themselves whoever ran the work (the drive owner pays for their drive).
 * There is no branch that turns an org payer into a person's charge.
 */
export function computeChargeFor(payer: BillingPayer, recordedUserId: string): ComputeCharge {
  return payer.kind === 'org'
    ? { kind: 'org', orgId: payer.orgId, userId: recordedUserId }
    : { kind: 'user', userId: payer.userId };
}

/**
 * The charge for an ENV or APP accrual — an environment's or published app's storage, a wake,
 * awake time — recorded under `costOwnerId`: the env's creator, or the drive lead for an env with
 * none ([D-OW-28]). For an org payer it is marked an accrual and counts toward that person's cap;
 * a personal payer is charged as themselves exactly as {@link computeChargeFor} would.
 */
export function driveAccrualChargeFor(payer: BillingPayer, costOwnerId: string): ComputeCharge {
  return payer.kind === 'org'
    ? { kind: 'org', orgId: payer.orgId, userId: costOwnerId, accrual: true }
    : { kind: 'user', userId: payer.userId };
}

/**
 * What a charge's hold and ledger rows are FOR (SPEND_KINDS): an env or app accrual on an org pool
 * is 'drive_compute', everything else 'compute'. On an org pool both count toward the recorded
 * person's per-consumer cap with their AI (WAL-2, [D-OW-28]); the kind labels which it was.
 */
export function computeSpendKind(charge: ComputeCharge): SpendKind {
  return charge.kind === 'org' && charge.accrual === true ? 'drive_compute' : 'compute';
}

/**
 * Whether two charges are the same PAYER: same org pool, or same person. `userId` on an org
 * charge is only who the rows are recorded under, so it never makes two org charges differ.
 * A long-lived meter compares its charge with the one the drive resolves to NOW to see that the
 * drive moved into or out of an org (or changed hands) since the window opened.
 */
export function sameCharge(a: ComputeCharge, b: ComputeCharge): boolean {
  if (a.kind === 'org') return b.kind === 'org' && a.orgId === b.orgId;
  return b.kind === 'user' && a.userId === b.userId;
}

/**
 * The tier a compute charge's entitlements and ceilings follow: the org's (SEAT-8: there is no
 * free org tier) for an org charge, the paying person's own otherwise. `personalTier` is the
 * tier read for `charge.userId`; it is ignored for an org charge, so a free-tier member running
 * compute in an org drive gets the org's machines and ceilings, not their own. A LAPSED org
 * confers no paid tier (SEAT-9, WAL-8: {@link orgEntitlementTier}). `orgLapsed` is REQUIRED (review
 * #2761): every caller states the org's status, so no site defaults a lapsed org to Business. It is
 * ignored for a personal charge.
 */
export function computeChargeTier(charge: ComputeCharge, personalTier: SubscriptionTier, orgLapsed: boolean): SubscriptionTier {
  return charge.kind === 'org' ? orgEntitlementTier(orgLapsed) : personalTier;
}

/**
 * Why an org pool refused a compute hold: missing, paused, unable to cover it, the org is LAPSED
 * (SEAT-9: its pool spends nothing until it reactivates), or the member who asked has used their
 * allowance of it (WAL-2: one per-consumer cap on AI and compute, fe9db1nm).
 */
export type OrgComputeRefusal = 'org_wallet_unavailable' | 'org_wallet_paused' | 'org_wallet_empty' | 'org_lapsed' | 'org_member_cap_reached';

/** What the person who asked sees for each org pool refusal. Nothing was started or charged. */
export const ORG_COMPUTE_REFUSAL_MESSAGES: Readonly<Record<OrgComputeRefusal, string>> = Object.freeze({
  org_wallet_unavailable:
    "This drive belongs to an organization that has no wallet to bill compute to, so nothing was started. An org Owner or Admin needs to set up the organization's billing.",
  org_wallet_paused:
    "This drive belongs to an organization whose wallet is paused, so compute here is stopped and nothing was started. An org Owner or Admin can resume it.",
  org_wallet_empty:
    "This drive belongs to an organization whose wallet can't cover this run, so nothing was started. An org Owner or Admin can add credits.",
  org_lapsed: ORG_LAPSED_MESSAGE,
  org_member_cap_reached:
    "You've used your allowance of this organization's credits for now, so nothing was started. A daily allowance renews at midnight UTC and a monthly one with the organization's next billing period; an org Owner or Admin can raise your allowance.",
});

const ORG_COMPUTE_REFUSALS: readonly string[] = Object.keys(ORG_COMPUTE_REFUSAL_MESSAGES);

export function isOrgComputeRefusal(reason: string): reason is OrgComputeRefusal {
  return ORG_COMPUTE_REFUSALS.includes(reason);
}

/** The refusal an org pool hold can answer: an org state, or the two per-person bounds. */
export type OrgComputeGateRefusal = OrgComputeRefusal | 'concurrency_limit' | 'daily_cap_exceeded';

/**
 * Names an org pool gate's refusal for the person who asked, or null when it allowed. The
 * in-flight and daily bounds stay their own reasons: waiting clears them, a top-up does not.
 */
export function orgComputeRefusalOf(answer: CreditGateResult): OrgComputeGateRefusal | null {
  if (answer.allowed) return null;
  if (answer.orgLapsed === true) return 'org_lapsed';
  if (answer.reason === 'too_many_in_flight') return 'concurrency_limit';
  if (answer.reason === 'daily_cap_exceeded') return 'daily_cap_exceeded';
  if (answer.refusal?.reason === 'source_unavailable') return 'org_wallet_unavailable';
  if (answer.refusal?.reason === 'source_paused') return 'org_wallet_paused';
  if (answer.refusal?.reason === 'source_cap_reached') return 'org_member_cap_reached';
  return 'org_wallet_empty';
}

/** Said when a run or terminal is refused only because too many are open at once: waiting clears it, credits do not. */
export const TOO_MANY_RUNS_MESSAGE = 'Too many concurrent runs. Wait for a run to finish and retry.';

/**
 * The reason a refused compute gate gives the person or agent who asked: the org's state, too many
 * runs at once, or credits that cannot cover it. The one place a refusal is read, so a command, a
 * git tool, a browser and a terminal never name different reasons for the same answer.
 */
export function computeRefusalOf(gate: { reason?: string; orgRefusal?: string }): OrgComputeRefusal | 'concurrency_limit' | 'credit_exhausted' {
  if (gate.orgRefusal !== undefined && isOrgComputeRefusal(gate.orgRefusal)) return gate.orgRefusal;
  if (gate.orgRefusal === 'concurrency_limit' || gate.reason === 'too_many_in_flight') return 'concurrency_limit';
  return 'credit_exhausted';
}

/** What to say for {@link computeRefusalOf}; undefined for credits, which each caller words for what was refused. */
export function computeRefusalMessage(gate: { reason?: string; orgRefusal?: string }): string | undefined {
  const refusal = computeRefusalOf(gate);
  if (refusal === 'credit_exhausted') return undefined;
  return refusal === 'concurrency_limit' ? TOO_MANY_RUNS_MESSAGE : ORG_COMPUTE_REFUSAL_MESSAGES[refusal];
}

/**
 * What a BACKGROUND accrual on an org pool — machine storage, settled by the reconcile cron after
 * the fact, with no person waiting to be refused — does with the pool it lands on (WAL-9). The
 * pool is never spent past zero by design:
 *
 * - a PAUSED pool spends nothing, so the accrual is forgiven (the window closes uncharged), as a
 *   LAPSED org's is (D-OW-32, decided before this is asked);
 * - a pool with nothing spendable is charged nothing: the accrual is forgiven, never debt;
 * - otherwise the pool is HELD for what the accrual costs, or for what it can still cover when that
 *   is less — and the charge settled on that hold never exceeds it. What the pool could not cover
 *   is forgiven.
 *
 * `spendableCents` is the pool's balance net of its debt and of every live hold against it and its
 * children, read under its row lock (credit-gate `reserveOrgPoolAccrual`). Whole cents are held;
 * `chargeMillicents` is what the settle may charge, at most the hold.
 */
export type OrgAccrualDecision =
  | { kind: 'forgive'; reason: 'org_wallet_paused' | 'org_wallet_empty' | 'nothing_to_charge' }
  | { kind: 'hold'; holdCents: number; chargeMillicents: number };

export function orgAccrualDecision(input: {
  poolStatus: 'active' | 'paused';
  spendableCents: number;
  chargeMillicents: number;
}): OrgAccrualDecision {
  if (input.poolStatus === 'paused') return { kind: 'forgive', reason: 'org_wallet_paused' };
  if (input.chargeMillicents <= 0) return { kind: 'forgive', reason: 'nothing_to_charge' };
  const spendable = Math.max(0, Math.floor(input.spendableCents));
  if (spendable === 0) return { kind: 'forgive', reason: 'org_wallet_empty' };
  const charge = Math.min(input.chargeMillicents, spendable * 1000);
  return { kind: 'hold', holdCents: Math.ceil(charge / 1000), chargeMillicents: charge };
}

/**
 * The provider cost whose marked-up charge (credit-core `chargeMillicents`) fits `capMillicents`:
 * the cost itself when it fits, else the cost scaled down until its charge is at most the cap (and
 * within a millicent of it). How an accrual the pool can only partly cover is priced at what it
 * covers — the settle charges from the cost, so the cap must hold on the cost.
 */
export function capAccrualCostDollars(input: { costDollars: number; markupBps: number; capMillicents: number }): number {
  const full = chargeMillicents(input.costDollars, input.markupBps);
  if (full <= input.capMillicents) return input.costDollars;
  if (input.capMillicents <= 0) return 0;
  let scaled = input.costDollars * (input.capMillicents / full);
  // Rounding in chargeMillicents can land one millicent over; shave until it does not.
  while (chargeMillicents(scaled, input.markupBps) > input.capMillicents) scaled *= 1 - 1e-6;
  return scaled;
}
