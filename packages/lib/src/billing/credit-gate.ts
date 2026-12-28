/**
 * credit-gate — the fast, pre-request prepaid check. Reads the denormalized
 * personal root wallet (the former credit_balances row) and asks the pure evaluateGate
 * whether the user may spend.
 * Never calls Stripe; the hot path stays a single indexed read.
 *
 * A missing balance row is lazy-initialized from the tier's allowance (this is how a
 * brand-new free user gets their ONE-TIME starter grant without a Stripe
 * subscription — the `free-init-<userId>` ledger key makes it happen exactly once)
 * and then re-evaluated.
 *
 * The gate never rolls a period (ew9v06jeb, D-OW-12): invoice.paid renews a subscribed
 * account, and the hourly period sweep (wallet-funding-shell rollDuePersonalRoots) renews a
 * comped paid account no invoice will ever reach. One writer per reset, so a period can
 * never be reset twice. Free's allowance is a single starter grant and never refills.
 *
 * An agent's starter grant is 0 (ADR 0008 Decision 9, via starterGrantCents in both
 * lazy branches), and an unclaimed agent's out_of_credits is refined to requires_funding.
 *
 * Owner pays (ADR 0008 Decision 8): "own credits" are the PAYER's personal root —
 * resolveOwnCreditsPayer names it once per billed call, the caller's own or, for a
 * claimed agent, its owner's at the owner's tier. The hold, in-flight count and daily
 * cap stay the caller's (the consumer); settle and release follow the hold's wallet.
 */

import type { OrgPoolRefusal } from './machine-funding';
import { db } from '@pagespace/db/db';
import { creditHolds, creditLedger, type SpendKind } from '@pagespace/db/schema/credits';
import { wallets, personalRootWalletOf, PERSONAL_ROOT_WALLET_ARBITER } from '@pagespace/db/schema/wallets';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { and, eq, gt, gte, inArray, or, sql } from '@pagespace/db/operators';
import { isOrgActive } from '../organizations/status';
import { orgLegStatus } from '../organizations/status-core';
import { isBillingEnabled } from '../deployment-mode';
import type { SpendFallback } from './spend-fallback';
import { isGuestOnDriveWallet, loadConsumerCapFacts, loadGuestStandingModules } from './consumer-caps';
import { loggers } from '../logging/logger-config';
import {
  evaluateGate,
  evaluateDailyCap,
  reservationCents,
  holdExpiresAt,
  refineGateReason,
  type GateResult,
} from './credit-core';
import {
  RESERVE_FLOOR_CENTS,
  isOneTimeAllowanceTier,
  CREDIT_HOLD_ESTIMATE_CENTS,
  CREDIT_HOLD_TTL_SECONDS,
  MAX_FREE_INFLIGHT,
  dailyExposureCapForTier,
  starterGrantCents,
} from './credit-pricing';
import { readGateAccount, type GateAccount } from './gate-account';
import { GateAccountNotFoundError } from './gate-account-not-found';
import { billingOffAgentGate } from './billing-off-agent-gate';
import { resolveOwnCreditsPayer, type OwnCreditsPayer } from './agent-billing-owner';
import { readSpendableCents } from './credit-balance';
import { exactCentsFromDollars } from './money-model';
import { ensurePersonalRootWalletId } from './personal-wallet';
import { addOneMonth } from './wallet-funding';
import {
  ORG_ENTITLEMENT_TIER,
  PERSONAL_ROOT_NOT_YET_CREATED,
  personalRootDecision,
  rootAvailableCents,
  walletSpendableCents,
  type CallSpendDecision,
  type SpendTarget,
  type WalletBalanceFacts,
} from './spend-target';
import { driveWalletOpenTo, evaluateCaps, seatCapCheck, walletChainStatus, type RefusalReason, type SkipReason, type SpendSourceKind } from './wallet-core';
import { loadSeatCapFacts } from './seat-allowance';
import { holdsInScope, isComputeSpendKind, ledgerRowsInScope, personBoundScopeFor, type PersonBoundScope } from './person-bound-scope';
import { readOrgSpendPolicy } from '../organizations/policy-reader';
import { orgAccrualDecision } from './compute-charge';
import type { SubscriptionTier } from '../services/subscription-utils';

// The partial unique index credit_ledger_stripe_ref_unique is defined WHERE
// stripeRef IS NOT NULL; Postgres only infers it as the ON CONFLICT arbiter when
// we restate that predicate (mirrors the same constant in credit-funding.ts).
const STRIPE_REF_ARBITER = {
  target: creditLedger.stripeRef,
  where: sql`${creditLedger.stripeRef} IS NOT NULL`,
} as const;

// One calendar month after a date, clamped to the target month's last day (wallet-funding).
export { addOneMonth };

/**
 * Midnight UTC of the day containing `from`. Defines the window for the per-user/day
 * exposure cap; UTC (not local) so the cap resets at a fixed instant regardless of where
 * a user is. Exported for direct testing.
 */
export function startOfUtcDay(from: Date): Date {
  return new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
}

interface BalanceRow {
  /** The personal root wallet's id (WAL-5): every ledger and hold row written here names it. */
  id: string;
  monthlyRemainingCents: number;
  topupRemainingCents: number;
  debtCents: number;
  monthlyPeriodEnd: Date | null;
}

// Subscription statuses whose renewal invoice may still arrive (credit-pricing).
export { RENEWAL_CAPABLE_STATUSES } from './credit-pricing';

/**
 * The ledger row for a tier's first-ever allowance grant. The stripeRef is
 * USER-scoped (no timestamp) on purpose: the partial unique index on stripeRef makes
 * it the exactly-once key shared by the lazy-init path and the bare-row starter-grant
 * path, so whichever lands first wins and the other is a no-op.
 */
function starterGrantLedgerRow(userId: string, walletId: string, monthly: number) {
  return {
    userId,
    walletId,
    entryType: 'monthly_grant',
    bucket: 'monthly',
    amountCents: monthly,
    stripeRef: `free-init-${userId}`,
    consumeStatus: 'applied',
  } as const;
}

export interface GateOptions {
  /**
   * Override the per-call reservation (in whole cents) for this gate check. The
   * chat path omits it and uses the CREDIT_HOLD_ESTIMATE_CENTS default; voice
   * routes pass a per-call estimate so a sub-cent STT/TTS call doesn't reserve the
   * full chat estimate. Only bounds the in-flight hold — the real cost still settles
   * exactly via consumeCredits.
   */
  estCostCents?: number;
  /**
   * Cap on this user's concurrent in-flight calls, applied to ALL tiers (combined
   * with the free-tier cap via min). Voice routes pass VOICE_MAX_INFLIGHT to bound
   * concurrent paid voice spend, which the per-call hold alone can't (the real cost
   * only lands at settle). Omitted by chat, which leaves paid tiers uncapped.
   */
  maxInFlight?: number;
  /**
   * Skip the per-user/day exposure cap for this call. Set by internal/system callers
   * (e.g. the scheduled pulse cron) whose spend shouldn't be bounded by a per-user daily
   * ceiling meant for interactive runaway protection. User-driven routes omit it.
   */
  skipDailyCap?: boolean;
  /**
   * Per-user/day charged-spend ceiling (whole cents) applied IN ADDITION to the tier
   * cap — the effective cap is the smaller of the two — and, unlike the tier cap,
   * it binds even on deployments where DAILY_USER_EXPOSURE_CAP_CENTS is unset
   * (0 = disabled) AND on billing-disabled deployments (tenant/onprem), where the
   * day's spend is metered from aiUsageLogs instead of the credit ledger. Passed by
   * callers whose runs are forced by a bearer credential (the page-webhook trigger
   * path), so an unconfigured deployment still bounds what a leaked secret can spend
   * per day. Zero/negative values are ignored. Independent of skipDailyCap: an
   * explicit ceiling is the caller's own opt-in bound, not the interactive runaway
   * backstop that skipDailyCap exists to bypass.
   */
  dailyCapCeilingCents?: number;
  /**
   * WHERE the call spends, named before it runs (SPEND-1): the drive of the session it runs
   * in (SPEND-7) and the source the caller chose, or {@link PERSONAL_SPEND} for a call with
   * no drive (SPEND-8). Required, so no caller can reach a wallet it did not name: the gate
   * reserves on exactly the wallet this resolves to and never switches (SPEND-4).
   */
  spend: SpendTarget;
  /**
   * What the hold reserves FOR: an AI call (the default) or compute (WAL-9). Written on the
   * hold row, so a compute hold on an org pool never counts toward a seat.
   */
  spendKind?: SpendKind;
  /**
   * The hold is a standing reservation for something that goes on (an open preview), not a call: it reserves credits
   * like any other, but fills none of the person's in-flight slots and is refused by no in-flight cap. It lasts
   * `ttlMs`, so the caller renews it for as long as it goes on and it is gone soon after.
   */
  standing?: { ttlMs: number };
}

