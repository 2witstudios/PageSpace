/**
 * A published app whose payer is an agent with an owner: the real wake, heartbeat and stop over the real gate, holds
 * and settle, with Fly faked. Every awake second is charged once, to the owner's credits.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { agentIdentities } from '@pagespace/db/schema/agent-identities';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { publishedAppMachineEvents, publishedApps } from '@pagespace/db/schema/published-apps';
import { wallets } from '@pagespace/db/schema/wallets';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { factories } from '@pagespace/db/test/factories';
import { dbSkipExplicitlyAllowed, requireDb } from '@pagespace/db/test/require-db';
import { hasSpendableComputeBalance } from '../../../billing/compute-gate';
import { defaultAppBillingDeps } from '../app-billing';
import { defaultAppLifecycleMeteringDeps, passThroughSettleLock, stopPublishedApp, wakePublishedApp, type AppLifecycleMeteringDeps } from '../app-lifecycle-metering';
import { defaultAwakeMeterDeps, meterAwakePublishedApps, type AwakeMeterDeps } from '../awake-meter';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TOPUP_CENTS = 10_000;
const originalMode = process.env.DEPLOYMENT_MODE;
let dbAvailable = true;

let ownerId: string;
let agentId: string;
let ownerWalletId: string;
let driveId: string;
let envId: string;
let appId: string;
let now: number;

const fly = {
  isEnabled: () => true,
  now: () => new Date(now),
  dailyAwakeCapSeconds: () => 0,
  orgComputeBillingEpoch: async () => new Date(0),
  billing: defaultAppBillingDeps,
};
const lifecycle: AppLifecycleMeteringDeps = {
  ...defaultAppLifecycleMeteringDeps,
  ...fly,
  startMachine: async () => {},
  stopMachine: async () => {},
  listMachineEvents: async () => [],
  serializeSettle: passThroughSettleLock,
  publishedAppsAllowed: async () => true,
};
const meter: AwakeMeterDeps = {
  ...defaultAwakeMeterDeps,
  ...fly,
  listRunningApps: () => db.select().from(publishedApps).where(eq(publishedApps.id, appId)),
  park: async (id, reason) => void (await stopPublishedApp(id, reason, lifecycle)),
};

const charges = () =>
  db.select({ walletId: aiUsageLogs.walletId, duration: aiUsageLogs.duration }).from(aiUsageLogs).where(eq(aiUsageLogs.userId, agentId)).orderBy(aiUsageLogs.timestamp);
const holds = () => db.select({ walletId: creditHolds.walletId }).from(creditHolds).where(eq(creditHolds.userId, agentId));
const balances = async () => {
  const rows = await db.select({ userId: wallets.userId, topup: wallets.topupRemainingCents, debt: wallets.debtCents }).from(wallets).where(inArray(wallets.userId, [ownerId, agentId]));
  return new Map(rows.map((row) => [row.userId, { topup: row.topup, debt: row.debt }]));
};

beforeAll(async () => {
  try {
    await db.select({ id: wallets.id }).from(wallets).limit(1);
  } catch (error) {
    requireDb('agent-owner-app.integration.test.ts', error);
    dbAvailable = false;
  }
});

beforeEach(async () => {
  process.env.DEPLOYMENT_MODE = 'cloud';
  if (!dbAvailable) return;
  now = Date.now();
  ownerId = (await factories.createUser({ accountType: 'human', subscriptionTier: 'pro' })).id;
  agentId = (await factories.createUser({ accountType: 'agent', subscriptionTier: 'free' })).id;
  await db.insert(agentIdentities).values({ userId: agentId, secretHash: `test-hash-${agentId}`, secretPrefix: 'ps_agent_tst', ownerUserId: ownerId, claimedAt: new Date() });
  const root = (userId: string, topupRemainingCents: number) => ({
    ownerType: 'user' as const, userId, topupRemainingCents, monthlyRemainingCents: 0, monthlyAllowanceCents: 0,
    monthlyPeriodStart: new Date(now), monthlyPeriodEnd: new Date(now + 30 * DAY),
  });
  [{ id: ownerWalletId }] = await db.insert(wallets).values(root(ownerId, TOPUP_CENTS)).returning({ id: wallets.id });
  await db.insert(wallets).values(root(agentId, 0));
  driveId = (await factories.createDrive(agentId)).id;
  [{ id: envId }] = await db.insert(driveEnvs).values({ driveId, name: 'App env', createdBy: agentId }).returning({ id: driveEnvs.id });
  const name = driveId.toLowerCase();
  [{ id: appId }] = await db.insert(publishedApps).values({
    envId, driveId, ownerId: agentId, flyAppName: `pgs-app-${name}`, networkName: 'published-apps', subdomain: `agent-${name}`,
    machineId: `m-${name}`, status: 'stopped', tier: 'metered', imageDigest: 'sha256:abc',
  }).returning({ id: publishedApps.id });
});

afterEach(async () => {
  if (originalMode === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = originalMode;
  if (!dbAvailable) return;
  const people = [ownerId, agentId];
  await db.delete(publishedAppMachineEvents).where(eq(publishedAppMachineEvents.publishedAppId, appId));
  await db.delete(publishedApps).where(eq(publishedApps.id, appId));
  await db.delete(driveEnvs).where(eq(driveEnvs.id, envId));
  await deleteDrives(eq(drives.id, driveId));
  await db.delete(creditHolds).where(inArray(creditHolds.userId, people));
  await db.delete(creditLedger).where(inArray(creditLedger.userId, people));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, people));
  await db.delete(wallets).where(inArray(wallets.userId, people));
  await db.delete(users).where(inArray(users.id, people));
});

describe.skipIf(dbSkipExplicitlyAllowed())('a published app of an agent whose owner pays', () => {
  it("wakes on the owner's credits, and its heartbeat and its stop each settle their own time there once", async () => {
    expect(await wakePublishedApp(appId, lifecycle)).toMatchObject({ outcome: 'woken' });
    expect(await holds()).toEqual([{ walletId: ownerWalletId }]);
    // What the router asks before it serves the app.
    expect(await hasSpendableComputeBalance({ kind: 'user', userId: agentId })).toBe(true);

    now += 10 * MINUTE;
    expect(await meterAwakePublishedApps(meter)).toMatchObject({ settled: 1, failed: 0, parked: 0 });
    now += 5 * MINUTE;
    expect(await stopPublishedApp(appId, 'idle', lifecycle)).toMatchObject({ outcome: 'stopped', billedSeconds: 300 });

    expect(await charges()).toEqual([
      { walletId: ownerWalletId, duration: 10 * MINUTE },
      { walletId: ownerWalletId, duration: 5 * MINUTE },
    ]);
    expect(await holds()).toEqual([]);
    const after = await balances();
    expect(after.get(ownerId)?.topup).toBeLessThan(TOPUP_CENTS);
    expect(after.get(agentId)).toEqual({ topup: 0, debt: 0 });
  });

  it('a window left open for ten days is charged once, for a day at most, and then only for new time', async () => {
    await wakePublishedApp(appId, lifecycle);
    await db.update(publishedApps).set({ awakeBilledThrough: new Date(now - 10 * DAY) }).where(eq(publishedApps.id, appId));

    expect(await meterAwakePublishedApps(meter)).toMatchObject({ settled: 1, clamped: 1, failed: 0 });
    now += 10 * MINUTE;
    expect(await meterAwakePublishedApps(meter)).toMatchObject({ settled: 1, clamped: 0, failed: 0 });

    expect((await charges()).map((row) => row.duration)).toEqual([DAY, 10 * MINUTE]);
  });

  it("is parked, and not started, once the owner's credits are gone", async () => {
    await db.update(wallets).set({ topupRemainingCents: 0 }).where(eq(wallets.id, ownerWalletId));
    expect(await hasSpendableComputeBalance({ kind: 'user', userId: agentId })).toBe(false);
    expect(await wakePublishedApp(appId, lifecycle)).toMatchObject({ outcome: 'parked' });
    expect(await holds()).toEqual([]);
    expect(await charges()).toEqual([]);
  });
});
