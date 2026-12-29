/**
 * Owner pays (ADR 0008 Decision 8, §5 assertion 14; Agent Signup Phase 4) —
 * against a REAL Postgres, the real gate, settle and release.
 *
 * A claimed agent's own-credits spend reserves on, and settles against, its
 * OWNER's personal root wallet at the owner's tier: the owner's wallet ledger
 * carries the charge, the hold names the owner's wallet, and the agent's own
 * wallet row is never touched. An unclaimed agent and a revoked one never
 * reach anyone else's wallet.
 *
 * The seam is `resolveOwnCreditsPayer` (agent-billing-owner.ts), whose
 * decision is the frozen `resolveBillingPayer`. Mutation check: make
 * `resolveBillingPayer` always answer the caller — every "owner" case here
 * goes red.
 *
 * Excluded from the unit run (vitest.config.ts); CI's lib integration step
 * picks it up by glob.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { wallets, personalRootWalletOf } from '@pagespace/db/schema/wallets';
import { agentIdentities } from '@pagespace/db/schema/agent-identities';
import { machineActivity } from '@pagespace/db/schema/machine-activity';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { canConsumeAI, resolveEntitlementTier } from '../credit-gate';
import { consumeCredits, releaseHold } from '../credit-consume';
import { PERSONAL_SPEND, driveSpend } from '../spend-target';
import { listSpendChoices } from '../spend-resolution';
import { getOwnCreditsBalance } from '../own-credits-balance';
import { getCreditBalance } from '../credit-balance';
import { computeSettleWalletId, holdMatchesCharge } from '../compute-gate';
import { defaultSandboxBillingDeps } from '../../services/sandbox/sandbox-billing';
import { defaultAppBillingDeps } from '../../services/app-hosting/app-billing';
import { chargeActivity, gateActivity } from '../../services/sandbox/activity/activity-charge';
import { defaultReconcileSandboxStorageDeps } from '../../services/sandbox/sandbox-storage-billing';
import { withMachineBilling, type SandboxActorContext, type SandboxRunDeps } from '../../services/sandbox/tool-runners';

let dbAvailable = false;
const originalMode = process.env.DEPLOYMENT_MODE;
let createdUserIds: string[] = [];

beforeAll(async () => {
  try {
    await db.select({ id: wallets.id }).from(wallets).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('agent-owner-pays.integration.test.ts', error);
    dbAvailable = false;
  }
});

beforeEach(() => {
  process.env.DEPLOYMENT_MODE = 'cloud';
});

afterEach(async () => {
  if (originalMode === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = originalMode;
  if (!dbAvailable || createdUserIds.length === 0) return;
  const ownedWallets = await db.select({ id: wallets.id }).from(wallets).where(inArray(wallets.userId, createdUserIds));
  const walletIds = ownedWallets.map((w) => w.id);
  await db.delete(creditHolds).where(inArray(creditHolds.userId, createdUserIds));
  if (walletIds.length > 0) {
    await db.delete(creditHolds).where(inArray(creditHolds.walletId, walletIds));
    await db.delete(creditLedger).where(inArray(creditLedger.walletId, walletIds));
  }
  await db.delete(creditLedger).where(inArray(creditLedger.userId, createdUserIds));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, createdUserIds));
  if (walletIds.length > 0) await db.delete(wallets).where(inArray(wallets.id, walletIds));
  await db.delete(users).where(inArray(users.id, createdUserIds));
  createdUserIds = [];
});

const OWNER_TOPUP_CENTS = 1_000;

async function seedOwner(tier: 'free' | 'pro' = 'pro') {
  const owner = await factories.createUser({ accountType: 'human', subscriptionTier: tier });
  createdUserIds.push(owner.id);
  // A funded personal root wallet with a period stamped, so the gate neither lazily inits
  // nor grants: the only movement on it is this test's spend.
  const now = new Date();
  const [wallet] = await db.insert(wallets).values({
    ownerType: 'user',
    userId: owner.id,
    monthlyRemainingCents: 0,
    monthlyAllowanceCents: 0,
    topupRemainingCents: OWNER_TOPUP_CENTS,
    debtCents: 0,
    pendingMillicents: 0,
    monthlyPeriodStart: now,
    monthlyPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
  }).returning({ id: wallets.id });
  return { ownerId: owner.id, ownerWalletId: wallet.id };
}

async function seedAgent(ownerUserId: string | null, opts: { revoked?: boolean } = {}) {
  const agent = await factories.createUser({ accountType: 'agent', subscriptionTier: 'free' });
  createdUserIds.push(agent.id);
  await db.insert(agentIdentities).values({
    userId: agent.id,
    secretHash: `test-hash-${agent.id}`,
    secretPrefix: 'ps_agent_tst',
    ownerUserId,
    claimedAt: ownerUserId ? new Date() : null,
    revokedAt: opts.revoked ? new Date() : null,
  });
  return agent.id;
}

/** The agent's OWN personal root wallet, which a claimed agent's spend must never touch. */
async function seedAgentBareWallet(agentId: string) {
  await db.insert(wallets).values({
    ownerType: 'user',
    userId: agentId,
    monthlyRemainingCents: 0,
    monthlyAllowanceCents: 0,
    topupRemainingCents: 0,
    debtCents: 0,
    pendingMillicents: 0,
  });
}

