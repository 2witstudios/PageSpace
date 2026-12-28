/**
 * The two queries behind the compute usage reconcile, against REAL Postgres: which usage rows count,
 * and which machine each belongs to. Runs in CI; see `sandbox-storage-billing.integration.test.ts`
 * for how to run it locally.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { defaultComputeUsageReconcileDeps } from '../compute-usage-reconcile';

const userId = createId();
const driveId = createId();
const envId = createId();
const envSession = createId();
const ownSession = createId();
const envMachine = `pgs-env-${envId}`;
const ownMachine = `pgs-ses-${ownSession}`;

/** A day no other suite writes to, so the shared CI database cannot change these totals. */
const window = { start: new Date('2001-02-03T00:00:00.000Z'), end: new Date('2001-02-04T00:00:00.000Z') };
const NOON = new Date('2001-02-03T12:00:00.000Z');

let dbAvailable = true;

beforeAll(async () => {
  try {
    await db.execute(sql`SELECT 1`);
  } catch (error) {
    requireDb('compute-usage-reconcile.integration.test.ts', error);
    dbAvailable = false;
    return;
  }
  await db.insert(users).values({ id: userId, email: `usage-${userId}@test.local`, name: 'Usage', updatedAt: new Date() });
  await db.insert(drives).values({ id: driveId, name: 'Usage', slug: `usage-${driveId}`, ownerId: userId, updatedAt: new Date() });
  await db.insert(driveEnvs).values({ id: envId, driveId, name: 'dev', createdBy: userId, sandboxId: envMachine, updatedAt: new Date() });
  await db.insert(agentWorkspaces).values([
    { id: envSession, ownerId: userId, driveId, envId, updatedAt: new Date() },
    { id: ownSession, ownerId: userId, driveId, sandboxId: ownMachine, updatedAt: new Date() },
  ]);
  const row = { userId, provider: 'sprites', model: 'terminal-machine', duration: 1500, cost: 0.5, timestamp: NOON };
  await db.insert(aiUsageLogs).values([
    { ...row, sessionId: envSession, timestamp: window.start },
    { ...row, sessionId: envSession },
    { ...row, sessionId: ownSession },
    { ...row, model: 'browser-machine' },
    { ...row, model: 'machine-preview', sessionId: envId, metadata: { machine: envMachine } },
    { ...row, sessionId: createId() },
    // Not counted: the next day, storage, and an AI call.
    { ...row, sessionId: envSession, timestamp: window.end },
    { ...row, sessionId: envSession, model: 'machine-storage' },
    { ...row, sessionId: envSession, provider: 'openrouter', model: 'x' },
  ]);
});

afterAll(async () => {
  if (!dbAvailable) return;
  await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
  await deleteDrives(eq(drives.id, driveId));
  await db.delete(users).where(eq(users.id, userId));
});

describe('compute usage reconcile queries', () => {
  it('adds up a day of compute per machine, a session on an env counting for the env', async () => {
    if (!dbAvailable) return;
    const rows = await defaultComputeUsageReconcileDeps.listRecordedUsage(window);

    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        { machine: envMachine, activeSeconds: 4.5, previewSeconds: 1.5, filesSeconds: 0, costDollars: 1.5 },
        { machine: ownMachine, activeSeconds: 1.5, previewSeconds: 0, filesSeconds: 0, costDollars: 0.5 },
        // The browser row and the row of a session that no longer exists.
        { machine: null, activeSeconds: 3, previewSeconds: 0, filesSeconds: 0, costDollars: 1 },
      ]),
    );
  });

  it('says which machines our rows name', async () => {
    if (!dbAvailable) return;
    const kinds = await defaultComputeUsageReconcileDeps.findMachineKinds([envMachine, ownMachine, 'someone-else']);

    expect(kinds).toEqual(new Map([[envMachine, 'env'], [ownMachine, 'session']]));
  });
});
