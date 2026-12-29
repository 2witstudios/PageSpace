/**
 * Machine activity against REAL Postgres: the record two processes share, what the usage log shows as paid, and the
 * settle job charging through the real credit path. Runs in CI; see `sandbox-storage-billing.integration.test.ts` for
 * how to run it locally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { machineActivity } from '@pagespace/db/schema/machine-activity';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { cleanupSettledMachineActivity } from '../../../../compliance/retention/retention-engine';
import { canConsumeAI } from '../../../../billing/credit-gate';
import { gateComputeCharge } from '../../../../billing/compute-gate';
import { releaseHold } from '../../../../billing/credit-consume';
import { getLiveInFlightHolds } from '../../../../billing/live-concurrency-query';
import { MACHINE_HOLD_ESTIMATE_CENTS, MACHINE_MAX_INFLIGHT, MAX_FREE_INFLIGHT } from '../../../../billing/credit-pricing';
import { PERSONAL_SPEND } from '../../../../billing/spend-target';
import { gateActivity, resolveActivityCharge } from '../activity-charge';
import { ACTIVITY_HOLD_TTL_MS } from '../activity-core';
import { createActivityMeter } from '../activity-meter';
import { defaultActivitySettleDeps, settleMachineActivitySerialized } from '../activity-settle';
import { dbActivityStore } from '../activity-store';
import { idleTerminalSeconds, recordIdleTerminal } from '../idle-terminal';
import { chargeActivity } from '../activity-charge';
import { takeUnfundedAccess } from '../unfunded-access';
import { rateLimitBuckets } from '@pagespace/db/schema/rate-limit-buckets';

const userId = createId();
const driveId = createId();
const envId = createId();
const sessionId = createId();
const machine = `pgs-env-${envId}`;
const place = { machine, driveId, ownerId: userId, envId, workspaceId: null };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

let dbAvailable = true;

beforeAll(async () => {
  try {
    await db.execute(sql`SELECT 1`);
  } catch (error) {
    requireDb('activity.integration.test.ts', error);
    dbAvailable = false;
    return;
  }
  vi.stubEnv('DEPLOYMENT_MODE', 'cloud');
  await db.insert(users).values({ id: userId, email: `activity-${userId}@test.local`, name: 'Activity', updatedAt: new Date() });
  await db.insert(drives).values({ id: driveId, name: 'Activity', slug: `activity-${driveId}`, ownerId: userId, updatedAt: new Date() });
  await db.insert(driveEnvs).values({ id: envId, driveId, name: 'dev', createdBy: userId, sandboxId: machine, updatedAt: new Date() });
  await db.insert(agentWorkspaces).values({ id: sessionId, ownerId: userId, driveId, envId, updatedAt: new Date() });
});

beforeEach(async () => {
  if (!dbAvailable) return;
  await db.delete(machineActivity).where(eq(machineActivity.userId, userId));
  await db.delete(creditLedger).where(eq(creditLedger.userId, userId));
  await db.delete(creditHolds).where(eq(creditHolds.userId, userId));
  await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!dbAvailable) return;
  await db.delete(creditLedger).where(eq(creditLedger.userId, userId));
  await db.delete(creditHolds).where(eq(creditHolds.userId, userId));
  await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
  await deleteDrives(eq(drives.id, driveId));
  await db.delete(users).where(eq(users.id, userId));
});

/** The real gate for a Free payer, on a clock the test moves: holds expire by the real one, so nothing here goes by expiry. */
function realGate() {
  let ahead = 0;
  const meter = createActivityMeter({
    billingEnabled: () => true, store: dbActivityStore, resolveCharge: resolveActivityCharge, gate: gateActivity,
    releaseHold, fundingRefusal: async () => null, now: () => Date.now() + ahead, log: { warn: () => undefined },
  });
  const message = () => canConsumeAI(userId, 'free', { spend: PERSONAL_SPEND });
  const command = () => gateComputeCharge({ kind: 'user', userId }, { estCostCents: MACHINE_HOLD_ESTIMATE_CENTS, maxInFlight: MACHINE_MAX_INFLIGHT });
  return { meter, message, command, pass: (ms: number) => { ahead += ms; } };
}
const holdsOf = () => db.select().from(creditHolds).where(eq(creditHolds.userId, userId));

const stretch = (startedAt: Date, lastSeenAt: Date, kind: 'preview' | 'files' = 'preview') =>
  dbActivityStore.insert({ kind, machine, holderKind: 'env', holderId: envId, driveId, userId, startedAt, lastSeenAt });