async function walletOf(userId: string) {
  const [row] = await db
    .select({ id: wallets.id, topup: wallets.topupRemainingCents, monthly: wallets.monthlyRemainingCents, debt: wallets.debtCents, pending: wallets.pendingMillicents })
    .from(wallets)
    .where(personalRootWalletOf(userId))
    .limit(1);
  return row ?? null;
}

describe('owner pays — a claimed agent spends its owner\'s own credits (real Postgres)', () => {
  it("reserves on the OWNER's wallet at the owner's tier, settles there, and never touches the agent's own wallet", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const agentId = await seedAgent(ownerId);
    await seedAgentBareWallet(agentId);
    const agentWalletBefore = await walletOf(agentId);

    const gate = await canConsumeAI(agentId, 'free', { spend: PERSONAL_SPEND });

    expect(gate).toMatchObject({ allowed: true, walletId: ownerWalletId, spendSource: 'own_credits', entitlementTier: 'pro' });
    const [hold] = await db.select({ userId: creditHolds.userId, walletId: creditHolds.walletId }).from(creditHolds).where(eq(creditHolds.id, gate.holdId ?? ''));
    // The agent is the consumer; the owner's wallet is what it reserves against.
    expect(hold).toEqual({ userId: agentId, walletId: ownerWalletId });

    const [log] = await db.insert(aiUsageLogs).values({ userId: agentId, provider: 'openrouter', model: 'm', cost: 0.5 }).returning({ id: aiUsageLogs.id });
    expect(await consumeCredits({ aiUsageLogId: log.id, userId: agentId, costDollars: 0.5, holdId: gate.holdId, walletId: gate.walletId })).toBe('settled');

    // The owner's wallet ledger shows the charge…
    const charges = await db
      .select({ walletId: creditLedger.walletId, entryType: creditLedger.entryType, consumeStatus: creditLedger.consumeStatus, chargeMillicents: creditLedger.chargeMillicents })
      .from(creditLedger)
      .where(eq(creditLedger.aiUsageLogId, log.id));
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ walletId: ownerWalletId, entryType: 'usage', consumeStatus: 'applied' });
    expect(charges[0].chargeMillicents ?? 0).toBeGreaterThan(0);
    const ownerAfter = await walletOf(ownerId);
    expect(ownerAfter?.topup).toBeLessThan(OWNER_TOPUP_CENTS);

    // …and the agent's own wallet row is exactly as it was; no ledger row names it.
    expect(await walletOf(agentId)).toEqual(agentWalletBefore);
    const onAgentWallet = await db.select({ id: creditLedger.id }).from(creditLedger).where(eq(creditLedger.walletId, agentWalletBefore?.id ?? ''));
    expect(onAgentWallet).toEqual([]);
    // The hold was settled.
    expect(await db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.id, gate.holdId ?? ''))).toEqual([]);
  });

  it("releases a hold placed on the owner's wallet without charging anyone", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const agentId = await seedAgent(ownerId);
    const before = await walletOf(ownerId);

    const gate = await canConsumeAI(agentId, 'free', { spend: PERSONAL_SPEND });
    expect(gate).toMatchObject({ allowed: true, walletId: ownerWalletId });
    await releaseHold(gate.holdId ?? '');

    expect(await db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.id, gate.holdId ?? ''))).toEqual([]);
    expect(await walletOf(ownerId)).toEqual(before);
    // No own wallet was ever created for the agent.
    expect(await walletOf(agentId)).toBeNull();
  });

  it("uses the owner's tier for the pro-model entitlement of a personal call", async () => {
    if (!dbAvailable) return;
    const { ownerId } = await seedOwner('pro');
    const agentId = await seedAgent(ownerId);
    expect(await resolveEntitlementTier(agentId, 'free', PERSONAL_SPEND)).toBe('pro');
  });

  it('given an UNCLAIMED agent, should refuse with requires_funding and reach no other wallet', async () => {
    if (!dbAvailable) return;
    const { ownerId } = await seedOwner('pro');
    const before = await walletOf(ownerId);
    const agentId = await seedAgent(null);

    expect(await canConsumeAI(agentId, 'free', { spend: PERSONAL_SPEND })).toMatchObject({ allowed: false, reason: 'requires_funding' });
    expect(await walletOf(ownerId)).toEqual(before);
    const holds = await db.select({ id: creditHolds.id }).from(creditHolds).where(and(eq(creditHolds.userId, agentId)));
    expect(holds).toEqual([]);
  });

  it('given an UNCLAIMED agent calling in its own drive, should refuse with requires_funding whatever the reservation (never source_refused)', async () => {
    if (!dbAvailable) return;
    const agentId = await seedAgent(null);
    const drive = await factories.createDrive(agentId);
    // A reservation above the free tier's would-be starter grant is the case that used to
    // surface as source_refused: the drive resolution refused own credits as empty first.
    for (const estCostCents of [25, 5_000]) {
      expect(await canConsumeAI(agentId, 'free', { spend: driveSpend(drive.id), estCostCents })).toMatchObject({ allowed: false, reason: 'requires_funding' });
    }
    const holds = await db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.userId, agentId));
    expect(holds).toEqual([]);
  });

  it("given a REVOKED agent that still names an owner, should never reach the owner's wallet", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const before = await walletOf(ownerId);
    const agentId = await seedAgent(ownerId, { revoked: true });

    const gate = await canConsumeAI(agentId, 'free', { spend: PERSONAL_SPEND });

    expect(gate.allowed).toBe(false);
    expect(gate.walletId).not.toBe(ownerWalletId);
    expect(await walletOf(ownerId)).toEqual(before);
  });

  it('given a human, should spend their own wallet exactly as before (control)', async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const gate = await canConsumeAI(ownerId, 'pro', { spend: PERSONAL_SPEND });
    expect(gate).toMatchObject({ allowed: true, walletId: ownerWalletId });
    await releaseHold(gate.holdId ?? '');
  });
});