/**
 * A refused source (SPEND-4): the source that was refused, why, and the other sources this
 * person may pick that cover the call. Nothing was reserved or charged.
 */
export interface SpendRefusal {
  source: SpendSourceKind | null;
  reason: RefusalReason | SkipReason;
  options: SpendSourceKind[];
}

/**
 * SPEND-4: the drive's fallback rule moved the call off the source it named. `from` is the
 * source the caller chose, `to` the source the hold was placed on. Present only when a
 * fallback happened, so the caller must show the new source (the chip and strip); every entry
 * point reports it in the one shape of spend-fallback.
 */
export type { SpendFallback } from './spend-fallback';

/**
 * The gate's answer. On an allowed call it names the wallet the hold was placed on
 * (`walletId`, WAL-5), which the caller threads to settlement with the hold, the source it
 * spends, and the tier whose entitlements govern the call (WAL-8). A refused source carries
 * `refusal` with reason `source_refused`.
 */
export interface CreditGateResult extends GateResult {
  walletId?: string;
  spendSource?: SpendSourceKind;
  entitlementTier?: SubscriptionTier;
  refusal?: SpendRefusal;
  /** Set only when a drive rule moved the call to another source (SPEND-4): never silent. */
  fallback?: SpendFallback;
  /**
   * The chosen source's wallet when this call — or the turn it follows — fell back (WAL-6b).
   * Recorded on the hold; a caller threads it into its follow-on targets (resolvedSpend), so
   * their holds carry it too.
   */
  fallbackFromWalletId?: string;
  /** Set only on an org pool refusal because the org is LAPSED (SEAT-9): the pool reads paused, and the org must reactivate. */
  orgLapsed?: true;
  /**
   * SPEND-3: the wallet this call's preselection stored as its conversation's source (the gate
   * pins it when the row exists). A turn that creates its conversation row AFTER the gate pins it
   * right after the insert with this id (pinConversationSource), so the first call's source is
   * the conversation's from its first message.
   */
  conversationSourceWalletId?: string;
}

/** Normalize the caller-supplied daily ceiling: zero/negative/absent → null (off). */
function callerCeilingCents(opts: GateOptions): number | null {
  return opts.dailyCapCeilingCents !== undefined && opts.dailyCapCeilingCents > 0
    ? opts.dailyCapCeilingCents
    : null;
}

type GateTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface CallBounds {
  estCost: number;
  maxInFlight: number | null;
  expiresAt: Date;
  dailyCap: number | null;
  dayStart: Date;
}

/** The per-call bounds every wallet path applies: reservation, in-flight cap, hold expiry, daily cap. */
function callBounds(tier: SubscriptionTier, opts: GateOptions, now: Date): CallBounds {
  const estCost = reservationCents(opts.estCostCents ?? CREDIT_HOLD_ESTIMATE_CENTS);
  // Free users are capped on concurrent in-flight calls; paid tiers are bounded by
  // credits alone UNLESS the caller supplies its own cap (voice passes one to bound
  // concurrent paid voice spend). When both apply, the tighter (min) cap wins.
  const caps = [
    tier === 'free' ? MAX_FREE_INFLIGHT : null,
    opts.maxInFlight ?? null,
  ].filter((c): c is number => c !== null);
  const maxInFlight = caps.length > 0 && opts.standing === undefined ? Math.min(...caps) : null;
  const expiresAt = new Date(holdExpiresAt(now.getTime(), opts.standing?.ttlMs ?? CREDIT_HOLD_TTL_SECONDS * 1000));

  // Per-user/day exposure cap (null = disabled, the default). Resolved here; the day's
  // charged total is summed inside the gate transaction on the allow path. A caller
  // ceiling tightens (never loosens) the tier cap and applies even when the tier cap
  // is disabled or skipped — see GateOptions.dailyCapCeilingCents.
  const tierDailyCap = opts.skipDailyCap ? null : dailyExposureCapForTier(tier);
  const callerCeiling = callerCeilingCents(opts);
  const dailyCap =
    tierDailyCap !== null && callerCeiling !== null
      ? Math.min(tierDailyCap, callerCeiling)
      : (tierDailyCap ?? callerCeiling);
  return { estCost, maxInFlight, expiresAt, dailyCap, dayStart: startOfUtcDay(now) };
}

/**
 * Per-user/day exposure cap: a runaway loop can stay within the in-flight cap yet
 * accrue real cost all day. Checked only on the allow path (the credit gate denied
 * otherwise) and only when a cap is configured. Sums chargeMillicents — the full
 * intended charge, positive on usage rows and NULL elsewhere (so monthly/topup/debt
 * rows don't count) — rather than appliedCents, so an in-debt user who keeps spending
 * real provider money is still bounded. It bounds the PERSON, whichever wallet pays:
 * the ledger and holds are summed by the caller's userId. Same transaction →
 * consistent read. Returns the denial, or null; NO hold is inserted on a denial.
 */
async function dailyCapDenial(
  tx: GateTx,
  userId: string,
  input: { dailyCap: number | null; dayStart: Date; estCost: number; userReserved: number; scope: PersonBoundScope },
): Promise<CreditGateResult | null> {
  if (input.dailyCap === null) return null;
  const chargedAgg = await tx
    .select({ chargedMc: sql<number>`coalesce(sum(${creditLedger.chargeMillicents}), 0)` })
    .from(creditLedger)
    .where(and(
      eq(creditLedger.userId, userId),
      inArray(creditLedger.entryType, ['usage', 'adjustment']),
      gte(creditLedger.createdAt, input.dayStart),
      // Which of the person's rows this gate's bound counts (person-bound-scope): org-paid compute
      // is not the person's AI spend, and the org pool's compute gate counts only it.
      ledgerRowsInScope(input.scope),
    ));
  const dailyChargedCents = Math.max(0, Math.floor(Number(chargedAgg[0]?.chargedMc ?? 0) / 1000));
  // Add this user's still-active hold reservations to the settled total: a burst of
  // concurrent requests reserves holds that haven't reached the ledger yet, so without
  // this each serialized gate check would see the same dailyChargedCents and up to
  // maxInFlight estimates could blow past the cap before any settles. estCost is THIS
  // call's reservation (not yet counted).
  const cap = evaluateDailyCap({
    dailyChargedCents: dailyChargedCents + input.userReserved,
    estCostCents: input.estCost,
    capCents: input.dailyCap,
  });
  return cap.allowed ? null : { allowed: false, reason: cap.reason };
}