const terminal = (endedAt: Date, minutes: number, session: string) =>
  db.insert(aiUsageLogs).values({ userId, provider: 'sprites', model: 'terminal-machine', sessionId: session, driveId, timestamp: endedAt, duration: minutes * 60_000 });
const previewCharges = () =>
  db.select().from(aiUsageLogs).where(and(eq(aiUsageLogs.userId, userId), eq(aiUsageLogs.model, 'machine-preview')));
/** This suite's rows only: other suites share the database. */
const settle = () =>
  settleMachineActivitySerialized({ ...defaultActivitySettleDeps, listUnsettled: async (input) => (await defaultActivitySettleDeps.listUnsettled(input)).filter((row) => row.userId === userId) });

describe('a preview beside the payer\'s own work, on Free', () => {
  it('one open preview leaves room for a message and its command, and none of them close it', async () => {
    if (!dbAvailable) return;
    const { meter, message, command, pass } = realGate();
    expect(await meter.fund('preview', place)).toEqual({ ok: true });
    const [held] = await holdsOf();
    expect(held).toMatchObject({ inFlight: false, spendKind: 'compute' });
    expect(held!.estCents).toBeGreaterThan(0);
    expect(held!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(ACTIVITY_HOLD_TTL_MS);
    expect(await getLiveInFlightHolds(userId)).toBe(0);

    expect(await message()).toMatchObject({ allowed: true });
    expect(await command()).toMatchObject({ allowed: true });
    // The person's own work now fills every slot, and still has its cap.
    expect(MAX_FREE_INFLIGHT).toBe(2);
    expect(await message()).toEqual({ allowed: false, reason: 'too_many_in_flight' });
    expect(await getLiveInFlightHolds(userId)).toBe(2);
    pass(60_000);
    expect(await meter.fund('preview', place)).toEqual({ ok: true });
    expect((await holdsOf()).filter((hold) => !hold.inFlight)).toHaveLength(1);
  });

  it('a page loaded five times over a few minutes holds once, then a message and a command go through', async () => {
    if (!dbAvailable) return;
    const { meter, message, command, pass } = realGate();
    for (let load = 0; load < 5; load += 1) {
      expect(await meter.fund('preview', place)).toEqual({ ok: true });
      expect(await holdsOf()).toHaveLength(1);
      pass(61_000);
    }
    expect(await message()).toMatchObject({ allowed: true });
    expect(await command()).toMatchObject({ allowed: true });
  });

  it('a terminal renews its hold while a preview is open', async () => {
    if (!dbAvailable) return;
    const { meter, message, command, pass } = realGate();
    const terminal = await command();
    expect(terminal).toMatchObject({ allowed: true });
    expect(await message()).toMatchObject({ allowed: true });
    await meter.fund('preview', place);
    pass(61_000);
    await meter.fund('preview', place);
    if (terminal.allowed) await releaseHold(terminal.holdId!);
    expect(await command()).toMatchObject({ allowed: true });
  });

  it('the credits a preview reserves are not there for anything else', async () => {
    if (!dbAvailable) return;
    const { message } = realGate();
    const first = await message();
    if (first.allowed) await releaseHold(first.holdId!);
    expect(await gateActivity({ kind: 'user', userId }, 1_000_000)).toMatchObject({ allowed: false, reason: 'out_of_credits' });
    const spendable = first.allowed ? first.balanceSnapshot!.netSpendableCents : 0;
    expect(await gateActivity({ kind: 'user', userId }, spendable - 1)).toMatchObject({ allowed: true });
    expect(await message()).toEqual({ allowed: false, reason: 'out_of_credits' });
  });
});

describe('machine activity', () => {
  it('two processes move one stretch forward, and only one of them renews its hold', async () => {
    if (!dbAvailable) return;
    const meters = [1, 2].map(() => createActivityMeter({
      billingEnabled: () => true, store: dbActivityStore, resolveCharge: resolveActivityCharge, gate: async () => ({ allowed: true }),
      releaseHold: async () => undefined, fundingRefusal: async () => null, now: Date.now, log: { warn: () => undefined },
    }));
    await meters[0]!.fund('preview', place);
    await meters[1]!.fund('preview', place);
    const rows = () => db.select().from(machineActivity).where(eq(machineActivity.machine, machine));
    const [row] = await rows();
    expect(await rows()).toHaveLength(1);
    expect(row).toMatchObject({ holderKind: 'env', holderId: envId, driveId, userId, orgId: null });

    const later = new Date(row!.lastSeenAt.getTime() + 10_000);
    const near = { machine, kind: 'preview' as const, seenSince: row!.lastSeenAt };
    expect(await dbActivityStore.touch({ ...near, at: later })).toBe(true);
    expect(await dbActivityStore.touch({ ...near, at: row!.lastSeenAt })).toBe(true);
    expect((await rows())[0]!.lastSeenAt).toEqual(later);
    expect(await dbActivityStore.touch({ ...near, seenSince: new Date(later.getTime() + 1), at: later })).toBe(false);

    const claims = await Promise.all([1, 2].map(() => dbActivityStore.claimHold({ id: row!.id, readHeldAt: row!.heldAt, at: later })));
    expect(claims.sort()).toEqual([false, true]);
  });

  it('charges the time nobody paid for, once, through the credit ledger, with two runs at the same moment', async () => {
    if (!dbAvailable) return;
    await stretch(minutesAgo(60), minutesAgo(40));
    // Another process's stretch over some of the same time.
    await stretch(minutesAgo(45), minutesAgo(35));
    await terminal(minutesAgo(50), 5, sessionId);
    // A session deleted since: it may have been in this environment.
    await terminal(minutesAgo(36), 2, createId());

    await Promise.all([settle(), settle()]);
    await settle();

    const charges = await previewCharges();
    // 25 minutes of activity, less the 7 that were paid.
    expect(charges.reduce((sum, c) => sum + c.duration!, 0) / 60_000).toBeCloseTo(18, 2);
    expect(charges[0]).toMatchObject({ source: 'preview', sessionId: envId, driveId, metadata: { machine, activity: 'preview', holder: 'env' } });
    const billed = await db.select().from(creditLedger).where(and(eq(creditLedger.userId, userId), eq(creditLedger.entryType, 'usage')));
    expect(billed).toHaveLength(charges.length);
    expect(billed.every((entry) => (entry.chargeMillicents ?? 0) > 0 && entry.consumeStatus !== 'pending')).toBe(true);
    const rows = await db.select().from(machineActivity).where(eq(machineActivity.userId, userId));
    expect(rows.every((row) => row.settledAt !== null)).toBe(true);
  });

  it('a stretch still going on is charged up to the lag, then the rest', async () => {
    if (!dbAvailable) return;
    await stretch(minutesAgo(30), minutesAgo(0));
    await settle();
    expect((await previewCharges())[0]!.duration! / 60_000).toBeCloseTo(18, 1);
    const [row] = await db.select().from(machineActivity).where(eq(machineActivity.userId, userId));
    expect(row!.settledAt).toBeNull();
    // Progress lost after the charge: the charge itself says what it covered.
    await db.update(machineActivity).set({ settledThrough: null }).where(eq(machineActivity.id, row!.id));
    await settle();
    expect((await previewCharges()).reduce((sum, c) => sum + c.duration!, 0) / 60_000).toBeCloseTo(18, 1);
  });

  it.each([['preview', 'files'], ['files', 'preview']] as const)('files and a preview open at the same moment are charged once, with %s settled first', async (first, second) => {
    if (!dbAvailable) return;
    // The one that started first settles first.
    const end = minutesAgo(20);
    await stretch(new Date(minutesAgo(30).getTime() - 1), end, first);
    await stretch(minutesAgo(30), end, second);
    await settle();
    const charges = await db.select().from(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ source: first, model: `machine-${first}` });
    expect(charges[0]!.duration! / 60_000).toBeCloseTo(10, 2);
    const rows = await db.select().from(machineActivity).where(eq(machineActivity.userId, userId));
    expect(rows.every((row) => row.settledAt !== null)).toBe(true);
  });

  it('requests that arrive together, from any process, share one limit, and one that is refused is not counted', async () => {
    if (!dbAvailable) return;
    const name = `pgs-${createId()}`;
    const now = new Date();
    const answers = await Promise.all(Array.from({ length: 40 }, () => takeUnfundedAccess(name, now)));
    expect(answers.filter((next) => next === null)).toHaveLength(30);
    const refused = answers.find((next) => next !== null)!;
    expect(refused.getTime()).toBeGreaterThan(now.getTime() + 60 * 60_000 - 1);
    expect(refused.getTime()).toBeLessThanOrEqual(now.getTime() + 65 * 60_000);
    expect(await takeUnfundedAccess(name, new Date(refused.getTime() - 1))).toEqual(refused);
    expect(await takeUnfundedAccess(name, refused)).toBeNull();
    expect(await takeUnfundedAccess(`pgs-${createId()}`, now)).toBeNull();
    await db.delete(rateLimitBuckets).where(sql`${rateLimitBuckets.key} LIKE 'unfunded-files:%'`);
  }, 20_000);

  it('one that failed waits behind the others', async () => {
    if (!dbAvailable) return;
    await stretch(minutesAgo(60), minutesAgo(50));
    await stretch(minutesAgo(40), minutesAgo(30));
    const order = async () => (await defaultActivitySettleDeps.listUnsettled({ startedBefore: new Date(), limit: 500 })).filter((row) => row.userId === userId).map((row) => row.id);
    const [first, second] = await order();
    await defaultActivitySettleDeps.postpone({ id: first!, at: new Date() });
    expect(await order()).toEqual([second, first]);
  });

  it('old settled rows are removed and unsettled ones kept; both go with the account', async () => {
    if (!dbAvailable) return;
    const old = minutesAgo(60 * 24 * 60);
    await stretch(old, old);
    await db.insert(machineActivity).values({ kind: 'preview', machine, holderKind: 'env', holderId: envId, userId, startedAt: old, lastSeenAt: old, settledAt: old });
    await cleanupSettledMachineActivity(db as never);
    expect(await db.select().from(machineActivity).where(eq(machineActivity.userId, userId))).toHaveLength(1);

    const gone = createId();
    await db.insert(users).values({ id: gone, email: `activity-${gone}@test.local`, name: 'Gone', updatedAt: new Date() });
    await db.insert(machineActivity).values({ kind: 'preview', machine: gone, holderKind: 'env', holderId: envId, userId: gone, startedAt: old, lastSeenAt: old });
    await db.delete(users).where(eq(users.id, gone));
    expect(await db.select().from(machineActivity).where(eq(machineActivity.machine, gone))).toEqual([]);
  });
});

