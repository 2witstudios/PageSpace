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
import { resolveActivityCharge } from '../activity-charge';
import { createActivityMeter } from '../activity-meter';
import { defaultActivitySettleDeps, settleMachineActivitySerialized } from '../activity-settle';
import { dbActivityStore } from '../activity-store';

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

const stretch = (startedAt: Date, lastSeenAt: Date) =>
  dbActivityStore.insert({ kind: 'preview', machine, holderKind: 'env', holderId: envId, driveId, userId, startedAt, lastSeenAt });
const terminal = (endedAt: Date, minutes: number, session: string) =>
  db.insert(aiUsageLogs).values({ userId, provider: 'sprites', model: 'terminal-machine', sessionId: session, driveId, timestamp: endedAt, duration: minutes * 60_000 });
const previewCharges = () =>
  db.select().from(aiUsageLogs).where(and(eq(aiUsageLogs.userId, userId), eq(aiUsageLogs.model, 'machine-preview')));
/** This suite's rows only: other suites share the database. */
const settle = () =>
  settleMachineActivitySerialized({ ...defaultActivitySettleDeps, listUnsettled: async (input) => (await defaultActivitySettleDeps.listUnsettled(input)).filter((row) => row.userId === userId) });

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