export async function canConsumeAI(
  userId: string,
  tier: SubscriptionTier,
  opts: GateOptions,
): Promise<CreditGateResult> {
  try {
    return await decideAndReserve(userId, tier, opts);
  } catch (error) {
    // Fail closed on a principal with no users row (Phase 1b). Every account read
    // happens before a hold is reserved, so a refusal here leaks no hold.
    if (error instanceof GateAccountNotFoundError) return { allowed: false, reason: 'needs_init' };
    throw error;
  }
}

async function decideAndReserve(
  userId: string,
  tier: SubscriptionTier,
  opts: GateOptions,
): Promise<CreditGateResult> {
  if (!isBillingEnabled()) {
    // Agents get no free AI here either (ADR 0008 Decision 9): with billing off
    // the deployment's customer pays for every call, so an unclaimed agent is
    // refused before the unlimited fast path. The account is read only on this
    // billing-off path; the billed path keeps its own lazy read below.
    const offAccount = await readGateAccount(userId);
    if (billingOffAgentGate({ accountType: offAccount.accountType, hasOwner: offAccount.ownerUserId !== null }) === 'requires_funding') {
      return { allowed: false, reason: 'requires_funding' };
    }
    // Billing-off deployments (tenant/onprem) have no credit ledger, but a
    // caller-supplied daily ceiling must still bind: a metered provider (e.g.
    // Azure OpenAI on-prem) spends real money, and the ceiling exists precisely
    // for runs forced by a bearer credential. aiUsageLogs is written in EVERY
    // deployment mode, so meter the day's cost from it; concurrent in-flight
    // runs are accounted via creditHolds reservations (a webhook fan-out starts
    // runs concurrently — settled usage alone would let every run of a burst
    // observe the same below-cap total). The per-user advisory lock serializes
    // concurrent decisions the way the billed path's balance row lock does
    // (there is no balance row to lock in this mode). The caller releases the
    // hold after the run (releaseHold deletes in every mode); an abandoned hold
    // expires via its TTL. Without a ceiling this stays the unlimited fast
    // path: no ledger, hold or metering query (only the account read above).
    const ceiling = callerCeilingCents(opts);
    if (ceiling === null) return { allowed: true, reason: 'unlimited' };
    const now = new Date();
    const dayStart = startOfUtcDay(now);
    const estCost = reservationCents(opts.estCostCents ?? CREDIT_HOLD_ESTIMATE_CENTS);
    const expiresAt = new Date(holdExpiresAt(now.getTime(), CREDIT_HOLD_TTL_SECONDS * 1000));
    return await db.transaction(async (tx): Promise<GateResult> => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${'billing-off-daily-ceiling:' + userId}))`,
      );
      const holdAgg = await tx
        .select({ reserved: sql<number>`coalesce(sum(${creditHolds.estCents}), 0)` })
        .from(creditHolds)
        .where(and(eq(creditHolds.userId, userId), gt(creditHolds.expiresAt, now)));
      const reserved = Number(holdAgg[0]?.reserved ?? 0);
      const agg = await tx
        .select({ costUsd: sql<number>`coalesce(sum(${aiUsageLogs.cost}), 0)` })
        .from(aiUsageLogs)
        .where(and(eq(aiUsageLogs.userId, userId), gte(aiUsageLogs.timestamp, dayStart)));
      const spentCents = Math.floor(exactCentsFromDollars(Number(agg[0]?.costUsd ?? 0)));
      const cap = evaluateDailyCap({
        dailyChargedCents: spentCents + reserved,
        estCostCents: estCost,
        capCents: ceiling,
      });
      if (!cap.allowed) return { allowed: false, reason: cap.reason };
      // Holds are per wallet (WAL-5). A billing-off deployment has no balance, so the
      // user's personal root wallet may not exist yet; a bare one carries no money.
      const walletId = await ensurePersonalRootWalletId(tx, userId);
      const inserted = await tx
        .insert(creditHolds)
        .values({ userId, walletId, estCents: estCost, expiresAt, spendKind: opts.spendKind ?? 'ai' })
        .returning({ id: creditHolds.id });
      return { allowed: true, reason: 'unlimited', holdId: inserted[0]?.id };
    });
  }

  // Name the wallet before anything else (SPEND-1). A refusal reserves nothing and charges
  // nothing (SPEND-4). Own credits are the personal root wallet, whose lifecycle (lazy
  // init, starter grant) runs below; its renewal is invoice.paid's or the period sweep's; a drive
  // wallet or a seat on the org pool is reserved by gateSharedWallet.
  const reservation = reservationCents(opts.estCostCents ?? CREDIT_HOLD_ESTIMATE_CENTS);
  // Whose own credits this call spends (ADR 0008 Decision 8): the caller's, or a claimed
  // agent's owner's at the owner's tier. Named before any balance read, so every own-credits
  // read, lock, lazy init and hold below targets the payer. Drive wallets and seats are not
  // anyone's own credits and keep their rules.
  const payer = await resolveOwnCreditsPayer({ userId, tier });
  // The drive-wallet reads (and the permissions they go through) load only when a drive
  // session can resolve to a shared wallet: for a call with no drive (the personal target), the
  // personal root is answered with no reads.
  const resolution = opts.spend.kind !== 'personal'
    ? await import('./spend-resolution')
    : null;
  const decision: CallSpendDecision & { preselectedWalletId?: string } = resolution
    ? await resolution.resolveCallSpend({
        userId,
        consumerTier: tier,
        target: opts.spend,
        reservationCents: reservation,
        ownCredits: payer,
      })
    : personalRootDecision(payer.tier);
  // SPEND-3: resolution named the source a conversation's first call preselected; persist it now.
  const pinned = resolution
    ? await resolution.persistPreselectedSource({ userId, target: opts.spend, preselectedWalletId: decision.preselectedWalletId, ownCreditsUserId: payer.payerId })
    : undefined;
  if (decision.kind !== 'spend') {
    // An empty own-credits leg is, for the person, out of credits — and an UNCLAIMED agent's
    // out of credits is requires_funding (refineGateReason, ADR 0008 Decision 9): the drive
    // resolution must not turn the claim path into a generic "choose another source".
    if (decision.kind === 'refuse' && decision.source === 'own_credits' && decision.reason === 'source_empty' && !payer.viaAgentOwner) {
      const consumer = await readGateAccount(userId);
      if (refineGateReason({ reason: 'out_of_credits', accountType: consumer.accountType, hasOwner: consumer.ownerUserId !== null }) === 'requires_funding') {
        return { allowed: false, reason: 'requires_funding' };
      }
    }
    return {
      allowed: false,
      reason: 'source_refused',
      refusal: {
        source: decision.kind === 'refuse' ? decision.source : 'drive_wallet',
        reason: decision.reason,
        options: decision.kind === 'refuse' ? decision.options.map((o) => o.source) : [],
      },
    };
  }
  // SPEND-4: a fallback travels with the answer, from the source chosen to the one held.
  const fallback: SpendFallback | undefined = decision.fallbackApplied && decision.fallbackFrom !== null
    ? { from: decision.fallbackFrom, to: decision.source }
    : undefined;
  // WAL-6b: the wallet a fallback moved off. A personal root that does not exist yet has no row
  // to land overshoot on (and would fail the hold's FK), so it carries nothing.
  const fallbackFromWalletId = decision.fallbackFromWalletId !== null && decision.fallbackFromWalletId !== PERSONAL_ROOT_NOT_YET_CREATED
    ? decision.fallbackFromWalletId
    : null;
  const result = decision.source !== 'own_credits'
    ? await gateSharedWallet(userId, tier, opts, {
        walletId: decision.walletId,
        source: decision.source,
        entitlementTier: decision.entitlementTier,
        fallbackFromWalletId,
      })
    : await gatePersonalRoot(userId, payer, opts, fallbackFromWalletId).then((personal): CreditGateResult => personal.allowed
        ? { ...personal, spendSource: 'own_credits', entitlementTier: decision.entitlementTier }
        : personal);
  if (!result.allowed) return result;
  const withPin: CreditGateResult = pinned ? { ...result, conversationSourceWalletId: pinned } : result;
  const carried: CreditGateResult = fallbackFromWalletId ? { ...withPin, fallbackFromWalletId } : withPin;
  if (fallback === undefined) return carried;
  loggers.ai.info('spend source fell back', {
    userId,
    driveId: opts.spend.kind === 'personal' ? null : opts.spend.driveId,
    from: fallback.from,
    to: fallback.to,
    walletId: result.walletId,
  });
  return { ...carried, fallback };
}

/**
 * WAL-8: the tier whose entitlements (the pro-model gate) govern a call that spends from
 * `spend` — the wallet's ROOT owner's tier on a shared leg (the org inside org drives, the
 * drive owner on a personal drive's wallet), the caller's own on their own credits. For
 * the routes that decide model entitlement BEFORE they gate; a route that gates first
 * reads `CreditGateResult.entitlementTier` instead. Read-only: it reserves nothing.
 *
 * For a call with no drive it answers the own-credits payer's tier — the caller's own, or a
 * claimed agent's owner's (ADR 0008 Decision 8) — and `tier` when the target names no
 * spendable wallet: the gate refuses that call itself.
 */
export async function resolveEntitlementTier(
  userId: string,
  tier: SubscriptionTier,
  spend: SpendTarget,
  estCostCents: number = CREDIT_HOLD_ESTIMATE_CENTS,
): Promise<SubscriptionTier> {
  const payer = await resolveOwnCreditsPayer({ userId, tier });
  if (spend.kind === 'personal') return payer.tier;
  const decision = await (await import('./spend-resolution')).resolveCallSpend({
    userId,
    consumerTier: tier,
    target: spend,
    reservationCents: reservationCents(estCostCents),
    recordRefusal: false,
    ownCredits: payer,
  });
  return decision.kind === 'spend' ? decision.entitlementTier : tier;
}

/**
 * The own-credits payer's personal root wallet: lazy-init, the one-time starter grant, then
 * the locked decision and hold. It never renews a period (the period sweep does). Unchanged
 * from before wallets except that the reservation it nets is what is held against THIS wallet
 * (and its child wallets, which draw their allocation from it), while the in-flight count
 * stays the caller's own calls.
 *
 * `userId` is the CONSUMER (whose call it is: the hold's userId, the in-flight count, the
 * daily cap); `payer` names whose wallet and tier (ADR 0008 Decision 8). For everyone but a
 * claimed agent the two are the same person.
 */
async function gatePersonalRoot(
  userId: string,
  payer: OwnCreditsPayer,
  opts: GateOptions,
  // WAL-6b: the chosen source's wallet when a drive rule fell back onto own credits, recorded
  // on the hold so the settle lands overshoot where that choice would have (credit-consume).
  fallbackFromWalletId: string | null = null,
): Promise<CreditGateResult> {
  const now = new Date();
  const tier = payer.tier;
  // Whose personal root wallet this is: the starter grant, the balance and the lock are the payer's.
  const walletUserId = payer.payerId;

  // Read at most once per call, and only where a decision needs it. The wallet owner's account
  // decides its starter grant; the consumer's decides the refusal copy below.
  let account: GateAccount | null = null;
  const getAccount = async (): Promise<GateAccount> => (account ??= await readGateAccount(walletUserId));
  const getConsumerAccount = async (): Promise<GateAccount> => (payer.viaAgentOwner ? readGateAccount(userId) : getAccount());

  const readBalance = async (): Promise<BalanceRow | null> => {
    const rows = await db
      .select({
        id: wallets.id,
        monthlyRemainingCents: wallets.monthlyRemainingCents,
        topupRemainingCents: wallets.topupRemainingCents,
        debtCents: wallets.debtCents,
        monthlyPeriodEnd: wallets.monthlyPeriodEnd,
      })
      .from(wallets)
      .where(personalRootWalletOf(walletUserId))
      .limit(1);
    return rows[0] ?? null;
  };

  let row = await readBalance();

  // No period roll here (ew9v06jeb, D-OW-12): a personal root's allowance is renewed by
  // invoice.paid, or — for a comped paid account no invoice will ever reach — by the hourly
  // period sweep (wallet-funding-shell rollDuePersonalRoots), which is the ONLY reset. The gate
  // spends what the wallet holds; an expired period with nothing left refuses until the sweep
  // (or the invoice) lands, so a period can never be reset twice by two different writers.

  // Lazy-init from tier defaults so a balance row always exists before the
  // authoritative hold transaction below. A free user's very first request has no
  // row yet; init it from the tier allowance and stamp a period window, the clock the
  // period sweep rolls a comped paid account on. onConflictDoNothing tolerates a concurrent init — the transaction
  // judges the REAL persisted balance under a row lock, never our assumed allowance,
  // so we can't allow when a racing request already drew the row down.
  //
  // An agent's starter grant is 0 (ADR 0008 Decision 9): the row is still
  // created — the hold transaction below locks it — but no ledger grant is
  // written, so no `free-init-<agentId>` row can ever exist.
  if (!row) {
    const monthly = starterGrantCents({ tier, accountType: (await getAccount()).accountType });
    await db.transaction(async (tx) => {
      const balanceInserted = await tx
        .insert(wallets)
        .values({
          userId: walletUserId,
          monthlyRemainingCents: monthly,
          monthlyAllowanceCents: monthly,
          topupRemainingCents: 0,
          monthlyPeriodStart: now,
          monthlyPeriodEnd: addOneMonth(now),
        })
        .onConflictDoNothing(PERSONAL_ROOT_WALLET_ARBITER)
        .returning({ id: wallets.id });
      // Only record the grant when THIS transaction created the balance row.
      // If a concurrent top-up or invoice.paid already created the row between
      // readBalance() and here, balanceInserted is empty and we skip the ledger
      // write — that path writes its own grant/purchase entry, and a phantom
      // monthly_grant here would overstate the user's credits in the drift formula.
      if (balanceInserted.length > 0 && monthly > 0) {
        await tx
          .insert(creditLedger)
          .values(starterGrantLedgerRow(walletUserId, balanceInserted[0].id, monthly))
          .onConflictDoNothing(STRIPE_REF_ARBITER);
      }
    });
  }

  // Starter grant for a NON-refilling tier whose row already exists but was never
  // granted. A top-up purchase before the user's first AI call (or a top-up racing
  // the lazy-init above, caught on the next call) creates a bare personal wallet
  // row with no period stamped.
  // A refilling tier gets such a row rolled by the reset path; free is excluded from
  // that path, so without this branch a user who bought credits first would
  // permanently miss the advertised starter grant. Eligibility is decided by the
  // LEDGER, not by the row: the user-scoped `free-init-<userId>` key is inserted
  // FIRST, and the balance is funded only when that insert actually lands — so a
  // concurrent init, or a grant already recorded under the old monthly scheme, can
  // never double-fund. The increment is one relative UPDATE, atomic against a
  // concurrent top-up's own locked write to the same row.
  //
  // Same exclusion as the no-row branch: an agent's grant is 0, so neither the
  // ledger key nor the balance is touched and the row stays bare.
  const bareRowGrant =
    row && row.monthlyPeriodEnd === null && isOneTimeAllowanceTier(tier)
      ? starterGrantCents({ tier, accountType: (await getAccount()).accountType })
      : 0;
  if (row && bareRowGrant > 0) {
    const monthly = bareRowGrant;
    const walletId = row.id;
    await db.transaction(async (tx) => {
      const granted = await tx
        .insert(creditLedger)
        .values(starterGrantLedgerRow(walletUserId, walletId, monthly))
        .onConflictDoNothing(STRIPE_REF_ARBITER)
        .returning({ id: creditLedger.id });
      if (granted.length === 0) return;
      await tx
        .update(wallets)
        .set({
          monthlyRemainingCents: sql`${wallets.monthlyRemainingCents} + ${monthly}`,
          monthlyAllowanceCents: monthly,
          monthlyPeriodStart: now,
          monthlyPeriodEnd: addOneMonth(now),
        })
        .where(personalRootWalletOf(walletUserId));
    });
    row = await readBalance();
  }

  const { estCost, maxInFlight, expiresAt, dailyCap, dayStart } = callBounds(tier, opts, now);

  // Authoritative decision + reservation, atomic under a balance row lock. The lock
  // serializes this user's concurrent requests so they observe each other's holds —
  // two simultaneous calls can't both pass a check that only one call's worth of
  // credit can cover, and the free-tier in-flight count can't be undercounted.
  const result = await db.transaction(async (tx): Promise<CreditGateResult> => {
    const balRows = await tx
      .select({
        id: wallets.id,
        monthlyRemainingCents: wallets.monthlyRemainingCents,
        topupRemainingCents: wallets.topupRemainingCents,
        debtCents: wallets.debtCents,
        monthlyPeriodEnd: wallets.monthlyPeriodEnd,
      })
      .from(wallets)
      .where(personalRootWalletOf(walletUserId))
      .for('update');
    const bal = balRows[0] ?? null;

    // Still-active holds (calls in flight). Expired holds are excluded — they no longer
    // reserve spend and are reclaimed by the reconcile cron — so a crashed stream can't
    // permanently shrink spendable or block the in-flight cap forever.
    //   - reserved: what is held against THIS wallet (WAL-5), including holds on its child
    //     wallets, whose allocation is drawn from it as they spend.
    //   - inFlight / userReserved: this caller's own calls, on any wallet — the in-flight
    //     cap and the daily exposure backstop bound a person, not a wallet.
    const heldAgainstWallet = bal
      ? sql`(${creditHolds.walletId} = ${bal.id} OR ${creditHolds.walletId} IN (SELECT ${wallets.id} FROM ${wallets} WHERE ${wallets.parentWalletId} = ${bal.id}))`
      : sql`false`;
    const heldByUser = sql`${creditHolds.userId} = ${userId}`;
    // The person's in-flight and reserved counts are scoped (person-bound-scope): a personal-root
    // gate is never the org pool's compute gate, so org-paid compute holds are not this caller's.
    const heldByUserInScope = sql`(${heldByUser} AND ${holdsInScope('person')})`;
    const holdAgg = await tx
      .select({
        reserved: sql<number>`coalesce(sum(${creditHolds.estCents}) FILTER (WHERE ${heldAgainstWallet}), 0)`,
        inFlight: sql<number>`count(*) FILTER (WHERE ${heldByUserInScope} AND ${creditHolds.inFlight})`,
        userReserved: sql<number>`coalesce(sum(${creditHolds.estCents}) FILTER (WHERE ${heldByUserInScope}), 0)`,
      })
      .from(creditHolds)
      .where(and(or(heldByUser, heldAgainstWallet), gt(creditHolds.expiresAt, now)));
    const reserved = Number(holdAgg[0]?.reserved ?? 0);
    const inFlight = Number(holdAgg[0]?.inFlight ?? 0);
    const userReserved = Number(holdAgg[0]?.userReserved ?? 0);

    // Rollover: the monthly bucket is always spendable — credits never expire. A paid user
    // whose window has lapsed continues to spend from their carried balance; the renewal
    // invoice.paid will then add the new allowance on top of whatever remains (not reset).
    // A free user's allowance is a one-time grant (never refilled), so an expired free
    // window is simply a user spending down what they have — no reset applies to it.
    // The gate still does NOT refill paid tiers — invoice.paid is
    // authoritative for that — so there is no double-grant risk: the refill reads the
    // current DB balance inside its own transaction and adds the allowance to whatever is
    // there, exactly accounting for any spend that happened during the gap.
    const result = evaluateGate({
      billingEnabled: true,
      balance: bal
        ? {
            monthlyCents: bal.monthlyRemainingCents,
            topupCents: bal.topupRemainingCents,
            // Outstanding overage drags net spendable down: a user in the red must get
            // back to net-positive (buy credits, or wait for the renewal that nets
            // the debt against carry) before the gate allows again.
            debtCents: bal.debtCents,
          }
        : null,
      reserveFloorCents: RESERVE_FLOOR_CENTS,
      reservedCents: reserved,
      estCostCents: estCost,
      inFlightCount: inFlight,
      maxInFlight,
    });

    // evaluateGate never allows a missing balance (needs_init), so `bal` is set past here.
    if (!result.allowed || !bal) return result;

    // Per-user/day exposure cap: a runaway loop can stay within the in-flight cap yet
    // accrue real cost all day. Checked only on the allow path (the credit gate denied
    // otherwise) and only when a cap is configured. Sums chargeMillicents — the full
    // intended charge, positive on usage rows and NULL elsewhere (so monthly/topup/debt
    // rows don't count) — rather than appliedCents, so an in-debt user who keeps spending
    // real provider money is still bounded. Same transaction → consistent read. NO hold
    // is inserted on a cap denial.
    const capDenied = await dailyCapDenial(tx, userId, { dailyCap, dayStart, estCost, userReserved, scope: 'person' });
    if (capDenied) return capDenied;

    // Reserve this call's estimated spend AND register it as one in-flight call.
    // consumeCredits deletes the hold at settle; a crashed stream leaves it for the
    // reconcile sweep to expire.
    const inserted = await tx
      .insert(creditHolds)
      .values({ userId, walletId: bal.id, fallbackFromWalletId, estCents: estCost, expiresAt, spendKind: opts.spendKind ?? 'ai', inFlight: opts.standing === undefined })
      .returning({ id: creditHolds.id });

    // Net spendable after ALL holds (existing `reserved` + this call's `estCost`) and
    // debt — the same quantity evaluateGate checked. Stored so onStepFinish can guard
    // the per-stream abort budget without an extra DB read. Each concurrent stream gets
    // only its fair slice, not the gross bucket balance (which would let N streams each
    // consume nearly the full balance before aborting, collectively exceeding the cap).
    const netSpendableCents = bal
      ? bal.monthlyRemainingCents + bal.topupRemainingCents - (bal.debtCents ?? 0) - reserved - estCost
      : 0;

    return {
      ...result,
      holdId: inserted[0]?.id,
      walletId: bal.id,
      balanceSnapshot: bal ? { netSpendableCents } : undefined,
    };
  });

  // NOTE: we deliberately do NOT emit a balance update when the hold is placed. Holds
  // are hidden from the displayed balance (see getCreditBalance), and the navbar should
  // step down only when the call SETTLES to its real cost (consumeCredits emits then).
  // Emitting here pushed the reservation into the headline, making it dip on call start
  // and pop back up at settle — the "more → less → more" flicker. An abandoned/crashed
  // call leaves a dangling hold for the reconcile sweep (credit-backfill) to expire; it
  // no longer affects the displayed balance, so no gate-time push is needed.

  // An unclaimed agent that is out of credits has exactly one way to get any: a
  // human claiming it. Refine the reason so the HTTP layer can say so (402
  // requires_funding + claim_url) instead of the human "add credits" copy.
  if (!result.allowed && result.reason === 'out_of_credits') {
    const { accountType, ownerUserId } = await getConsumerAccount();
    return { ...result, reason: refineGateReason({ reason: result.reason, accountType, hasOwner: ownerUserId !== null }) };
  }

  return result;
}

/**
 * Whether a hold on the org pool is compute (no spend source: the org pool's own compute,
 * canConsumeOrgPool), which counts toward the seat allowance of the person it is recorded under:
 * the person who ran it ('compute', review #2760 P1), or the env's cost owner for an env or app
 * accrual ('drive_compute', [D-OW-28]). Every AI call through a chosen source is decided elsewhere.
 */
function isMemberComputeOnPool(source: SpendSourceKind | null, spendKind: SpendKind | undefined): boolean {
  return source === null && isComputeSpendKind(spendKind);
}

const SHARED_WALLET_FACTS = {
  id: wallets.id,
  status: wallets.status,
  parentWalletId: wallets.parentWalletId,
  monthlyRemainingCents: wallets.monthlyRemainingCents,
  monthlyAllowanceCents: wallets.monthlyAllowanceCents,
  spentCents: wallets.spentCents,
  topupRemainingCents: wallets.topupRemainingCents,
  debtCents: wallets.debtCents,
  monthlyPeriodStart: wallets.monthlyPeriodStart,
  orgId: wallets.orgId,
  guestSpendEnabled: wallets.guestSpendEnabled,
} as const;

/**
 * A shared wallet the caller chose (WAL-5, WAL-6a): a drive wallet, or the org pool behind
 * a seat. The reservation is taken on THAT wallet under its row lock (and its parent's,
 * whose allocation a drive wallet draws — child first, the order settlement locks in), and
 * refused when the wallet cannot cover it, so a wallet is never spent past zero by design.
 * A wallet that cannot cover the call is refused, never swapped for another (SPEND-4).
 * No lazy-init and no refill here: those are the personal root's lifecycle, and a shared
 * wallet's allocation and refill belong to its funder.
 */
async function gateSharedWallet(
  userId: string,
  tier: SubscriptionTier,
  opts: GateOptions,
  // `source` is null for a charge that names no spend source at all: an org drive's compute,
  // held on the org pool as the org's own spend (canConsumeOrgPool, WAL-9).
  chosen: { walletId: string; source: SpendSourceKind | null; entitlementTier: SubscriptionTier; fallbackFromWalletId?: string | null },
): Promise<CreditGateResult> {
  const now = new Date();
  const { estCost, maxInFlight, expiresAt, dailyCap, dayStart } = callBounds(tier, opts, now);
  // Which of the person's rows this gate's per-person bounds count (person-bound-scope).
  const boundScope = personBoundScopeFor({ spendKind: opts.spendKind, source: chosen.source });
  const refused = (reason: RefusalReason): CreditGateResult => ({
    allowed: false,
    reason: 'source_refused',
    refusal: { source: chosen.source, reason, options: [] },
  });

  // Loaded before any row lock: guest standing is derived under the lock, and a cold load must not run there.
  if (chosen.source === 'drive_wallet') await loadGuestStandingModules();
  return db.transaction(async (tx): Promise<CreditGateResult> => {
    // Lock order is CHILD, then parent — the order settlement uses — so a gate and a
    // settle on the same drive wallet can never wait on each other in a cycle. A root
    // wallet's own paths lock only the root.
    const lock = async (id: string): Promise<(WalletBalanceFacts & { monthlyPeriodStart: Date | null; orgId: string | null; guestSpendEnabled: boolean }) | null> => {
      const rows = await tx.select(SHARED_WALLET_FACTS).from(wallets).where(eq(wallets.id, id)).for('update');
      return rows[0] ?? null;
    };
    const wallet = await lock(chosen.walletId);
    if (!wallet) return refused('source_unavailable');
    const parent = wallet.parentWalletId ? await lock(wallet.parentWalletId) : null;
    // WAL-7: the kill switch on this wallet or on its parent (a paused org pool stops every drive
    // wallet it funds) refuses, decided on the locked rows, whatever resolution read before.
    if (walletChainStatus(wallet.status, parent?.status ?? null) === 'paused') return refused('source_paused');
    // D-OW-4: re-derived here, under the lock — a guest spends a drive wallet only while the drive's
    // switch is on, so a switch turned off between resolution and this hold still refuses.
    // Derived ONCE per hold [D-OW-60], from the drive's current org, and used for both checks below.
    const consumerIsGuest = chosen.source === 'drive_wallet' && await isGuestOnDriveWallet(tx, wallet.id, userId);
    if (chosen.source === 'drive_wallet' && !driveWalletOpenTo({ isGuest: consumerIsGuest, guestSpendEnabled: wallet.guestSpendEnabled })) {
      return refused('guest_drive_wallet_off');
    }

    // WAL-2: a seat never takes more than this consumer's monthly allowance of the pool.
    // Read and decided HERE, inside the transaction that inserts the hold and under the
    // pool's row lock, so one consumer's simultaneous calls serialize: each sees the holds
    // of the ones before it, and only as many as the allowance covers pass. The same cap binds
    // compute on the pool (fe9db1nm): what a member runs, and what the envs and apps they created
    // accrue ([D-OW-28]) — their draw on the pool too, so a member past their allowance cannot keep
    // draining the pool through a sandbox, an environment or a published app.
    let seatRemainingCents: number | null = null;
    if (chosen.source === 'seat_allowance' || isMemberComputeOnPool(chosen.source, opts.spendKind)) {
      // POL-7: the allowance in force is the org's policy, read here in the same transaction as the
      // hold. A seat is always the org pool, so a pool with no org is not a seat.
      if (!wallet.orgId) return refused('source_unavailable');
      const orgPolicy = await readOrgSpendPolicy(tx, wallet.orgId);
      const seat = await loadSeatCapFacts(tx, {
        poolId: wallet.id,
        poolPeriodStart: wallet.monthlyPeriodStart,
        userId,
        policySeatAllowanceCents: orgPolicy.seatAllowanceCents,
        now,
      });
      const cap = seatCapCheck({ capCents: seat.capCents, dailyCapCents: seat.dailyCapCents, usage: seat.usage, reservationCents: estCost });
      if (!cap.allowed) return refused('source_cap_reached');
      seatRemainingCents = Math.min(cap.monthlyRemainingCents ?? Number.MAX_SAFE_INTEGER, cap.dailyRemainingCents ?? Number.MAX_SAFE_INTEGER);
    }

    // WAL-7: a person's own caps on a drive-wallet leg, decided here under the wallet's row lock
    // in the hold's transaction, so their simultaneous calls serialize like a seat's. Every call on
    // a drive wallet is some person's: their own, one they triggered (a channel @mention, a manual
    // Run), or an automation — a trigger or a scheduled workflow — which runs on behalf of its
    // CREATOR, the person it is gated and recorded as ([D-OW-34], amends SPEND-6). Their caps bind
    // all of them, so a capped member cannot drain the wallet through a trigger they built. A
    // member with no cap row (a lead, an admin) is unaffected; a guest is always capped (D-OW-4).
    let consumerRemainingCents: number | null = null;
    if (chosen.source === 'drive_wallet') {
      const capFacts = await loadConsumerCapFacts(tx, { walletId: wallet.id, userId, now, isGuest: consumerIsGuest });
      if (capFacts) {
        const cap = evaluateCaps({ caps: capFacts.caps, usage: capFacts.usage, reservationCents: estCost });
        if (!cap.allowed) return refused('source_cap_reached');
        consumerRemainingCents = Math.min(cap.monthlyRemainingCents ?? Number.MAX_SAFE_INTEGER, cap.dailyRemainingCents ?? Number.MAX_SAFE_INTEGER);
      }
    }

    // Holds reserved against this wallet and (for a drive wallet) against its parent by
    // everything else, plus this caller's own in-flight calls on any wallet.
    const parentId = parent?.id ?? null;
    const heldByUser = sql`${creditHolds.userId} = ${userId}`;
    const heldOnWallet = sql`${creditHolds.walletId} = ${wallet.id}`;
    const heldOnChildren = sql`${creditHolds.walletId} IN (SELECT ${wallets.id} FROM ${wallets} WHERE ${wallets.parentWalletId} = ${wallet.id})`;
    // The person's in-flight and reserved counts, in this gate's person-bound scope.
    const heldByUserInScope = sql`(${heldByUser} AND ${holdsInScope(boundScope)})`;
    const heldAgainstParent = parentId
      ? sql`${creditHolds.walletId} <> ${wallet.id} AND (${creditHolds.walletId} = ${parentId} OR ${creditHolds.walletId} IN (SELECT ${wallets.id} FROM ${wallets} WHERE ${wallets.parentWalletId} = ${parentId}))`
      : sql`false`;
    const holdAgg = await tx
      .select({
        own: sql<number>`coalesce(sum(${creditHolds.estCents}) FILTER (WHERE ${heldOnWallet} OR ${heldOnChildren}), 0)`,
        parentReserved: sql<number>`coalesce(sum(${creditHolds.estCents}) FILTER (WHERE ${heldAgainstParent}), 0)`,
        inFlight: sql<number>`count(*) FILTER (WHERE ${heldByUserInScope} AND ${creditHolds.inFlight})`,
        userReserved: sql<number>`coalesce(sum(${creditHolds.estCents}) FILTER (WHERE ${heldByUserInScope}), 0)`,
      })
      .from(creditHolds)
      .where(and(or(heldByUser, heldOnWallet, heldOnChildren, heldAgainstParent), gt(creditHolds.expiresAt, now)));
    const ownReserved = Number(holdAgg[0]?.own ?? 0);
    const parentReserved = Number(holdAgg[0]?.parentReserved ?? 0);
    const inFlight = Number(holdAgg[0]?.inFlight ?? 0);
    const userReserved = Number(holdAgg[0]?.userReserved ?? 0);

    // What this wallet can still cover, already net of its debt and every hold against it
    // (and, for a drive wallet, of what its parent can still fund) — then evaluateGate's
    // one rule: spendable above the reserve floor after this call's reservation.
    const spendable = walletSpendableCents({
      wallet,
      ownReservedCents: ownReserved,
      parent: parent ? { wallet: parent, reservedCents: parentReserved } : null,
    });
    const result = evaluateGate({
      billingEnabled: true,
      balance: { monthlyCents: spendable, topupCents: 0, debtCents: 0 },
      reserveFloorCents: RESERVE_FLOOR_CENTS,
      reservedCents: 0,
      estCostCents: estCost,
      inFlightCount: inFlight,
      maxInFlight,
    });
    if (!result.allowed) return result;

    const capDenied = await dailyCapDenial(tx, userId, { dailyCap, dayStart, estCost, userReserved, scope: boundScope });
    if (capDenied) return capDenied;

    const inserted = await tx
      .insert(creditHolds)
      .values({ userId, walletId: wallet.id, fallbackFromWalletId: chosen.fallbackFromWalletId ?? null, estCents: estCost, expiresAt, spendKind: opts.spendKind ?? 'ai', inFlight: opts.standing === undefined })
      .returning({ id: creditHolds.id });

    return {
      ...result,
      holdId: inserted[0]?.id,
      walletId: wallet.id,
      spendSource: chosen.source ?? undefined,
      entitlementTier: chosen.entitlementTier,
      // A seat's per-stream budget is also bounded by what is left of its allowance.
      balanceSnapshot: { netSpendableCents: Math.min(spendable, seatRemainingCents ?? spendable, consumerRemainingCents ?? spendable) - estCost },
    };
  });
}

/**
 * hasSpendableBalance — the READ-ONLY twin of {@link canConsumeAI}: "could this
 * user spend right now?", asked without reserving anything.
 *
 * Exists for the published-app routing edge's BALANCE-CHECK-BEFORE-WAKE, and the
 * difference from `canConsumeAI` is the whole reason it exists: `canConsumeAI`
 * INSERTS A HOLD. That is right for an AI call — one gate check, one bounded
 * unit of work, one settle — and catastrophic on a serving edge, where the gate
 * runs once per HTTP request (the metered tier has no replay cache, by design)
 * and would write a `credit_holds` row per image, per stylesheet, per favicon,
 * each of them reserving spend against a run that has no settle to release it.
 *
 * The decision RULE is the one `evaluateGate` applies — spendable above the
 * reserve floor, debt netted, billing-disabled deployments unlimited — reached
 * through `readSpendableCents`, which shares its arithmetic with the display read
 * (including the pending one-time starter grant on a bare free row, which the gate
 * applies lazily on the next call — so a free user who topped up before their first
 * AI request is not read as broke for the gap before that call).
 *
 * Of the balance it reads the funded columns and NOTHING else: ONE indexed row, no
 * aggregate. Who pays is the caller's question: `hasSpendableComputeBalance` finds the
 * payer and their tier first, with one-row reads by key of its own. Going through `getCreditBalance` here would also run its `SUM` over
 * active `credit_holds` — a figure this gate then discards — on a path that runs
 * once per image and per stylesheet.
 *
 * The INPUT differs by one term, and deliberately: `evaluateGate` nets out
 * `reserved` and this call's `estCost`, and this does not subtract in-flight AI
 * holds at all. So the two can disagree for a user mid-stream, which is the
 * intended behaviour rather than drift — those holds are reservations against
 * chat calls, and a user with a stream running must not have their published
 * site go dark for the duration. The awake-seconds meter
 * settles separately, and overspend on this path is bounded by the metering
 * cron parking the app — not by this read.
 *
 * Never lazy-inits and never rolls the period: this is a hot read-only path, and
 * both of those writes belong to `canConsumeAI`, which owns the row lock.
 */
export async function hasSpendableBalance(
  userId: string,
  tier: SubscriptionTier = 'free',
): Promise<boolean> {
  if (!isBillingEnabled()) {
    // Parity with canConsumeAI's billing-off path (Phase 1b): an unclaimed agent
    // is refused exactly as billingOffAgentGate refuses it, and a missing users
    // row fails closed.
    let account: GateAccount;
    try {
      account = await readGateAccount(userId);
    } catch (error) {
      if (error instanceof GateAccountNotFoundError) return false;
      throw error;
    }
    return billingOffAgentGate({ accountType: account.accountType, hasOwner: account.ownerUserId !== null }) === 'allow';
  }
  const spendable = await readSpendableCents(userId, tier);
  return spendable > RESERVE_FLOOR_CENTS;
}

/** The org pool row (WAL-2): the org-owned wallet with no subject and no parent. One per org. */
function orgPoolWhere(orgId: string) {
  return and(
    eq(wallets.ownerType, 'org'),
    eq(wallets.orgId, orgId),
    sql`${wallets.subjectType} IS NULL`,
    sql`${wallets.parentWalletId} IS NULL`,
  );
}

/** The org's pool wallet id, or null when the org has none (never funded, or deleted). */
export async function findOrgPoolWalletId(orgId: string): Promise<string | null> {
  const [row] = await db.select({ id: wallets.id }).from(wallets).where(orgPoolWhere(orgId)).limit(1);
  return row?.id ?? null;
}

/** When the org's pool refills next (its period end, D-OW-12), or null when it has no pool or no period. */
export async function findOrgPoolPeriodEnd(orgId: string): Promise<Date | null> {
  const [row] = await db.select({ end: wallets.monthlyPeriodEnd }).from(wallets).where(orgPoolWhere(orgId)).limit(1);
  return row?.end ?? null;
}

/**
 * canConsumeOrgPool — the compute gate for an ORG payer (WAL-9): a hold on the org's POOL
 * wallet, recorded under `userId` — the person who CAUSES the compute (WAL-2, review P1, D-OW-28):
 * the actor for compute a person runs, the creator for an environment's or app's accruals — taken
 * before any machine starts. The caller settles against the same pool (compute-gate's
 * `computeSettleWalletId`), once.
 *
 * Never a person's wallet: a missing pool refuses `source_unavailable`, a paused pool
 * `source_paused`, a pool that cannot cover the reservation `out_of_credits` — and each
 * refusal reserves and charges nothing. There is no branch that reaches `gatePersonalRoot`.
 * It IS capped per member: `userId`'s seat allowance binds here, read under the pool's row lock in
 * the hold's transaction (gateSharedWallet), and again at settlement — refused
 * `source_cap_reached` when that person's allowance cannot cover the reservation.
 *
 * SEAT-9 / review 3+4 P1-2: a LAPSED org's pool spends nothing. It reads as paused
 * (orgLegStatus, the same read the spend legs take) and the refusal is marked `orgLapsed`, so the
 * person is told the org must reactivate billing; no hold is taken and nothing is charged.
 *
 * The org's entitlement tier (SEAT-8, business) sets the per-call bounds, as the org is the
 * payer; the per-person daily cap still binds `userId`, as it does whichever wallet pays.
 *
 * Billing-disabled deployments (tenant/onprem) have no money to move: the call takes the same
 * unmetered path `canConsumeAI` gives every payer there, so a caller ceiling still binds.
 */
export async function canConsumeOrgPool(
  userId: string,
  orgId: string,
  opts: Omit<GateOptions, 'spend'>,
): Promise<CreditGateResult> {
  if (!isBillingEnabled()) {
    return canConsumeAI(userId, ORG_ENTITLEMENT_TIER, { ...opts, spend: { kind: 'personal' } });
  }
  // Lapse first: a lapsed org that never got a pool (never paid) is refused as LAPSED, not as a
  // missing wallet — callers that admit on a missing pool must still refuse it (review #2761).
  if (!(await isOrgActive(orgId))) {
    return { allowed: false, reason: 'source_refused', refusal: { source: null, reason: 'source_paused', options: [] }, orgLapsed: true };
  }
  const walletId = await findOrgPoolWalletId(orgId);
  if (walletId === null) {
    return { allowed: false, reason: 'source_refused', refusal: { source: null, reason: 'source_unavailable', options: [] } };
  }
  return gateSharedWallet(userId, ORG_ENTITLEMENT_TIER, { ...opts, spend: { kind: 'personal' } }, {
    walletId,
    source: null,
    entitlementTier: ORG_ENTITLEMENT_TIER,
  });
}

/**
 * The READ-ONLY twin of {@link canConsumeOrgPool}, for the published-app serving edge's
 * balance-check-before-wake (see {@link hasSpendableBalance} for why that edge must never hold):
 * could the org pool fund a wake right now? A missing or paused pool cannot, nor can a LAPSED
 * org's (SEAT-9: it reads as paused); otherwise the pool's monthly + top-up − debt must clear the
 * reserve floor. In-flight holds are not netted, exactly as the personal read does not net them.
 */
export async function hasSpendableOrgPool(orgId: string): Promise<boolean> {
  return (await orgPoolRefusal(orgId)) === null;
}

/** {@link hasSpendableOrgPool}, naming why not; null when the pool can fund a wake. */
export async function orgPoolRefusal(orgId: string): Promise<OrgPoolRefusal | null> {
  if (!isBillingEnabled()) return null;
  const [pool] = await db.select(SHARED_WALLET_FACTS).from(wallets).where(orgPoolWhere(orgId)).limit(1);
  if (!pool) return 'org_wallet_unavailable';
  if (orgLegStatus(pool.status, !(await isOrgActive(orgId))) === 'paused') return 'org_wallet_paused';
  return rootAvailableCents(pool, 0) > RESERVE_FLOOR_CENTS ? null : 'org_wallet_empty';
}

/**
 * What the org pool answers for one BACKGROUND accrual (machine storage, WAL-9): a hold to settle
 * that accrual on — never more than the pool can cover — or why nothing is charged. `unavailable`
 * (the org has no pool) charges nothing and leaves the window open, as before; `unmetered` is a
 * billing-off deployment, where no money moves.
 */
export type OrgPoolAccrualReservation =
  | { kind: 'held'; holdId: string; walletId: string; chargeMillicents: number }
  | { kind: 'forgive'; reason: 'org_wallet_paused' | 'org_wallet_empty' | 'nothing_to_charge' }
  | { kind: 'unavailable' }
  | { kind: 'unmetered' };

/**
 * reserveOrgPoolAccrual — hold the org pool for a background accrual BEFORE it is settled, so the
 * cron that bills machine storage can never put a pool into debt (WAL-9). Under the pool's row
 * lock, in one transaction: the pool's status (a LAPSED org reads paused, SEAT-9) and what it can
 * still cover net of its debt and of every live hold against it and its children; the pure
 * {@link orgAccrualDecision} then forgives a paused or empty pool's accrual, or holds the whole
 * cents the accrual needs — capped at what the pool has. The caller settles on the hold (its
 * charge at most `chargeMillicents`) or releases it.
 *
 * No per-member cap is asked here: storage is a standing cost no person can be refused out of,
 * and the settle records any overshoot of the recorded person's allowance against them (D-OW-28,
 * recordSeatOvershoot) while the pool — the payer — absorbs it.
 */
export async function reserveOrgPoolAccrual(input: {
  orgId: string;
  /** Who the hold and usage are recorded under (the session's owner, the env's cost owner). */
  userId: string;
  chargeMillicents: number;
  spendKind: SpendKind;
}): Promise<OrgPoolAccrualReservation> {
  if (!isBillingEnabled()) return { kind: 'unmetered' };
  const lapsed = !(await isOrgActive(input.orgId));
  const now = new Date();
  return db.transaction(async (tx): Promise<OrgPoolAccrualReservation> => {
    const [pool] = await tx.select(SHARED_WALLET_FACTS).from(wallets).where(orgPoolWhere(input.orgId)).for('update');
    if (!pool) return { kind: 'unavailable' };
    const heldOnPool = sql`${creditHolds.walletId} = ${pool.id}`;
    const heldOnChildren = sql`${creditHolds.walletId} IN (SELECT ${wallets.id} FROM ${wallets} WHERE ${wallets.parentWalletId} = ${pool.id})`;
    const [agg] = await tx
      .select({ reserved: sql<number>`coalesce(sum(${creditHolds.estCents}), 0)` })
      .from(creditHolds)
      .where(and(or(heldOnPool, heldOnChildren), gt(creditHolds.expiresAt, now)));
    const decision = orgAccrualDecision({
      poolStatus: orgLegStatus(pool.status, lapsed) === 'paused' ? 'paused' : 'active',
      spendableCents: walletSpendableCents({ wallet: pool, ownReservedCents: Number(agg?.reserved ?? 0), parent: null }),
      chargeMillicents: input.chargeMillicents,
    });
    if (decision.kind === 'forgive') return decision;
    const [hold] = await tx
      .insert(creditHolds)
      .values({
        userId: input.userId,
        walletId: pool.id,
        estCents: decision.holdCents,
        expiresAt: new Date(holdExpiresAt(now.getTime(), CREDIT_HOLD_TTL_SECONDS * 1000)),
        spendKind: input.spendKind,
      })
      .returning({ id: creditHolds.id });
    return { kind: 'held', holdId: hold.id, walletId: pool.id, chargeMillicents: decision.chargeMillicents };
  });
}