describe('time a terminal stood idle', () => {
  const stretch = (id: string, from: number, to: number) => ({
    id, machine, workspaceId: sessionId, driveId, charge: { kind: 'user' as const, userId }, from: minutesAgo(from), to: minutesAgo(to),
  });
  const chargedRows = () => db.select().from(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));

  it('is one row that grows, and is counted once per machine and only inside the window asked for', async () => {
    if (!dbAvailable) return;
    const [one, two] = [createId(), createId()];
    await recordIdleTerminal(stretch(one, 60, 50));
    await recordIdleTerminal(stretch(one, 60, 40));
    await recordIdleTerminal(stretch(one, 60, 45)); // a late write does not take time back
    await recordIdleTerminal(stretch(two, 50, 30)); // a second terminal on the same machine, ten minutes of it at once
    expect(await db.select().from(machineActivity).where(eq(machineActivity.id, one))).toHaveLength(1);
    const seconds = async (from: number, to: number) => (await idleTerminalSeconds({ start: minutesAgo(from), end: minutesAgo(to) })).get(machine);
    expect(await seconds(120, 0)).toBeCloseTo(30 * 60, 0);
    expect(await seconds(55, 35)).toBeCloseTo(20 * 60, 0);
    expect(await seconds(20, 0)).toBeUndefined();
  });

  it('is never charged, not even when it is left unsettled', async () => {
    if (!dbAvailable) return;
    const id = createId();
    await recordIdleTerminal(stretch(id, 60, 30));
    await db.update(machineActivity).set({ settledAt: null, settledThrough: null }).where(eq(machineActivity.id, id));
    await settleMachineActivitySerialized();
    expect(await chargedRows()).toEqual([]);
    const [row] = await db.select().from(machineActivity).where(eq(machineActivity.id, id));
    await expect(chargeActivity(row, { from: row.startedAt, to: row.lastSeenAt }, 1000)).rejects.toThrow(/never charged/);
    expect(await chargedRows()).toEqual([]);
  });

  it('does not count as paid: a preview at the same time is charged in full', async () => {
    if (!dbAvailable) return;
    await recordIdleTerminal(stretch(createId(), 60, 30));
    await db.insert(machineActivity).values({ kind: 'preview', machine, holderKind: 'env', holderId: envId, driveId, userId, startedAt: minutesAgo(50), lastSeenAt: minutesAgo(40) });
    await settleMachineActivitySerialized();
    const rows = await chargedRows();
    expect(rows).toHaveLength(1);
    expect((rows[0].duration ?? 0) / 1000).toBeCloseTo(600, 0);
  });
});