describe("owner pays — what a claimed agent is SHOWN is its owner's own credits (real Postgres)", () => {
  it("lists own credits as the OWNER's wallet, with the owner's remaining credits, labelled as billed to the owner", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner();
    await db.update(users).set({ name: 'Dana Owner' }).where(eq(users.id, ownerId));
    const agentId = await seedAgent(ownerId);
    await seedAgentBareWallet(agentId);

    const [own] = await listSpendChoices(agentId, null);
    expect(own).toMatchObject({ source: 'own_credits', walletId: ownerWalletId, remainingCents: OWNER_TOPUP_CENTS, label: 'Billed to Dana Owner' });
  });

  it("shows a claimed agent its owner's balance and names the owner; an unclaimed agent sees its own empty wallet", async () => {
    if (!dbAvailable) return;
    const { ownerId } = await seedOwner();
    await db.update(users).set({ name: 'Dana Owner' }).where(eq(users.id, ownerId));
    const claimed = await seedAgent(ownerId);
    await seedAgentBareWallet(claimed);
    const unclaimed = await seedAgent(null);
    await seedAgentBareWallet(unclaimed);

    const claimedBalance = await getOwnCreditsBalance(claimed, 'free');
    // Exactly what the owner sees of their own wallet (same read, same tier), plus whom it bills.
    expect(claimedBalance).toEqual({ ...(await getCreditBalance(ownerId, 'pro')), subscriptionTier: 'pro', billedTo: { userId: ownerId, name: 'Dana Owner' } });
    expect(claimedBalance.spendable).toBeGreaterThanOrEqual(OWNER_TOPUP_CENTS);

    const unclaimedBalance = await getOwnCreditsBalance(unclaimed, 'free');
    expect(unclaimedBalance.spendable).toBe(0);
    expect(unclaimedBalance.billedTo).toBeNull();
    const [own] = await listSpendChoices(unclaimed, null);
    expect(own).toMatchObject({ source: 'own_credits', remainingCents: 0, label: 'Your credits' });
  });

  it("tells an agent whose owner pays that too many runs are open, and that credits are gone only when the owner's are", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const agentId = await seedAgent(ownerId);
    await seedAgentBareWallet(agentId);
    const charge = { kind: 'user' as const, userId: agentId };
    let refused = await defaultSandboxBillingDeps.gate({ charge });
    for (let open = 0; refused.allowed && open < 100; open += 1) refused = await defaultSandboxBillingDeps.gate({ charge });
    expect(refused).toMatchObject({ allowed: false, reason: 'too_many_in_flight' });

    await db.update(wallets).set({ topupRemainingCents: 0 }).where(eq(wallets.id, ownerWalletId));
    expect(await defaultSandboxBillingDeps.gate({ charge })).toMatchObject({ allowed: false, reason: 'out_of_credits' });
  });
});

describe('machine time of an agent whose owner pays (real gate and settle)', () => {
  const HOUR = 3_600;

  async function seed() {
    const { ownerId, ownerWalletId } = await seedOwner('pro');
    const agentId = await seedAgent(ownerId);
    await seedAgentBareWallet(agentId);
    return { ownerId, ownerWalletId, agentId, charge: { kind: 'user' as const, userId: agentId } };
  }

  const usageOf = (agentId: string) =>
    db.select({ id: aiUsageLogs.id, walletId: aiUsageLogs.walletId }).from(aiUsageLogs).where(eq(aiUsageLogs.userId, agentId));
  const holdsOf = (agentId: string) => db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.userId, agentId));

  it.each([
    ['a command or terminal', defaultSandboxBillingDeps.gate, (charge: { kind: 'user'; userId: string }, holdId?: string) =>
      defaultSandboxBillingDeps.trackUsage({ charge, holdId, activeSeconds: HOUR })],
    ['a published app', defaultAppBillingDeps.gate, (charge: { kind: 'user'; userId: string }, holdId?: string) =>
      defaultAppBillingDeps.trackUsage({ charge, holdId, activeSeconds: HOUR, driveId: 'drive-none', publishedAppId: 'app-none' })],
  ])("%s settles once, on the owner's wallet its hold is on, and never touches the agent's", async (_what, gate, settle) => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId, agentId, charge } = await seed();
    const agentBefore = await walletOf(agentId);
    const held = await gate({ charge });
    if (!held.allowed) throw new Error('the gate refused');
    expect(await holdMatchesCharge({ holdId: held.holdId ?? '', charge })).toBe(true);

    expect(await settle(charge, held.holdId)).toEqual({ persisted: true, creditsSettled: true });

    expect((await usageOf(agentId)).map((row) => row.walletId)).toEqual([ownerWalletId]);
    expect((await walletOf(ownerId))?.topup).toBeLessThan(OWNER_TOPUP_CENTS);
    expect(await walletOf(agentId)).toEqual(agentBefore);
    expect(await holdsOf(agentId)).toEqual([]);
  });

  it('a window without a hold settles on the owner too', async () => {
    if (!dbAvailable) return;
    const { ownerWalletId, agentId, charge } = await seed();
    expect(await defaultSandboxBillingDeps.trackUsage({ charge, activeSeconds: HOUR })).toEqual({ persisted: true, creditsSettled: true });
    expect((await usageOf(agentId)).map((row) => row.walletId)).toEqual([ownerWalletId]);
  });

  it.each(['preview', 'files'] as const)("%s time, settled later without its hold, and storage are the owner's too", async (kind) => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId, agentId, charge } = await seed();
    const agentBefore = await walletOf(agentId);
    const held = await gateActivity(charge, 5);
    if (!held.allowed) throw new Error('the gate refused');
    expect(held.walletId).toBe(ownerWalletId);
    await releaseHold(held.holdId ?? '');

    const to = new Date();
    const from = new Date(to.getTime() - HOUR * 1000);
    const [row] = await db.insert(machineActivity)
      .values({ kind, machine: `m-${agentId}`, holderKind: 'session', holderId: 'ws-none', userId: agentId, startedAt: from, lastSeenAt: to })
      .returning();
    expect(await chargeActivity(row, { from, to }, HOUR * 1000)).toBe('charged');
    expect(await defaultReconcileSandboxStorageDeps.chargeStorage({ charge, subjectKind: 'session', subjectId: 'ws-none', costDollars: 1, gbMonths: 1 }))
      .toEqual({ persisted: true, creditsSettled: true });

    expect((await usageOf(agentId)).map((usage) => usage.walletId)).toEqual([ownerWalletId, ownerWalletId]);
    expect((await walletOf(ownerId))?.topup).toBeLessThan(OWNER_TOPUP_CENTS);
    expect(await walletOf(agentId)).toEqual(agentBefore);
  });

  it('a window whose agent left its owner midway settles on the wallet it was held on, and the next one does not', async () => {
    if (!dbAvailable) return;
    const { ownerWalletId, agentId, charge } = await seed();
    const held = await defaultSandboxBillingDeps.gate({ charge });
    if (!held.allowed) throw new Error('the gate refused');
    await db.update(agentIdentities).set({ revokedAt: new Date() }).where(eq(agentIdentities.userId, agentId));

    expect(await computeSettleWalletId(charge, held.holdId)).toBe(ownerWalletId);
    expect(await computeSettleWalletId(charge)).toBe((await walletOf(agentId))?.id);
    expect(await defaultSandboxBillingDeps.trackUsage({ charge, holdId: held.holdId, activeSeconds: HOUR })).toEqual({ persisted: true, creditsSettled: true });
    expect((await usageOf(agentId)).map((row) => row.walletId)).toEqual([ownerWalletId]);
  });

  it("someone else's hold is still refused: nothing is written and neither wallet is charged", async () => {
    if (!dbAvailable) return;
    const { ownerId, agentId, charge } = await seed();
    const other = await seedOwner('pro');
    const held = await defaultSandboxBillingDeps.gate({ charge });
    if (!held.allowed) throw new Error('the gate refused');
    const settle = await defaultSandboxBillingDeps.trackUsage({ charge: { kind: 'user', userId: other.ownerId }, holdId: held.holdId, activeSeconds: HOUR });
    expect(settle).toEqual({ persisted: false, creditsSettled: false });
    expect([...(await usageOf(agentId)), ...(await usageOf(other.ownerId))]).toEqual([]);
    expect([(await walletOf(ownerId))?.topup, (await walletOf(other.ownerId))?.topup]).toEqual([OWNER_TOPUP_CENTS, OWNER_TOPUP_CENTS]);
  });

  it("the agent's own hold on a drive's wallet is refused too: that wallet does not pay a personal charge", async () => {
    if (!dbAvailable) return;
    const { ownerId, ownerWalletId, agentId, charge } = await seed();
    const [driveWallet] = await db.insert(wallets)
      .values({ ownerType: 'user', userId: ownerId, subjectType: 'drive', subjectId: `drive-${agentId}`, parentWalletId: ownerWalletId })
      .returning();
    const [hold] = await db.insert(creditHolds)
      .values({ userId: agentId, walletId: driveWallet.id, estCents: 5, spendKind: 'compute', expiresAt: new Date(Date.now() + HOUR * 1000) })
      .returning();

    expect(await computeSettleWalletId(charge, hold.id)).toBe(ownerWalletId);
    expect(await defaultSandboxBillingDeps.trackUsage({ charge, holdId: hold.id, activeSeconds: HOUR })).toEqual({ persisted: false, creditsSettled: false });
    expect(await usageOf(agentId)).toEqual([]);
    expect((await db.select().from(wallets).where(eq(wallets.id, driveWallet.id)))[0]).toEqual(driveWallet);
    expect((await walletOf(ownerId))?.topup).toBe(OWNER_TOPUP_CENTS);
  });

  it("a tool run is charged on a machine of ours and not on a person's own computer", async () => {
    if (!dbAvailable) return;
    const { ownerId, agentId } = await seed();
    let now = Date.now();
    const deps = (ownComputer: boolean) => ({
      billing: defaultSandboxBillingDeps,
      resolveBillingSession: async () => ({ workspaceId: 'ws-none', driveId: null, ownerId: agentId, ownComputer }),
      now: () => new Date((now += HOUR * 1000)),
    }) as Pick<SandboxRunDeps, 'billing' | 'resolveBillingSession' | 'now'> as SandboxRunDeps;
    const ctx: SandboxActorContext = { userId: agentId, tenantId: agentId, conversationId: 'conv-none', actorEmail: 'agent@example.test', tier: 'pro' };
    let heldDuring = -1;
    const run = async () => {
      heldDuring = (await holdsOf(agentId)).length;
      return { success: true as const };
    };

    expect(await withMachineBilling(ctx, deps(true), run)).toEqual({ success: true });
    expect(heldDuring).toBe(0);
    expect(await usageOf(agentId)).toEqual([]);
    expect((await walletOf(ownerId))?.topup).toBe(OWNER_TOPUP_CENTS);

    expect(await withMachineBilling(ctx, deps(false), run)).toEqual({ success: true });
    expect(heldDuring).toBe(1);
    expect(await usageOf(agentId)).toHaveLength(1);
    expect(await holdsOf(agentId)).toEqual([]);
  });
});
